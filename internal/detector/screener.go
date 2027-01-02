package detector

import (
	"context"
	"fmt"
	"math"
	"sort"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	screenerDefaultTTL         = 10 * time.Minute
	screenerDefaultScanTimeout = 45 * time.Second
	screenerDefaultSymTimeout  = 8 * time.Second
	screenerDefaultConcurrency = 4
	screenerUniverseTopN       = 60
	screenerPrefilterLimit     = 24
	screenerMinQuoteVol24h     = 15_000_000.0
	screenerMinOIUSD           = 5_000_000.0
	screener4hSec              = 14400
	screener1dSec              = 86400
	screenerBBWPeriod          = 20
	screenerATRPeriod          = 14
	screenerHeadroomLookback1d = 30
	screenerHeadroom90dBars    = 90
	screenerActivityLookback1d = 14
	screenerBTC4hBars          = 42
	screenerBTC1dBars          = 120
	screenerOIHistoryLimit     = 25
	screenerOI1hMinAgeSec      = 45 * 60
	screenerOI1hMaxAgeSec      = 90 * 60
	screenerOI4hMinAgeSec      = 3 * 3600
	screenerOI4hMaxAgeSec      = 5 * 3600
	screenerOI24hMinAgeSec     = 21 * 3600
	screenerOI24hMaxAgeSec     = 27 * 3600
)

// ScreenerFetcher is the minimal exchange surface required by ScreenerEngine.
type ScreenerFetcher interface {
	Name() string
	FetchTickers(ctx context.Context) (map[string]*types.Ticker, error)
	FetchOHLCV(ctx context.Context, symbol, timeframe string, limit int, beforeMs int64) ([]types.Candle, error)
}

// ScreenerOIPoint is one hourly open-interest sample sorted ascending by TimestampSec.
type ScreenerOIPoint struct {
	TimestampSec int64
	OI           float64
}

// ScreenerDeps injects optional external data sources into ScreenerEngine.
type ScreenerDeps struct {
	FetchOIHistory       func(ctx context.Context, exName, symbol string, limit int) ([]ScreenerOIPoint, error)
	FetchCryptoAllowlist func(ctx context.Context, exName string) (map[string]bool, error)
	GetWatchlist         func(ctx context.Context) map[string]bool
	GetPulseState        func() types.MarketState
	TTL                  time.Duration
	ScanTimeout          time.Duration
	PerSymbolTimeout     time.Duration
	Concurrency          int
}

// ScreenerItem is one scored seed candidate emitted by ScreenerEngine.
type ScreenerItem struct {
	Symbol            string   `json:"symbol"`
	Price             float64  `json:"price"`
	QuoteVol24h       float64  `json:"quote_vol_24h"`
	OIUSD             float64  `json:"oi_usd"`
	Change24hPct      float64  `json:"change_24h_pct"`
	RSvsBTC24hPct     float64  `json:"rs_vs_btc_24h_pct"`
	RSResilienceScore float64  `json:"rs_resilience_score"`
	BBWPctile4h       float64  `json:"bbw_pctile_4h"`
	ATRSqueezeRatio   float64  `json:"atr_squeeze_ratio"`
	ATR4hPct          float64  `json:"atr_4h_pct"`
	Headroom30dPct    float64  `json:"headroom_30d_pct"`
	Headroom90dPct    float64  `json:"headroom_90d_pct"`
	Sector            string   `json:"sector,omitempty"`
	IsNewListing      bool     `json:"is_new_listing"`
	TurnoverRank      int      `json:"turnover_rank"`
	LeaderScore       float64  `json:"leader_score"`
	LeaderTier        string   `json:"leader_tier"`
	IsSectorLeader    bool     `json:"is_sector_leader"`
	OIChg1hPct        *float64 `json:"oi_chg_1h_pct"`
	OIChg4hPct        *float64 `json:"oi_chg_4h_pct"`
	OIChg24hPct       *float64 `json:"oi_chg_24h_pct"`
	OIToVolRatio      float64  `json:"oi_to_vol_ratio"`
	OISignal          string   `json:"oi_signal"`
	FundingRatePct    *float64 `json:"funding_rate_pct"`
	Crowded           bool     `json:"crowded"`
	Activity14d       float64  `json:"activity_14d"`
	SeedScore         float64  `json:"seed_score"`
	FitScore          float64  `json:"fit_score"`
	RecRank           int      `json:"rec_rank"`
	RecTier           string   `json:"rec_tier"`
	RecBias           string   `json:"rec_bias"`
	EMA20DistPct      float64  `json:"ema20_dist_pct"`
	RecReasons        []string `json:"rec_reasons"`
	Regime            string   `json:"regime"`
	Tags              []string `json:"tags"`
	Watchlisted       bool     `json:"watchlisted"`
}

// ScreenerSnapshot is the cached output of a ScreenerEngine scan round.
type ScreenerSnapshot struct {
	Exchange         string            `json:"exchange"`
	UpdatedAt        int64             `json:"updated_at"`
	Stale            bool              `json:"stale"`
	Refreshing       bool              `json:"refreshing"`
	BTCChange24hPct  float64           `json:"btc_change_24h_pct"`
	MarketPulseState types.MarketState `json:"market_pulse_state"`
	Items            []ScreenerItem    `json:"items"`
	Error            string            `json:"error,omitempty"`
}

type screenerCacheEntry struct {
	exchange        string
	updatedAt       time.Time
	btcChange24hPct float64
	items           []ScreenerItem
	lastErr         string
}

type screenerScanCall struct {
	exchange string
	done     chan struct{}
}

// ScreenerEngine computes deterministic Seeds Screener rankings with SWR caching.
type ScreenerEngine struct {
	deps ScreenerDeps

	mu       sync.Mutex
	cache    *screenerCacheEntry
	inFlight *screenerScanCall
}

// NewScreenerEngine constructs a ScreenerEngine with defaults for zero durations/limits.
func NewScreenerEngine(deps ScreenerDeps) *ScreenerEngine {
	if deps.TTL <= 0 {
		deps.TTL = screenerDefaultTTL
	}
	if deps.ScanTimeout <= 0 {
		deps.ScanTimeout = screenerDefaultScanTimeout
	}
	if deps.PerSymbolTimeout <= 0 {
		deps.PerSymbolTimeout = screenerDefaultSymTimeout
	}
	if deps.Concurrency <= 0 {
		deps.Concurrency = screenerDefaultConcurrency
	}
	return &ScreenerEngine{deps: deps}
}

