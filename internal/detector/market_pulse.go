package detector

import (
	"context"
	"log/slog"
	"math"
	"sort"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

const marketPulseSymbol = "MARKET"

// Fixed observation windows. The detector always computes 60s/180s/300s
// returns; these are algorithm constants, not configuration.
const (
	impulseWindowSeconds = 60
	trendWindowSeconds   = 300
	stressWindowSeconds  = 60
)

// eventWindowSeconds reports the real observation window per event type.
func eventWindowSeconds(eventType string) int {
	switch eventType {
	case "market_trend":
		return trendWindowSeconds
	case "market_stress":
		return stressWindowSeconds
	default:
		return impulseWindowSeconds
	}
}

// MarketPulseDetector aggregates primary-exchange tickers into a market-level
// state machine (QUIET / IMPULSE / TRENDING / STRESS / DECAY).
//
// OnTicker only updates caches. Snapshot evaluation runs on an interval
// (or via EvaluateAt for tests).
type MarketPulseDetector struct {
	cfg types.MarketPulseConfig
	log *slog.Logger

	mu sync.RWMutex

	symbols  map[string]*mpSymbolSeries
	eligible map[string]struct{}

	state      types.MarketState
	stateSince float64
	// activeDir is "up" or "down" while in impulse/trend/stress.
	activeDir string

	// Rolling confirmation samples for impulse / trend direction.
	impulseSamples []conditionSample
	trendSamples   []conditionSample

	// Decay / quiet bookkeeping.
	decaySince      float64
	decayActive     bool
	quietResetSince float64

	// Universe change protection window.
	universeChangedAt float64

	lastEmitted map[string]float64
	lastSnap    types.MarketSnapshot

	// lastGateLog / lastHeartbeat throttle INFO noise in production shadow.
	lastGateLog    float64
	lastGateReason string
	lastHeartbeat  float64

	// pendingOutcomes tracks post-event median extension for Phase 4 tuning.
	pendingOutcomes []pendingOutcome

	// Data-health alerting. A detector that has gone blind looks exactly like a
	// calm market from the outside, so an outage must announce itself.
	unhealthySince float64
	healthAlerted  bool

	events chan types.AnomalyEvent

	// nowFunc is overridable in tests (unix seconds, float).
	nowFunc func() float64
}

// outcomeHorizons are seconds after an event at which median extension is recorded.
var outcomeHorizons = []int{60, 180, 300, 900}

const (
	// volSampleIntervalSeconds spaces volatility samples so that consecutive
	// 60s returns do not overlap.
	volSampleIntervalSeconds = 60
	// volWindowSamples is the rolling history behind the sigma estimate
	// (30 non-overlapping minutes).
	volWindowSamples = 30
	// volMinSamples is the history required before a z-score is trustworthy.
	// Below this the detector reports z as unavailable rather than inventing a
	// number.
	volMinSamples = 10
)

// pendingOutcome accumulates post-event market performance for calibration.
type pendingOutcome struct {
	eventTS     float64
	eventType   string
	direction   string
	eventPrices map[string]float64
	horizons    map[int]float64 // seconds after event -> median return pct from event
	mfe         float64         // max favorable extension (signed by direction)
	mae         float64         // max adverse extension
	maxBreadth  float64
	reversed    bool
	activeUntil float64 // last time still in same-direction active state
}

type mpPricePoint struct {
	ts    float64
	price float64
}

const defaultMPRingCap = 916

// mpPointRing is a fixed-capacity circular buffer of mpPricePoint ordered by
// ascending timestamp.
type mpPointRing struct {
	buf   []mpPricePoint
	head  int
	count int
}

func newMPPointRing(capacity int) mpPointRing {
	if capacity < 16 {
		capacity = 16
	}
	return mpPointRing{
		buf: make([]mpPricePoint, capacity),
	}
}

func (r *mpPointRing) len() int {
	return r.count
}

func (r *mpPointRing) at(i int) mpPricePoint {
	idx := r.head + i
	if idx >= len(r.buf) {
		idx -= len(r.buf)
	}
	return r.buf[idx]
}

func (r *mpPointRing) ptrAt(i int) *mpPricePoint {
	idx := r.head + i
	if idx >= len(r.buf) {
		idx -= len(r.buf)
	}
	return &r.buf[idx]
}

func (r *mpPointRing) last() mpPricePoint {
	return r.at(r.count - 1)
}

func (r *mpPointRing) setLast(p mpPricePoint) {
	*r.ptrAt(r.count - 1) = p
}

func (r *mpPointRing) pushBack(p mpPricePoint) {
	if len(r.buf) == 0 {
		r.buf = make([]mpPricePoint, defaultMPRingCap)
	}
	if r.count < len(r.buf) {
		idx := r.head + r.count
		if idx >= len(r.buf) {
			idx -= len(r.buf)
		}
		r.buf[idx] = p
		r.count++
		return
	}
	r.buf[r.head] = p
	r.head++
	if r.head == len(r.buf) {
		r.head = 0
	}
}

func (r *mpPointRing) pruneBefore(cut float64) {
	for r.count > 0 && r.buf[r.head].ts < cut {
		r.head++
		if r.head == len(r.buf) {
			r.head = 0
		}
		r.count--
	}
	if r.count == 0 {
		r.head = 0
	}
}

type mpSymbolSeries struct {
	points      mpPointRing
	lastSeen    float64
	warmupSince float64
	// lastRecordedSec buckets to at most one sample per second.
	lastRecordedSec int64
	// volSamples holds completed, NON-OVERLAPPING 60s returns used to estimate
	// this symbol's own volatility. The previous design updated an EWMA of
	// squared returns on every tick, which meant the estimator was dominated by
	// the very observation it was asked to normalize: sigma tracked |ret| and z
	// collapsed to ±1 for every symbol in every event. Sampling once per window
	// keeps the scale independent of the observation being scored.
	volSamples []float64
	// lastVolSample is the timestamp of the most recent volatility sample.
	lastVolSample float64
}

type conditionSample struct {
	ts  float64
	dir string // "up", "down", or ""
	ok  bool
}

// NewMarketPulseDetector builds a detector from config. Defaults are filled
// for zero-value fields so unit tests can pass partial configs.
func NewMarketPulseDetector(cfg types.MarketPulseConfig) *MarketPulseDetector {
	cfg = normalizeMarketPulseConfig(cfg)
	d := &MarketPulseDetector{
		cfg:         cfg,
		log:         slog.Default().With("detector", "market_pulse"),
		symbols:     make(map[string]*mpSymbolSeries),
		eligible:    make(map[string]struct{}),
		state:       types.MarketStateQuiet,
		lastEmitted: make(map[string]float64),
		events:      make(chan types.AnomalyEvent, 64),
		nowFunc:     func() float64 { return float64(time.Now().UnixMilli()) / 1000 },
	}
	return d
}

func normalizeMarketPulseConfig(cfg types.MarketPulseConfig) types.MarketPulseConfig {
	if cfg.SnapshotIntervalSeconds <= 0 {
		cfg.SnapshotIntervalSeconds = 5
	}
	if cfg.FreshnessSeconds <= 0 {
		// OKX tickers often skip quiet symbols for >10s; 30s is the practical floor.
		cfg.FreshnessSeconds = 30
	}
	if cfg.MaxLookupGapSeconds <= 0 {
		cfg.MaxLookupGapSeconds = 15
	}
	if cfg.WarmupSeconds <= 0 {
		cfg.WarmupSeconds = 300
	}
	if cfg.HistoryRetentionSeconds <= 0 {
		cfg.HistoryRetentionSeconds = 900
	}
	if cfg.MinFreshRatio <= 0 {
		cfg.MinFreshRatio = 0.80
	}
	if cfg.MinValidSymbols <= 0 {
		cfg.MinValidSymbols = 15
	}
	if cfg.NoiseReturnPct <= 0 {
		cfg.NoiseReturnPct = 0.08
	}
	if len(cfg.PrimarySymbols) == 0 {
		cfg.PrimarySymbols = []string{"BTC/USDT:USDT", "ETH/USDT:USDT"}
	}
	if cfg.Volatility.EWMAAlpha <= 0 {
		cfg.Volatility.EWMAAlpha = 0.10
	}
	if cfg.Volatility.FloorPct <= 0 {
		cfg.Volatility.FloorPct = 0.03
	}
	if cfg.Impulse.MinBreadth <= 0 {
		cfg.Impulse.MinBreadth = 0.65
	}
	if cfg.Impulse.MinMedianReturnPct <= 0 {
		cfg.Impulse.MinMedianReturnPct = 0.18
	}
	if cfg.Impulse.MinMedianZ <= 0 {
		cfg.Impulse.MinMedianZ = 1.5
	}
	if cfg.Impulse.ConfirmationSamples <= 0 {
		cfg.Impulse.ConfirmationSamples = 3
	}
	if cfg.Impulse.ConfirmationWindowSamples <= 0 {
		cfg.Impulse.ConfirmationWindowSamples = 4
	}
	if cfg.Trend.MinBreadth <= 0 {
		cfg.Trend.MinBreadth = 0.60
	}
	if cfg.Trend.MinMedianReturnPct <= 0 {
		cfg.Trend.MinMedianReturnPct = 0.45
	}
	if cfg.Trend.MinPersistSeconds <= 0 {
		cfg.Trend.MinPersistSeconds = 180
	}
	if cfg.Trend.ConfirmationSamples <= 0 {
		cfg.Trend.ConfirmationSamples = 5
	}
	if cfg.Trend.ConfirmationWindowSamples <= 0 {
		cfg.Trend.ConfirmationWindowSamples = 6
	}
	if cfg.Stress.MinBreadth <= 0 {
		cfg.Stress.MinBreadth = 0.80
	}
	if cfg.Stress.MinMedianReturnPct <= 0 {
		cfg.Stress.MinMedianReturnPct = 0.35
	}
	if cfg.Stress.MinMedianZ <= 0 {
		cfg.Stress.MinMedianZ = 2.5
	}
	if cfg.DataHealthAlertSeconds == 0 {
		cfg.DataHealthAlertSeconds = 900
	}
	if cfg.MaxAlertsPerDay == 0 {
		cfg.MaxAlertsPerDay = 6
	}
	if cfg.Decay.MaxBreadth <= 0 {
		cfg.Decay.MaxBreadth = 0.50
	}
	if cfg.Decay.MaxMedianReturnPct <= 0 {
		cfg.Decay.MaxMedianReturnPct = 0.08
	}
	if cfg.Decay.PersistSeconds <= 0 {
		cfg.Decay.PersistSeconds = 60
	}
	if cfg.Decay.QuietResetSeconds <= 0 {
		cfg.Decay.QuietResetSeconds = 60
	}
	if cfg.Leaders.Limit <= 0 {
		cfg.Leaders.Limit = 5
	}
	if cfg.CooldownSeconds <= 0 {
		cfg.CooldownSeconds = 600
	}
	if cfg.StressCooldownSeconds <= 0 {
		cfg.StressCooldownSeconds = 300
	}
	return cfg
}

// Events returns the anomaly event channel.
func (d *MarketPulseDetector) Events() <-chan types.AnomalyEvent { return d.events }

// State returns the current market state (thread-safe).
func (d *MarketPulseDetector) State() types.MarketState {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.state
}

// LastSnapshot returns the most recent computed snapshot.
func (d *MarketPulseDetector) LastSnapshot() types.MarketSnapshot {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.lastSnap
}

// ShadowMode reports whether the detector is in shadow (log-only delivery) mode.
func (d *MarketPulseDetector) ShadowMode() bool {
	return d.cfg.ShadowMode
}

// UpdateUniverse replaces the eligible symbol set. New symbols start a warmup
// window; removed symbols leave history until retention pruning.
func (d *MarketPulseDetector) UpdateUniverse(symbols []string) {
	now := d.nowFunc()
	d.mu.Lock()
	defer d.mu.Unlock()

	oldN := len(d.eligible)
	next := make(map[string]struct{}, len(symbols))
	warmup := 0
	for _, s := range symbols {
		if s == "" {
			continue
		}
		next[s] = struct{}{}
		if _, ok := d.eligible[s]; !ok {
			// New eligible member.
			ser := d.symbols[s]
			if ser == nil {
				ser = &mpSymbolSeries{
					points:      newMPPointRing(d.ringCapacity()),
					warmupSince: now,
				}
				d.symbols[s] = ser
			} else if ser.warmupSince == 0 {
				ser.warmupSince = now
			}
			warmup++
		}
	}
	d.eligible = next
	// Protect transitions only when replacing a non-empty universe (refresh churn).
	if oldN > 0 {
		d.universeChangedAt = now
	}
	d.log.Info("market universe updated",
		"old", oldN, "new", len(next), "warmup", warmup)
}

// OnTicker records a primary-exchange ticker into the rolling history.
// exchange is accepted for API clarity; caller must already filter to primary.
func (d *MarketPulseDetector) OnTicker(_ context.Context, ticker types.Ticker) {
	if ticker.LastPrice == nil || *ticker.LastPrice <= 0 || ticker.Symbol == "" {
		return
	}
	now := d.nowFunc()
	price := *ticker.LastPrice

	d.mu.Lock()
	defer d.mu.Unlock()

	ser := d.symbols[ticker.Symbol]
	if ser == nil {
		// Accept ticks even before universe marks eligibility so history is ready.
		ser = &mpSymbolSeries{
			points:      newMPPointRing(d.ringCapacity()),
			warmupSince: now,
		}
		d.symbols[ticker.Symbol] = ser
	}

	sec := int64(now)
	switch {
	case ser.points.len() > 0 && now < ser.points.last().ts:
		// Out-of-order tick (tests / rare WS reorder): upsert by timestamp order.
		upsertPricePoint(ser, now, price)
	case ser.lastRecordedSec == sec && ser.points.len() > 0:
		// Update last point in the same second.
		ser.points.setLast(mpPricePoint{ts: now, price: price})
	default:
		ser.points.pushBack(mpPricePoint{ts: now, price: price})
		ser.lastRecordedSec = sec
	}
	if now >= ser.lastSeen {
		ser.lastSeen = now
	}
	if ser.warmupSince == 0 {
		ser.warmupSince = now
	}

	// Sample one non-overlapping 60s return per window for the volatility
	// estimate. Sampling per tick would fold the current observation into its
	// own denominator (see mpSymbolSeries.volSamples).
	if now-ser.lastVolSample >= volSampleIntervalSeconds {
		if ret, ok := seriesReturn(ser, now, 60, float64(d.cfg.MaxLookupGapSeconds)); ok {
			if len(ser.volSamples) < volWindowSamples {
				if ser.volSamples == nil {
					ser.volSamples = make([]float64, 0, volWindowSamples)
				}
				ser.volSamples = append(ser.volSamples, ret)
			} else {
				copy(ser.volSamples, ser.volSamples[1:])
				ser.volSamples[volWindowSamples-1] = ret
			}
			ser.lastVolSample = now
		}
	}

	d.pruneSeriesLocked(ser, now)
}

func (d *MarketPulseDetector) ringCapacity() int {
	capN := d.cfg.HistoryRetentionSeconds + 16
	if capN < 16 {
		capN = 16
	}
	return capN
}

// Start runs the snapshot evaluation loop until ctx is cancelled.
func (d *MarketPulseDetector) Start(ctx context.Context) {
	if !d.cfg.Enabled {
		return
	}
	interval := time.Duration(d.cfg.SnapshotIntervalSeconds) * time.Second
	t := time.NewTicker(interval)
	defer t.Stop()

	// Initial evaluation after a short delay is fine; wait for first tick.
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			d.EvaluateAt(d.nowFunc())
		}
	}
}

