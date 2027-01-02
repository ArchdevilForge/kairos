package exchange

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/data"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/ArchdevilForge/kairos/internal/utils"
)

const (
	bybitExchangeInfoTimeout = 15 * time.Second
	bybitTickersSortTimeout  = 5 * time.Second
	bybitSpotInfoTimeout     = 5 * time.Second
	bybitMaxInstrumentPages  = 50
)

// TradableInstrument describes an active linear perpetual contract available
// for charting, symbol search, and trade review (crypto, stock, ETF, commodity, forex).
type TradableInstrument struct {
	Symbol           string `json:"symbol"`
	SymbolType       string `json:"symbol_type,omitempty"`
	FullName         string `json:"full_name,omitempty"`
	UnderlyingTicker string `json:"underlying_ticker,omitempty"`
	MarketRegion     string `json:"market_region,omitempty"`
}

type bybitPerpMeta struct {
	launchTimeMs     int64
	symbolType       string
	fullName         string
	underlyingTicker string
	marketRegion     string
}

var bybitCryptoCache = struct {
	mu        sync.Mutex
	fetchedAt time.Time
	allow     map[string]bool
	sorted    []string
}{}

var bybitTradableCache = tradableCatalogCache{
	fetchTimeout: bybitExchangeInfoTimeout,
	prepareFetch: func() func(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
		cli := newBybitPooledHTTPClient(bybitExchangeInfoTimeout)
		restBase := strings.TrimRight(currentBybitRESTEndpoint(), "/")
		return func(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
			return fetchBybitTradableCatalogUpstream(ctx, cli, restBase)
		}
	},
}

var bybitUniverseInfoCache = struct {
	mu        sync.Mutex
	fetchedAt time.Time
	meta      map[string]bybitPerpMeta
}{}

var bybitSpotCache = struct {
	mu        sync.Mutex
	fetchedAt time.Time
	bases     map[string]bool
}{}

// ResetTradableCaches clears cached exchange instrument catalogs so subsequent
// discovery calls re-fetch fresh metadata (e.g. after updating proxy settings).
func ResetTradableCaches() {
	bybitTradableCache.reset()
	binanceCryptoCache.mu.Lock()
	binanceCryptoCache.fetchedAt = time.Time{}
	binanceCryptoCache.allow = nil
	binanceCryptoCache.sorted = nil
	binanceCryptoCache.mu.Unlock()
	resetOKXTradableCache()
}

// FetchCryptoPerpSymbols returns active USDT crypto perpetual symbols for the
// given exchange ("bybit", "binance", or "okx", defaulting to "bybit" when empty/unknown).
func FetchCryptoPerpSymbols(ctx context.Context, exchangeName string) ([]string, map[string]bool, error) {
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		return FetchBinanceCryptoPerpSymbols(ctx)
	case "okx":
		return FetchOKXCryptoPerpSymbols(ctx)
	default:
		return FetchBybitCryptoPerpSymbols(ctx)
	}
}

// FetchTradablePerpCatalog returns all active USDT linear perpetual instruments
// with rich metadata (symbol type, company full name, underlying ticker, region)
// sorted by 24h quote turnover descending, along with an O(1) allowlist map.
// On Bybit this includes crypto, stock, ETF, commodity, and forex linear perpetuals,
// while MarketPulse / Top-100 discovery continues to use FetchCryptoPerpSymbols.
func FetchTradablePerpCatalog(ctx context.Context, exchangeName string) ([]TradableInstrument, map[string]bool, error) {
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		syms, allow, err := FetchBinanceCryptoPerpSymbols(ctx)
		if err != nil {
			return nil, nil, err
		}
		catalog := make([]TradableInstrument, 0, len(syms))
		for _, sym := range syms {
			catalog = append(catalog, TradableInstrument{
				Symbol:     sym,
				SymbolType: "crypto",
			})
		}
		return catalog, allow, nil
	case "okx":
		return FetchOKXTradablePerpCatalog(ctx)
	default:
		return FetchBybitTradablePerpCatalog(ctx)
	}
}

