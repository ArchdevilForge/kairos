package detector

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/ArchdevilForge/kairos/internal/utils"
)

const (
	// EventTypeInPlayBreakout is a Tier-1 closed-bar altcoin breakout/in-play signal
	// eligible for desktop OS notification and notice journaling (never Telegram).
	EventTypeInPlayBreakout = "in_play_breakout"
	// EventTypeInPlayWatch is a Tier-2 silent Watch-queue update (no OS pop-up).
	EventTypeInPlayWatch = "in_play_watch"

	inPlay15mSec          = 900
	inPlay1hSec           = 3600
	inPlayMinRVOLBars     = 32
	inPlayMaxRVOLBars     = 96
	inPlayBoxLookback1h   = 24
	inPlayOILookbackMin   = 14 * time.Minute // allow slight jitter below 15m
	inPlayOILookbackMax   = 65 * time.Minute // ~60m window with jitter margin
	inPlayOIRetention     = 75 * time.Minute
	inPlayPerSymbolTO     = 8 * time.Second
	inPlayMaxBarLag15mSec = 1800
	inPlayMaxOILeadSlots  = 4
)

var stablecoinBases = map[string]struct{}{
	"USDC":   {},
	"FDUSD":  {},
	"USDE":   {},
	"DAI":    {},
	"TUSD":   {},
	"EURC":   {},
	"EURT":   {},
	"USDD":   {},
	"PYUSD":  {},
	"BUSD":   {},
	"USD1":   {},
	"USDP":   {},
	"FRAX":   {},
	"RLUSD":  {},
	"GUSD":   {},
	"LUSD":   {},
	"XAUT":   {},
	"PAXG":   {},
	"USDT":   {},
	"USD":    {},
	"USTC":   {},
	"CRVUSD": {},
	"USDY":   {},
}

// InPlayFetcher is the minimal exchange surface required by InPlayScanner.
type InPlayFetcher interface {
	Name() string
	FetchTickers(ctx context.Context) (map[string]*types.Ticker, error)
	FetchOHLCV(ctx context.Context, symbol, timeframe string, limit int, beforeMs int64) ([]types.Candle, error)
}

type oiSample struct {
	at    time.Time
	value float64
}

// InPlayScanResult summarizes one closed-bar scan round for logging and calibration.
type InPlayScanResult struct {
	EvalCloseTS    int64
	UniverseSize   int
	Prefiltered    int
	Evaluated      int
	Tier1All       int
	Tier2All       int
	Emitted        []types.AnomalyEvent
	AllCandidates  []types.AnomalyEvent
	SuppressedCap  int
	SuppressedCool int
	SuppressedDay  int
	OIReadyCount   int
}

// InPlayScanner scans a turnover-ranked USDT perpetual universe on closed 5m-aligned
// boundaries using 4 factors:
//  1. rvol: latest closed 15m quote volume / median(trailing 32..96 closed 15m bars)
//  2. rs_vs_btc: idiosyncratic return vs BTC on aligned 15m or 1h closed bars
//  3. box_breakout: latest closed 15m/1h close strictly outside trailing 24 closed 1h range
//  4. oi_delta: rolling 15m-60m in-memory open interest delta (base/contracts when available)
type InPlayScanner struct {
	cfg     types.InPlayConfig
	blocked func(symbol string) bool
	log     *slog.Logger

	mu             sync.Mutex
	watchlistFn    func(symbol string) bool
	pulseActiveFn  func() bool
	oiHistory      map[string][]oiSample
	tier1Cooldowns map[string]time.Time
	tier2Cooldowns map[string]time.Time
	tier1Emits     []time.Time
}

// SetWatchlistFunc registers an optional lookup returning whether symbol is user-watchlisted.
func (s *InPlayScanner) SetWatchlistFunc(fn func(symbol string) bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.watchlistFn = fn
	s.mu.Unlock()
}

// SetPulseActiveFunc registers an optional callback reporting whether MarketPulse is currently active.
func (s *InPlayScanner) SetPulseActiveFunc(fn func() bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.pulseActiveFn = fn
	s.mu.Unlock()
}