// Get returns a screener snapshot using SWR semantics.
// When refresh is false, it never blocks on exchange scans and marks stale/refreshing appropriately.
// When refresh is true, it starts or joins a scan and waits up to ctx cancellation / ScanTimeout.
func (e *ScreenerEngine) Get(ctx context.Context, ex ScreenerFetcher, refresh bool) ScreenerSnapshot {
	if e == nil || ex == nil {
		return ScreenerSnapshot{
			MarketPulseState: types.MarketStateQuiet,
			Items:            []ScreenerItem{},
			Stale:            true,
			Error:            "exchange client unavailable",
		}
	}
	exName := ex.Name()
	wlSet := e.loadWatchlist(ctx)
	pulseState := e.pulseState()

	if !refresh {
		e.mu.Lock()
		cached := e.cache
		sameEx := cached != nil && cached.exchange == exName
		fresh := sameEx && time.Since(cached.updatedAt) < e.deps.TTL && cached.lastErr == ""
		if fresh {
			snap := snapshotFromCache(cached, wlSet, pulseState, false, e.inFlight != nil && e.inFlight.exchange == exName)
			e.mu.Unlock()
			return snap
		}
		call := e.ensureScanLocked(ex, exName)
		_ = call
		var snap ScreenerSnapshot
		if sameEx {
			snap = snapshotFromCache(cached, wlSet, pulseState, true, true)
		} else {
			snap = ScreenerSnapshot{
				Exchange:         exName,
				Stale:            true,
				Refreshing:       true,
				MarketPulseState: pulseState,
				Items:            []ScreenerItem{},
			}
		}
		e.mu.Unlock()
		return snap
	}

	e.mu.Lock()
	call := e.ensureScanLocked(ex, exName)
	e.mu.Unlock()

	select {
	case <-call.done:
	case <-ctx.Done():
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.cache != nil && e.cache.exchange == exName {
			snap := snapshotFromCache(e.cache, e.loadWatchlist(ctx), e.pulseState(), true, true)
			if snap.Error == "" {
				snap.Error = ctx.Err().Error()
			}
			return snap
		}
		return ScreenerSnapshot{
			Exchange:         exName,
			Stale:            true,
			Refreshing:       true,
			MarketPulseState: e.pulseState(),
			Items:            []ScreenerItem{},
			Error:            ctx.Err().Error(),
		}
	}

	wlSet = e.loadWatchlist(ctx)
	pulseState = e.pulseState()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.cache != nil && e.cache.exchange == exName {
		return snapshotFromCache(e.cache, wlSet, pulseState, e.cache.lastErr != "", e.inFlight != nil && e.inFlight.exchange == exName)
	}
	return ScreenerSnapshot{
		Exchange:         exName,
		Stale:            true,
		Refreshing:       e.inFlight != nil && e.inFlight.exchange == exName,
		MarketPulseState: pulseState,
		Items:            []ScreenerItem{},
	}
}

func (e *ScreenerEngine) ensureScanLocked(ex ScreenerFetcher, exName string) *screenerScanCall {
	if e.inFlight != nil && e.inFlight.exchange == exName {
		return e.inFlight
	}
	call := &screenerScanCall{
		exchange: exName,
		done:     make(chan struct{}),
	}
	e.inFlight = call
	go func() {
		scanCtx, cancel := context.WithTimeout(context.Background(), e.deps.ScanTimeout)
		defer cancel()
		entry, err := e.runScan(scanCtx, ex, time.Now().UTC())
		e.mu.Lock()
		if err != nil {
			if e.cache != nil && e.cache.exchange == exName {
				updated := *e.cache
				updated.lastErr = err.Error()
				e.cache = &updated
			} else {
				e.cache = &screenerCacheEntry{
					exchange:  exName,
					updatedAt: time.Now().UTC(),
					items:     []ScreenerItem{},
					lastErr:   err.Error(),
				}
			}
		} else {
			e.cache = entry
		}
		if e.inFlight == call {
			e.inFlight = nil
		}
		e.mu.Unlock()
		close(call.done)
	}()
	return call
}

func snapshotFromCache(cached *screenerCacheEntry, wlSet map[string]bool, pulseState types.MarketState, stale, refreshing bool) ScreenerSnapshot {
	items := make([]ScreenerItem, len(cached.items))
	copy(items, cached.items)
	for i := range items {
		items[i].Watchlisted = wlSet[items[i].Symbol]
		if len(items[i].Tags) == 0 {
			items[i].Tags = []string{}
		}
		if len(items[i].RecReasons) == 0 {
			items[i].RecReasons = []string{}
		}
	}
	return ScreenerSnapshot{
		Exchange:         cached.exchange,
		UpdatedAt:        cached.updatedAt.Unix(),
		Stale:            stale,
		Refreshing:       refreshing,
		BTCChange24hPct:  cached.btcChange24hPct,
		MarketPulseState: pulseState,
		Items:            items,
		Error:            cached.lastErr,
	}
}

func (e *ScreenerEngine) loadWatchlist(ctx context.Context) map[string]bool {
	if e.deps.GetWatchlist == nil {
		return map[string]bool{}
	}
	wl := e.deps.GetWatchlist(ctx)
	if wl == nil {
		return map[string]bool{}
	}
	return wl
}

func (e *ScreenerEngine) pulseState() types.MarketState {
	if e.deps.GetPulseState == nil {
		return types.MarketStateQuiet
	}
	st := e.deps.GetPulseState()
	if st == "" {
		return types.MarketStateQuiet
	}
	return st
}

type screenerTickerCandidate struct {
	symbol      string
	price       float64
	quoteVol    float64
	oiUSD       float64
	change24h   float64
	hasChange   bool
	fundingPct  *float64
	oiToVol     float64
	watchlisted bool
}