// EvaluateAt computes a snapshot at the given timestamp and advances the
// state machine. Safe for concurrent use with OnTicker.
func (d *MarketPulseDetector) EvaluateAt(now float64) *types.MarketSnapshot {
	if !d.cfg.Enabled {
		return nil
	}

	snap := d.computeSnapshot(now)

	d.mu.Lock()
	defer d.mu.Unlock()
	d.lastSnap = snap
	d.advanceStateLocked(now, snap)
	d.updateOutcomesLocked(now, snap)
	return &snap
}

// ── Snapshot computation ───────────────────────────────────────

func (d *MarketPulseDetector) computeSnapshot(now float64) types.MarketSnapshot {
	d.mu.RLock()
	defer d.mu.RUnlock()

	cfg := d.cfg
	snap := types.MarketSnapshot{
		Timestamp:       now,
		UniverseSize:    len(d.eligible),
		EligibleSymbols: len(d.eligible),
	}

	if len(d.eligible) == 0 {
		snap.DataOK = false
		snap.GateReason = "empty_universe"
		return snap
	}

	freshN := 0
	type move struct {
		symbol string
		ret60  float64
		ret180 float64
		ret300 float64
		z60    float64
		ok60   bool
		ok180  bool
		ok300  bool
		okZ    bool
	}
	var moves []move

	for sym := range d.eligible {
		ser := d.symbols[sym]
		if ser == nil {
			continue
		}
		if now-ser.lastSeen <= float64(cfg.FreshnessSeconds) && lastPrice(ser) > 0 {
			freshN++
		}
		// Warmup gate.
		if now-ser.warmupSince < float64(cfg.WarmupSeconds) {
			continue
		}
		if lastPrice(ser) <= 0 {
			continue
		}
		if now-ser.lastSeen > float64(cfg.FreshnessSeconds) {
			continue
		}

		m := move{symbol: sym}
		if r, ok := seriesReturn(ser, now, 60, float64(cfg.MaxLookupGapSeconds)); ok {
			m.ret60 = r
			m.ok60 = true
			m.z60, m.okZ = zScore(r, ser, cfg.Volatility)
		}
		if r, ok := seriesReturn(ser, now, 180, float64(cfg.MaxLookupGapSeconds)); ok {
			m.ret180 = r
			m.ok180 = true
		}
		if r, ok := seriesReturn(ser, now, 300, float64(cfg.MaxLookupGapSeconds)); ok {
			m.ret300 = r
			m.ok300 = true
		}
		if m.ok60 {
			moves = append(moves, m)
		}
	}

	snap.FreshRatio = float64(freshN) / float64(len(d.eligible))
	snap.ValidSymbols = len(moves)

	// Coverage floor, checked first because stale feeds are the root cause that
	// also starves the valid-symbol count. Breadth and medians are already
	// computed over the fresh, warmed-up subset only, and every published
	// snapshot carries its own coverage, so this threshold only has to catch a
	// genuinely blind detector — not enforce a quality target.
	if snap.FreshRatio < cfg.MinFreshRatio {
		snap.DataOK = false
		snap.GateReason = "insufficient_fresh_data"
		return snap
	}
	// Sample size is the real statistical requirement for a median/breadth.
	if snap.ValidSymbols < cfg.MinValidSymbols {
		snap.DataOK = false
		snap.GateReason = "insufficient_valid_symbols"
		return snap
	}

	rets60 := make([]float64, 0, len(moves))
	rets180 := make([]float64, 0, len(moves))
	rets300 := make([]float64, 0, len(moves))
	zs := make([]float64, 0, len(moves))
	noise := cfg.NoiseReturnPct
	adv, dec, neu := 0, 0, 0

	for _, m := range moves {
		rets60 = append(rets60, m.ret60)
		// Only symbols with real volatility history contribute to the z median;
		// padding with zeros would drag it toward "normal" and hide extremes.
		if m.okZ {
			zs = append(zs, m.z60)
		}
		if m.ok180 {
			rets180 = append(rets180, m.ret180)
		}
		if m.ok300 {
			rets300 = append(rets300, m.ret300)
		}
		switch {
		case m.ret60 > noise:
			adv++
		case m.ret60 < -noise:
			dec++
		default:
			neu++
		}
	}

	snap.MedianReturn60s = median(rets60)
	snap.MedianReturn180s = median(rets180)
	snap.MedianReturn300s = median(rets300)
	snap.ValidSymbols300s = len(rets300)
	snap.MedianZ60s = median(zs)
	snap.ValidZSymbols = len(zs)
	snap.ZUsable = len(zs) >= cfg.MinValidSymbols
	snap.Advancers = adv
	snap.Decliners = dec
	snap.Neutral = neu
	n := float64(len(moves))
	snap.UpBreadth60s = float64(adv) / n
	snap.DownBreadth60s = float64(dec) / n

	// BTC / ETH returns.
	var btcSym string
	for _, psym := range cfg.PrimarySymbols {
		if r, ok := d.symbolReturnLocked(psym, now, 60); ok {
			v := r
			switch {
			case isBTC(psym):
				snap.BTCReturn60s = &v
				btcSym = psym
			case isETH(psym):
				snap.ETHReturn60s = &v
			}
		}
	}
	// Also try standard symbols if primary list didn't match.
	if snap.BTCReturn60s == nil {
		if r, ok := d.symbolReturnLocked("BTC/USDT:USDT", now, 60); ok {
			v := r
			snap.BTCReturn60s = &v
			btcSym = "BTC/USDT:USDT"
		}
	}
	if snap.ETHReturn60s == nil {
		if r, ok := d.symbolReturnLocked("ETH/USDT:USDT", now, 60); ok {
			v := r
			snap.ETHReturn60s = &v
		}
	}

	// Leaders / laggards ranked by Vasicek-shrunk beta-adjusted residual z-score vs BTC
	// (falling back to cross-sectional median with beta=1.0 if BTC history is absent).
	anchorRet := snap.MedianReturn60s
	hasBTCAnchor := false
	if snap.BTCReturn60s != nil {
		anchorRet = *snap.BTCReturn60s
		hasBTCAnchor = true
	}

	var btcSeries []mpTSReturn
	maxGap := float64(cfg.MaxLookupGapSeconds)
	if hasBTCAnchor && btcSym != "" {
		if btcSer := d.symbols[btcSym]; btcSer != nil {
			minTS := now - float64(cfg.HistoryRetentionSeconds)
			for ts := now; ts-60 >= minTS; ts -= 60 {
				if r, ok := seriesReturn(btcSer, ts, 60, maxGap); ok {
					btcSeries = append(btcSeries, mpTSReturn{ts: ts, ret: r})
				}
			}
		}
	}

	type ranked struct {
		sym   string
		ret   float64
		rel   float64
		z     float64
		score float64
	}
	rankedMoves := make([]ranked, 0, len(moves))
	for _, m := range moves {
		ser := d.symbols[m.symbol]
		beta := 1.0
		if hasBTCAnchor && len(btcSeries) >= 5 && ser != nil {
			beta = vasicekBeta(ser, btcSeries, maxGap)
		}
		sigma := 1.0
		if s, ok := seriesSigma(ser, 0.08); ok {
			sigma = math.Max(s, 0.08)
		}
		resid := m.ret60 - beta*anchorRet
		rankedMoves = append(rankedMoves, ranked{
			sym:   m.symbol,
			ret:   m.ret60,
			rel:   m.ret60 - snap.MedianReturn60s,
			z:     m.z60,
			score: resid / sigma,
		})
	}
	sort.Slice(rankedMoves, func(i, j int) bool {
		if rankedMoves[i].score != rankedMoves[j].score {
			return rankedMoves[i].score > rankedMoves[j].score
		}
		if rankedMoves[i].rel != rankedMoves[j].rel {
			return rankedMoves[i].rel > rankedMoves[j].rel
		}
		return rankedMoves[i].sym < rankedMoves[j].sym
	})
	limit := cfg.Leaders.Limit
	if limit > len(rankedMoves) {
		limit = len(rankedMoves)
	}
	for i := 0; i < limit; i++ {
		r := rankedMoves[i]
		snap.Leaders = append(snap.Leaders, types.SymbolMove{
			Symbol: r.sym, ReturnPct: round(r.ret, 4), RelativePct: round(r.rel, 4), ZScore: round(r.z, 4),
		})
	}
	for i := 0; i < limit; i++ {
		r := rankedMoves[len(rankedMoves)-1-i]
		snap.Laggards = append(snap.Laggards, types.SymbolMove{
			Symbol: r.sym, ReturnPct: round(r.ret, 4), RelativePct: round(r.rel, 4), ZScore: round(r.z, 4),
		})
	}

	snap.DataOK = true
	return snap
}