func (s *InPlayScanner) isWatchlisted(symbol string) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	fn := s.watchlistFn
	s.mu.Unlock()
	return fn != nil && fn(symbol)
}

func (s *InPlayScanner) isPulseActive() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	fn := s.pulseActiveFn
	s.mu.Unlock()
	return fn != nil && fn()
}

// NewInPlayScanner builds an InPlayScanner with sensible defaults for any zero config values.
func NewInPlayScanner(cfg types.InPlayConfig, blocked func(symbol string) bool) *InPlayScanner {
	cfg = normalizeInPlayConfig(cfg)
	return &InPlayScanner{
		cfg:            cfg,
		blocked:        blocked,
		log:            slog.Default().With("component", "in_play"),
		oiHistory:      make(map[string][]oiSample),
		tier1Cooldowns: make(map[string]time.Time),
		tier2Cooldowns: make(map[string]time.Time),
	}
}

func normalizeInPlayConfig(cfg types.InPlayConfig) types.InPlayConfig {
	if cfg.UniverseTopN <= 0 {
		cfg.UniverseTopN = 150
	}
	if cfg.ScanIntervalMinutes <= 0 {
		cfg.ScanIntervalMinutes = 5
	}
	if cfg.PrefilterLimit <= 0 {
		cfg.PrefilterLimit = 20
	}
	if cfg.Concurrency <= 0 {
		cfg.Concurrency = 4
	}
	if cfg.MinQuoteVol24h <= 0 {
		cfg.MinQuoteVol24h = 15_000_000
	}
	if cfg.MinOIUSD <= 0 {
		cfg.MinOIUSD = 5_000_000
	}
	if cfg.RVOLMin <= 0 {
		cfg.RVOLMin = 2.8
	}
	if cfg.RS15mMinPct <= 0 {
		cfg.RS15mMinPct = 2.2
	}
	if cfg.RS1hMinPct <= 0 {
		cfg.RS1hMinPct = 3.5
	}
	if cfg.OIDeltaMinPct <= 0 {
		cfg.OIDeltaMinPct = 3.0
	}
	if cfg.MaxTier1PerScan <= 0 {
		cfg.MaxTier1PerScan = 2
	}
	if cfg.MaxTier2PerScan <= 0 {
		cfg.MaxTier2PerScan = 4
	}
	if cfg.Tier1CooldownMinutes <= 0 {
		cfg.Tier1CooldownMinutes = 120
	}
	if cfg.Tier2CooldownMinutes <= 0 {
		cfg.Tier2CooldownMinutes = 60
	}
	if cfg.Tier1MaxPerDay <= 0 {
		cfg.Tier1MaxPerDay = 12
	}
	return cfg
}

// Interval returns the scan cadence duration.
func (s *InPlayScanner) Interval() time.Duration {
	if s == nil {
		return 5 * time.Minute
	}
	return time.Duration(s.cfg.ScanIntervalMinutes) * time.Minute
}

type inPlayTickerRow struct {
	symbol    string
	quoteVol  float64
	lastPrice float64
	changePct float64
	oiUSD     float64
	oiBase    float64
	oiDelta   float64
	oiReady   bool
	score     float64
}