// FetchTradablePerpSymbols returns all active USDT linear perpetual symbols
// supported for charting, search, and trade review on the given exchange.
// On Bybit this includes crypto, stock, ETF, commodity, and forex linear perpetuals,
// while MarketPulse / Top-100 discovery continues to use FetchCryptoPerpSymbols.
func FetchTradablePerpSymbols(ctx context.Context, exchangeName string) ([]string, map[string]bool, error) {
	catalog, allow, err := FetchTradablePerpCatalog(ctx, exchangeName)
	if err != nil {
		return nil, nil, err
	}
	syms := make([]string, 0, len(catalog))
	for _, item := range catalog {
		syms = append(syms, item.Symbol)
	}
	return syms, allow, nil
}

// FetchBybitTradablePerpSymbols returns all active Bybit USDT linear perpetual
// symbols (including crypto, stock, ETF, commodity, and forex perpetuals) sorted
// by 24h quote turnover descending, along with an O(1) allowlist map (cached 1h).
func FetchBybitTradablePerpSymbols(ctx context.Context) ([]string, map[string]bool, error) {
	catalog, allow, err := FetchBybitTradablePerpCatalog(ctx)
	if err != nil {
		return nil, nil, err
	}
	syms := make([]string, 0, len(catalog))
	for _, item := range catalog {
		syms = append(syms, item.Symbol)
	}
	return syms, allow, nil
}

// TryGetTradablePerpCatalog returns cached catalog metadata immediately without blocking on network I/O.
func TryGetTradablePerpCatalog(exchangeName string) ([]TradableInstrument, map[string]bool, bool) {
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		return tryGetBinanceTradableCatalog()
	case "okx":
		return tryGetOKXTradableCatalog()
	default:
		return tryGetBybitTradableCatalog()
	}
}

// ResolveTradableSymbolNonBlocking resolves sym against the cached catalog without performing network I/O.
func ResolveTradableSymbolNonBlocking(exchangeName, sym string) (string, bool, bool) {
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		return resolveBinanceSymbolNonBlocking(sym)
	case "okx":
		return resolveOKXSymbolNonBlocking(sym)
	default:
		return resolveBybitSymbolNonBlocking(sym)
	}
}

// ResolveTradableSymbolCached resolves and validates sym against the in-memory exchange catalog
// without deep-copying the catalog or blocking when stale entries are already present.
func ResolveTradableSymbolCached(ctx context.Context, exchangeName, sym string) (string, bool, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		return resolveBinanceSymbolCached(ctx, sym)
	case "okx":
		return resolveOKXSymbolCached(ctx, sym)
	default:
		return resolveBybitSymbolCached(ctx, sym)
	}
}

func tryGetBybitTradableCatalog() ([]TradableInstrument, map[string]bool, bool) {
	return bybitTradableCache.tryGet()
}

func resolveBybitSymbolNonBlocking(sym string) (string, bool, bool) {
	return bybitTradableCache.resolveNonBlocking(sym)
}

func resolveBybitSymbolCached(ctx context.Context, sym string) (string, bool, bool) {
	return bybitTradableCache.resolveCached(ctx, sym)
}

// FetchBybitTradablePerpCatalog returns all active Bybit USDT linear perpetual
// instruments with rich metadata sorted by 24h quote turnover descending (cached 1h).
// Concurrent callers share a single in-flight fetch; stale cached entries return
// immediately while refreshing in the background.
func FetchBybitTradablePerpCatalog(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
	return bybitTradableCache.fetchCatalog(ctx)
}

func fetchBybitTradableCatalogUpstream(
	ctx context.Context,
	cli *http.Client,
	restBase string,
) ([]TradableInstrument, map[string]bool, error) {
	var (
		meta    map[string]bybitPerpMeta
		metaErr error
		vols    map[string]float64
		wg      sync.WaitGroup
	)

	wg.Add(2)
	go func() {
		defer wg.Done()
		meta, metaErr = fetchBybitPerpMetaFiltered(ctx, cli, restBase, false)
	}()
	go func() {
		defer wg.Done()
		tickerCtx, cancel := context.WithTimeout(ctx, bybitTickersSortTimeout)
		defer cancel()
		vols = fetchBybitLinearTurnovers(tickerCtx, cli, restBase)
	}()
	wg.Wait()

	if metaErr != nil {
		return nil, nil, metaErr
	}

	allow := make(map[string]bool, len(meta))
	sorted := make([]string, 0, len(meta))
	for sym := range meta {
		allow[sym] = true
		sorted = append(sorted, sym)
	}
	sort.Slice(sorted, func(i, j int) bool {
		vi, vj := vols[sorted[i]], vols[sorted[j]]
		if vi != vj {
			return vi > vj
		}
		return sorted[i] < sorted[j]
	})

	catalog := make([]TradableInstrument, 0, len(sorted))
	for _, sym := range sorted {
		m := meta[sym]
		catalog = append(catalog, TradableInstrument{
			Symbol:           sym,
			SymbolType:       m.symbolType,
			FullName:         m.fullName,
			UnderlyingTicker: m.underlyingTicker,
			MarketRegion:     m.marketRegion,
		})
	}
	return catalog, allow, nil
}

