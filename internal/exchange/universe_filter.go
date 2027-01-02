package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"time"

	"github.com/ArchdevilForge/kairos/internal/data"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/ArchdevilForge/kairos/internal/utils"
)

const minFilteredUniverseSize = 5

// UniverseFilterConfig controls Top-100 MarketCap and anti-manipulation filtering
// for exchange USDT-M perpetual discovery.
type UniverseFilterConfig struct {
	MaxMarketCapRank int     // default 100
	MinListingDays   int     // default 30
	MinOIUSD         float64 // default 15_000_000
	MaxOIToMCapRatio float64 // default 0.50
	MinQuoteVol24h   float64 // default 15_000_000
	MaxVolToOIRatio  float64 // default 20.0 (35.0 for rank <= 20)
	RequireSpotPair  bool    // default true (gracefully skipped if spot API unreachable)
}

type universeCandidate struct {
	symbol      string
	quoteVol    float64
	lastPrice   float64
	oiUSD       float64
	cap         data.MarketCapEntry
	isIncumbent bool
	preOI       *float64
}

type top100UniverseHooks struct {
	loadListingMs func(ctx context.Context, tickers map[string]*types.Ticker) (map[string]int64, bool)
	loadSpotBases func(ctx context.Context) (map[string]bool, bool)
	populateOI    func(ctx context.Context, tickers map[string]*types.Ticker, candidates []universeCandidate)
}

func normalizeUniverseFilterConfig(cfg UniverseFilterConfig) UniverseFilterConfig {
	if cfg.MaxMarketCapRank <= 0 {
		cfg.MaxMarketCapRank = 100
	}
	if cfg.MinListingDays <= 0 {
		cfg.MinListingDays = 30
	}
	if cfg.MinOIUSD <= 0 {
		cfg.MinOIUSD = 15_000_000
	}
	if cfg.MaxOIToMCapRatio <= 0 {
		cfg.MaxOIToMCapRatio = 0.50
	}
	if cfg.MinQuoteVol24h <= 0 {
		cfg.MinQuoteVol24h = 15_000_000
	}
	if cfg.MaxVolToOIRatio <= 0 {
		cfg.MaxVolToOIRatio = 20.0
	}
	return cfg
}