func (e *ScreenerEngine) runScan(ctx context.Context, ex ScreenerFetcher, now time.Time) (*screenerCacheEntry, error) {
	exName := ex.Name()
	var cryptoAllow map[string]bool
	var tickers map[string]*types.Ticker
	var tickerErr error

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		tCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		tickers, tickerErr = ex.FetchTickers(tCtx)
	}()
	if e.deps.FetchCryptoAllowlist != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			aCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			if allow, err := e.deps.FetchCryptoAllowlist(aCtx, exName); err == nil && len(allow) > 0 {
				cryptoAllow = allow
			}
		}()
	}
	wg.Wait()
	if tickerErr != nil {
		return nil, fmt.Errorf("screener fetch tickers: %w", tickerErr)
	}

	wlSet := e.loadWatchlist(ctx)
	candidates := selectScreenerCandidates(tickers, cryptoAllow, wlSet)
	if len(candidates) == 0 {
		return &screenerCacheEntry{
			exchange:  exName,
			updatedAt: now,
			items:     []ScreenerItem{},
		}, nil
	}

	evalCloseTS := now.Unix()
	btc1d, btc4h, btcErr := e.fetchBTCSeries(ctx, ex, evalCloseTS)
	if btcErr != nil {
		return nil, fmt.Errorf("screener btc benchmark: %w", btcErr)
	}

	btcChange24h := 0.0
	if btcTicker := tickers["BTC/USDT:USDT"]; btcTicker != nil && btcTicker.ChangePct != nil {
		btcChange24h = *btcTicker.ChangePct
	} else if len(btc4h) >= 7 && btc4h[len(btc4h)-7].Close > 0 {
		btcChange24h = (btc4h[len(btc4h)-1].Close - btc4h[len(btc4h)-7].Close) / btc4h[len(btc4h)-7].Close * 100.0
	}

	results := make([]ScreenerItem, len(candidates))
	valid := make([]bool, len(candidates))
	sem := make(chan struct{}, e.deps.Concurrency)
	var evalWG sync.WaitGroup
	for i, cand := range candidates {
		if ctx.Err() != nil {
			break
		}
		select {
		case <-ctx.Done():
			evalWG.Wait()
			return nil, ctx.Err()
		case sem <- struct{}{}:
		}
		evalWG.Add(1)
		i, cand := i, cand
		go func() {
			defer evalWG.Done()
			defer func() { <-sem }()
			item, ok := e.evaluateCandidate(ctx, ex, exName, cand, btc4h, btcChange24h, evalCloseTS)
			if ok {
				results[i] = item
				valid[i] = true
			}
		}()
	}
	evalWG.Wait()

	items := make([]ScreenerItem, 0, len(candidates))
	for i, ok := range valid {
		if ok {
			items = append(items, results[i])
		}
	}
	_ = btc1d // reserved for future macro context if needed

	computeLeaderRankings(items)

	sort.Slice(items, func(i, j int) bool {
		ti := recTierOrder(items[i].RecTier)
		tj := recTierOrder(items[j].RecTier)
		if ti != tj {
			return ti > tj
		}
		if items[i].FitScore != items[j].FitScore {
			return items[i].FitScore > items[j].FitScore
		}
		if items[i].SeedScore != items[j].SeedScore {
			return items[i].SeedScore > items[j].SeedScore
		}
		if items[i].QuoteVol24h != items[j].QuoteVol24h {
			return items[i].QuoteVol24h > items[j].QuoteVol24h
		}
		return items[i].Symbol < items[j].Symbol
	})
	for i := range items {
		items[i].RecRank = i + 1
	}

	return &screenerCacheEntry{
		exchange:        exName,
		updatedAt:       now,
		btcChange24hPct: round2(btcChange24h),
		items:           items,
	}, nil
}

func selectScreenerCandidates(
	tickers map[string]*types.Ticker,
	cryptoAllow map[string]bool,
	wlSet map[string]bool,
) []screenerTickerCandidate {
	buildRow := func(sym string, t *types.Ticker, watchlisted bool) screenerTickerCandidate {
		price := 0.0
		if t.LastPrice != nil && *t.LastPrice > 0 {
			price = *t.LastPrice
		}
		qv := tickerQuoteVol(t)
		oiUSD, _ := tickerOI(t, price)
		chg := 0.0
		hasChg := false
		if t.ChangePct != nil {
			chg = *t.ChangePct
			hasChg = true
		}
		var fundingPct *float64
		if t.FundingRate != nil {
			v := round4(*t.FundingRate * 100.0)
			fundingPct = &v
		}
		oiToVol := 0.0
		if qv > 0 && oiUSD > 0 {
			oiToVol = oiUSD / qv
		}
		return screenerTickerCandidate{
			symbol:      sym,
			price:       price,
			quoteVol:    qv,
			oiUSD:       oiUSD,
			change24h:   chg,
			hasChange:   hasChg,
			fundingPct:  fundingPct,
			oiToVol:     oiToVol,
			watchlisted: watchlisted,
		}
	}

	universe := make([]screenerTickerCandidate, 0, len(tickers))
	for sym, t := range tickers {
		if t == nil || !isUSDTPerp(sym) || isStablecoinBase(sym) {
			continue
		}
		if len(cryptoAllow) > 0 && !cryptoAllow[sym] {
			continue
		}
		row := buildRow(sym, t, wlSet[sym])
		if row.quoteVol < screenerMinQuoteVol24h {
			continue
		}
		if row.oiUSD > 0 && row.oiUSD < screenerMinOIUSD {
			continue
		}
		universe = append(universe, row)
	}

	sort.Slice(universe, func(i, j int) bool {
		if universe[i].quoteVol != universe[j].quoteVol {
			return universe[i].quoteVol > universe[j].quoteVol
		}
		return universe[i].symbol < universe[j].symbol
	})
	if len(universe) > screenerUniverseTopN {
		universe = universe[:screenerUniverseTopN]
	}

	chosen := make([]screenerTickerCandidate, 0, screenerPrefilterLimit+len(wlSet))
	seen := make(map[string]struct{}, screenerPrefilterLimit+len(wlSet))
	addRow := func(r screenerTickerCandidate) {
		if _, ok := seen[r.symbol]; ok {
			return
		}
		seen[r.symbol] = struct{}{}
		chosen = append(chosen, r)
	}

	// Bucket 1: top 8 by 24h quote volume.
	for i := 0; i < len(universe) && len(chosen) < 8; i++ {
		if universe[i].symbol == "BTC/USDT:USDT" {
			continue
		}
		addRow(universe[i])
	}

	// Bucket 2: top 8 by absolute 24h price move.
	byMove := append([]screenerTickerCandidate(nil), universe...)
	sort.Slice(byMove, func(i, j int) bool {
		ai := math.Abs(byMove[i].change24h)
		aj := math.Abs(byMove[j].change24h)
		if ai != aj {
			return ai > aj
		}
		return byMove[i].quoteVol > byMove[j].quoteVol
	})
	added := 0
	for _, r := range byMove {
		if added >= 8 || len(chosen) >= screenerPrefilterLimit {
			break
		}
		if r.symbol == "BTC/USDT:USDT" {
			continue
		}
		if _, dup := seen[r.symbol]; dup {
			continue
		}
		addRow(r)
		added++
	}

	// Bucket 3: quiet high-OI/volume seeds (|change24h| <= 4.5%).
	byQuietOI := make([]screenerTickerCandidate, 0, len(universe))
	for _, r := range universe {
		if r.symbol == "BTC/USDT:USDT" {
			continue
		}
		if math.Abs(r.change24h) <= 4.5 && r.oiToVol > 0 {
			byQuietOI = append(byQuietOI, r)
		}
	}
	sort.Slice(byQuietOI, func(i, j int) bool {
		if byQuietOI[i].oiToVol != byQuietOI[j].oiToVol {
			return byQuietOI[i].oiToVol > byQuietOI[j].oiToVol
		}
		return byQuietOI[i].oiUSD > byQuietOI[j].oiUSD
	})
	added = 0
	for _, r := range byQuietOI {
		if added >= 8 || len(chosen) >= screenerPrefilterLimit {
			break
		}
		if _, dup := seen[r.symbol]; dup {
			continue
		}
		addRow(r)
		added++
	}

	// Fill any remaining slots up to 24 by quote volume.
	for _, r := range universe {
		if len(chosen) >= screenerPrefilterLimit {
			break
		}
		if r.symbol == "BTC/USDT:USDT" {
			continue
		}
		addRow(r)
	}

	// Always include every user-watchlisted symbol present in tickers, even below volume floor.
	wlSyms := make([]string, 0, len(wlSet))
	for sym, ok := range wlSet {
		if ok {
			wlSyms = append(wlSyms, sym)
		}
	}
	sort.Strings(wlSyms)
	for _, sym := range wlSyms {
		if _, already := seen[sym]; already {
			continue
		}
		t := tickers[sym]
		if t == nil {
			continue
		}
		addRow(buildRow(sym, t, true))
	}

	return chosen
}