type mpTSReturn struct {
	ts  float64
	ret float64
}

// vasicekBeta estimates a symbol's 60s return beta against BTC over paired
// timestamps, shrunk 50/50 toward 1.0 and clamped to [0.4, 2.2].
func vasicekBeta(ser *mpSymbolSeries, btcSeries []mpTSReturn, maxGap float64) float64 {
	if ser == nil || len(btcSeries) < 5 {
		return 1.0
	}
	type pair struct{ x, y float64 }
	paired := make([]pair, 0, len(btcSeries))
	for _, bp := range btcSeries {
		if sr, ok := seriesReturn(ser, bp.ts, 60, maxGap); ok {
			paired = append(paired, pair{x: bp.ret, y: sr})
		}
	}
	if len(paired) < 5 {
		return 1.0
	}
	var sumX, sumY float64
	for _, p := range paired {
		sumX += p.x
		sumY += p.y
	}
	n := float64(len(paired))
	meanX := sumX / n
	meanY := sumY / n
	var varX, covXY float64
	for _, p := range paired {
		dx := p.x - meanX
		dy := p.y - meanY
		varX += dx * dx
		covXY += dx * dy
	}
	if varX <= 1e-9 {
		return 1.0
	}
	olsBeta := covXY / varX
	beta := 0.5*olsBeta + 0.5*1.0
	if beta < 0.4 {
		return 0.4
	}
	if beta > 2.2 {
		return 2.2
	}
	return beta
}

