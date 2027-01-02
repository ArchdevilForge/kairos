package opportunity

import (
	"context"
	"fmt"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cycle"
	"github.com/ArchdevilForge/kairos/internal/ranker"
	"github.com/ArchdevilForge/kairos/internal/types"
	"golang.org/x/sync/errgroup"
)

const defaultEnrichMaxConcurrency = 6

// OHLCVFetcher is the exchange surface needed for cycle enrichment.
type OHLCVFetcher interface {
	FetchOHLCV(ctx context.Context, symbol, timeframe string, limit int, beforeMs int64) ([]types.Candle, error)
}

// EnrichConfig controls auto ticket generation after a pulse.
type EnrichConfig struct {
	Timeframes   []string
	BarLimit     int
	MaxSymbols   int
	MarketSymbol string
	Timeout      time.Duration
	MinQuoteVol  float64
	// AssumeSpreadOK is test/shadow-only when no L2 feed exists.
	// Production must leave false (fail closed on unmeasured spread).
	AssumeSpreadOK bool
	// WatchInterval re-checks for post-pulse pullback until SessionTTL.
	WatchInterval time.Duration
	// RequireInSessionPullback: pullback extreme must also be after pulse.
	RequireInSessionPullback bool
}

// DefaultEnrichConfig returns production fail-closed defaults.
func DefaultEnrichConfig() EnrichConfig {
	return EnrichConfig{
		Timeframes:               []string{"1d", "4h", "15m", "5m"},
		BarLimit:                 90,
		MaxSymbols:               3,
		MarketSymbol:             "BTC/USDT:USDT",
		Timeout:                  20 * time.Second,
		MinQuoteVol:              1_000_000,
		AssumeSpreadOK:           false,
		WatchInterval:            5 * time.Minute,
		RequireInSessionPullback: true, // leader_pullback_v1: first pullback after pulse
	}
}

// EnrichRequest is pulse + OHLCV fetch → tickets.
type EnrichRequest struct {
	Event   types.AnomalyEvent
	Fetcher OHLCVFetcher
	Config  EnrichConfig
	Equity  float64

	// Phase 2c/2d optional causal season inputs (shadow advisory only).
	SeasonRegime           types.SeasonRegime
	UniverseBars5m         map[string][]cycle.SeasonBar5m
	UniverseBars5mSnapshot func() map[string][]cycle.SeasonBar5m
	UniverseFunding        map[string]map[int64]float64
}

