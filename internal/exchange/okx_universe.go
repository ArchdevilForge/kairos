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

var okxTradableCache = tradableCatalogCache{
	fetchTimeout: okxExchangeInfoTimeout,
	prepareFetch: func() func(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
		cli := newHTTPClient()
		return func(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
			return fetchOKXTradableCatalogUpstream(ctx, cli)
		}
	},
}

func resetOKXTradableCache() {
	okxTradableCache.reset()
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
	return okxTradableCache.tryGet()
}

func resolveOKXSymbolNonBlocking(sym string) (string, bool, bool) {
	return okxTradableCache.resolveNonBlocking(sym)
}

func resolveOKXSymbolCached(ctx context.Context, sym string) (string, bool, bool) {
	return okxTradableCache.resolveCached(ctx, sym)
}

// FetchOKXTradablePerpCatalog returns all active OKX crypto USDT-M perpetual swaps
// sorted by 24h quote turnover descending with an O(1) allowlist map (cached 1h).
func FetchOKXTradablePerpCatalog(ctx context.Context) ([]TradableInstrument, map[string]bool, error) {
	return okxTradableCache.fetchCatalog(ctx)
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