func (d *MarketPulseDetector) symbolReturnLocked(sym string, now float64, window int) (float64, bool) {
	ser := d.symbols[sym]
	if ser == nil {
		return 0, false
	}
	return seriesReturn(ser, now, window, float64(d.cfg.MaxLookupGapSeconds))
}

// ── State machine ──────────────────────────────────────────────

func (d *MarketPulseDetector) advanceStateLocked(now float64, snap types.MarketSnapshot) {
	d.updateDataHealthLocked(now, snap)
	if !snap.DataOK {
		// Throttle: log on reason change or every 60s (avoid 5s spam).
		if snap.GateReason != d.lastGateReason || now-d.lastGateLog >= 60 {
			d.log.Info("market snapshot gated", "reason", snap.GateReason,
				"fresh_ratio", round(snap.FreshRatio, 3),
				"valid_symbols", snap.ValidSymbols)
			d.lastGateLog = now
			d.lastGateReason = snap.GateReason
		}
		return
	}
	d.lastGateReason = ""

	// Suppress state transitions solely driven by universe membership churn.
	if d.universeChangedAt > 0 && now-d.universeChangedAt < 60 {
		// Still record samples so confirmation can build after the window.
		d.recordSamplesLocked(now, snap)
		d.log.Debug("market snapshot during universe protect",
			"state", d.state, "fresh_ratio", snap.FreshRatio)
		return
	}

	d.recordSamplesLocked(now, snap)

	// Shadow-friendly heartbeat so operators can see live metrics without DEBUG.
	if now-d.lastHeartbeat >= 60 {
		d.lastHeartbeat = now
		rawDir, rawOK := impulseRawCondition(snap, d.cfg)
		d.log.Info("market snapshot ok",
			"state", d.state,
			"valid", snap.ValidSymbols,
			"fresh", round(snap.FreshRatio, 3),
			"med60", round(snap.MedianReturn60s, 4),
			// medZ alone is ambiguous: 0 could mean "neutral market" or "no z
			// available yet". z_n/z_ok disambiguate it.
			"medZ", round(snap.MedianZ60s, 3),
			"z_n", snap.ValidZSymbols,
			"z_ok", snap.ZUsable,
			"upB", round(snap.UpBreadth60s, 3),
			"downB", round(snap.DownBreadth60s, 3),
			"raw_impulse", rawOK,
			"raw_dir", rawDir,
			"shadow", d.cfg.ShadowMode,
		)
		// Near-miss: high breadth but raw impulse still false — log why.
		if !rawOK && (snap.UpBreadth60s >= d.cfg.Impulse.MinBreadth || snap.DownBreadth60s >= d.cfg.Impulse.MinBreadth) {
			btcV, ethV := 0.0, 0.0
			hasBTC, hasETH := false, false
			if snap.BTCReturn60s != nil {
				btcV, hasBTC = *snap.BTCReturn60s, true
			}
			if snap.ETHReturn60s != nil {
				ethV, hasETH = *snap.ETHReturn60s, true
			}
			d.log.Info("market impulse near-miss",
				"upB", round(snap.UpBreadth60s, 3),
				"downB", round(snap.DownBreadth60s, 3),
				"med60", round(snap.MedianReturn60s, 4),
				"medZ", round(snap.MedianZ60s, 3),
				"z_n", snap.ValidZSymbols,
				"z_ok", snap.ZUsable,
				"btc", round(btcV, 4), "has_btc", hasBTC,
				"eth", round(ethV, 4), "has_eth", hasETH,
				"vol_gate", d.cfg.Volatility.Enabled,
				"need_med", d.cfg.Impulse.MinMedianReturnPct,
				"need_z", d.cfg.Impulse.MinMedianZ,
			)
		}
	}

	impulseDir, impulseOK := d.impulseConfirmedLocked()
	trendDir, trendOK := d.trendConfirmedLocked(now, snap)
	stressDir, stressOK := stressCondition(snap, d.cfg)
	decayOK := d.decayConditionLocked(now, snap)

	from := d.state

	// Stress can overlay / take priority for event emission.
	if stressOK {
		to := types.MarketStateStressUp
		if stressDir == "down" {
			to = types.MarketStateStressDown
		}
		// One market move must produce one notification. Intermediate states on
		// the way to stress are walked silently: emitting the impulse leg too
		// sent two alerts bearing the same timestamp for a single event.
		//
		// From active directional state reverse path: force through DECAY first if opposite.
		if (isTrending(from) || isImpulse(from) || isStress(from)) && d.activeDir != "" && oppositeDir(d.activeDir, stressDir) {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "", false)
			d.transitionLocked(now, stateForImpulse(stressDir), stressDir, snap, "", false)
			d.transitionLocked(now, to, stressDir, snap, "market_stress", true)
			return
		}
		if from != to {
			// Entering stress from quiet passes through impulse semantics so
			// activeDir/state history stay coherent, but only stress notifies.
			if from == types.MarketStateQuiet || from == types.MarketStateDecay {
				d.transitionLocked(now, stateForImpulse(stressDir), stressDir, snap, "", false)
			}
			d.transitionLocked(now, to, stressDir, snap, "market_stress", true)
		} else {
			d.maybeEmitStressLocked(now, stressDir, snap)
		}
		return
	}

	switch from {
	case types.MarketStateQuiet, types.MarketStateDecay:
		if impulseOK {
			// From DECAY, allow impulse in either direction.
			d.transitionLocked(now, stateForImpulse(impulseDir), impulseDir, snap, "market_impulse", true)
			return
		}
		if from == types.MarketStateDecay {
			// Reset to QUIET after quiet period without impulse.
			if d.quietResetSince == 0 {
				d.quietResetSince = now
			} else if now-d.quietResetSince >= float64(d.cfg.Decay.QuietResetSeconds) {
				d.transitionLocked(now, types.MarketStateQuiet, "", snap, "", false)
			}
		}

	case types.MarketStateImpulseUp, types.MarketStateImpulseDown:
		// Opposite strong impulse → decay then reverse.
		if impulseOK && oppositeDir(d.activeDir, impulseDir) {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
			d.transitionLocked(now, stateForImpulse(impulseDir), impulseDir, snap, "market_impulse", true)
			return
		}
		if trendOK && trendDir == d.activeDir {
			d.transitionLocked(now, stateForTrend(trendDir), trendDir, snap, "market_trend", true)
			return
		}
		// Fade back if impulse conditions lost for a while.
		if decayOK {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
		}

	case types.MarketStateTrendingUp, types.MarketStateTrendingDown:
		if impulseOK && oppositeDir(d.activeDir, impulseDir) {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
			d.transitionLocked(now, stateForImpulse(impulseDir), impulseDir, snap, "market_impulse", true)
			return
		}
		if decayOK {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
		}

	case types.MarketStateStressUp, types.MarketStateStressDown:
		// Leave stress into trend/decay based on current conditions.
		if impulseOK && oppositeDir(d.activeDir, impulseDir) {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
			d.transitionLocked(now, stateForImpulse(impulseDir), impulseDir, snap, "market_impulse", true)
			return
		}
		if trendOK && trendDir == d.activeDir {
			d.transitionLocked(now, stateForTrend(trendDir), trendDir, snap, "market_trend", true)
			return
		}
		if decayOK {
			d.transitionLocked(now, types.MarketStateDecay, "", snap, "market_decay", d.cfg.Decay.Notify)
			return
		}
		// Soften stress → impulse same direction when stress no longer holds,
		// holding STRESS for at least 15s to prevent rapid state flapping.
		if !stressOK && (d.stateSince == 0 || now-d.stateSince >= 15) {
			d.transitionLocked(now, stateForImpulse(d.activeDir), d.activeDir, snap, "", false)
		}
	}

	_ = from
}