func (e *ScreenerEngine) fetchBTCSeries(ctx context.Context, ex ScreenerFetcher, evalCloseTS int64) ([]types.Candle, []types.Candle, error) {
	bCtx, cancel := context.WithTimeout(ctx, e.deps.PerSymbolTimeout)
	defer cancel()
	var (
		raw1d, raw4h []types.Candle
		err1d, err4h error
		wg           sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		raw1d, err1d = ex.FetchOHLCV(bCtx, "BTC/USDT:USDT", "1d", screenerBTC1dBars, 0)
	}()
	go func() {
		defer wg.Done()
		raw4h, err4h = ex.FetchOHLCV(bCtx, "BTC/USDT:USDT", "4h", screenerBTC4hBars, 0)
	}()
	wg.Wait()
	if err1d != nil {
		return nil, nil, err1d
	}
	if err4h != nil {
		return nil, nil, err4h
	}
	return filterClosedBars(raw1d, screener1dSec, evalCloseTS), filterClosedBars(raw4h, screener4hSec, evalCloseTS), nil
}

func (e *ScreenerEngine) evaluateCandidate(
	ctx context.Context,
	ex ScreenerFetcher,
	exName string,
	cand screenerTickerCandidate,
	btc4h []types.Candle,
	btcChange24h float64,
	evalCloseTS int64,
) (ScreenerItem, bool) {
	sCtx, cancel := context.WithTimeout(ctx, e.deps.PerSymbolTimeout)
	defer cancel()

	var (
		raw1d, raw4h []types.Candle
		oiPts        []ScreenerOIPoint
		err1d, err4h error
		wg           sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		raw1d, err1d = ex.FetchOHLCV(sCtx, cand.symbol, "1d", screenerBTC1dBars, 0)
	}()
	go func() {
		defer wg.Done()
		raw4h, err4h = ex.FetchOHLCV(sCtx, cand.symbol, "4h", screenerBTC4hBars, 0)
	}()
	if e.deps.FetchOIHistory != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if pts, err := e.deps.FetchOIHistory(sCtx, exName, cand.symbol, screenerOIHistoryLimit); err == nil {
				oiPts = pts
			}
		}()
	}
	wg.Wait()

	c1d := filterClosedBars(raw1d, screener1dSec, evalCloseTS)
	c4h := filterClosedBars(raw4h, screener4hSec, evalCloseTS)
	if (err4h != nil && err1d != nil) || (len(c4h) == 0 && len(c1d) == 0 && cand.price <= 0) {
		return ScreenerItem{}, false
	}

	price := cand.price
	if price <= 0 {
		if len(c4h) > 0 {
			price = c4h[len(c4h)-1].Close
		} else if len(c1d) > 0 {
			price = c1d[len(c1d)-1].Close
		}
	}
	if price <= 0 {
		return ScreenerItem{}, false
	}

	chg24h := cand.change24h
	if !cand.hasChange && len(c4h) >= 7 && c4h[len(c4h)-7].Close > 0 {
		chg24h = (c4h[len(c4h)-1].Close - c4h[len(c4h)-7].Close) / c4h[len(c4h)-7].Close * 100.0
	}
	rs24h := chg24h - btcChange24h
	rsResilience := computeRSResilience4h(c4h, btc4h)
	bbwPctile := computeBBWPctile(c4h, screenerBBWPeriod)
	atrSqueeze, atr4hPct := computeATRSqueeze(c4h, screenerATRPeriod)
	headroom30d := computeHeadroomLookback(c1d, price, screenerHeadroomLookback1d)
	headroom90d := computeHeadroomLookback(c1d, price, screenerHeadroom90dBars)
	isNewListing := len(c1d) > 0 && len(c1d) < screenerHeadroom90dBars
	sector := SymbolSector(cand.symbol)
	activity14d := computeActivity14d(c1d)

	oi1h := computeOIDeltaPct(oiPts, screenerOI1hMinAgeSec, screenerOI1hMaxAgeSec)
	oi4h := computeOIDeltaPct(oiPts, screenerOI4hMinAgeSec, screenerOI4hMaxAgeSec)
	oi24h := computeOIDeltaPct(oiPts, screenerOI24hMinAgeSec, screenerOI24hMaxAgeSec)

	oiSignal := "none"
	if oi24h != nil {
		d24 := *oi24h
		absChg := math.Abs(chg24h)
		switch {
		case absChg <= 4.5 && d24 >= 10:
			oiSignal = "quiet_build"
		case chg24h > 4.5 && d24 >= 8:
			oiSignal = "trend_build"
		case chg24h < -4.5 && d24 >= 8:
			oiSignal = "short_build"
		case absChg > 5 && d24 <= -5:
			oiSignal = "squeeze"
		}
	}

	crowded := cand.fundingPct != nil && math.Abs(*cand.fundingPct) >= 0.05
	seedScore := computeSeedScore(bbwPctile, atrSqueeze, rsResilience, headroom30d, oiSignal, oi4h, oi24h, activity14d, chg24h, crowded)
	regime := classifyScreenerRegime(oiSignal, oi4h, chg24h, bbwPctile, atrSqueeze, rs24h, rsResilience)
	tags := buildScreenerTags(bbwPctile, atrSqueeze, oiSignal, oi1h, oi4h, oi24h, rsResilience, headroom30d, activity14d, crowded)
	rec := computeStrategyFit(c4h, price, rs24h, rsResilience, bbwPctile, atrSqueeze, atr4hPct, headroom30d, oiSignal, oi4h, oi24h, activity14d, chg24h, cand.fundingPct, crowded)

	return ScreenerItem{
		Symbol:            cand.symbol,
		Price:             price,
		QuoteVol24h:       math.Round(cand.quoteVol),
		OIUSD:             math.Round(cand.oiUSD),
		Change24hPct:      round2(chg24h),
		RSvsBTC24hPct:     round2(rs24h),
		RSResilienceScore: round1(rsResilience),
		BBWPctile4h:       round1(bbwPctile),
		ATRSqueezeRatio:   round2(atrSqueeze),
		ATR4hPct:          round2(atr4hPct),
		Headroom30dPct:    round2(headroom30d),
		Headroom90dPct:    round2(headroom90d),
		Sector:            sector,
		IsNewListing:      isNewListing,
		OIChg1hPct:        round2Ptr(oi1h),
		OIChg4hPct:        round2Ptr(oi4h),
		OIChg24hPct:       round2Ptr(oi24h),
		OIToVolRatio:      round2(cand.oiToVol),
		OISignal:          oiSignal,
		FundingRatePct:    cand.fundingPct,
		Crowded:           crowded,
		Activity14d:       round2(activity14d),
		SeedScore:         round1(seedScore),
		FitScore:          round1(rec.score),
		RecTier:           rec.tier,
		RecBias:           rec.bias,
		EMA20DistPct:      round2(rec.ema20DistPct),
		RecReasons:        rec.reasons,
		Regime:            regime,
		Tags:              tags,
		Watchlisted:       cand.watchlisted,
	}, true
}

