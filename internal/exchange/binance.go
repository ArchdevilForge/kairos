package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
	"golang.org/x/sync/errgroup"
	"golang.org/x/sync/singleflight"
)

const (
	binanceRESTEndpoint = "https://fapi.binance.com"
	cryptoCacheTTL      = time.Hour
)

var binanceWSEndpoint = "wss://fstream.binance.com/market/ws"

var binanceCryptoCache = struct {
	mu         sync.Mutex
	fetchedAt  time.Time
	allow      map[string]bool
	sorted     []string
	refreshing bool
}{}

var binanceCryptoSF singleflight.Group

type cryptoPerpResult struct {
	sorted []string
	allow  map[string]bool
}

var sharedBinanceTransport = func() *http.Transport {
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		cloned := base.Clone()
		cloned.Proxy = proxyFromConfigOrEnv
		cloned.MaxIdleConns = 64
		cloned.MaxIdleConnsPerHost = 16
		cloned.IdleConnTimeout = 90 * time.Second
		return cloned
	}
	return &http.Transport{
		Proxy:               proxyFromConfigOrEnv,
		MaxIdleConns:        64,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
	}
}()

var (
	binanceTestMu            sync.RWMutex
	binanceTransportOverride http.RoundTripper
)

func pooledClientTransport() http.RoundTripper {
	binanceTestMu.RLock()
	rt := binanceTransportOverride
	binanceTestMu.RUnlock()
	if rt != nil {
		return rt
	}
	return sharedBinanceTransport
}

// SetBinanceTestHooks overrides the pooled Binance HTTP transport and WebSocket endpoint
// and resets in-memory Binance discovery/OI caches for deterministic offline tests.
func SetBinanceTestHooks(rt http.RoundTripper, wsEndpoint string) func() {
	binanceTestMu.Lock()
	prevRT := binanceTransportOverride
	prevWS := binanceWSEndpoint
	binanceTransportOverride = rt
	if wsEndpoint != "" {
		binanceWSEndpoint = wsEndpoint
	}
	binanceTestMu.Unlock()
	resetBinanceTestCaches()

	return func() {
		binanceTestMu.Lock()
		binanceTransportOverride = prevRT
		binanceWSEndpoint = prevWS
		binanceTestMu.Unlock()
		resetBinanceTestCaches()
	}
}

func resetBinanceTestCaches() {
	binanceCryptoCache.mu.Lock()
	binanceCryptoCache.fetchedAt = time.Time{}
	binanceCryptoCache.allow = nil
	binanceCryptoCache.sorted = nil
	binanceCryptoCache.mu.Unlock()

	binanceUniverseInfoCache.mu.Lock()
	binanceUniverseInfoCache.fetchedAt = time.Time{}
	binanceUniverseInfoCache.meta = nil
	binanceUniverseInfoCache.mu.Unlock()

	binanceSpotCache.mu.Lock()
	binanceSpotCache.fetchedAt = time.Time{}
	binanceSpotCache.bases = nil
	binanceSpotCache.mu.Unlock()

	binanceOICache.mu.Lock()
	binanceOICache.entries = make(map[string]cachedOIEntry)
	binanceOICache.mu.Unlock()
}

func newPooledHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &http.Client{
		Transport:     pooledClientTransport(),
		Timeout:       timeout,
		CheckRedirect: noRedirect,
	}
}

type binanceExchange struct {
	httpCli *http.Client
	feed    feedState
	ws      wsLifecycle
}

func newBinance() *binanceExchange {
	return &binanceExchange{httpCli: newPooledHTTPClient(15 * time.Second)}
}

func (b *binanceExchange) Name() string { return "binance" }

// FeedStats reports ticker-feed liveness for the silent-feed watchdog.
func (b *binanceExchange) FeedStats() FeedStats { return b.feed.stats() }