// updateDataHealthLocked emits an operational alert once the detector has been
// unable to see the market for longer than the configured window, and a
// recovery alert when vision returns. Production ran blind for two days behind
// a freshness gate with nothing to distinguish that from a quiet market.
func (d *MarketPulseDetector) updateDataHealthLocked(now float64, snap types.MarketSnapshot) {
	window := float64(d.cfg.DataHealthAlertSeconds)
	if window <= 0 {
		return
	}

	if snap.DataOK {
		if d.healthAlerted {
			outage := now - d.unhealthySince
			d.emitDataHealthLocked(now, snap, "market_data_recovered", outage)
			d.healthAlerted = false
		}
		d.unhealthySince = 0
		return
	}

	if d.unhealthySince == 0 {
		d.unhealthySince = now
		return
	}
	if !d.healthAlerted && now-d.unhealthySince >= window {
		d.emitDataHealthLocked(now, snap, "market_data_stale", now-d.unhealthySince)
		d.healthAlerted = true
	}
}

func (d *MarketPulseDetector) emitDataHealthLocked(
	now float64,
	snap types.MarketSnapshot,
	eventType string,
	outageSeconds float64,
) {
	sev := types.SeverityHigh
	if eventType == "market_data_recovered" {
		sev = types.SeverityLow
	}
	data := map[string]any{
		"gate_reason":     snap.GateReason,
		"outage_seconds":  round(outageSeconds, 0),
		"coverage":        round(snap.FreshRatio, 4),
		"valid_symbols":   snap.ValidSymbols,
		"universe_size":   snap.EligibleSymbols,
		"min_fresh_ratio": d.cfg.MinFreshRatio,
		"min_valid":       d.cfg.MinValidSymbols,
	}
	d.log.Warn("market data health",
		"event", eventType,
		"outage_seconds", round(outageSeconds, 0),
		"gate_reason", snap.GateReason,
		"coverage", round(snap.FreshRatio, 3),
		"valid", snap.ValidSymbols,
	)
	evt := types.AnomalyEvent{
		Symbol:    marketPulseSymbol,
		EventType: eventType,
		Severity:  sev,
		Data:      data,
		Timestamp: now,
	}
	select {
	case d.events <- evt:
	default:
		d.log.Warn("market_pulse event channel full, dropping health alert",
			"event", eventType)
	}
}

func (d *MarketPulseDetector) recordSamplesLocked(now float64, snap types.MarketSnapshot) {
	dir, ok := impulseRawCondition(snap, d.cfg)
	d.impulseSamples = append(d.impulseSamples, conditionSample{ts: now, dir: dir, ok: ok})
	maxImp := d.cfg.Impulse.ConfirmationWindowSamples
	if len(d.impulseSamples) > maxImp*2 {
		d.impulseSamples = d.impulseSamples[len(d.impulseSamples)-maxImp:]
	}

	tdir, tok := trendRawCondition(snap, d.cfg)
	d.trendSamples = append(d.trendSamples, conditionSample{ts: now, dir: tdir, ok: tok})
	maxTr := d.cfg.Trend.ConfirmationWindowSamples
	if len(d.trendSamples) > maxTr*2 {
		d.trendSamples = d.trendSamples[len(d.trendSamples)-maxTr:]
	}

	// Decay tracking.
	if isTrending(d.state) || isImpulse(d.state) {
		if decayRawCondition(snap, d.cfg, d.activeDir) {
			if !d.decayActive {
				d.decayActive = true
				d.decaySince = now
			}
		} else {
			d.decayActive = false
			d.decaySince = 0
		}
	}
}

func (d *MarketPulseDetector) impulseConfirmedLocked() (string, bool) {
	win := d.cfg.Impulse.ConfirmationWindowSamples
	need := d.cfg.Impulse.ConfirmationSamples
	samples := d.impulseSamples
	if len(samples) < need {
		return "", false
	}
	if len(samples) > win {
		samples = samples[len(samples)-win:]
	}
	up, down := 0, 0
	for _, s := range samples {
		if !s.ok {
			continue
		}
		switch s.dir {
		case "up":
			up++
		case "down":
			down++
		}
	}
	if up >= need && up >= down {
		d.log.Info("market condition met", "direction", "up",
			"confirmations", up, "window", len(samples))
		return "up", true
	}
	if down >= need && down > up {
		d.log.Info("market condition met", "direction", "down",
			"confirmations", down, "window", len(samples))
		return "down", true
	}
	return "", false
}

func (d *MarketPulseDetector) trendConfirmedLocked(now float64, snap types.MarketSnapshot) (string, bool) {
	if d.stateSince > 0 && now-d.stateSince < float64(d.cfg.Trend.MinPersistSeconds) {
		return "", false
	}
	// Must currently satisfy trend raw condition.
	dir, ok := trendRawCondition(snap, d.cfg)
	if !ok {
		return "", false
	}
	win := d.cfg.Trend.ConfirmationWindowSamples
	need := d.cfg.Trend.ConfirmationSamples
	samples := d.trendSamples
	if len(samples) < need {
		return "", false
	}
	if len(samples) > win {
		samples = samples[len(samples)-win:]
	}
	count := 0
	for _, s := range samples {
		if s.ok && s.dir == dir {
			count++
		}
	}
	if count >= need {
		return dir, true
	}
	return "", false
}

func (d *MarketPulseDetector) decayConditionLocked(now float64, snap types.MarketSnapshot) bool {
	if !d.cfg.Decay.Enabled {
		return false
	}
	if !isImpulse(d.state) && !isTrending(d.state) && !isStress(d.state) {
		return false
	}
	if !d.decayActive {
		return false
	}
	return now-d.decaySince >= float64(d.cfg.Decay.PersistSeconds)
}