func computeRSResilience4h(alt, btc []types.Candle) float64 {
	if len(alt) < 3 || len(btc) < 3 {
		return 50.0
	}
	btcRets := make(map[int64]float64, len(btc))
	for i := 1; i < len(btc); i++ {
		if btc[i-1].Close > 0 && btc[i].Close > 0 {
			btcRets[btc[i].Timestamp] = (btc[i].Close - btc[i-1].Close) / btc[i-1].Close * 100.0
		}
	}
	var sumExcess float64
	var downCount int
	for i := 1; i < len(alt); i++ {
		if alt[i-1].Close <= 0 || alt[i].Close <= 0 {
			continue
		}
		btcRet, ok := btcRets[alt[i].Timestamp]
		if !ok || btcRet >= 0 {
			continue
		}
		altRet := (alt[i].Close - alt[i-1].Close) / alt[i-1].Close * 100.0
		sumExcess += altRet - btcRet
		downCount++
	}
	if downCount < 2 {
		return 50.0
	}
	avgExcess := sumExcess / float64(downCount)
	return clampFloat(50.0+avgExcess*20.0, 0, 100)
}

func computeBBWPctile(bars []types.Candle, period int) float64 {
	if len(bars) < period+2 {
		return 50.0
	}
	bbws := make([]float64, 0, len(bars)-period+1)
	for i := period - 1; i < len(bars); i++ {
		var sum float64
		for j := i - period + 1; j <= i; j++ {
			sum += bars[j].Close
		}
		mean := sum / float64(period)
		if mean <= 0 {
			continue
		}
		var sq float64
		for j := i - period + 1; j <= i; j++ {
			d := bars[j].Close - mean
			sq += d * d
		}
		std := math.Sqrt(sq / float64(period))
		bbws = append(bbws, (4.0*std)/mean)
	}
	if len(bbws) < 2 {
		return 50.0
	}
	latest := bbws[len(bbws)-1]
	less, equal := 0, 0
	for _, v := range bbws {
		switch {
		case v < latest:
			less++
		case v == latest:
			equal++
		}
	}
	return (float64(less) + 0.5*float64(equal)) / float64(len(bbws)) * 100.0
}

func computeATRSqueeze(bars []types.Candle, period int) (ratio, latestNATRPct float64) {
	if len(bars) < period+2 {
		return 1.0, 0
	}
	trs := make([]float64, len(bars)-1)
	for i := 1; i < len(bars); i++ {
		tr1 := bars[i].High - bars[i].Low
		tr2 := math.Abs(bars[i].High - bars[i-1].Close)
		tr3 := math.Abs(bars[i].Low - bars[i-1].Close)
		trs[i-1] = math.Max(tr1, math.Max(tr2, tr3))
	}
	if len(trs) < period {
		return 1.0, 0
	}
	var sum float64
	for i := 0; i < period; i++ {
		sum += trs[i]
	}
	atr := sum / float64(period)
	natrs := make([]float64, 0, len(trs)-period+1)
	if bars[period].Close > 0 {
		natrs = append(natrs, atr/bars[period].Close)
	}
	for i := period; i < len(trs); i++ {
		atr = (atr*float64(period-1) + trs[i]) / float64(period)
		if bars[i+1].Close > 0 {
			natrs = append(natrs, atr/bars[i+1].Close)
		}
	}
	if len(natrs) == 0 {
		return 1.0, 0
	}
	latest := natrs[len(natrs)-1]
	sorted := append([]float64(nil), natrs...)
	sort.Float64s(sorted)
	mid := len(sorted) / 2
	med := sorted[mid]
	if len(sorted)%2 == 0 {
		med = 0.5 * (sorted[mid-1] + sorted[mid])
	}
	if med <= 0 {
		return 1.0, latest * 100.0
	}
	return latest / med, latest * 100.0
}