// ScanOnce executes one complete closed-bar scan round at time now.
func (s *InPlayScanner) ScanOnce(ctx context.Context, ex InPlayFetcher, now time.Time) (InPlayScanResult, error) {
	var res InPlayScanResult
	if s == nil || ex == nil {
		return res, fmt.Errorf("in_play: nil scanner or exchange")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	// Align evaluation boundary to the most recent closed 5m UTC bar.
	evalCloseTS := (now.Unix() / 300) * 300
	res.EvalCloseTS = evalCloseTS

	tCtx, tCancel := context.WithTimeout(ctx, 15*time.Second)
	tickers, err := ex.FetchTickers(tCtx)
	tCancel()
	if err != nil {
		return res, fmt.Errorf("in_play fetch tickers: %w", err)
	}

	universe := s.selectUniverse(tickers, now)
	res.UniverseSize = len(universe)
	if len(universe) == 0 {
		return res, nil
	}

	// Count OI-ready names and pick bounded prefilter movers excluding BTC benchmark.
	btcChange := 0.0
	if btc := tickers["BTC/USDT:USDT"]; btc != nil && btc.ChangePct != nil {
		btcChange = *btc.ChangePct
	}
	prefilter := s.prefilterMovers(universe, btcChange)
	for _, r := range universe {
		if r.oiReady {
			res.OIReadyCount++
		}
	}
	res.Prefiltered = len(prefilter)
	if len(prefilter) == 0 {
		return res, nil
	}

	// Fetch BTC closed 15m and 1h benchmarks once per scan.
	btc15m, btc1h, err := s.fetchBTCBenchmarks(ctx, ex, evalCloseTS)
	if err != nil {
		return res, fmt.Errorf("in_play btc benchmark: %w", err)
	}

	type evalOut struct {
		evt types.AnomalyEvent
		ok  bool
	}
	outs := make([]evalOut, len(prefilter))
	sem := make(chan struct{}, s.cfg.Concurrency)
	var wg sync.WaitGroup
	for i, row := range prefilter {
		if ctx.Err() != nil {
			break
		}
		select {
		case <-ctx.Done():
			wg.Wait()
			return res, ctx.Err()
		case sem <- struct{}{}:
		}
		wg.Add(1)
		i, row := i, row
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			evt, evaluated, matched := s.evaluateSymbol(ctx, ex, row, btc15m, btc1h, evalCloseTS)
			if evaluated {
				outs[i] = evalOut{evt: evt, ok: matched}
			}
		}()
	}
	wg.Wait()

	var tier1Cands, tier2Cands []types.AnomalyEvent
	for _, o := range outs {
		if !o.ok {
			continue
		}
		res.AllCandidates = append(res.AllCandidates, o.evt)
		tier := int(utils.FloatFromMap(o.evt.Data, "tier"))
		if tier == 1 {
			tier1Cands = append(tier1Cands, o.evt)
		} else {
			tier2Cands = append(tier2Cands, o.evt)
		}
	}
	res.Evaluated = len(prefilter)
	res.Tier1All = len(tier1Cands)
	res.Tier2All = len(tier2Cands)

	sortByScoreDesc(tier1Cands)
	sortByScoreDesc(tier2Cands)
	sortByScoreDesc(res.AllCandidates)

	s.applyGuardrailsAndRecord(&res, tier1Cands, tier2Cands, now)
	return res, nil
}