func (d *MarketPulseDetector) transitionLocked(
	now float64,
	to types.MarketState,
	dir string,
	snap types.MarketSnapshot,
	eventType string,
	emit bool,
) {
	from := d.state
	if from == to {
		return
	}
	d.state = to
	d.stateSince = now
	if dir != "" {
		d.activeDir = dir
	}
	if to == types.MarketStateQuiet || to == types.MarketStateDecay {
		if to == types.MarketStateQuiet {
			d.activeDir = ""
			d.quietResetSince = 0
		}
		d.decayActive = false
		d.decaySince = 0
		if to == types.MarketStateDecay {
			d.quietResetSince = now
		}
	}

	d.log.Info("market state changed",
		"from", from, "to", to, "direction", dir,
		"median_return_60s", round(snap.MedianReturn60s, 4),
		"breadth_up", round(snap.UpBreadth60s, 3),
		"breadth_down", round(snap.DownBreadth60s, 3),
		"shadow", d.cfg.ShadowMode,
	)

	if !emit || eventType == "" {
		return
	}
	// Decay notify is optional.
	if eventType == "market_decay" && !d.cfg.Decay.Notify {
		d.log.Info("market event gated", "reason", "decay_notify_disabled", "event", eventType)
		return
	}
	d.emitLocked(now, eventType, dir, from, to, snap)
}

func (d *MarketPulseDetector) maybeEmitStressLocked(now float64, dir string, snap types.MarketSnapshot) {
	key := "market_stress:" + dir
	last := d.lastEmitted[key]
	if last > 0 && now-last < float64(d.cfg.StressCooldownSeconds) {
		d.log.Info("market event gated", "reason", "cooldown", "event", "market_stress")
		return
	}
	d.emitLocked(now, "market_stress", dir, d.state, d.state, snap)
}

func (d *MarketPulseDetector) emitLocked(
	now float64,
	eventType, dir string,
	from, to types.MarketState,
	snap types.MarketSnapshot,
) {
	// Cooldown for same event+direction across state transitions (e.g.,
	// STRESS -> IMPULSE -> STRESS within StressCooldownSeconds).
	// market_decay retains same-state cooldown only so state-change decays still emit if enabled.
	key := eventType + ":" + dir
	last := d.lastEmitted[key]
	cd := float64(d.cfg.CooldownSeconds)
	if eventType == "market_stress" {
		cd = float64(d.cfg.StressCooldownSeconds)
	}
	if eventType != "market_decay" {
		if last > 0 && now-last < cd {
			d.log.Info("market event gated", "reason", "cooldown", "event", eventType)
			return
		}
	} else if from == to && last > 0 && now-last < cd {
		d.log.Info("market event gated", "reason", "cooldown", "event", eventType)
		return
	}

	breadth := snap.UpBreadth60s
	if dir == "down" {
		breadth = snap.DownBreadth60s
	}

	leaders := make([]string, 0, len(snap.Leaders))
	leaderDetail := make([]map[string]any, 0, len(snap.Leaders))
	for _, m := range snap.Leaders {
		leaders = append(leaders, m.Symbol)
		leaderDetail = append(leaderDetail, map[string]any{
			"symbol": m.Symbol, "return_pct": m.ReturnPct, "relative_pct": m.RelativePct, "z_score": m.ZScore,
		})
	}
	laggards := make([]string, 0, len(snap.Laggards))
	laggardDetail := make([]map[string]any, 0, len(snap.Laggards))
	for _, m := range snap.Laggards {
		laggards = append(laggards, m.Symbol)
		laggardDetail = append(laggardDetail, map[string]any{
			"symbol": m.Symbol, "return_pct": m.ReturnPct, "relative_pct": m.RelativePct, "z_score": m.ZScore,
		})
	}

	data := map[string]any{
		"direction":              dir,
		"state_from":             string(from),
		"state_to":               string(to),
		"window_seconds":         eventWindowSeconds(eventType),
		"median_return_60s_pct":  round(snap.MedianReturn60s, 4),
		"median_return_300s_pct": round(snap.MedianReturn300s, 4),
		"median_z_60s":           round(snap.MedianZ60s, 4),
		"breadth":                round(breadth, 4),
		"up_breadth":             round(snap.UpBreadth60s, 4),
		"down_breadth":           round(snap.DownBreadth60s, 4),
		"advancers":              snap.Advancers,
		"decliners":              snap.Decliners,
		"neutral":                snap.Neutral,
		"valid_symbols":          snap.ValidSymbols,
		"fresh_ratio":            round(snap.FreshRatio, 4),
		"coverage":               round(snap.FreshRatio, 4),
		"universe_size":          snap.EligibleSymbols,
		"z_usable":               snap.ZUsable,
		"valid_z_symbols":        snap.ValidZSymbols,
		"leaders":                leaders,
		"laggards":               laggards,
		"leaders_detail":         leaderDetail,
		"laggards_detail":        laggardDetail,
		"shadow_mode":            d.cfg.ShadowMode,
	}
	if snap.BTCReturn60s != nil {
		data["btc_return_pct"] = round(*snap.BTCReturn60s, 4)
	}
	if snap.ETHReturn60s != nil {
		data["eth_return_pct"] = round(*snap.ETHReturn60s, 4)
	}

	sev := types.SeverityHigh
	if eventType == "market_trend" {
		sev = types.SeverityMedium
	}
	if eventType == "market_decay" {
		sev = types.SeverityLow
	}

	evt := types.AnomalyEvent{
		Symbol:    marketPulseSymbol,
		EventType: eventType,
		Severity:  sev,
		Data:      data,
		Timestamp: now,
	}

	select {
	case d.events <- evt:
		d.lastEmitted[key] = now
		d.log.Info("market event emitted",
			"event", eventType, "direction", dir,
			"from", from, "to", to, "shadow", d.cfg.ShadowMode)
		d.trackOutcomeLocked(now, eventType, dir)
	default:
		d.log.Warn("market_pulse event channel full, dropping event",
			"event", eventType)
	}
}

// trackOutcomeLocked starts Phase 4 post-event performance tracking.
func (d *MarketPulseDetector) trackOutcomeLocked(now float64, eventType, dir string) {
	switch eventType {
	case "market_impulse", "market_trend", "market_stress":
	default:
		return
	}
	if dir == "" {
		return
	}
	prices := make(map[string]float64, len(d.eligible))
	for sym := range d.eligible {
		if px := lastPrice(d.symbols[sym]); px > 0 {
			prices[sym] = px
		}
	}
	if len(prices) == 0 {
		return
	}
	d.pendingOutcomes = append(d.pendingOutcomes, pendingOutcome{
		eventTS:     now,
		eventType:   eventType,
		direction:   dir,
		eventPrices: prices,
		horizons:    make(map[int]float64, len(outcomeHorizons)),
		activeUntil: now,
	})
	if len(d.pendingOutcomes) > 32 {
		d.pendingOutcomes = append([]pendingOutcome(nil), d.pendingOutcomes[len(d.pendingOutcomes)-32:]...)
	}
}