func computeHeadroomLookback(bars1d []types.Candle, price float64, lookback int) float64 {
	if len(bars1d) == 0 || price <= 0 {
		return 0
	}
	window := bars1d
	if lookback > 0 && len(window) > lookback {
		window = window[len(window)-lookback:]
	}
	high := window[0].High
	for _, c := range window[1:] {
		if c.High > high {
			high = c.High
		}
	}
	if high <= 0 {
		return 0
	}
	return (high - price) / price * 100.0
}

func computeLeaderRankings(items []ScreenerItem) {
	if len(items) == 0 {
		return
	}
	volIdx := make([]int, len(items))
	for i := range items {
		volIdx[i] = i
	}
	sort.Slice(volIdx, func(a, b int) bool {
		if items[volIdx[a]].QuoteVol24h != items[volIdx[b]].QuoteVol24h {
			return items[volIdx[a]].QuoteVol24h > items[volIdx[b]].QuoteVol24h
		}
		return items[volIdx[a]].Symbol < items[volIdx[b]].Symbol
	})
	total := len(items)
	for rank, idx := range volIdx {
		items[idx].TurnoverRank = rank + 1
		it := &items[idx]
		// RS resilience on BTC down bars (0..28)
		s := clampFloat((it.RSResilienceScore-35.0)/45.0, 0, 1) * 28.0
		// 24h RS vs BTC (0..20, capped to avoid blow-off tops dominating)
		if it.RSvsBTC24hPct > 0 {
			s += clampFloat(it.RSvsBTC24hPct/12.0, 0, 1) * 20.0
		}
		// Clean supply / headroom to 90d high (0..18) + new listing bonus
		hr := it.Headroom90dPct
		if hr == 0 {
			hr = it.Headroom30dPct
		}
		if hr >= -5 && hr <= 25 {
			s += 18.0 * clampFloat(1.0-math.Max(0, hr)/30.0, 0, 1)
		}
		if it.IsNewListing {
			s += 4.0
		}
		// Cohort turnover leadership (0..16)
		if total > 1 {
			s += (1.0 - float64(rank)/float64(total-1)) * 16.0
		} else {
			s += 16.0
		}
		// Real OI confirmation (0..12)
		switch it.OISignal {
		case "quiet_build":
			s += 12.0
		case "trend_build":
			s += 10.0
		case "squeeze":
			s += 6.0
		default:
			if it.OIChg24hPct != nil && *it.OIChg24hPct > 3 {
				s += clampFloat((*it.OIChg24hPct-3.0)/10.0, 0, 1) * 8.0
			}
		}
		// Recent activity surge (0..6)
		s += clampFloat((it.Activity14d-1.2)/2.5, 0, 1) * 6.0
		// Exhaustion / crowd penalties
		if it.Crowded {
			s -= 12.0
		}
		if it.Change24hPct > 25 {
			s -= 10.0
		}
		if it.ATR4hPct > 6.0 {
			s -= 8.0
		}
		it.LeaderScore = round1(clampFloat(s, 0, 100))
	}

	// Mark sector #1 leaders across sectors with >=2 scanned symbols.
	sectorCount := make(map[string]int)
	sectorBestIdx := make(map[string]int)
	for i := range items {
		sec := items[i].Sector
		if sec == "" || sec == "Major" {
			continue
		}
		sectorCount[sec]++
		best, ok := sectorBestIdx[sec]
		if !ok || items[i].LeaderScore > items[best].LeaderScore {
			sectorBestIdx[sec] = i
		}
	}
	for sec, cnt := range sectorCount {
		if cnt < 2 {
			continue
		}
		best := sectorBestIdx[sec]
		if items[best].LeaderScore >= 55 {
			items[best].IsSectorLeader = true
		}
	}

	// Classify leader tiers & gently boost FitScore for true/emerging leaders.
	for i := range items {
		it := &items[i]
		hr := it.Headroom90dPct
		if hr == 0 {
			hr = it.Headroom30dPct
		}
		switch {
		case it.Sector != "Major" &&
			it.LeaderScore >= 68 &&
			it.RSResilienceScore >= 60 &&
			it.TurnoverRank <= 20 &&
			!it.Crowded &&
			it.Change24hPct >= -2 &&
			it.Change24hPct <= 22 &&
			(it.IsSectorLeader || hr <= 15 || it.IsNewListing):
			it.LeaderTier = "true_leader"
			it.FitScore = round1(clampFloat(it.FitScore+4.0, 0, 100))
		case it.Sector != "Major" &&
			it.LeaderScore >= 55 &&
			it.RSResilienceScore >= 52 &&
			!it.Crowded:
			it.LeaderTier = "emerging"
			it.FitScore = round1(clampFloat(it.FitScore+2.0, 0, 100))
		default:
			it.LeaderTier = "follower"
		}
	}
}

func computeActivity14d(bars1d []types.Candle) float64 {
	if len(bars1d) < 3 {
		return 1.0
	}
	window := bars1d
	if len(window) > screenerActivityLookback1d {
		window = window[len(window)-screenerActivityLookback1d:]
	}
	med := medianCandleQuoteVol(window)
	if med <= 0 {
		return 1.0
	}
	maxVol := 0.0
	for _, c := range window {
		if v := candleQuoteVol(c); v > maxVol {
			maxVol = v
		}
	}
	return maxVol / med
}

func computeOIDeltaPct(pts []ScreenerOIPoint, minAgeSec, maxAgeSec int64) *float64 {
	if len(pts) < 2 {
		return nil
	}
	latest := pts[len(pts)-1]
	if latest.OI <= 0 {
		return nil
	}
	targetAge := (minAgeSec + maxAgeSec) / 2
	var bestOI float64
	found := false
	bestDiff := int64(math.MaxInt64)
	for i := len(pts) - 2; i >= 0; i-- {
		age := latest.TimestampSec - pts[i].TimestampSec
		if age < minAgeSec {
			continue
		}
		if age > maxAgeSec {
			break
		}
		if pts[i].OI <= 0 {
			continue
		}
		diff := age - targetAge
		if diff < 0 {
			diff = -diff
		}
		if diff < bestDiff {
			bestDiff = diff
			bestOI = pts[i].OI
			found = true
		}
	}
	if !found {
		return nil
	}
	val := (latest.OI - bestOI) / bestOI * 100.0
	return &val
}