func (s *InPlayScanner) selectUniverse(tickers map[string]*types.Ticker, now time.Time) []inPlayTickerRow {
	rows := make([]inPlayTickerRow, 0, len(tickers))
	var wlExtras []inPlayTickerRow
	for sym, t := range tickers {
		if t == nil || !isUSDTPerp(sym) || isStablecoinBase(sym) {
			continue
		}
		if s.blocked != nil && s.blocked(sym) {
			continue
		}
		wl := s.isWatchlisted(sym)
		qv := tickerQuoteVol(t)
		last := 0.0
		if t.LastPrice != nil && *t.LastPrice > 0 {
			last = *t.LastPrice
		}
		oiUSD, oiBase := tickerOI(t, last)
		chg := 0.0
		if t.ChangePct != nil {
			chg = *t.ChangePct
		}
		row := inPlayTickerRow{
			symbol:    sym,
			quoteVol:  qv,
			lastPrice: last,
			changePct: chg,
			oiUSD:     oiUSD,
			oiBase:    oiBase,
		}
		if qv < s.cfg.MinQuoteVol24h || (oiUSD > 0 && oiUSD < s.cfg.MinOIUSD) {
			if wl {
				wlExtras = append(wlExtras, row)
			}
			continue
		}
		rows = append(rows, row)
	}

	sort.Slice(rows, func(i, j int) bool {
		if rows[i].quoteVol != rows[j].quoteVol {
			return rows[i].quoteVol > rows[j].quoteVol
		}
		return rows[i].symbol < rows[j].symbol
	})
	if len(rows) > s.cfg.UniverseTopN {
		for _, r := range rows[s.cfg.UniverseTopN:] {
			if s.isWatchlisted(r.symbol) {
				wlExtras = append(wlExtras, r)
			}
		}
		rows = rows[:s.cfg.UniverseTopN]
	}
	if len(wlExtras) > 0 {
		rows = append(rows, wlExtras...)
	}

	// Update rolling in-memory OI snapshots for the entire Top-N universe so OI
	// baselines warm up before a symbol jumps into the mover prefilter.
	s.mu.Lock()
	active := make(map[string]struct{}, len(rows))
	cutoff := now.Add(-inPlayOIRetention)
	for i := range rows {
		sym := rows[i].symbol
		active[sym] = struct{}{}
		oiForDelta := rows[i].oiBase
		if oiForDelta <= 0 {
			oiForDelta = rows[i].oiUSD
		}
		if oiForDelta <= 0 {
			continue
		}
		hist := s.oiHistory[sym]
		hist = append(hist, oiSample{at: now, value: oiForDelta})
		keepIdx := 0
		for keepIdx < len(hist) && hist[keepIdx].at.Before(cutoff) {
			keepIdx++
		}
		if keepIdx > 0 {
			hist = append([]oiSample(nil), hist[keepIdx:]...)
		}
		s.oiHistory[sym] = hist

		if baseVal, ok := findOIBaseline(hist, now); ok && baseVal > 0 {
			rows[i].oiReady = true
			rows[i].oiDelta = (oiForDelta - baseVal) / baseVal * 100.0
		}
	}
	for sym := range s.oiHistory {
		if _, ok := active[sym]; !ok {
			delete(s.oiHistory, sym)
		}
	}
	s.mu.Unlock()

	return rows
}

func findOIBaseline(hist []oiSample, now time.Time) (float64, bool) {
	// Pick the oldest sample inside [14m, 65m] ago so delta spans 15m-60m.
	for _, sample := range hist {
		age := now.Sub(sample.at)
		if age >= inPlayOILookbackMin && age <= inPlayOILookbackMax && sample.value > 0 {
			return sample.value, true
		}
	}
	return 0, false
}

func (s *InPlayScanner) prefilterMovers(universe []inPlayTickerRow, btcChangePct float64) []inPlayTickerRow {
	cands := make([]inPlayTickerRow, 0, len(universe))
	for _, r := range universe {
		if r.symbol == "BTC/USDT:USDT" {
			continue
		}
		rel := math.Abs(r.changePct - btcChangePct)
		volBoost := 1.0 + 0.15*math.Log10(math.Max(r.quoteVol/s.cfg.MinQuoteVol24h, 1.0))
		r.score = rel * volBoost
		cands = append(cands, r)
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].score != cands[j].score {
			return cands[i].score > cands[j].score
		}
		return cands[i].quoteVol > cands[j].quoteVol
	})

	limit := s.cfg.PrefilterLimit
	if limit > len(cands) {
		limit = len(cands)
	}

	// Reserve up to inPlayMaxOILeadSlots inside limit for fresh OI risers that
	// have not yet moved into the top 24h-change movers.
	chosen := make([]inPlayTickerRow, 0, limit)
	seen := make(map[string]struct{}, limit)

	var oiRisers []inPlayTickerRow
	for _, r := range cands {
		if r.oiReady && r.oiDelta >= s.cfg.OIDeltaMinPct {
			oiRisers = append(oiRisers, r)
		}
	}
	sort.Slice(oiRisers, func(i, j int) bool { return oiRisers[i].oiDelta > oiRisers[j].oiDelta })

	mainSlots := limit
	if len(oiRisers) > 0 && mainSlots > inPlayMaxOILeadSlots {
		oiPick := len(oiRisers)
		if oiPick > inPlayMaxOILeadSlots {
			oiPick = inPlayMaxOILeadSlots
		}
		mainSlots = limit - oiPick
	}
	for i := 0; i < len(cands) && len(chosen) < mainSlots; i++ {
		chosen = append(chosen, cands[i])
		seen[cands[i].symbol] = struct{}{}
	}
	for _, r := range oiRisers {
		if len(chosen) >= limit {
			break
		}
		if _, ok := seen[r.symbol]; ok {
			continue
		}
		chosen = append(chosen, r)
		seen[r.symbol] = struct{}{}
	}
	for i := mainSlots; i < len(cands) && len(chosen) < limit; i++ {
		if _, ok := seen[cands[i].symbol]; ok {
			continue
		}
		chosen = append(chosen, cands[i])
		seen[cands[i].symbol] = struct{}{}
	}
	// Always include watchlisted symbols even outside top movers.
	for _, r := range cands {
		if _, ok := seen[r.symbol]; ok {
			continue
		}
		if s.isWatchlisted(r.symbol) {
			chosen = append(chosen, r)
			seen[r.symbol] = struct{}{}
		}
	}
	return chosen
}