// updateOutcomesLocked fills horizon samples and emits market_outcome when done.
func (d *MarketPulseDetector) updateOutcomesLocked(now float64, snap types.MarketSnapshot) {
	if len(d.pendingOutcomes) == 0 {
		return
	}
	remaining := d.pendingOutcomes[:0]
	for i := range d.pendingOutcomes {
		po := d.pendingOutcomes[i]

		// Sample only while prices are fresh: during a data outage the last
		// known prices are stale and would fabricate flat horizon returns.
		// (FreshRatio is the right gate here — outcome sampling reads current
		// prices, unlike the state machine which also needs valid 60s
		// lookbacks.) Missed horizons stay absent and are reported as null.
		if snap.EligibleSymbols > 0 && snap.FreshRatio >= d.cfg.MinFreshRatio {
			medianRet := d.medianReturnFromPricesLocked(po.eventPrices)

			// Signed extension: positive = favorable for the event direction.
			signed := medianRet
			if po.direction == "down" {
				signed = -medianRet
			}
			if signed > po.mfe {
				po.mfe = signed
			}
			if adverse := -signed; adverse > po.mae {
				po.mae = adverse
			}

			breadth := snap.UpBreadth60s
			if po.direction == "down" {
				breadth = snap.DownBreadth60s
			}
			if breadth > po.maxBreadth {
				po.maxBreadth = breadth
			}

			if po.direction == "up" && snap.DownBreadth60s >= 0.55 && snap.MedianReturn60s < 0 {
				po.reversed = true
			}
			if po.direction == "down" && snap.UpBreadth60s >= 0.55 && snap.MedianReturn60s > 0 {
				po.reversed = true
			}

			if (isImpulse(d.state) || isTrending(d.state) || isStress(d.state)) && d.activeDir == po.direction {
				po.activeUntil = now
			}

			elapsed := now - po.eventTS
			for _, h := range outcomeHorizons {
				if _, ok := po.horizons[h]; ok {
					continue
				}
				if elapsed >= float64(h) {
					po.horizons[h] = round(medianRet, 4)
				}
			}
		}

		elapsed := now - po.eventTS
		_, done15m := po.horizons[900]
		if done15m || elapsed > 1200 {
			d.emitOutcomeLocked(now, po)
			continue
		}
		remaining = append(remaining, po)
	}
	d.pendingOutcomes = remaining
}

func (d *MarketPulseDetector) medianReturnFromPricesLocked(eventPrices map[string]float64) float64 {
	rets := make([]float64, 0, len(eventPrices))
	for sym, p0 := range eventPrices {
		if p0 <= 0 {
			continue
		}
		px := lastPrice(d.symbols[sym])
		if px <= 0 {
			continue
		}
		rets = append(rets, (px/p0-1)*100)
	}
	return median(rets)
}

func (d *MarketPulseDetector) emitOutcomeLocked(now float64, po pendingOutcome) {
	trendDur := po.activeUntil - po.eventTS
	if trendDur < 0 {
		trendDur = 0
	}
	// Impulse precision: +5m extension same direction >= 0.20%.
	ret5m, ok5m := po.horizons[300]
	// Trend precision uses +15m (proxy for 10m) same direction >= 0.30%.
	ret15m, ok15m := po.horizons[900]
	var impulseOK, trendOK bool
	switch po.direction {
	case "up":
		impulseOK = ok5m && ret5m >= 0.20
		trendOK = ok15m && ret15m >= 0.30
	case "down":
		impulseOK = ok5m && ret5m <= -0.20
		trendOK = ok15m && ret15m <= -0.30
	}

	// Missed horizons (data outage during the window) are reported as null,
	// never as a fabricated 0 return.
	horizonVal := func(h int) any {
		if v, ok := po.horizons[h]; ok {
			return v
		}
		return nil
	}

	data := map[string]any{
		"source_event":      po.eventType,
		"direction":         po.direction,
		"event_ts":          po.eventTS,
		"median_return_1m":  horizonVal(60),
		"median_return_3m":  horizonVal(180),
		"median_return_5m":  horizonVal(300),
		"median_return_15m": horizonVal(900),
		"mfe":               round(po.mfe, 4),
		"mae":               round(po.mae, 4),
		"max_breadth":       round(po.maxBreadth, 4),
		"trend_duration_s":  round(trendDur, 1),
		"reversed":          po.reversed,
		"impulse_precision": impulseOK,
		"trend_precision":   trendOK,
		"shadow_mode":       d.cfg.ShadowMode,
	}
	d.log.Info("market outcome",
		"source_event", po.eventType,
		"direction", po.direction,
		"ret_1m", po.horizons[60],
		"ret_3m", po.horizons[180],
		"ret_5m", po.horizons[300],
		"ret_15m", po.horizons[900],
		"mfe", round(po.mfe, 4),
		"mae", round(po.mae, 4),
		"max_breadth", round(po.maxBreadth, 4),
		"reversed", po.reversed,
		"impulse_precision", impulseOK,
		"trend_precision", trendOK,
	)
	evt := types.AnomalyEvent{
		Symbol:    marketPulseSymbol,
		EventType: "market_outcome",
		Severity:  types.SeverityLow,
		Data:      data,
		Timestamp: now,
	}
	select {
	case d.events <- evt:
	default:
		d.log.Warn("market_pulse event channel full, dropping outcome")
	}
}

// ── Condition helpers ──────────────────────────────────────────

func impulseRawCondition(snap types.MarketSnapshot, cfg types.MarketPulseConfig) (string, bool) {
	if !snap.DataOK {
		return "", false
	}
	upOK := snap.UpBreadth60s >= cfg.Impulse.MinBreadth &&
		snap.MedianReturn60s >= cfg.Impulse.MinMedianReturnPct
	downOK := snap.DownBreadth60s >= cfg.Impulse.MinBreadth &&
		snap.MedianReturn60s <= -cfg.Impulse.MinMedianReturnPct

	// Apply the z gate only when enough symbols have real volatility history.
	// Without ZUsable the median z is an artifact of a handful of series, and
	// gating on it would silently block every move (the failure that made this
	// gate get switched off in production).
	if cfg.Volatility.Enabled && snap.ZUsable {
		if upOK && snap.MedianZ60s < cfg.Impulse.MinMedianZ {
			upOK = false
		}
		if downOK && snap.MedianZ60s > -cfg.Impulse.MinMedianZ {
			downOK = false
		}
	}

	if cfg.RequirePrimaryConfirmation {
		if upOK && !primaryConfirms(snap, "up") {
			upOK = false
		}
		if downOK && !primaryConfirms(snap, "down") {
			downOK = false
		}
	}

	switch {
	case upOK && !downOK:
		return "up", true
	case downOK && !upOK:
		return "down", true
	case upOK && downOK:
		// Prefer the side with larger median magnitude.
		if snap.MedianReturn60s >= 0 {
			return "up", true
		}
		return "down", true
	default:
		return "", false
	}
}

func trendRawCondition(snap types.MarketSnapshot, cfg types.MarketPulseConfig) (string, bool) {
	if !snap.DataOK {
		return "", false
	}
	// The 300s median can come from a much smaller subset than the 60s
	// ValidSymbols count (history gaps, universe churn); require the same
	// minimum sample size before trusting it.
	if snap.ValidSymbols300s < cfg.MinValidSymbols {
		return "", false
	}
	upOK := snap.UpBreadth60s >= cfg.Trend.MinBreadth &&
		snap.MedianReturn300s >= cfg.Trend.MinMedianReturnPct
	downOK := snap.DownBreadth60s >= cfg.Trend.MinBreadth &&
		snap.MedianReturn300s <= -cfg.Trend.MinMedianReturnPct
	switch {
	case upOK && !downOK:
		return "up", true
	case downOK && !upOK:
		return "down", true
	default:
		return "", false
	}
}

func stressCondition(snap types.MarketSnapshot, cfg types.MarketPulseConfig) (string, bool) {
	if !snap.DataOK {
		return "", false
	}
	upOK := snap.UpBreadth60s >= cfg.Stress.MinBreadth &&
		snap.MedianReturn60s >= cfg.Stress.MinMedianReturnPct
	downOK := snap.DownBreadth60s >= cfg.Stress.MinBreadth &&
		snap.MedianReturn60s <= -cfg.Stress.MinMedianReturnPct
	if cfg.Volatility.Enabled && snap.ZUsable {
		if upOK && snap.MedianZ60s < cfg.Stress.MinMedianZ {
			upOK = false
		}
		if downOK && snap.MedianZ60s > -cfg.Stress.MinMedianZ {
			downOK = false
		}
	}
	switch {
	case upOK && !downOK:
		return "up", true
	case downOK && !upOK:
		return "down", true
	default:
		return "", false
	}
}