// filterTop100Universe applies the shared Top-100 MarketCap, listing age, optional
// spot pair, 0.75x incumbent hysteresis, OI/MarketCap cap, Vol/OI churn cap,
// score sorting, and BTC/ETH pinning pipeline using exchange-specific hooks.
func filterTop100Universe(
	ctx context.Context,
	tickers map[string]*types.Ticker,
	mcapEntries map[string]data.MarketCapEntry,
	incumbents []string,
	topN int,
	cfg UniverseFilterConfig,
	hooks top100UniverseHooks,
) ([]string, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	cfg = normalizeUniverseFilterConfig(cfg)
	if topN <= 0 || len(tickers) == 0 || len(mcapEntries) == 0 || hooks.loadListingMs == nil {
		return nil, false
	}

	listingMs, ok := hooks.loadListingMs(ctx, tickers)
	if !ok {
		return nil, false
	}

	var spotBases map[string]bool
	var spotLoaded bool
	if cfg.RequireSpotPair && hooks.loadSpotBases != nil {
		spotBases, spotLoaded = hooks.loadSpotBases(ctx)
	}

	incumbentSet := make(map[string]bool, len(incumbents))
	for _, sym := range incumbents {
		incumbentSet[sym] = true
	}

	nowMs := time.Now().UnixMilli()
	minAgeMs := int64(cfg.MinListingDays) * 24 * int64(time.Hour/time.Millisecond)

	var hasBTC, hasETH bool
	candidates := make([]universeCandidate, 0, len(tickers))

	for sym, t := range tickers {
		if t == nil {
			continue
		}
		listedAtMs, listed := listingMs[sym]
		if !listed {
			continue
		}
		if sym == "BTC/USDT:USDT" {
			hasBTC = true
			continue
		}
		if sym == "ETH/USDT:USDT" {
			hasETH = true
			continue
		}

		base := data.CanonicalMarketCapBase(sym)
		capEntry, hasCap := mcapEntries[base]
		if !hasCap || capEntry.Rank <= 0 || capEntry.Rank > cfg.MaxMarketCapRank || capEntry.CapUSD <= 0 {
			continue
		}
		if listedAtMs <= 0 || nowMs-listedAtMs < minAgeMs {
			continue
		}
		if cfg.RequireSpotPair && spotLoaded && !spotBases[base] {
			continue
		}

		quoteVol := tickerQuoteVolume(t)
		effMinVol := cfg.MinQuoteVol24h
		if incumbentSet[sym] {
			effMinVol *= 0.75
		}
		if quoteVol < effMinVol {
			continue
		}

		candidates = append(candidates, universeCandidate{
			symbol:      sym,
			quoteVol:    quoteVol,
			lastPrice:   tickerLastPrice(t),
			cap:         capEntry,
			isIncumbent: incumbentSet[sym],
			preOI:       t.OpenInterest,
		})
	}

	if hooks.populateOI != nil {
		hooks.populateOI(ctx, tickers, candidates)
	}

	passing := make([]universeCandidate, 0, len(candidates))
	for _, c := range candidates {
		if c.oiUSD > 0 {
			effMinOI := cfg.MinOIUSD
			if c.isIncumbent {
				effMinOI *= 0.75
			}
			if c.oiUSD < effMinOI {
				continue
			}
			if c.cap.CapUSD <= 0 || c.oiUSD/c.cap.CapUSD > cfg.MaxOIToMCapRatio {
				continue
			}
			maxVolOI := cfg.MaxVolToOIRatio
			if c.cap.Rank <= 20 && maxVolOI < 35.0 {
				maxVolOI = 35.0
			}
			if c.quoteVol/c.oiUSD > maxVolOI {
				continue
			}
		}
		passing = append(passing, c)
	}

	sort.Slice(passing, func(i, j int) bool {
		si := universeCandidateScore(passing[i].oiUSD, passing[i].quoteVol)
		sj := universeCandidateScore(passing[j].oiUSD, passing[j].quoteVol)
		if si != sj {
			return si > sj
		}
		if passing[i].quoteVol != passing[j].quoteVol {
			return passing[i].quoteVol > passing[j].quoteVol
		}
		return passing[i].symbol < passing[j].symbol
	})

	out := make([]string, 0, topN)
	if hasBTC && len(out) < topN {
		out = append(out, "BTC/USDT:USDT")
	}
	if hasETH && len(out) < topN {
		out = append(out, "ETH/USDT:USDT")
	}
	for _, c := range passing {
		if len(out) >= topN {
			break
		}
		out = append(out, c.symbol)
	}
	if len(out) < minFilteredUniverseSize {
		return nil, false
	}
	return out, true
}

func universeCandidateScore(oiUSD, quoteVol float64) float64 {
	if oiUSD > 0 {
		return 0.5*math.Log1p(oiUSD) + 0.5*math.Log1p(quoteVol)
	}
	return math.Log1p(quoteVol)
}

func tickerQuoteVolume(t *types.Ticker) float64 {
	if t == nil {
		return 0
	}
	if t.QuoteVolume != nil && *t.QuoteVolume > 0 {
		return *t.QuoteVolume
	}
	if len(t.Info) > 0 {
		return utils.ExtractQuoteVolume(t.Info)
	}
	return 0
}

func tickerLastPrice(t *types.Ticker) float64 {
	if t == nil {
		return 0
	}
	if t.LastPrice != nil && *t.LastPrice > 0 {
		return *t.LastPrice
	}
	if len(t.Info) > 0 {
		if p := utils.ExtractLastPrice(t.Info); p != nil && *p > 0 {
			return *p
		}
	}
	return 0
}

func httpGetJSON(ctx context.Context, cli *http.Client, targetURL string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	resp, err := cli.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return fmt.Errorf("http status %d: unexpected redirect", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("http status %d", resp.StatusCode)
	}
	body, err := readBoundedBody(resp.Body, universeHTTPBodyLimitBytes)
	if err != nil {
		return err
	}
	return json.Unmarshal(body, dst)
}