func (s *InPlayScanner) fetchBTCBenchmarks(ctx context.Context, ex InPlayFetcher, evalCloseTS int64) ([]types.Candle, []types.Candle, error) {
	bCtx, cancel := context.WithTimeout(ctx, inPlayPerSymbolTO)
	defer cancel()
	raw15m, err := ex.FetchOHLCV(bCtx, "BTC/USDT:USDT", "15m", 10, 0)
	if err != nil {
		return nil, nil, err
	}
	raw1h, err := ex.FetchOHLCV(bCtx, "BTC/USDT:USDT", "1h", 10, 0)
	if err != nil {
		return nil, nil, err
	}
	return filterClosedBars(raw15m, inPlay15mSec, evalCloseTS), filterClosedBars(raw1h, inPlay1hSec, evalCloseTS), nil
}

func (s *InPlayScanner) evaluateSymbol(
	ctx context.Context,
	ex InPlayFetcher,
	row inPlayTickerRow,
	btc15m, btc1h []types.Candle,
	evalCloseTS int64,
) (types.AnomalyEvent, bool, bool) {
	rCtx, cancel := context.WithTimeout(ctx, inPlayPerSymbolTO)
	raw15m, err15 := ex.FetchOHLCV(rCtx, row.symbol, "15m", inPlayMaxRVOLBars+4, 0)
	raw1h, err1h := ex.FetchOHLCV(rCtx, row.symbol, "1h", inPlayBoxLookback1h+6, 0)
	cancel()
	if err15 != nil || err1h != nil {
		s.log.Debug("in_play kline fetch failed", "symbol", row.symbol, "err15m", err15, "err1h", err1h)
		return types.AnomalyEvent{}, false, false
	}

	c15m := filterClosedBars(raw15m, inPlay15mSec, evalCloseTS)
	c1h := filterClosedBars(raw1h, inPlay1hSec, evalCloseTS)
	return s.scoreClosedBars(ex.Name(), row, c15m, c1h, btc15m, btc1h, evalCloseTS)
}