func computeSeedScore(
	bbwPctile, atrSqueeze, rsResilience, headroom30d float64,
	oiSignal string,
	oi4h, oi24h *float64,
	activity14d, change24h float64,
	crowded bool,
) float64 {
	// Squeeze component (0..30)
	score := (100.0-clampFloat(bbwPctile, 0, 100))/100.0*18.0 +
		clampFloat((1.1-atrSqueeze)/0.5, 0, 1)*12.0

	// Resilience component (0..20)
	score += clampFloat((rsResilience-35.0)/50.0, 0, 1) * 20.0

	// Clean headroom [0..20%] component (0..15)
	switch {
	case headroom30d >= 0 && headroom30d <= 20:
		score += 15.0 * (1.0 - headroom30d/30.0)
	case headroom30d >= -5 && headroom30d < 0:
		score += 12.0
	}

	// OI buildup component (0..20)
	switch oiSignal {
	case "quiet_build":
		score += 20.0
	case "trend_build":
		score += 14.0
	case "squeeze":
		score += 8.0
	case "short_build":
		score += 4.0
	default:
		if oi24h != nil && *oi24h > 3 {
			score += clampFloat((*oi24h-3.0)/7.0, 0, 1) * 10.0
		} else if oi4h != nil && *oi4h > 3 {
			score += clampFloat((*oi4h-3.0)/5.0, 0, 1) * 8.0
		}
	}

	// Recent activity surge component (0..15)
	score += clampFloat((activity14d-1.2)/2.8, 0, 1) * 15.0

	// Overextension & crowded funding penalties
	if change24h > 20 {
		score -= clampFloat(10.0+(change24h-20.0)*0.8, 10.0, 25.0)
	}
	if crowded {
		score -= 12.0
	}
	return clampFloat(score, 0, 100)
}

func classifyScreenerRegime(
	oiSignal string,
	oi4h *float64,
	change24h, bbwPctile, atrSqueeze, rs24h, rsResilience float64,
) string {
	switch {
	case oiSignal == "quiet_build" || oiSignal == "squeeze" || (oi4h != nil && *oi4h >= 6 && math.Abs(change24h) <= 6):
		return "oi_anomaly"
	case change24h > 20:
		return "extended"
	case bbwPctile <= 25 || atrSqueeze <= 0.78:
		return "squeeze_seed"
	case rs24h >= 3 && rsResilience >= 60:
		return "leader"
	default:
		return "neutral"
	}
}

func buildScreenerTags(
	bbwPctile, atrSqueeze float64,
	oiSignal string,
	oi1h, oi4h, oi24h *float64,
	rsResilience, headroom30d, activity14d float64,
	crowded bool,
) []string {
	tags := make([]string, 0, 6)
	if bbwPctile <= 25 || atrSqueeze <= 0.78 {
		tags = append(tags, "squeeze")
	}
	if oiSignal == "quiet_build" {
		tags = append(tags, "quiet_build")
	}
	if (oi1h != nil && *oi1h >= 5) || (oi4h != nil && *oi4h >= 8) || (oi24h != nil && *oi24h >= 15) {
		tags = append(tags, "oi_spike")
	}
	if rsResilience >= 65 {
		tags = append(tags, "resilient")
	}
	if headroom30d >= -2 && headroom30d <= 8 {
		tags = append(tags, "near_high")
	}
	if activity14d >= 2.2 {
		tags = append(tags, "active")
	}
	if crowded {
		tags = append(tags, "crowded")
	}
	return tags
}

type strategyFitResult struct {
	score        float64
	tier         string
	bias         string
	ema20DistPct float64
	reasons      []string
}

func recTierOrder(tier string) int {
	switch tier {
	case "top":
		return 2
	case "watch":
		return 1
	default:
		return 0
	}
}

func computeEMASeries(bars []types.Candle, period int) []float64 {
	if len(bars) < period || period <= 0 {
		return nil
	}
	out := make([]float64, len(bars))
	var sum float64
	for i := 0; i < period; i++ {
		sum += bars[i].Close
	}
	ema := sum / float64(period)
	out[period-1] = ema
	k := 2.0 / float64(period+1)
	for i := period; i < len(bars); i++ {
		ema = bars[i].Close*k + ema*(1.0-k)
		out[i] = ema
	}
	return out
}