func decayRawCondition(snap types.MarketSnapshot, cfg types.MarketPulseConfig, activeDir string) bool {
	if !snap.DataOK {
		return false
	}
	// Breadth collapse in active direction, or median near zero, or reverse breadth high.
	var activeBreadth float64
	var reverseBreadth float64
	switch activeDir {
	case "up":
		activeBreadth = snap.UpBreadth60s
		reverseBreadth = snap.DownBreadth60s
	case "down":
		activeBreadth = snap.DownBreadth60s
		reverseBreadth = snap.UpBreadth60s
	default:
		activeBreadth = math.Max(snap.UpBreadth60s, snap.DownBreadth60s)
		reverseBreadth = math.Min(snap.UpBreadth60s, snap.DownBreadth60s)
	}
	if activeBreadth < cfg.Decay.MaxBreadth {
		return true
	}
	if math.Abs(snap.MedianReturn60s) <= cfg.Decay.MaxMedianReturnPct {
		return true
	}
	if reverseBreadth > 0.45 {
		return true
	}
	return false
}

func primaryConfirms(snap types.MarketSnapshot, dir string) bool {
	check := func(v *float64) bool {
		if v == nil {
			return false
		}
		if dir == "up" {
			return *v > 0
		}
		return *v < 0
	}
	return check(snap.BTCReturn60s) || check(snap.ETHReturn60s)
}

func stateForImpulse(dir string) types.MarketState {
	if dir == "down" {
		return types.MarketStateImpulseDown
	}
	return types.MarketStateImpulseUp
}

func stateForTrend(dir string) types.MarketState {
	if dir == "down" {
		return types.MarketStateTrendingDown
	}
	return types.MarketStateTrendingUp
}

func isImpulse(s types.MarketState) bool {
	return s == types.MarketStateImpulseUp || s == types.MarketStateImpulseDown
}

func isTrending(s types.MarketState) bool {
	return s == types.MarketStateTrendingUp || s == types.MarketStateTrendingDown
}

func isStress(s types.MarketState) bool {
	return s == types.MarketStateStressUp || s == types.MarketStateStressDown
}

func oppositeDir(a, b string) bool {
	return a != "" && b != "" && a != b
}

// ── Series helpers ─────────────────────────────────────────────

func lastPrice(ser *mpSymbolSeries) float64 {
	if ser == nil || ser.points.len() == 0 {
		return 0
	}
	return ser.points.last().price
}

// seriesReturn returns pct return over windowSeconds ending at now.
func seriesReturn(ser *mpSymbolSeries, now float64, windowSeconds int, maxGap float64) (float64, bool) {
	if ser == nil || ser.points.len() == 0 {
		return 0, false
	}
	// Current price: latest point at or before now (not necessarily last append).
	cur, ok := lookupPrice(&ser.points, now, maxGap)
	if !ok || cur <= 0 {
		// Allow current point slightly ahead of now within 1s for float noise.
		cur, ok = lookupPrice(&ser.points, now+1, maxGap+1)
		if !ok || cur <= 0 {
			return 0, false
		}
	}
	target := now - float64(windowSeconds)
	past, ok := lookupPrice(&ser.points, target, maxGap)
	if !ok || past <= 0 {
		return 0, false
	}
	return (cur/past - 1) * 100, true
}

// lookupPrice finds the price at or before target within maxGap using binary
// search over the sorted ring buffer.
func lookupPrice(points *mpPointRing, target, maxGap float64) (float64, bool) {
	if points == nil || points.count == 0 {
		return 0, false
	}
	// Find the first index with p.ts > target (upper bound).
	lo, hi := 0, points.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if points.at(mid).ts <= target {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo == 0 {
		return 0, false
	}
	best := points.at(lo - 1)
	if target-best.ts > maxGap {
		return 0, false
	}
	return best.price, true
}

// upsertPricePoint inserts or updates a point in the ring buffer keeping
// logical timestamps sorted.
func upsertPricePoint(ser *mpSymbolSeries, ts, price float64) {
	r := &ser.points
	if len(r.buf) == 0 {
		r.buf = make([]mpPricePoint, defaultMPRingCap)
	}
	sec := int64(ts)
	// Binary search for the first logical index where int64(p.ts) >= sec.
	lo, hi := 0, r.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if int64(r.at(mid).ts) < sec {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < r.count && int64(r.at(lo).ts) == sec {
		p := r.ptrAt(lo)
		p.price = price
		p.ts = ts
		return
	}
	if lo == r.count {
		r.pushBack(mpPricePoint{ts: ts, price: price})
		ser.lastRecordedSec = sec
		return
	}
	// Insert at logical index lo.
	if r.count < len(r.buf) {
		r.count++
		for j := r.count - 1; j > lo; j-- {
			*r.ptrAt(j) = r.at(j - 1)
		}
		*r.ptrAt(lo) = mpPricePoint{ts: ts, price: price}
		return
	}
	// Ring is full: if lo == 0, the point is older than all retained points.
	if lo == 0 {
		return
	}
	// Drop logical element 0 (oldest) and shift [1..lo-1] left by one.
	for j := 0; j < lo-1; j++ {
		*r.ptrAt(j) = r.at(j + 1)
	}
	*r.ptrAt(lo - 1) = mpPricePoint{ts: ts, price: price}
}

func (d *MarketPulseDetector) pruneSeriesLocked(ser *mpSymbolSeries, now float64) {
	cut := now - float64(d.cfg.HistoryRetentionSeconds)
	if ser.points.len() == 0 {
		return
	}
	ser.points.pruneBefore(cut)
}

// seriesSigma estimates a symbol's 60s return volatility from completed,
// non-overlapping samples. It reports false when the history is too short, so
// callers treat the z-score as unavailable instead of fabricating one.
func seriesSigma(ser *mpSymbolSeries, floor float64) (float64, bool) {
	if ser == nil || len(ser.volSamples) < volMinSamples {
		return 0, false
	}
	// Root-mean-square around zero: 60s returns are approximately zero-mean and
	// it is the magnitude of the move that matters here.
	var sum float64
	for _, r := range ser.volSamples {
		sum += r * r
	}
	sigma := math.Sqrt(sum / float64(len(ser.volSamples)))
	if sigma < floor {
		sigma = floor
	}
	return sigma, true
}

// zScore normalizes a 60s return by the symbol's own recent volatility, and
// reports whether the estimate is backed by enough history to be meaningful.
func zScore(ret float64, ser *mpSymbolSeries, vol types.MarketPulseVolatilityConfig) (float64, bool) {
	floor := vol.FloorPct
	if floor <= 0 {
		floor = 0.03
	}
	sigma, ok := seriesSigma(ser, floor)
	if !ok || sigma <= 0 {
		return 0, false
	}
	return ret / sigma, true
}

// median returns the median of a float slice (NaN/Inf filtered).
func median(vals []float64) float64 {
	clean := make([]float64, 0, len(vals))
	for _, v := range vals {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			continue
		}
		clean = append(clean, v)
	}
	n := len(clean)
	if n == 0 {
		return 0
	}
	sort.Float64s(clean)
	if n%2 == 1 {
		return clean[n/2]
	}
	return (clean[n/2-1] + clean[n/2]) / 2
}

func isBTC(sym string) bool {
	return sym == "BTC/USDT:USDT" || sym == "BTC/USDT" || sym == "BTC"
}

func isETH(sym string) bool {
	return sym == "ETH/USDT:USDT" || sym == "ETH/USDT" || sym == "ETH"
}

// SetNowFunc overrides the clock (tests only).
func (d *MarketPulseDetector) SetNowFunc(fn func() float64) {
	if fn != nil {
		d.nowFunc = fn
	}
}
