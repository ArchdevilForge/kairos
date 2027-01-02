package exchange

import (
	"context"
	"net/http"
	"net/url"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ArchdevilForge/kairos/internal/data"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	binanceSpotExchangeInfoURL = "https://api.binance.com/api/v3/exchangeInfo?permissions=SPOT"
	binanceExchangeInfoTimeout = 15 * time.Second
	binanceSpotInfoTimeout     = 5 * time.Second
	binanceOIBatchTimeout      = 10 * time.Second
	binanceOICacheTTL          = 30 * time.Minute
	binanceOIMaxWorkers        = 12
)

type binancePerpMeta struct {
	onboardDateMs int64
}

var binanceUniverseInfoCache = struct {
	mu        sync.Mutex
	fetchedAt time.Time
	meta      map[string]binancePerpMeta
}{}

var binanceSpotCache = struct {
	mu        sync.Mutex
	fetchedAt time.Time
	bases     map[string]bool
}{}

type cachedOIEntry struct {
	oiQty     float64
	fetchedAt time.Time
}

var binanceOICache = struct {
	mu      sync.Mutex
	entries map[string]cachedOIEntry
}{
	entries: make(map[string]cachedOIEntry),
}

// FilterBinanceTop100Universe filters Binance USDT-M tickers using MarketCap rank,
// listing age, optional spot pair presence, 24h quote volume, Open Interest floor,
// OI/MarketCap cap, and Vol/OI churn cap. Returns (nil, false) when live metadata
// is unavailable or fewer than 5 symbols pass so callers can safely fall back.
func FilterBinanceTop100Universe(
	ctx context.Context,
	tickers map[string]*types.Ticker,
	mcapEntries map[string]data.MarketCapEntry,
	incumbents []string,
	topN int,
	cfg UniverseFilterConfig,
) ([]string, bool) {
	cli := newPooledHTTPClient(binanceExchangeInfoTimeout)
	return filterTop100Universe(ctx, tickers, mcapEntries, incumbents, topN, cfg, top100UniverseHooks{
		loadListingMs: func(ctx context.Context, tickers map[string]*types.Ticker) (map[string]int64, bool) {
			perpMeta, ok := loadBinancePerpMeta(ctx, cli)
			if !ok {
				return nil, false
			}
			populateBinanceCryptoSortedFromTickers(perpMeta, tickers)
			out := make(map[string]int64, len(perpMeta))
			for sym, m := range perpMeta {
				out[sym] = m.onboardDateMs
			}
			return out, true
		},
		loadSpotBases: func(ctx context.Context) (map[string]bool, bool) {
			return loadBinanceSpotBases(ctx, cli)
		},
		populateOI: func(ctx context.Context, _ map[string]*types.Ticker, candidates []universeCandidate) {
			fetchBinanceOpenInterestBatch(ctx, cli, candidates)
		},
	})
}

func loadBinancePerpMeta(ctx context.Context, cli *http.Client) (map[string]binancePerpMeta, bool) {
	binanceUniverseInfoCache.mu.Lock()
	if len(binanceUniverseInfoCache.meta) > 0 && time.Since(binanceUniverseInfoCache.fetchedAt) < cryptoCacheTTL {
		cached := binanceUniverseInfoCache.meta
		binanceUniverseInfoCache.mu.Unlock()
		return cached, true
	}
	binanceUniverseInfoCache.mu.Unlock()

	reqCtx, cancel := context.WithTimeout(ctx, binanceExchangeInfoTimeout)
	defer cancel()

	var payload struct {
		Symbols []struct {
			Symbol         string `json:"symbol"`
			Status         string `json:"status"`
			ContractType   string `json:"contractType"`
			QuoteAsset     string `json:"quoteAsset"`
			UnderlyingType string `json:"underlyingType"`
			OnboardDate    int64  `json:"onboardDate"`
		} `json:"symbols"`
	}
	if err := httpGetJSON(reqCtx, cli, binanceRESTEndpoint+"/fapi/v1/exchangeInfo", &payload); err != nil {
		return nil, false
	}

	meta := make(map[string]binancePerpMeta, len(payload.Symbols))
	allow := make(map[string]bool, len(payload.Symbols))
	for _, s := range payload.Symbols {
		if s.Status != "TRADING" || s.ContractType != "PERPETUAL" || s.QuoteAsset != "USDT" {
			continue
		}
		if s.UnderlyingType != "" && s.UnderlyingType != "COIN" {
			continue
		}
		canon := toCanonicalBinance(s.Symbol)
		if canon == "" {
			continue
		}
		meta[canon] = binancePerpMeta{onboardDateMs: s.OnboardDate}
		allow[canon] = true
	}
	if len(meta) == 0 {
		return nil, false
	}

	now := time.Now()
	binanceUniverseInfoCache.mu.Lock()
	binanceUniverseInfoCache.meta = meta
	binanceUniverseInfoCache.fetchedAt = now
	binanceUniverseInfoCache.mu.Unlock()

	binanceCryptoCache.mu.Lock()
	if len(binanceCryptoCache.allow) == 0 || time.Since(binanceCryptoCache.fetchedAt) >= cryptoCacheTTL {
		sorted := make([]string, 0, len(allow))
		for sym := range allow {
			sorted = append(sorted, sym)
		}
		sort.Strings(sorted)
		binanceCryptoCache.allow = allow
		if len(binanceCryptoCache.sorted) == 0 {
			binanceCryptoCache.sorted = sorted
		}
		binanceCryptoCache.fetchedAt = now
	}
	binanceCryptoCache.mu.Unlock()

	return meta, true
}