func (s *InPlayScanner) scoreClosedBars(
	exName string,
	row inPlayTickerRow,
	c15m, c1h, btc15m, btc1h []types.Candle,
	evalCloseTS int64,
) (types.AnomalyEvent, bool, bool) {
	if len(c15m) < inPlayMinRVOLBars+1 || len(c1h) < inPlayBoxLookback1h+1 {
		return types.AnomalyEvent{}, true, false
	}
	last15 := c15m[len(c15m)-1]
	prev15 := c15m[len(c15m)-2]
	if last15.Close <= 0 || prev15.Close <= 0 {
		return types.AnomalyEvent{}, true, false
	}
	// Reject halted/stale symbols whose latest closed 15m bar is too old.
	if evalCloseTS-(last15.Timestamp+inPlay15mSec) > inPlayMaxBarLag15mSec {
		return types.AnomalyEvent{}, true, false
	}

	// Factor 1: RVOL on latest closed 15m bar vs median of preceding 32..96 closed bars.
	prior15 := c15m[:len(c15m)-1]
	if len(prior15) > inPlayMaxRVOLBars {
		prior15 = prior15[len(prior15)-inPlayMaxRVOLBars:]
	}
	medVol := medianCandleQuoteVol(prior15)
	lastVol := candleQuoteVol(last15)
	rvol := 0.0
	rvolOK := false
	if medVol > 0 && lastVol > 0 {
		rvol = lastVol / medVol
		rvolOK = rvol >= s.cfg.RVOLMin
	}

	// Factor 2: Idiosyncratic RS vs BTC on aligned closed 15m and 1h bars.
	rs15Thresh := s.cfg.RS15mMinPct
	rs1hThresh := s.cfg.RS1hMinPct
	isWL := s.isWatchlisted(row.symbol)
	if isWL && s.isPulseActive() {
		rs15Thresh *= 0.7
		rs1hThresh *= 0.7
	}
	altRet15 := (last15.Close - prev15.Close) / prev15.Close * 100.0
	btcRet15, hasBTC15 := alignedBarReturn(btc15m, last15.Timestamp)
	rs15 := 0.0
	rs15OK := false
	if hasBTC15 {
		rs15 = altRet15 - btcRet15
		rs15OK = math.Abs(rs15) >= rs15Thresh
	}

	last1h := c1h[len(c1h)-1]
	prev1h := c1h[len(c1h)-2]
	altRet1h := 0.0
	if last1h.Close > 0 && prev1h.Close > 0 {
		altRet1h = (last1h.Close - prev1h.Close) / prev1h.Close * 100.0
	}
	btcRet1h, hasBTC1h := alignedBarReturn(btc1h, last1h.Timestamp)
	rs1h := 0.0
	rs1hOK := false
	if hasBTC1h && last1h.Close > 0 && prev1h.Close > 0 {
		rs1h = altRet1h - btcRet1h
		rs1hOK = math.Abs(rs1h) >= rs1hThresh
	}
	rsOK := rs15OK || rs1hOK

	// Determine signal direction from dominant RS (or altRet when RS absent).
	direction := "long"
	switch {
	case rs15OK && rs1hOK:
		if math.Abs(rs1h)/rs1hThresh > math.Abs(rs15)/rs15Thresh {
			if rs1h < 0 {
				direction = "short"
			}
		} else if rs15 < 0 {
			direction = "short"
		}
	case rs15OK:
		if rs15 < 0 {
			direction = "short"
		}
	case rs1hOK:
		if rs1h < 0 {
			direction = "short"
		}
	case altRet15 != 0:
		if altRet15 < 0 {
			direction = "short"
		}
	case altRet1h < 0:
		direction = "short"
	}

	// Factor 3: Closed-bar breakout beyond trailing 24 closed 1h bars strictly prior
	// to the latest closed 15m bar (prevents self-inclusion and wick-back fakeouts).
	var prior1h []types.Candle
	for _, c := range c1h {
		if c.Timestamp+inPlay1hSec <= last15.Timestamp {
			prior1h = append(prior1h, c)
		}
	}
	if len(prior1h) > inPlayBoxLookback1h {
		prior1h = prior1h[len(prior1h)-inPlayBoxLookback1h:]
	}
	boxBreakout := false
	boxHigh, boxLow := 0.0, 0.0
	if len(prior1h) == inPlayBoxLookback1h {
		boxHigh, boxLow = prior1h[0].High, prior1h[0].Low
		for _, c := range prior1h[1:] {
			if c.High > boxHigh {
				boxHigh = c.High
			}
			if c.Low < boxLow {
				boxLow = c.Low
			}
		}
		if boxLow > 0 && boxHigh > boxLow {
			if direction == "long" && last15.Close > boxHigh && altRet15 > 0 {
				boxBreakout = true
			} else if direction == "short" && last15.Close < boxLow && altRet15 < 0 {
				boxBreakout = true
			}
		}
	}

	// Factor 4: Rolling OI expansion (honestly skipped when warming up).
	oiOK := row.oiReady && row.oiDelta >= s.cfg.OIDeltaMinPct

	factors := make([]string, 0, 4)
	if rvolOK {
		factors = append(factors, "rvol")
	}
	if rsOK {
		factors = append(factors, "rs_vs_btc")
	}
	if boxBreakout {
		factors = append(factors, "box_breakout")
	}
	if oiOK {
		factors = append(factors, "oi_delta")
	}

	factorCount := len(factors)
	maxAbsRS := math.Max(math.Abs(rs15), math.Abs(rs1h))
	strongBreakout := rvol >= 4.0 && maxAbsRS >= 4.0 && boxBreakout
	effectiveCount := factorCount
	if strongBreakout && effectiveCount < 3 {
		effectiveCount = 3
	}
	if effectiveCount < 2 {
		return types.AnomalyEvent{}, true, false
	}

	score := float64(factorCount)*10.0 + math.Min(rvol, 8.0)*1.5 + math.Min(maxAbsRS, 10.0)*1.2
	if row.oiReady && row.oiDelta > 0 {
		score += math.Min(row.oiDelta, 15.0) * 0.4
	}
	if boxBreakout {
		score += 5.0
	}

	tier := 2
	eventType := EventTypeInPlayWatch
	severity := types.SeverityLow
	if effectiveCount >= 3 {
		tier = 1
		eventType = EventTypeInPlayBreakout
		if factorCount >= 4 || score >= 45.0 {
			severity = types.SeverityHigh
		} else {
			severity = types.SeverityMedium
		}
	}

	data := map[string]any{
		"tier":              tier,
		"direction":         direction,
		"price":             last15.Close,
		"ret_15m_pct":       round2(altRet15),
		"ret_1h_pct":        round2(altRet1h),
		"rvol":              round2(rvol),
		"rs_vs_btc_15m_pct": round2(rs15),
		"rs_vs_btc_1h_pct":  round2(rs1h),
		"oi_delta_pct":      round2(row.oiDelta),
		"oi_ready":          row.oiReady,
		"quote_vol_24h":     math.Round(row.quoteVol),
		"box_breakout":      boxBreakout,
		"box_high":          boxHigh,
		"box_low":           boxLow,
		"factors":           factors,
		"factor_count":      factorCount,
		"strong_breakout":   strongBreakout,
		"score":             round2(score),
		"bar_close_ts":      last15.Timestamp + inPlay15mSec,
	}
	if row.oiUSD > 0 {
		data["oi_usd"] = math.Round(row.oiUSD)
	}
	if isWL {
		data["watchlisted"] = true
	}

	evt := types.AnomalyEvent{
		Symbol:    row.symbol,
		EventType: eventType,
		Severity:  severity,
		Exchange:  exName,
		Timestamp: float64(evalCloseTS),
		Data:      data,
	}
	return evt, true, true
}

