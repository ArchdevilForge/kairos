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
)

const okxExchangeInfoTimeout = 15 * time.Second

var okxTradableCache = struct {
	mu        sync.Mutex
	gen       uint64
	fetchedAt time.Time
	allow     map[string]bool
	catalog   []TradableInstrument
	inFlight  *tradableFetchCall
}{}

func resetOKXTradableCache() {
	okxTradableCache.mu.Lock()
	okxTradableCache.gen++
	okxTradableCache.fetchedAt = time.Time{}
	okxTradableCache.allow = nil
	okxTradableCache.catalog = nil
	okxTradableCache.inFlight = nil
	okxTradableCache.mu.Unlock()
}

// FetchOKXCryptoPerpSymbols returns active OKX crypto USDT perpetual swap symbols
// sorted by 24h USDT quote turnover descending (USDT-M futures only, zero spot).
func FetchOKXCryptoPerpSymbols(ctx context.Context) ([]string, map[string]bool, error) {
	catalog, allow, err := FetchOKXTradablePerpCatalog(ctx)
	if err != nil {
		return nil, nil, err
	}
	syms := make([]string, 0, len(catalog))
	for _, item := range catalog {
		syms = append(syms, item.Symbol)
	}
	return syms, allow, nil
}

func tryGetOKXTradableCatalog() ([]TradableInstrument, map[string]bool, bool) {
	okxTradableCache.mu.Lock()
	if len(okxTradableCache.allow) == 0 {
		okxTradableCache.mu.Unlock()
		return nil, nil, false
	}
	catalogCopy, allowCopy := cloneTradableCatalogResult(okxTradableCache.catalog, okxTradableCache.allow)
	if time.Since(okxTradableCache.fetchedAt) >= cryptoCacheTTL {
		_ = startOKXCatalogFetchLocked()
	}
	okxTradableCache.mu.Unlock()
	return catalogCopy, allowCopy, true
}

func resolveOKXSymbolNonBlocking(sym string) (string, bool, bool) {
	okxTradableCache.mu.Lock()
	if len(okxTradableCache.allow) == 0 {
		okxTradableCache.mu.Unlock()
		return sym, false, false
	}
	allowed := okxTradableCache.allow[sym]
	resolved := sym
	if !allowed {
		if r, ok := ResolveTradableSymbol(okxTradableCache.catalog, sym); ok && okxTradableCache.allow[r] {
			resolved = r
			allowed = true
		}
	}
	if time.Since(okxTradableCache.fetchedAt) >= cryptoCacheTTL {
		_ = startOKXCatalogFetchLocked()
	}
	okxTradableCache.mu.Unlock()
	return resolved, true, allowed
}

func resolveOKXSymbolCached(ctx context.Context, sym string) (string, bool, bool) {
	if resolved, allowKnown, allowed := resolveOKXSymbolNonBlocking(sym); allowKnown {
		return resolved, true, allowed
	}

	catalog, allow, err := FetchOKXTradablePerpCatalog(ctx)
	if err != nil || len(allow) == 0 {
		return sym, false, false
	}
	if allow[sym] {
		return sym, true, true
	}
	if resolved, ok := ResolveTradableSymbol(catalog, sym); ok && allow[resolved] {
		return resolved, true, true
	}
	return sym, true, false
}

func startOKXCatalogFetchLocked() *tradableFetchCall {
	call := okxTradableCache.inFlight
	if call != nil {
		return call
	}
	gen := okxTradableCache.gen
	call = &tradableFetchCall{done: make(chan struct{})}
	okxTradableCache.inFlight = call
	cli := newHTTPClient()
	go func() {
		fetchCtx, cancel := context.WithTimeout(context.Background(), okxExchangeInfoTimeout)
		defer cancel()

		catalog, allow, err := fetchOKXTradableCatalogUpstream(fetchCtx, cli)

		okxTradableCache.mu.Lock()
		if err == nil && okxTradableCache.gen == gen {
			okxTradableCache.allow = allow
			okxTradableCache.catalog = catalog
			okxTradableCache.fetchedAt = time.Now()
		}
		if okxTradableCache.inFlight == call {
			okxTradableCache.inFlight = nil
		}
		call.catalog = catalog
		call.allow = allow
		call.err = err
		close(call.done)
		okxTradableCache.mu.Unlock()
	}()
	return call
}