func fetchBybitLinearTurnovers(ctx context.Context, cli *http.Client, restBase string) map[string]float64 {
	vols := make(map[string]float64)
	var tickerResp struct {
		RetCode int `json:"retCode"`
		Result  struct {
			List []struct {
				Symbol      string `json:"symbol"`
				Turnover24h string `json:"turnover24h"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := httpGetJSON(ctx, cli, restBase+"/v5/market/tickers?category=linear", &tickerResp); err == nil && tickerResp.RetCode == 0 {
		for _, r := range tickerResp.Result.List {
			if canon := toCanonicalBybit(r.Symbol); canon != "" {
				vols[canon] = parseFloat(r.Turnover24h)
			}
		}
	}
	return vols
}

// ResolveTradableSymbol resolves an exact underlying ticker (e.g. "AMD" -> "AMDSTOCK/USDT:USDT")
// or full instrument name (e.g. "NVIDIA" -> "NVDA/USDT:USDT") against a tradable catalog.
func ResolveTradableSymbol(catalog []TradableInstrument, raw string) (string, bool) {
	q := strings.TrimSpace(raw)
	if q == "" || len(catalog) == 0 {
		return "", false
	}
	upper := strings.ToUpper(q)
	base := upper
	if idx := strings.Index(base, "/"); idx > 0 {
		base = base[:idx]
	} else {
		base = strings.TrimSuffix(base, "USDT")
	}

	for _, item := range catalog {
		if strings.EqualFold(item.Symbol, upper) {
			return item.Symbol, true
		}
	}
	if base != "" {
		for _, item := range catalog {
			if item.UnderlyingTicker != "" && strings.EqualFold(item.UnderlyingTicker, base) {
				return item.Symbol, true
			}
		}
	}
	for _, item := range catalog {
		if item.FullName != "" && (strings.EqualFold(item.FullName, q) || (base != "" && strings.EqualFold(item.FullName, base))) {
			return item.Symbol, true
		}
	}
	return "", false
}

// FetchBybitCryptoPerpSymbols returns active Bybit USDT linear crypto perpetual
// symbols sorted by 24h quote turnover descending, along with an O(1) allowlist
// map (cached 1h).
func FetchBybitCryptoPerpSymbols(ctx context.Context) ([]string, map[string]bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	var cachedAllow map[string]bool
	bybitCryptoCache.mu.Lock()
	if len(bybitCryptoCache.allow) > 0 && time.Since(bybitCryptoCache.fetchedAt) < cryptoCacheTTL {
		allowCopy := make(map[string]bool, len(bybitCryptoCache.allow))
		for k, v := range bybitCryptoCache.allow {
			allowCopy[k] = v
		}
		if len(bybitCryptoCache.sorted) > 0 {
			sortedCopy := append([]string(nil), bybitCryptoCache.sorted...)
			bybitCryptoCache.mu.Unlock()
			return sortedCopy, allowCopy, nil
		}
		cachedAllow = allowCopy
	}
	bybitCryptoCache.mu.Unlock()

	cli := newBybitPooledHTTPClient(bybitExchangeInfoTimeout)
	restBase := strings.TrimRight(currentBybitRESTEndpoint(), "/")

	allow := cachedAllow
	if len(allow) == 0 {
		meta, err := fetchBybitPerpMetaFrom(ctx, cli, restBase)
		if err != nil {
			return nil, nil, err
		}
		allow = make(map[string]bool, len(meta))
		for sym := range meta {
			allow[sym] = true
		}
		now := time.Now()
		bybitUniverseInfoCache.mu.Lock()
		bybitUniverseInfoCache.meta = meta
		bybitUniverseInfoCache.fetchedAt = now
		bybitUniverseInfoCache.mu.Unlock()
	}

	vols := make(map[string]float64, len(allow))
	var tickerResp struct {
		RetCode int `json:"retCode"`
		Result  struct {
			List []struct {
				Symbol      string `json:"symbol"`
				Turnover24h string `json:"turnover24h"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := httpGetJSON(ctx, cli, restBase+"/v5/market/tickers?category=linear", &tickerResp); err == nil && tickerResp.RetCode == 0 {
		for _, r := range tickerResp.Result.List {
			if canon := toCanonicalBybit(r.Symbol); canon != "" && allow[canon] {
				vols[canon] = parseFloat(r.Turnover24h)
			}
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

	bybitCryptoCache.mu.Lock()
	bybitCryptoCache.allow = allow
	bybitCryptoCache.sorted = sorted
	bybitCryptoCache.fetchedAt = time.Now()
	bybitCryptoCache.mu.Unlock()

	allowCopy := make(map[string]bool, len(allow))
	for k, v := range allow {
		allowCopy[k] = v
	}
	return append([]string(nil), sorted...), allowCopy, nil
}

// FilterBybitTop100Universe filters Bybit USDT linear tickers using MarketCap rank,
// listing age, optional spot pair presence, 24h quote turnover, Open Interest floor,
// OI/MarketCap cap, and Vol/OI churn cap. Returns (nil, false) when live metadata
// is unavailable or fewer than 5 symbols pass so callers can safely fall back.
func FilterBybitTop100Universe(
	ctx context.Context,
	tickers map[string]*types.Ticker,
	mcapEntries map[string]data.MarketCapEntry,
	incumbents []string,
	topN int,
	cfg UniverseFilterConfig,
) ([]string, bool) {
	cli := newBybitPooledHTTPClient(bybitExchangeInfoTimeout)
	return filterTop100Universe(ctx, tickers, mcapEntries, incumbents, topN, cfg, top100UniverseHooks{
		loadListingMs: func(ctx context.Context, tickers map[string]*types.Ticker) (map[string]int64, bool) {
			perpMeta, ok := loadBybitPerpMeta(ctx, cli)
			if !ok {
				return nil, false
			}
			populateBybitCryptoSortedFromTickers(perpMeta, tickers)
			out := make(map[string]int64, len(perpMeta))
			for sym, m := range perpMeta {
				out[sym] = m.launchTimeMs
			}
			return out, true
		},
		loadSpotBases: func(ctx context.Context) (map[string]bool, bool) {
			return loadBybitSpotBases(ctx, cli)
		},
		populateOI: func(_ context.Context, tickers map[string]*types.Ticker, candidates []universeCandidate) {
			for i := range candidates {
				candidates[i].oiUSD = bybitTickerOIUSD(tickers[candidates[i].symbol], candidates[i].lastPrice)
			}
		},
	})
}

func bybitTickerOIUSD(t *types.Ticker, lastPrice float64) float64 {
	if t == nil {
		return 0
	}
	if len(t.Info) > 0 {
		if v := utils.FirstFloat(t.Info, []string{"openInterestValue"}); v != nil && *v > 0 {
			return *v
		}
	}
	if t.OpenInterest != nil && *t.OpenInterest > 0 && lastPrice > 0 {
		return *t.OpenInterest * lastPrice
	}
	return 0
}

func loadBybitPerpMeta(ctx context.Context, cli *http.Client) (map[string]bybitPerpMeta, bool) {
	bybitUniverseInfoCache.mu.Lock()
	if len(bybitUniverseInfoCache.meta) > 0 && time.Since(bybitUniverseInfoCache.fetchedAt) < cryptoCacheTTL {
		cached := bybitUniverseInfoCache.meta
		bybitUniverseInfoCache.mu.Unlock()
		return cached, true
	}
	bybitUniverseInfoCache.mu.Unlock()

	reqCtx, cancel := context.WithTimeout(ctx, bybitExchangeInfoTimeout)
	defer cancel()

	restBase := strings.TrimRight(currentBybitRESTEndpoint(), "/")
	meta, err := fetchBybitPerpMetaFrom(reqCtx, cli, restBase)
	if err != nil {
		return nil, false
	}

	allow := make(map[string]bool, len(meta))
	for sym := range meta {
		allow[sym] = true
	}

	now := time.Now()
	bybitUniverseInfoCache.mu.Lock()
	bybitUniverseInfoCache.meta = meta
	bybitUniverseInfoCache.fetchedAt = now
	bybitUniverseInfoCache.mu.Unlock()

	bybitCryptoCache.mu.Lock()
	if len(bybitCryptoCache.allow) == 0 || time.Since(bybitCryptoCache.fetchedAt) >= cryptoCacheTTL {
		sorted := make([]string, 0, len(allow))
		for sym := range allow {
			sorted = append(sorted, sym)
		}
		sort.Strings(sorted)
		bybitCryptoCache.allow = allow
		if len(bybitCryptoCache.sorted) == 0 {
			bybitCryptoCache.sorted = sorted
		}
		bybitCryptoCache.fetchedAt = now
	}
	bybitCryptoCache.mu.Unlock()

	return meta, true
}

func fetchBybitPerpMetaFrom(ctx context.Context, cli *http.Client, restBase string) (map[string]bybitPerpMeta, error) {
	return fetchBybitPerpMetaFiltered(ctx, cli, restBase, true)
}

func fetchBybitPerpMetaFiltered(ctx context.Context, cli *http.Client, restBase string, cryptoOnly bool) (map[string]bybitPerpMeta, error) {
	base := strings.TrimRight(restBase, "/")
	meta := make(map[string]bybitPerpMeta)
	seenCursors := make(map[string]bool)
	cursor := ""

	for page := 0; page < bybitMaxInstrumentPages; page++ {
		q := url.Values{
			"category": {"linear"},
			"limit":    {"1000"},
		}
		if cursor != "" {
			if unescaped, err := url.PathUnescape(cursor); err == nil {
				q.Set("cursor", unescaped)
			} else {
				q.Set("cursor", cursor)
			}
		}
		target := base + "/v5/market/instruments-info?" + q.Encode()

		var payload struct {
			RetCode int    `json:"retCode"`
			RetMsg  string `json:"retMsg"`
			Result  struct {
				NextPageCursor string `json:"nextPageCursor"`
				List           []struct {
					Symbol           string `json:"symbol"`
					ContractType     string `json:"contractType"`
					Status           string `json:"status"`
					QuoteCoin        string `json:"quoteCoin"`
					SettleCoin       string `json:"settleCoin"`
					LaunchTime       string `json:"launchTime"`
					SymbolType       string `json:"symbolType"`
					IsPreListing     bool   `json:"isPreListing"`
					FullName         string `json:"fullName"`
					UnderlyingTicker string `json:"underlyingTicker"`
					MarketRegion     string `json:"marketRegion"`
				} `json:"list"`
			} `json:"result"`
		}
		if err := httpGetJSON(ctx, cli, target, &payload); err != nil {
			return nil, err
		}
		if payload.RetCode != 0 {
			return nil, fmt.Errorf("bybit instruments-info: retCode=%d msg=%s", payload.RetCode, payload.RetMsg)
		}

		for _, inst := range payload.Result.List {
			if inst.Status != "Trading" || inst.ContractType != "LinearPerpetual" ||
				inst.QuoteCoin != "USDT" || inst.SettleCoin != "USDT" || inst.IsPreListing {
				continue
			}
			if cryptoOnly && !isBybitCryptoSymbolType(inst.SymbolType) {
				continue
			}
			canon := toCanonicalBybit(inst.Symbol)
			if canon == "" {
				continue
			}
			launchMs, _ := strconv.ParseInt(strings.TrimSpace(inst.LaunchTime), 10, 64)
			meta[canon] = bybitPerpMeta{
				launchTimeMs:     launchMs,
				symbolType:       normalizeBybitSymbolType(inst.SymbolType),
				fullName:         strings.TrimSpace(inst.FullName),
				underlyingTicker: strings.ToUpper(strings.TrimSpace(inst.UnderlyingTicker)),
				marketRegion:     strings.ToUpper(strings.TrimSpace(inst.MarketRegion)),
			}
		}

		next := strings.TrimSpace(payload.Result.NextPageCursor)
		if next == "" || seenCursors[next] {
			break
		}
		seenCursors[next] = true
		cursor = next
	}

	if len(meta) == 0 {
		return nil, fmt.Errorf("bybit instruments-info: zero linear perpetuals")
	}
	return meta, nil
}

func isBybitCryptoSymbolType(symbolType string) bool {
	switch strings.ToLower(strings.TrimSpace(symbolType)) {
	case "forex", "stock", "stocks", "commodity", "commodities", "etf", "xstocks", "mstocks", "index", "tradfi", "equity":
		return false
	default:
		return true
	}
}

func normalizeBybitSymbolType(symbolType string) string {
	switch strings.ToLower(strings.TrimSpace(symbolType)) {
	case "", "normal", "innovation":
		return "crypto"
	case "stock", "stocks", "xstocks", "mstocks", "equity":
		return "stock"
	case "etf":
		return "etf"
	case "commodity", "commodities":
		return "commodity"
	case "forex":
		return "forex"
	case "index":
		return "index"
	case "tradfi":
		return "tradfi"
	default:
		return strings.ToLower(strings.TrimSpace(symbolType))
	}
}

func populateBybitCryptoSortedFromTickers(perpMeta map[string]bybitPerpMeta, tickers map[string]*types.Ticker) {
	if len(perpMeta) == 0 || len(tickers) == 0 {
		return
	}
	sorted := make([]string, 0, len(perpMeta))
	for sym := range perpMeta {
		sorted = append(sorted, sym)
	}
	sort.Slice(sorted, func(i, j int) bool {
		vi := tickerQuoteVolume(tickers[sorted[i]])
		vj := tickerQuoteVolume(tickers[sorted[j]])
		if vi != vj {
			return vi > vj
		}
		return sorted[i] < sorted[j]
	})
	bybitCryptoCache.mu.Lock()
	bybitCryptoCache.sorted = sorted
	if len(bybitCryptoCache.allow) == 0 {
		allow := make(map[string]bool, len(perpMeta))
		for sym := range perpMeta {
			allow[sym] = true
		}
		bybitCryptoCache.allow = allow
	}
	if bybitCryptoCache.fetchedAt.IsZero() {
		bybitCryptoCache.fetchedAt = time.Now()
	}
	bybitCryptoCache.mu.Unlock()
}

func loadBybitSpotBases(ctx context.Context, cli *http.Client) (map[string]bool, bool) {
	bybitSpotCache.mu.Lock()
	if len(bybitSpotCache.bases) > 0 && time.Since(bybitSpotCache.fetchedAt) < cryptoCacheTTL {
		cached := bybitSpotCache.bases
		bybitSpotCache.mu.Unlock()
		return cached, true
	}
	bybitSpotCache.mu.Unlock()

	reqCtx, cancel := context.WithTimeout(ctx, bybitSpotInfoTimeout)
	defer cancel()

	// Bybit V5 spot instruments-info does not accept limit or cursor pagination.
	target := strings.TrimRight(currentBybitRESTEndpoint(), "/") + "/v5/market/instruments-info?category=spot"
	var payload struct {
		RetCode int `json:"retCode"`
		Result  struct {
			List []struct {
				Symbol    string `json:"symbol"`
				Status    string `json:"status"`
				BaseCoin  string `json:"baseCoin"`
				QuoteCoin string `json:"quoteCoin"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := httpGetJSON(reqCtx, cli, target, &payload); err != nil || payload.RetCode != 0 {
		return nil, false
	}

	bases := make(map[string]bool, len(payload.Result.List))
	for _, s := range payload.Result.List {
		if s.Status != "Trading" || s.QuoteCoin != "USDT" {
			continue
		}
		base := data.CanonicalMarketCapBase(s.BaseCoin)
		if base == "" {
			base = data.CanonicalMarketCapBase(s.Symbol)
		}
		if base != "" {
			bases[base] = true
		}
	}
	if len(bases) == 0 {
		return nil, false
	}

	bybitSpotCache.mu.Lock()
	bybitSpotCache.bases = bases
	bybitSpotCache.fetchedAt = time.Now()
	bybitSpotCache.mu.Unlock()

	return bases, true
}