func (b *binanceExchange) SubscribeTickers(ctx context.Context, symbols []string, tickerCh chan<- types.Ticker) error {
	ctx, err := b.ws.begin(ctx, "binance")
	if err != nil {
		return err
	}

	streams := make([]string, 0, len(symbols))
	lookup := make(map[string]string, len(symbols))
	for _, sym := range symbols {
		raw := strings.ToLower(binanceSymbol(sym))
		streams = append(streams, raw+"@ticker")
		lookup[strings.ToUpper(raw)] = sym
	}
	if len(streams) == 0 {
		return fmt.Errorf("binance: no symbols to subscribe")
	}

	uri := binanceWSEndpoint + "/" + strings.Join(streams, "/")
	backoff := wsInitialBackoff

	flog := newFeedLog("binance")
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		conn, _, err := websocket.Dial(ctx, uri, newWSDialOptions())
		if err != nil {
			flog.Warn("dial", "ws dial failed, retrying",
				"endpoint", binanceWSEndpoint, "symbols", len(streams), "error", err, "backoff", backoff)
			if err := ctxSleep(ctx, backoff); err != nil {
				return err
			}
			backoff = nextWSBackoff(backoff)
			continue
		}
		backoff = wsInitialBackoff
		flog.Info("ws connected", "endpoint", binanceWSEndpoint, "symbols", len(streams))
		// Binance carries the subscription in the dial URL, so "subscribed" is
		// reached as soon as the combined stream socket is up.
		flog.Info("ws subscribed", "endpoint", binanceWSEndpoint, "symbols", len(streams), "mode", "streams_in_url")
		b.feed.markSubscribed(time.Now())
		if err := b.readTickers(ctx, conn, tickerCh, lookup); err != nil {
			b.feed.markDisconnected()
			_ = conn.Close(websocket.StatusNormalClosure, "")
			if ctx.Err() != nil {
				return ctx.Err()
			}
			flog.Warn("read", "ws read ended, reconnecting",
				"endpoint", binanceWSEndpoint, "symbols", len(streams), "error", err, "backoff", time.Duration(0))
			continue
		}
	}
}

func (b *binanceExchange) FetchTickers(ctx context.Context) (map[string]*types.Ticker, error) {
	type tickerRow struct {
		Symbol             string `json:"symbol"`
		LastPrice          string `json:"lastPrice"`
		QuoteVolume        string `json:"quoteVolume"`
		PriceChangePercent string `json:"priceChangePercent"`
	}

	var (
		rows         []tickerRow
		allow        map[string]bool
		allowErr     error
		fundingRates map[string]*float64
	)

	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		body, err := b.get(gctx, binanceRESTEndpoint+"/fapi/v1/ticker/24hr")
		if err != nil {
			return err
		}
		if err := json.Unmarshal(body, &rows); err != nil {
			return fmt.Errorf("binance fetch tickers: decode: %w", err)
		}
		return nil
	})
	g.Go(func() error {
		allow, allowErr = b.cryptoPerpAllowlist(gctx)
		return nil // allowlist optional on error
	})
	g.Go(func() error {
		fundingRates, _ = b.fetchPremiumIndex(gctx)
		return nil // funding optional on error
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}

	result := make(map[string]*types.Ticker, len(rows))
	for _, row := range rows {
		sym := toCanonicalBinance(row.Symbol)
		if sym == "" {
			continue
		}
		if allowErr == nil && len(allow) > 0 && !allow[sym] {
			continue
		}
		t := &types.Ticker{Symbol: sym, Info: map[string]any{"instType": "SWAP"}}
		if v := parseFloat(row.LastPrice); v > 0 {
			t.LastPrice = &v
		}
		if v := parseFloat(row.QuoteVolume); v > 0 {
			t.QuoteVolume = &v
		}
		if v := parseFloatPtr(row.PriceChangePercent); v != nil {
			t.ChangePct = v
		}
		if fr, ok := fundingRates[sym]; ok && fr != nil {
			t.FundingRate = fr
		}
		result[sym] = t
	}
	return result, nil
}