// computeStrategyFit scores how well a symbol fits a narrow-stop, trend-continuation
// breakout workflow on closed 4h structure, stop-width usability, OI, and funding.
func computeStrategyFit(
	c4h []types.Candle,
	price, rs24h, rsResilience, bbwPctile, atrSqueeze, atr4hPct, headroom30d float64,
	oiSignal string,
	oi4h, oi24h *float64,
	activity14d, change24h float64,
	fundingPct *float64,
	crowded bool,
) strategyFitResult {
	ema20DistPct := 0.0
	bias := "neutral"
	trendScore := 8.0
	trendReason := ""

	if len(c4h) >= 24 && price > 0 {
		ema20 := computeEMASeries(c4h, 20)
		lastEMA20 := ema20[len(ema20)-1]
		prevEMA20 := ema20[len(ema20)-4]
		if lastEMA20 > 0 {
			ema20DistPct = (price - lastEMA20) / lastEMA20 * 100.0
		}
		var lastEMA50 float64
		if len(c4h) >= 50 {
			ema50 := computeEMASeries(c4h, 50)
			lastEMA50 = ema50[len(ema50)-1]
		}
		has50 := lastEMA50 > 0
		upAligned := lastEMA20 > 0 && price >= lastEMA20*0.99 && lastEMA20 >= prevEMA20 && (!has50 || lastEMA20 >= lastEMA50)
		downAligned := lastEMA20 > 0 && price <= lastEMA20*1.01 && lastEMA20 <= prevEMA20 && (!has50 || lastEMA20 <= lastEMA50)
		switch {
		case upAligned:
			bias = "long"
			trendScore = 18.0
			if rs24h >= 0 || rsResilience >= 55 {
				trendScore = 22.0
			}
			trendReason = "trend_long"
		case downAligned:
			bias = "short"
			trendScore = 17.0
			if rs24h <= 0 || rsResilience <= 45 {
				trendScore = 21.0
			}
			trendReason = "trend_short"
		case bbwPctile <= 30 || atrSqueeze <= 0.85:
			// Tight range coiling before directional break.
			trendScore = 12.0
		default:
			trendScore = 5.0
		}
	}

	// Narrow consolidation & tight pullback near EMA20 (0..24)
	squeezeScore := (100.0-clampFloat(bbwPctile, 0, 100))/100.0*9.0 +
		clampFloat((1.05-atrSqueeze)/0.45, 0, 1)*5.0
	absDist := math.Abs(ema20DistPct)
	nearEMAScore := 0.0
	if len(c4h) >= 24 {
		nearEMAScore = clampFloat((8.0-absDist)/4.8, 0, 1) * 10.0
	} else {
		nearEMAScore = 5.0
	}

	// Stop-loss noise usability via 4h ATR% (0..14)
	atrScore := 6.0
	switch {
	case atr4hPct >= 0.9 && atr4hPct <= 3.2:
		atrScore = 14.0
	case (atr4hPct >= 0.55 && atr4hPct < 0.9) || (atr4hPct > 3.2 && atr4hPct <= 4.2):
		atrScore = 8.0
	case atr4hPct > 4.2 && atr4hPct <= 5.5:
		atrScore = 3.0
	case atr4hPct > 5.5:
		atrScore = 0.0
	case atr4hPct > 0 && atr4hPct < 0.45:
		atrScore = 2.0
	}

	// OI buildup + short-squeeze fuel (0..22)
	oiScore := 0.0
	shortFuel := false
	switch oiSignal {
	case "quiet_build":
		oiScore = 20.0
	case "trend_build":
		if bias == "long" {
			oiScore = 16.0
		} else {
			oiScore = 11.0
		}
	case "short_build":
		if bias == "short" {
			oiScore = 14.0
		} else {
			oiScore = 4.0
		}
	case "squeeze":
		oiScore = 8.0
	default:
		if oi24h != nil && *oi24h > 3 {
			oiScore = clampFloat((*oi24h-3.0)/7.0, 0, 1) * 10.0
		} else if oi4h != nil && *oi4h > 3 {
			oiScore = clampFloat((*oi4h-3.0)/5.0, 0, 1) * 8.0
		}
	}
	if bias == "long" && fundingPct != nil && *fundingPct <= -0.015 && oi4h != nil && *oi4h > 0 {
		oiScore = clampFloat(oiScore+6.0, 0, 22.0)
		shortFuel = true
	}

	// Relative strength / structure headroom / recent activity (0..18)
	rsScore := 0.0
	if bias == "short" {
		rsScore = clampFloat((65.0-rsResilience)/45.0, 0, 1) * 10.0
	} else {
		rsScore = clampFloat((rsResilience-35.0)/50.0, 0, 1) * 10.0
	}
	headroomScore := 0.0
	if bias != "short" && headroom30d >= -2 && headroom30d <= 18 {
		headroomScore = 4.0
	} else if bias == "short" && headroom30d > 10 {
		headroomScore = 3.0
	}
	actScore := clampFloat((activity14d-1.1)/2.5, 0, 1) * 4.0

	score := trendScore + squeezeScore + nearEMAScore + atrScore + oiScore + rsScore + headroomScore + actScore

	// Risk / chase penalties
	absChg := math.Abs(change24h)
	isExtended := absChg > 15.0
	isFarEMA := len(c4h) >= 24 && absDist > 6.0
	isLongCrowded := bias == "long" && fundingPct != nil && *fundingPct >= 0.03
	isCrowdedPenalty := crowded || isLongCrowded
	isATRWide := atr4hPct > 5.5
	isDeadVol := atr4hPct > 0 && atr4hPct < 0.45

	if isExtended {
		score -= clampFloat(10.0+(absChg-15.0)*0.8, 10.0, 25.0)
	}
	if isFarEMA {
		score -= 8.0
	}
	if isCrowdedPenalty {
		score -= 12.0
	}
	if isATRWide {
		score -= 12.0
	}
	if isDeadVol {
		score -= 10.0
	}
	score = clampFloat(score, 0, 100)

	tier := "watch"
	switch {
	case isCrowdedPenalty || absChg > 18.0 || isATRWide || isDeadVol:
		tier = "avoid"
	case score >= 65.0 && absChg <= 15.0 && !isFarEMA && (atr4hPct == 0 || atr4hPct <= 4.5):
		tier = "top"
	}

	reasons := make([]string, 0, 4)
	addReason := func(code string) {
		if code == "" || len(reasons) >= 4 {
			return
		}
		for _, existing := range reasons {
			if existing == code {
				return
			}
		}
		reasons = append(reasons, code)
	}
	if tier == "avoid" {
		if isExtended {
			addReason("extended")
		}
		if isATRWide {
			addReason("atr_wide")
		}
		if isCrowdedPenalty {
			addReason("crowded")
		}
		if isDeadVol {
			addReason("dead_vol")
		}
		if isFarEMA {
			addReason("far_ema")
		}
	} else {
		addReason(trendReason)
		if bbwPctile <= 25 || atrSqueeze <= 0.8 {
			addReason("tight_range")
		}
		switch {
		case oiSignal == "quiet_build":
			addReason("oi_quiet")
		case shortFuel:
			addReason("short_fuel")
		case oiSignal == "trend_build":
			addReason("oi_trend")
		}
		if len(c4h) >= 24 && absDist <= 2.5 {
			addReason("near_ema")
		}
		if atr4hPct >= 0.9 && atr4hPct <= 3.2 {
			addReason("atr_sweet")
		}
		if bias != "short" && rsResilience >= 65 {
			addReason("rs_leader")
		}
		if bias != "short" && headroom30d >= -2 && headroom30d <= 8 {
			addReason("near_high")
		}
		if isFarEMA {
			addReason("far_ema")
		}
	}

	return strategyFitResult{
		score:        score,
		tier:         tier,
		bias:         bias,
		ema20DistPct: ema20DistPct,
		reasons:      reasons,
	}
}

func clampFloat(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}

func round2Ptr(v *float64) *float64 {
	if v == nil {
		return nil
	}
	r := round2(*v)
	return &r
}