func (s *InPlayScanner) applyGuardrailsAndRecord(
	res *InPlayScanResult,
	tier1Cands, tier2Cands []types.AnomalyEvent,
	now time.Time,
) {
	s.mu.Lock()
	defer s.mu.Unlock()

	dayCutoff := now.Add(-24 * time.Hour)
	kept := s.tier1Emits[:0]
	for _, ts := range s.tier1Emits {
		if !ts.Before(dayCutoff) {
			kept = append(kept, ts)
		}
	}
	s.tier1Emits = kept

	t1Cooldown := time.Duration(s.cfg.Tier1CooldownMinutes) * time.Minute
	t2Cooldown := time.Duration(s.cfg.Tier2CooldownMinutes) * time.Minute
	emittedSymbols := make(map[string]struct{})
	t1Emitted := 0
	for _, evt := range tier1Cands {
		if last, ok := s.tier1Cooldowns[evt.Symbol]; ok && now.Sub(last) < t1Cooldown {
			res.SuppressedCool++
			continue
		}
		if s.cfg.Tier1MaxPerDay > 0 && len(s.tier1Emits) >= s.cfg.Tier1MaxPerDay {
			res.SuppressedDay++
			continue
		}
		if t1Emitted >= s.cfg.MaxTier1PerScan {
			res.SuppressedCap++
			continue
		}
		s.tier1Cooldowns[evt.Symbol] = now
		s.tier1Emits = append(s.tier1Emits, now)
		emittedSymbols[evt.Symbol] = struct{}{}
		res.Emitted = append(res.Emitted, evt)
		t1Emitted++
	}

	t2Emitted := 0
	for _, evt := range tier2Cands {
		if _, already := emittedSymbols[evt.Symbol]; already {
			continue
		}
		if last, ok := s.tier2Cooldowns[evt.Symbol]; ok && now.Sub(last) < t2Cooldown {
			res.SuppressedCool++
			continue
		}
		if t2Emitted >= s.cfg.MaxTier2PerScan {
			res.SuppressedCap++
			continue
		}
		s.tier2Cooldowns[evt.Symbol] = now
		emittedSymbols[evt.Symbol] = struct{}{}
		res.Emitted = append(res.Emitted, evt)
		t2Emitted++
	}
}