// FetchOKXTradablePerpCatalog returns all active OKX crypto USDT-M perpetual swaps
// sorted by 24h quote turnover descending with an O(1) allowlist map (cached 1h).
func FetchOKXTradablePerpCatalog(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	okxTradableCache.mu.Lock()
	if len(okxTradableCache.allow) > 0 {
		catalogCopy, allowCopy := cloneTradableCatalogResult(okxTradableCache.catalog, okxTradableCache.allow)
		if time.Since(okxTradableCache.fetchedAt) >= cryptoCacheTTL {
			_ = startOKXCatalogFetchLocked()
		}
		okxTradableCache.mu.Unlock()
		return catalogCopy, allowCopy, nil
	}
	call := startOKXCatalogFetchLocked()
	okxTradableCache.mu.Unlock()

	select {
	case <-call.done:
		if call.err != nil {
			return nil, nil, call.err
		}
		catalogCopy, allowCopy := cloneTradableCatalogResult(call.catalog, call.allow)
		return catalogCopy, allowCopy, nil
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	}
}

func fetchOKXTradableCatalogUpstream(
	ctx context.Context,
	cli *http.Client,
) ([]TradableInstrument, map[string]bool, error) {
	var (
		cryptoIDs map[string]struct{}
		idsErr    error
		vols      map[string]float64
		wg        sync.WaitGroup
	)

	wg.Add(2)
	go func() {
		defer wg.Done()
		cryptoIDs, idsErr = fetchOKXCryptoUSDTSwapIDs(ctx, cli)
	}()
	go func() {
		defer wg.Done()
		tCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		vols = fetchOKXSwapTurnovers(tCtx, cli)
	}()
	wg.Wait()

	if idsErr != nil {
		return nil, nil, idsErr
	}
	if len(cryptoIDs) == 0 {
		return nil, nil, fmt.Errorf("okx instruments: empty crypto usdt-swap list")
	}

	type row struct {
		inst TradableInstrument
		vol  float64
	}
	rows := make([]row, 0, len(cryptoIDs))
	allow := make(map[string]bool, len(cryptoIDs))
	for instID := range cryptoIDs {
		sym := denormalizeSymbol(instID)
		if sym == "" || allow[sym] {
			continue
		}
		allow[sym] = true
		rows = append(rows, row{
			inst: TradableInstrument{
				Symbol:     sym,
				SymbolType: "crypto",
			},
			vol: vols[sym],
		})
	}

	sort.Slice(rows, func(i, j int) bool {
		if rows[i].vol != rows[j].vol {
			return rows[i].vol > rows[j].vol
		}
		return rows[i].inst.Symbol < rows[j].inst.Symbol
	})

	catalog := make([]TradableInstrument, len(rows))
	for i, r := range rows {
		catalog[i] = r.inst
	}
	return catalog, allow, nil
}

func fetchOKXSwapTurnovers(ctx context.Context, cli *http.Client) map[string]float64 {
	body, err := doHTTPGet(ctx, cli, okxRESTEndpoint+"/api/v5/market/tickers?instType=SWAP")
	if err != nil {
		return nil
	}
	var resp struct {
		Code string `json:"code"`
		Data []struct {
			InstID   string `json:"instId"`
			Last     string `json:"last"`
			VolCcy24 string `json:"volCcy24h"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &resp) != nil || resp.Code != "0" {
		return nil
	}
	out := make(map[string]float64, len(resp.Data))
	for _, item := range resp.Data {
		if !strings.HasSuffix(item.InstID, "-USDT-SWAP") {
			continue
		}
		sym := denormalizeSymbol(item.InstID)
		if sym == "" {
			continue
		}
		out[sym] = okxUSDTQuoteVolume(parseFloat(item.VolCcy24), parseFloat(item.Last))
	}
	return out
}