// EnrichAndEvaluate fetches OHLCV, measures features, detects pullback trigger, attaches tickets.
func (s *Service) EnrichAndEvaluate(ctx context.Context, req EnrichRequest) (EvaluateResult, error) {
	var empty EvaluateResult
	if s == nil || !s.cfg.Enabled || req.Fetcher == nil {
		return empty, nil
	}
	cfg := req.Config
	if len(cfg.Timeframes) == 0 {
		cfg.Timeframes = DefaultEnrichConfig().Timeframes
	}
	if cfg.BarLimit <= 0 {
		cfg.BarLimit = 90
	}
	if cfg.MaxSymbols <= 0 {
		cfg.MaxSymbols = 3
	}
	if cfg.MarketSymbol == "" {
		cfg.MarketSymbol = "BTC/USDT:USDT"
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 20 * time.Second
	}
	if cfg.MinQuoteVol <= 0 {
		cfg.MinQuoteVol = 1_000_000
	}
	if req.Equity > 0 {
		s.cfg.Equity = req.Equity
	}

	dir := pulseDirectionFromEvent(req.Event)
	state := pulseStateFromEvent(req.Event)
	eventID := req.Event.EventID
	if eventID == "" {
		eventID = fmt.Sprintf("%s-%.0f", req.Event.EventType, req.Event.Timestamp)
	}

	// soft list from pulse for symbol order only
	softInputs := RankInputsFromPulse(req.Event)
	if len(softInputs) == 0 {
		return empty, nil
	}
	var orderedSyms []string
	for _, c := range ranker.Rank(softInputs, ranker.SoftConfig()) {
		orderedSyms = append(orderedSyms, c.Symbol)
		if len(orderedSyms) >= cfg.MaxSymbols {
			break
		}
	}
	// prefer side order
	switch dir {
	case types.CycleDirectionUp:
		orderedSyms = nil
		for _, c := range ranker.RankLong(softInputs, ranker.SoftConfig()) {
			orderedSyms = append(orderedSyms, c.Symbol)
			if len(orderedSyms) >= cfg.MaxSymbols {
				break
			}
		}
	case types.CycleDirectionDown:
		orderedSyms = nil
		for _, c := range ranker.RankShort(softInputs, ranker.SoftConfig()) {
			orderedSyms = append(orderedSyms, c.Symbol)
			if len(orderedSyms) >= cfg.MaxSymbols {
				break
			}
		}
	}

	bySoft := map[string]ranker.Input{}
	for _, in := range softInputs {
		bySoft[in.Symbol] = in
	}

	fetchCtx, cancel := context.WithTimeout(ctx, cfg.Timeout)
	defer cancel()

	// Cap total concurrent exchange REST requests across timeframes and candidates.
	sem := make(chan struct{}, defaultEnrichMaxConcurrency)

	marketCycle, _, err := s.buildSymbolCycleWithSem(fetchCtx, req.Fetcher, cfg.MarketSymbol, cfg, sem)
	if err != nil {
		s.log.Warn("market cycle fetch failed", "error", err, "symbol", cfg.MarketSymbol)
		return empty, fmt.Errorf("market cycle: %w", err)
	}

	pulseAt := int64(req.Event.Timestamp)
	if pulseAt > 1_000_000_000_000 {
		pulseAt = pulseAt / 1000
	}
	median := 0.0
	if len(softInputs) > 0 {
		median = softInputs[0].MarketMedianChange
	}

	type candidateOutcome struct {
		hasCycle  bool
		symCycle  types.CycleMap
		ready     bool
		rankInput ranker.Input
		entry     float64
		stop      float64
		inval     []string
		trigAt    int64
	}

	outcomes := make([]candidateOutcome, len(orderedSyms))
	var candGroup errgroup.Group
	for idx, sym := range orderedSyms {
		idx, sym := idx, sym
		candGroup.Go(func() error {
			base := bySoft[sym]
			symCycle, candles5m, err := s.buildSymbolCycleWithSem(fetchCtx, req.Fetcher, sym, cfg, sem)
			if err != nil {
				s.log.Warn("symbol cycle fetch failed", "symbol", sym, "error", err)
				return nil
			}
			out := candidateOutcome{
				hasCycle: true,
				symCycle: symCycle,
			}

			// Reuse already-fetched closed 5m bars from buildSymbolCycle when present;
			// only fetch 5m separately if custom Timeframes omitted "5m".
			if len(candles5m) == 0 {
				raw5m, err := fetchOHLCVBounded(fetchCtx, req.Fetcher, sym, "5m", cfg.BarLimit, 0, sem)
				if err != nil || len(raw5m) < 30 {
					s.log.Warn("trigger bars missing", "symbol", sym, "error", err)
					outcomes[idx] = out
					return nil
				}
				candles5m = raw5m[:len(raw5m)-1]
			} else if len(candles5m) < 29 {
				s.log.Warn("trigger bars missing", "symbol", sym, "bars", len(candles5m))
				outcomes[idx] = out
				return nil
			}

			trig := DetectPullbackTrigger(dir, candles5m, TriggerOpts{
				MinRestartAt:             pulseAt,
				MinPullbackAt:            pulseAt,
				RequireInSessionPullback: cfg.RequireInSessionPullback,
			})
			if !trig.OK {
				s.log.Info("pullback trigger not matched", "symbol", sym, "failures", trig.Failures)
				outcomes[idx] = out
				return nil
			}

			// measure quote volume proxy from recent 5m notional
			qVol := measureQuoteVolume(candles5m)
			liqOK := qVol >= cfg.MinQuoteVol

			in := ranker.Input{
				Symbol:             sym,
				ChangePct:          base.ChangePct,
				MarketMedianChange: median,
				BTCChange:          base.BTCChange,
				BTCChangeSet:       base.BTCChangeSet,
				QuoteVolume:        qVol,
				MinLiquidity:       cfg.MinQuoteVol,
				DataOK:             true,
				LiquidityMeasured:  true,
				LiquidityOK:        liqOK,
				SpreadMeasured:     cfg.AssumeSpreadOK,
				SpreadOK:           cfg.AssumeSpreadOK,
				PullbackMeasured:   dir != types.CycleDirectionDown,
				PullbackDepthPct:   trig.PullbackDepthPct,
				ReboundMeasured:    dir == types.CycleDirectionDown,
				ReboundPct:         trig.ReboundPct,
				RoomMeasured:       true,
				RoomUpPct:          0,
				RoomDownPct:        0,
			}
			if n, ok := symCycle.Nodes["1d"]; ok {
				in.RoomUpPct = n.RoomUpPct
				in.RoomDownPct = n.RoomDownPct
			}
			if !liqOK {
				s.log.Info("liquidity fail closed", "symbol", sym, "quote_vol", qVol)
				outcomes[idx] = out
				return nil
			}
			if !in.SpreadMeasured {
				s.log.Info("spread unmeasured fail closed", "symbol", sym)
				outcomes[idx] = out
				return nil
			}

			out.ready = true
			out.rankInput = in
			out.entry = trig.Entry
			out.stop = trig.Stop
			out.inval = trig.Invalidations
			out.trigAt = trig.EntryTriggeredAt
			outcomes[idx] = out
			return nil
		})
	}
	_ = candGroup.Wait()

	symbolCycles := map[string]types.CycleMap{}
	invalidations := map[string][]string{}
	structureOK := map[string]bool{}
	entryPx := map[string]float64{}
	stopPx := map[string]float64{}
	triggeredAt := map[string]int64{}
	rankInputs := make([]ranker.Input, 0, len(orderedSyms))

	for idx, sym := range orderedSyms {
		out := outcomes[idx]
		if out.hasCycle {
			symbolCycles[sym] = out.symCycle
		}
		if !out.ready {
			continue
		}
		entryPx[sym] = out.entry
		stopPx[sym] = out.stop
		invalidations[sym] = out.inval
		structureOK[sym] = true
		triggeredAt[sym] = out.trigAt
		rankInputs = append(rankInputs, out.rankInput)
	}

	if len(rankInputs) == 0 {
		return empty, nil
	}

	var seasonTimeline map[int64]cycle.SeasonObservation
	if len(req.UniverseBars5m) >= cycle.DefaultSeasonMinValidSymbols {
		seasonTimeline = cycle.BuildCausalSeasonTimeline(req.UniverseBars5m, req.UniverseFunding)
	}

	created := int64(req.Event.Timestamp)
	if created <= 0 {
		created = time.Now().Unix()
	}
	res, err := s.EvaluateOrAttach(EvaluateRequest{
		EventID:        eventID,
		CreatedAt:      created,
		SignalAt:       created,
		PulseState:     state,
		PulseDirection: dir,
		MarketCycle:    marketCycle,
		SymbolCycles:   symbolCycles,
		RankInputs:     rankInputs,
		Invalidations:  invalidations,
		StructureValid: structureOK,
		EntryPrice:     entryPx,
		StopPrice:      stopPx,
		TriggeredAt:    triggeredAt,
		SeasonRegime:   req.SeasonRegime,
		SeasonTimeline: seasonTimeline,
	})
	return res, err
}