func (b *binanceExchange) FetchOHLCV(ctx context.Context, symbol, timeframe string, limit int, beforeMs int64) ([]types.Candle, error) {
	if limit <= 0 || limit > 1500 {
		limit = 500
	}
	url := fmt.Sprintf("%s/fapi/v1/klines?symbol=%s&interval=%s&limit=%d",
		binanceRESTEndpoint, binanceSymbol(symbol), mapBinanceTimeframe(timeframe), limit)
	if beforeMs > 0 {
		// endTime is inclusive; -1 makes the shared cursor contract exclusive.
		// Without startTime Binance returns the most recent bars up to endTime.
		url += fmt.Sprintf("&endTime=%d", beforeMs-1)
	}

	body, err := b.get(ctx, url)
	if err != nil {
		return nil, err
	}
	return parseBinanceKlines(body)
}

func (b *binanceExchange) Close() error {
	return b.ws.close()
}

func (b *binanceExchange) get(ctx context.Context, url string) ([]byte, error) {
	body, err := doHTTPGet(ctx, b.httpCli, url)
	if err != nil {
		return nil, fmt.Errorf("binance request: %w", err)
	}
	return body, nil
}

func (b *binanceExchange) fetchPremiumIndex(ctx context.Context) (map[string]*float64, error) {
	body, err := b.get(ctx, binanceRESTEndpoint+"/fapi/v1/premiumIndex")
	if err != nil {
		return nil, err
	}
	var rows []struct {
		Symbol          string `json:"symbol"`
		LastFundingRate string `json:"lastFundingRate"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, err
	}
	rates := make(map[string]*float64, len(rows))
	for _, row := range rows {
		sym := toCanonicalBinance(row.Symbol)
		if sym == "" {
			continue
		}
		if v := parseFloatPtr(row.LastFundingRate); v != nil {
			rates[sym] = v
		}
	}
	return rates, nil
}

func (b *binanceExchange) readTickers(ctx context.Context, conn *websocket.Conn, tickerCh chan<- types.Ticker, lookup map[string]string) error {
	for {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		b.feed.markMessage(time.Now())
		// Decode into a case-sensitive map because Binance 24hrTicker carries
		// colliding keys (e/E, p/P, q/Q) under Go encoding/json struct matching.
		var m map[string]any
		if err := json.Unmarshal(msg, &m); err != nil {
			continue
		}
		rawSym, _ := m["s"].(string)
		if rawSym == "" {
			continue
		}
		sym := lookup[strings.ToUpper(rawSym)]
		if sym == "" {
			sym = toCanonicalBinance(rawSym)
		}
		t := types.Ticker{Symbol: sym}
		if lastStr, _ := m["c"].(string); lastStr != "" {
			if v := parseFloat(lastStr); v > 0 {
				t.LastPrice = &v
			}
		}
		if qvStr, _ := m["q"].(string); qvStr != "" {
			if v := parseFloat(qvStr); v > 0 {
				t.QuoteVolume = &v
			}
		}
		if pctStr, _ := m["P"].(string); pctStr != "" {
			if v := parseFloatPtr(pctStr); v != nil {
				t.ChangePct = v
			}
		}
		select {
		case tickerCh <- t:
		default:
		}
	}
}

func mapBinanceTimeframe(tf string) string {
	switch tf {
	case "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d", "3d", "1w", "1M":
		return tf
	default:
		return "4h"
	}
}

func (b *binanceExchange) cryptoPerpAllowlist(ctx context.Context) (map[string]bool, error) {
	binanceCryptoCache.mu.Lock()
	if len(binanceCryptoCache.allow) > 0 && time.Since(binanceCryptoCache.fetchedAt) < cryptoCacheTTL {
		cp := make(map[string]bool, len(binanceCryptoCache.allow))
		for k, v := range binanceCryptoCache.allow {
			cp[k] = v
		}
		binanceCryptoCache.mu.Unlock()
		return cp, nil
	}
	binanceCryptoCache.mu.Unlock()

	allow, err := fetchCryptoAllowlistFrom(ctx, b.httpCli, binanceRESTEndpoint)
	if err != nil {
		return nil, err
	}
	binanceCryptoCache.mu.Lock()
	binanceCryptoCache.allow = allow
	binanceCryptoCache.fetchedAt = time.Now()
	binanceCryptoCache.mu.Unlock()

	cp := make(map[string]bool, len(allow))
	for k, v := range allow {
		cp[k] = v
	}
	return cp, nil
}

func fetchCryptoAllowlistFrom(ctx context.Context, cli *http.Client, restBase string) (map[string]bool, error) {
	body, err := doHTTPGet(ctx, cli, strings.TrimRight(restBase, "/")+"/fapi/v1/exchangeInfo")
	if err != nil {
		return nil, err
	}
	var payload struct {
		Symbols []struct {
			Symbol         string `json:"symbol"`
			Status         string `json:"status"`
			ContractType   string `json:"contractType"`
			QuoteAsset     string `json:"quoteAsset"`
			UnderlyingType string `json:"underlyingType"`
		} `json:"symbols"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	if len(payload.Symbols) == 0 {
		return nil, fmt.Errorf("binance exchangeInfo: empty symbols")
	}
	allow := make(map[string]bool, len(payload.Symbols))
	for _, s := range payload.Symbols {
		if s.Status != "TRADING" || s.ContractType != "PERPETUAL" || s.QuoteAsset != "USDT" {
			continue
		}
		// Reject TradFi equities/commodities/ETFs (underlyingType=EQUITY/COMMODITY).
		if s.UnderlyingType != "" && s.UnderlyingType != "COIN" {
			continue
		}
		if canon := toCanonicalBinance(s.Symbol); canon != "" {
			allow[canon] = true
		}
	}
	if len(allow) == 0 {
		return nil, fmt.Errorf("binance exchangeInfo: zero crypto perpetuals")
	}
	return allow, nil
}

func triggerBinanceCatalogRefreshAsync() {
	go func() {
		defer func() {
			binanceCryptoCache.mu.Lock()
			binanceCryptoCache.refreshing = false
			binanceCryptoCache.mu.Unlock()
		}()
		bgCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _, _ = FetchBinanceCryptoPerpSymbols(bgCtx)
	}()
}

func tryGetBinanceTradableCatalog() ([]TradableInstrument, map[string]bool, bool) {
	binanceCryptoCache.mu.Lock()
	if len(binanceCryptoCache.allow) == 0 {
		binanceCryptoCache.mu.Unlock()
		return nil, nil, false
	}
	allowCopy := make(map[string]bool, len(binanceCryptoCache.allow))
	for k, v := range binanceCryptoCache.allow {
		allowCopy[k] = v
	}
	var syms []string
	if len(binanceCryptoCache.sorted) > 0 {
		syms = append([]string(nil), binanceCryptoCache.sorted...)
	} else {
		syms = make([]string, 0, len(binanceCryptoCache.allow))
		for sym := range binanceCryptoCache.allow {
			syms = append(syms, sym)
		}
		sort.Strings(syms)
	}
	shouldRefresh := time.Since(binanceCryptoCache.fetchedAt) >= cryptoCacheTTL && !binanceCryptoCache.refreshing
	if shouldRefresh {
		binanceCryptoCache.refreshing = true
	}
	binanceCryptoCache.mu.Unlock()
	if shouldRefresh {
		triggerBinanceCatalogRefreshAsync()
	}
	catalog := make([]TradableInstrument, 0, len(syms))
	for _, sym := range syms {
		catalog = append(catalog, TradableInstrument{
			Symbol:     sym,
			SymbolType: "crypto",
		})
	}
	return catalog, allowCopy, true
}

func resolveBinanceSymbolNonBlocking(sym string) (string, bool, bool) {
	binanceCryptoCache.mu.Lock()
	if len(binanceCryptoCache.allow) == 0 {
		binanceCryptoCache.mu.Unlock()
		return sym, false, false
	}
	allowed := binanceCryptoCache.allow[sym]
	shouldRefresh := time.Since(binanceCryptoCache.fetchedAt) >= cryptoCacheTTL && !binanceCryptoCache.refreshing
	if shouldRefresh {
		binanceCryptoCache.refreshing = true
	}
	binanceCryptoCache.mu.Unlock()
	if shouldRefresh {
		triggerBinanceCatalogRefreshAsync()
	}
	return sym, true, allowed
}

func resolveBinanceSymbolCached(ctx context.Context, sym string) (string, bool, bool) {
	if resolved, allowKnown, allowed := resolveBinanceSymbolNonBlocking(sym); allowKnown {
		return resolved, true, allowed
	}

	_, allow, err := FetchBinanceCryptoPerpSymbols(ctx)
	if err != nil || len(allow) == 0 {
		return sym, false, false
	}
	return sym, true, allow[sym]
}

// FetchBinanceCryptoPerpSymbols returns active Binance USDT-M crypto perpetual symbols
// sorted by 24h quote volume descending, along with an O(1) allowlist map (cached 1h).
func FetchBinanceCryptoPerpSymbols(ctx context.Context) ([]string, map[string]bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	binanceCryptoCache.mu.Lock()
	if len(binanceCryptoCache.allow) > 0 && time.Since(binanceCryptoCache.fetchedAt) < cryptoCacheTTL && len(binanceCryptoCache.sorted) > 0 {
		sortedCopy := append([]string(nil), binanceCryptoCache.sorted...)
		allowCopy := cloneBoolMap(binanceCryptoCache.allow)
		binanceCryptoCache.mu.Unlock()
		return sortedCopy, allowCopy, nil
	}
	binanceCryptoCache.mu.Unlock()

	ch := binanceCryptoSF.DoChan("binance_crypto_perp", func() (any, error) {
		var cachedAllow map[string]bool
		binanceCryptoCache.mu.Lock()
		if len(binanceCryptoCache.allow) > 0 && time.Since(binanceCryptoCache.fetchedAt) < cryptoCacheTTL {
			if len(binanceCryptoCache.sorted) > 0 {
				res := cryptoPerpResult{
					sorted: append([]string(nil), binanceCryptoCache.sorted...),
					allow:  cloneBoolMap(binanceCryptoCache.allow),
				}
				binanceCryptoCache.mu.Unlock()
				return res, nil
			}
			cachedAllow = cloneBoolMap(binanceCryptoCache.allow)
		}
		binanceCryptoCache.mu.Unlock()

		// Detach from any single caller's cancellation so one aborted request
		// does not fail other waiting callers.
		fetchCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		cli := newPooledHTTPClient(15 * time.Second)
		type volRow struct {
			Symbol      string `json:"symbol"`
			QuoteVolume string `json:"quoteVolume"`
		}

		allow := cachedAllow
		var volRows []volRow

		g, gctx := errgroup.WithContext(fetchCtx)
		if len(allow) == 0 {
			g.Go(func() error {
				fetchedAllow, err := fetchCryptoAllowlistFrom(gctx, cli, binanceRESTEndpoint)
				if err != nil {
					return err
				}
				allow = fetchedAllow
				return nil
			})
		}
		g.Go(func() error {
			if body, tErr := doHTTPGet(gctx, cli, binanceRESTEndpoint+"/fapi/v1/ticker/24hr"); tErr == nil {
				_ = json.Unmarshal(body, &volRows)
			}
			return nil // volume sorting is optional
		})
		if err := g.Wait(); err != nil {
			return nil, err
		}

		vols := make(map[string]float64, len(allow))
		for _, r := range volRows {
			if canon := toCanonicalBinance(r.Symbol); canon != "" && allow[canon] {
				vols[canon] = parseFloat(r.QuoteVolume)
			}
		}

		sorted := make([]string, 0, len(allow))
		for sym := range allow {
			sorted = append(sorted, sym)
		}
		sort.Slice(sorted, func(i, j int) bool {
			vi, vj := vols[sorted[i]], vols[sorted[j]]
			if vi != vj {
				return vi > vj
			}
			return sorted[i] < sorted[j]
		})

		binanceCryptoCache.mu.Lock()
		binanceCryptoCache.allow = allow
		binanceCryptoCache.sorted = sorted
		binanceCryptoCache.fetchedAt = time.Now()
		binanceCryptoCache.mu.Unlock()

		return cryptoPerpResult{sorted: sorted, allow: allow}, nil
	})

	select {
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return nil, nil, res.Err
		}
		val := res.Val.(cryptoPerpResult)
		return append([]string(nil), val.sorted...), cloneBoolMap(val.allow), nil
	}
}

func cloneBoolMap(src map[string]bool) map[string]bool {
	if src == nil {
		return nil
	}
	cp := make(map[string]bool, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}