func populateBinanceCryptoSortedFromTickers(perpMeta map[string]binancePerpMeta, tickers map[string]*types.Ticker) {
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
	binanceCryptoCache.mu.Lock()
	binanceCryptoCache.sorted = sorted
	if len(binanceCryptoCache.allow) == 0 {
		allow := make(map[string]bool, len(perpMeta))
		for sym := range perpMeta {
			allow[sym] = true
		}
		binanceCryptoCache.allow = allow
	}
	if binanceCryptoCache.fetchedAt.IsZero() {
		binanceCryptoCache.fetchedAt = time.Now()
	}
	binanceCryptoCache.mu.Unlock()
}

func loadBinanceSpotBases(ctx context.Context, cli *http.Client) (map[string]bool, bool) {
	binanceSpotCache.mu.Lock()
	if len(binanceSpotCache.bases) > 0 && time.Since(binanceSpotCache.fetchedAt) < cryptoCacheTTL {
		cached := binanceSpotCache.bases
		binanceSpotCache.mu.Unlock()
		return cached, true
	}
	binanceSpotCache.mu.Unlock()

	reqCtx, cancel := context.WithTimeout(ctx, binanceSpotInfoTimeout)
	defer cancel()

	var payload struct {
		Symbols []struct {
			Symbol     string `json:"symbol"`
			Status     string `json:"status"`
			BaseAsset  string `json:"baseAsset"`
			QuoteAsset string `json:"quoteAsset"`
		} `json:"symbols"`
	}
	if err := httpGetJSON(reqCtx, cli, binanceSpotExchangeInfoURL, &payload); err != nil {
		return nil, false
	}

	bases := make(map[string]bool, len(payload.Symbols))
	for _, s := range payload.Symbols {
		if s.Status != "TRADING" || s.QuoteAsset != "USDT" {
			continue
		}
		base := data.CanonicalMarketCapBase(s.BaseAsset)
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

	binanceSpotCache.mu.Lock()
	binanceSpotCache.bases = bases
	binanceSpotCache.fetchedAt = time.Now()
	binanceSpotCache.mu.Unlock()

	return bases, true
}

func fetchBinanceOpenInterestBatch(ctx context.Context, cli *http.Client, candidates []universeCandidate) {
	if len(candidates) == 0 {
		return
	}

	oiCtx, cancel := context.WithTimeout(ctx, binanceOIBatchTimeout)
	defer cancel()

	workers := binanceOIMaxWorkers
	if len(candidates) < workers {
		workers = len(candidates)
	}

	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				idx := int(next.Add(1) - 1)
				if idx >= len(candidates) || oiCtx.Err() != nil {
					return
				}
				c := &candidates[idx]
				if c.lastPrice <= 0 {
					continue
				}
				binanceOICache.mu.Lock()
				cachedEntry, hasCached := binanceOICache.entries[c.symbol]
				binanceOICache.mu.Unlock()
				if hasCached && cachedEntry.oiQty > 0 && time.Since(cachedEntry.fetchedAt) < binanceOICacheTTL {
					c.oiUSD = cachedEntry.oiQty * c.lastPrice
					continue
				}
				rawSym := url.QueryEscape(binanceSymbol(c.symbol))
				target := binanceRESTEndpoint + "/fapi/v1/openInterest?symbol=" + rawSym
				var resp struct {
					OpenInterest string `json:"openInterest"`
				}
				if err := httpGetJSON(oiCtx, cli, target, &resp); err == nil {
					if qty := parseFloat(resp.OpenInterest); qty > 0 {
						binanceOICache.mu.Lock()
						binanceOICache.entries[c.symbol] = cachedOIEntry{
							oiQty:     qty,
							fetchedAt: time.Now(),
						}
						binanceOICache.mu.Unlock()
						c.oiUSD = qty * c.lastPrice
						continue
					}
				}
				if c.preOI != nil && *c.preOI > 0 {
					c.oiUSD = *c.preOI * c.lastPrice
				}
			}
		}()
	}
	wg.Wait()
}