func sortByScoreDesc(evts []types.AnomalyEvent) {
	sort.Slice(evts, func(i, j int) bool {
		si := utils.FloatFromMap(evts[i].Data, "score")
		sj := utils.FloatFromMap(evts[j].Data, "score")
		if si != sj {
			return si > sj
		}
		return evts[i].Symbol < evts[j].Symbol
	})
}

func filterClosedBars(candles []types.Candle, tfSec, evalCloseTS int64) []types.Candle {
	if len(candles) == 0 {
		return nil
	}
	out := make([]types.Candle, 0, len(candles))
	for _, c := range candles {
		if c.Timestamp <= 0 {
			continue
		}
		if c.Timestamp+tfSec <= evalCloseTS {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp < out[j].Timestamp })
	// Deduplicate identical timestamps keeping the last entry.
	if len(out) > 1 {
		dedup := out[:1]
		for _, c := range out[1:] {
			if c.Timestamp == dedup[len(dedup)-1].Timestamp {
				dedup[len(dedup)-1] = c
			} else {
				dedup = append(dedup, c)
			}
		}
		out = dedup
	}
	return out
}

func alignedBarReturn(bars []types.Candle, targetTS int64) (float64, bool) {
	for i := 1; i < len(bars); i++ {
		if bars[i].Timestamp == targetTS && bars[i-1].Close > 0 && bars[i].Close > 0 {
			return (bars[i].Close - bars[i-1].Close) / bars[i-1].Close * 100.0, true
		}
	}
	return 0, false
}

func isUSDTPerp(sym string) bool {
	return strings.HasSuffix(sym, ":USDT") && strings.Contains(sym, "/USDT:")
}

func isStablecoinBase(sym string) bool {
	base := sym
	if idx := strings.Index(base, "/"); idx > 0 {
		base = base[:idx]
	}
	_, ok := stablecoinBases[strings.ToUpper(strings.TrimSpace(base))]
	return ok
}

func tickerQuoteVol(t *types.Ticker) float64 {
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

func tickerOI(t *types.Ticker, lastPrice float64) (oiUSD, oiBase float64) {
	if t == nil {
		return 0, 0
	}
	if t.OpenInterest != nil && *t.OpenInterest > 0 {
		oiBase = *t.OpenInterest
	}
	if len(t.Info) > 0 {
		if v := utils.FirstFloat(t.Info, []string{"openInterestValue"}); v != nil && *v > 0 {
			oiUSD = *v
		}
	}
	if oiUSD <= 0 && oiBase > 0 && lastPrice > 0 {
		oiUSD = oiBase * lastPrice
	}
	return oiUSD, oiBase
}

func candleQuoteVol(c types.Candle) float64 {
	if c.QuoteVol > 0 {
		return c.QuoteVol
	}
	if c.Volume > 0 && c.Close > 0 {
		return c.Volume * c.Close
	}
	return c.Volume
}

func medianCandleQuoteVol(candles []types.Candle) float64 {
	if len(candles) == 0 {
		return 0
	}
	vals := make([]float64, 0, len(candles))
	for _, c := range candles {
		if v := candleQuoteVol(c); v > 0 {
			vals = append(vals, v)
		}
	}
	if len(vals) == 0 {
		return 0
	}
	sort.Float64s(vals)
	mid := len(vals) / 2
	if len(vals)%2 == 1 {
		return vals[mid]
	}
	return 0.5 * (vals[mid-1] + vals[mid])
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