func measureQuoteVolume(candles []types.Candle) float64 {
	if len(candles) == 0 {
		return 0
	}
	// last 24 bars of 5m ≈ 2h notional proxy; scale toward 24h-ish *12 for gate ballpark
	n := 24
	if len(candles) < n {
		n = len(candles)
	}
	var sum float64
	for i := len(candles) - n; i < len(candles); i++ {
		sum += candles[i].Close * candles[i].Volume
	}
	// crude 24h extrapolation from 2h window
	return sum * (24.0 / (float64(n) * 5.0 / 60.0))
}

func fetchOHLCVBounded(
	ctx context.Context,
	fetch OHLCVFetcher,
	symbol, tf string,
	limit int,
	beforeMs int64,
	sem chan struct{},
) ([]types.Candle, error) {
	if sem != nil {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return fetch.FetchOHLCV(ctx, symbol, tf, limit, beforeMs)
}

// buildSymbolCycle is a Service method so CycleService hysteresis is not shared via globals.
func (s *Service) buildSymbolCycle(ctx context.Context, fetch OHLCVFetcher, symbol string, cfg EnrichConfig) (types.CycleMap, []types.Candle, error) {
	return s.buildSymbolCycleWithSem(ctx, fetch, symbol, cfg, nil)
}

func (s *Service) buildSymbolCycleWithSem(
	ctx context.Context,
	fetch OHLCVFetcher,
	symbol string,
	cfg EnrichConfig,
	sem chan struct{},
) (types.CycleMap, []types.Candle, error) {
	series := make([]cycle.Series, len(cfg.Timeframes))
	closeTSs := make([]int64, len(cfg.Timeframes))
	closedByTF := make([][]types.Candle, len(cfg.Timeframes))

	g, gctx := errgroup.WithContext(ctx)
	if sem == nil {
		g.SetLimit(defaultEnrichMaxConcurrency)
	}
	for i, tf := range cfg.Timeframes {
		i, tf := i, tf
		g.Go(func() error {
			candles, err := fetchOHLCVBounded(gctx, fetch, symbol, tf, cfg.BarLimit, 0, sem)
			if err != nil {
				return fmt.Errorf("%s %s: %w", symbol, tf, err)
			}
			if len(candles) < 41 {
				return fmt.Errorf("%s %s: need >=41 bars got %d", symbol, tf, len(candles))
			}
			// drop potentially forming last bar
			candles = candles[:len(candles)-1]
			closes := make([]float64, len(candles))
			highs := make([]float64, len(candles))
			lows := make([]float64, len(candles))
			vols := make([]float64, len(candles))
			for j, c := range candles {
				closes[j], highs[j], lows[j], vols[j] = c.Close, c.High, c.Low, c.Volume
			}
			last := candles[len(candles)-1]
			openTS := normTS(last.Timestamp)
			closeTS := barCloseUnix(openTS, tf)
			closeTSs[i] = closeTS
			closedByTF[i] = candles
			series[i] = cycle.Series{
				Timeframe:        tf,
				Role:             roleForTimeframe(tf),
				LastBarUnix:      openTS,
				LastBarCloseUnix: closeTS,
				Closes:           closes,
				Highs:            highs,
				Lows:             lows,
				Volumes:          vols,
			}
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return types.CycleMap{}, nil, err
	}

	var asOf int64
	var closed5m []types.Candle
	for i, tf := range cfg.Timeframes {
		if closeTSs[i] > asOf {
			asOf = closeTSs[i]
		}
		if tf == "5m" {
			closed5m = closedByTF[i]
		}
	}

	// legacy climate unknown — do not invent summer
	var legacy types.MarketPhase
	if s != nil && s.cycles != nil {
		return s.cycles.Map(symbol, asOf, legacy, series), closed5m, nil
	}
	return cycle.MapStateless(symbol, asOf, legacy, series), closed5m, nil
}

// barCloseUnix assumes exchange timestamps are bar *open* times.
func barCloseUnix(openUnix int64, tf string) int64 {
	if openUnix <= 0 {
		return 0
	}
	sec := int64(300) // default 5m
	switch tf {
	case "1m", "1M":
		sec = 60
	case "5m", "5M":
		sec = 300
	case "15m", "15M":
		sec = 900
	case "1h", "1H":
		sec = 3600
	case "4h", "4H":
		sec = 14400
	case "1d", "1D":
		sec = 86400
	}
	return openUnix + sec
}

func roleForTimeframe(tf string) types.TimeframeRole {
	switch tf {
	case "1d", "1D", "4h", "4H":
		return types.TimeframeRoleContext
	case "1h", "1H", "15m", "15M":
		return types.TimeframeRoleSetup
	case "5m", "5M":
		return types.TimeframeRoleTrigger
	default:
		return types.TimeframeRoleSetup
	}
}
