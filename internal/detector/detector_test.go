package detector

import (
	"context"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestNewPriceVelocityDetector_Defaults(t *testing.T) {
	t.Parallel()
	d := NewPriceVelocityDetector(types.PriceVelocityConfig{Enabled: true})
	if !d.enabled {
		t.Fatal("expected enabled")
	}
	if len(d.windows) != 3 {
		t.Fatalf("windows: got %d", len(d.windows))
	}
	if d.cooldown != 60*time.Second {
		t.Fatalf("cooldown: %v", d.cooldown)
	}
}

func TestPriceVelocityDetector_OnTickerNilPrice(t *testing.T) {
	t.Parallel()
	d := NewPriceVelocityDetector(types.PriceVelocityConfig{Enabled: true})
	d.OnTicker(context.Background(), types.Ticker{Symbol: "BTC/USDT:USDT"})
	select {
	case <-d.Events():
		t.Fatal("unexpected event")
	default:
	}
}

func TestFuturesMetricsDetector_OpenInterestChange(t *testing.T) {
	t.Parallel()
	d := NewFuturesMetricsDetector(types.FuturesMetricsConfig{
		Enabled: true,
		OpenInterest: types.OIConfig{
			Enabled:           true,
			MinChangePct:      5.0,
			MinNotifyInterval: "0s",
		},
	})
	ctx := context.Background()
	d.OnMetricsUpdate(ctx, "BTC/USDT:USDT", 65000, fptr(1000), nil)
	d.OnMetricsUpdate(ctx, "BTC/USDT:USDT", 65000, fptr(1100), nil)

	select {
	case evt := <-d.Events():
		if evt.EventType != "open_interest_change" {
			t.Fatalf("event type: %q", evt.EventType)
		}
	case <-time.After(time.Second):
		t.Fatal("expected open_interest_change event")
	}
}

func TestFuturesMetricsDetector_FundingRateAnomaly(t *testing.T) {
	t.Parallel()
	d := NewFuturesMetricsDetector(types.FuturesMetricsConfig{
		Enabled: true,
		FundingRate: types.FundingRateConfig{
			Enabled:           true,
			AbsRateThreshold:  0.0005,
			MinChangeAbs:      0.0003,
			MinNotifyInterval: "0s",
		},
	})
	ctx := context.Background()
	d.OnMetricsUpdate(ctx, "ETH/USDT:USDT", 3200, nil, fptr(0.0001))
	d.OnMetricsUpdate(ctx, "ETH/USDT:USDT", 3200, nil, fptr(0.001))

	select {
	case evt := <-d.Events():
		if evt.EventType != "funding_rate_anomaly" {
			t.Fatalf("event type: %q", evt.EventType)
		}
	case <-time.After(time.Second):
		t.Fatal("expected funding_rate_anomaly event")
	}
}

func TestLongShortRatioDetector_EmitsOnExtreme(t *testing.T) {
	t.Parallel()
	d := NewLongShortRatioDetector(types.LongShortRatioConfig{
		Enabled:           true,
		AbsThreshold:      80,
		MinNotifyInterval: "0s",
	})
	d.OnLSSnapshot("BTC/USDT:USDT", 85, 15)
	select {
	case evt := <-d.Events():
		if evt.EventType != "long_short_ratio" {
			t.Fatalf("event type: %q", evt.EventType)
		}
	case <-time.After(time.Second):
		t.Fatal("expected long_short_ratio event")
	}
}

func TestLiquidationDetector_EmitsOnThreshold(t *testing.T) {
	t.Parallel()
	d := NewLiquidationDetector(types.LiquidationConfig{
		Enabled:           true,
		AbsThresholdUsd:   500_000,
		MinNotifyInterval: "0s",
	})
	d.OnLiquidationSnapshot("BTC/USDT:USDT", 2_000_000, 1_500_000, 500_000)
	select {
	case evt := <-d.Events():
		if evt.EventType != "liquidation" {
			t.Fatalf("event type: %q", evt.EventType)
		}
	case <-time.After(time.Second):
		t.Fatal("expected liquidation event")
	}
}

func TestResonanceScorer_MultiDimension(t *testing.T) {
	t.Parallel()
	rs := NewResonanceScorer(types.ResonanceScorerConfig{
		Enabled:         true,
		MinScore:        55,
		MinDimensions:   2,
		WindowSeconds:   300,
		CooldownSeconds: 0,
	})
	now := float64(time.Now().UnixMilli()) / 1000
	rs.OnEvent(types.AnomalyEvent{
		Symbol: "BTC/USDT:USDT", EventType: "price_velocity",
		Severity: types.SeverityHigh, Timestamp: now,
		Data: map[string]any{"change_pct": 2.5, "zscore": 5.0},
	})
	rs.OnEvent(types.AnomalyEvent{
		Symbol: "BTC/USDT:USDT", EventType: "volume_spike",
		Severity: types.SeverityHigh, Timestamp: now,
		Data: map[string]any{"volume_ratio": 8.0, "zscore": 5.5},
	})
	select {
	case re := <-rs.Events():
		if re.DimensionCount < 2 {
			t.Fatalf("dimensions: %d", re.DimensionCount)
		}
		if re.SignalScore < 55 {
			t.Fatalf("score: %v", re.SignalScore)
		}
	case <-time.After(time.Second):
		t.Fatal("expected resonance event")
	}
}

func TestNewEvent(t *testing.T) {
	t.Parallel()
	evt := NewEvent("BTC/USDT:USDT", "price_velocity", "HIGH", map[string]any{"x": 1})
	if evt.Symbol != "BTC/USDT:USDT" || evt.EventType != "price_velocity" {
		t.Fatalf("unexpected event: %+v", evt)
	}
	if evt.Timestamp <= 0 {
		t.Fatal("timestamp missing")
	}
}

func fptr(v float64) *float64 { return &v }

// The spike ratio must be push-frequency invariant: the same underlying
// volume flow sampled at 2s vs 10s intervals should produce ~the same ratio.
func TestVolumeSpike_RatioIndependentOfPushFrequency(t *testing.T) {
	t.Parallel()
	ratioFor := func(tickInterval float64) float64 {
		d := NewVolumeSpikeDetector(types.VolumeSpikeConfig{
			Enabled: true, Multiplier: 3.0, WindowMinutes: 10, MinHistorySeconds: 60,
		})
		now := 100000.0
		start := now - 660 // 11 minutes of history
		// Baseline flow: 100 quote/s. Last minute: 500 quote/s (5x spike).
		cum := 0.0
		var pts []volPoint
		for ts := start; ts <= now; ts += tickInterval {
			rate := 100.0
			if ts > now-60 {
				rate = 500.0
			}
			cum += rate * tickInterval
			pts = append(pts, volPoint{ts: ts, vol: cum})
		}
		d.volumeHistory["X/USDT:USDT"] = pts
		d.lastPrice["X/USDT:USDT"] = 1
		d.checkSpike("X/USDT:USDT", now)
		select {
		case evt := <-d.Events():
			r, _ := evt.Data["ratio"].(float64)
			return r
		default:
			t.Fatalf("expected spike event at interval %v", tickInterval)
			return 0
		}
	}

	fast := ratioFor(2)
	slow := ratioFor(10)
	if fast <= 0 || slow <= 0 {
		t.Fatalf("ratios: fast=%v slow=%v", fast, slow)
	}
	diff := fast - slow
	if diff < 0 {
		diff = -diff
	}
	if diff/slow > 0.15 {
		t.Fatalf("ratio depends on push frequency: fast=%v slow=%v", fast, slow)
	}
}

// Absent optional metrics must not fabricate detector input.
func TestFuturesMetrics_NilMetricsProduceNoEvents(t *testing.T) {
	t.Parallel()
	d := NewFuturesMetricsDetector(types.FuturesMetricsConfig{
		Enabled:      true,
		OpenInterest: types.OIConfig{Enabled: true, MinChangePct: 5},
		FundingRate:  types.FundingRateConfig{Enabled: true, AbsRateThreshold: 0.0005},
	})
	ctx := context.Background()
	// Exchange reports neither OI nor funding: nothing may be recorded/emitted.
	d.OnMetricsUpdate(ctx, "BTC/USDT:USDT", 65000, nil, nil)
	d.OnMetricsUpdate(ctx, "BTC/USDT:USDT", 65000, nil, nil)
	select {
	case evt := <-d.Events():
		t.Fatalf("unexpected event from absent metrics: %+v", evt)
	default:
	}
	// A real funding zero is an observation, not an anomaly by itself.
	d.OnMetricsUpdate(ctx, "BTC/USDT:USDT", 65000, nil, fptr(0))
	select {
	case evt := <-d.Events():
		t.Fatalf("real zero funding must not alert: %+v", evt)
	default:
	}
}

type mockScreenerFetcher struct {
	name    string
	tickers map[string]*types.Ticker
	bars    map[string][]types.Candle
}

func (m *mockScreenerFetcher) Name() string { return m.name }

func (m *mockScreenerFetcher) FetchTickers(_ context.Context) (map[string]*types.Ticker, error) {
	return m.tickers, nil
}

func (m *mockScreenerFetcher) FetchOHLCV(_ context.Context, symbol, timeframe string, _ int, _ int64) ([]types.Candle, error) {
	return m.bars[symbol+"|"+timeframe], nil
}

func makeSyntheticBars(startTS, stepSec int64, count int, base, stepDelta, rangeWidth, quoteVol float64) []types.Candle {
	out := make([]types.Candle, count)
	for i := 0; i < count; i++ {
		c := base + float64(i)*stepDelta
		out[i] = types.Candle{
			Timestamp: startTS + int64(i)*stepSec,
			Open:      c - rangeWidth*0.2,
			High:      c + rangeWidth,
			Low:       c - rangeWidth,
			Close:     c,
			Volume:    quoteVol / c,
			QuoteVol:  quoteVol,
		}
	}
	return out
}

func TestSymbolSector(t *testing.T) {
	t.Parallel()
	cases := map[string]string{
		"BTC/USDT:USDT": "Major",
		"SOL/USDT:USDT": "L1",
		"ARB/USDT":      "L2",
		"DOGEUSDT":      "Meme",
		"TAO/USDT:USDT": "AI",
		"AAVE/USDT":     "DeFi",
		"ONDO/USDT":     "RWA",
		"LINK/USDT":     "Infra",
		"UNKNOWN/USDT":  "",
	}
	for sym, want := range cases {
		if got := SymbolSector(sym); got != want {
			t.Fatalf("SymbolSector(%q) = %q, want %q", sym, got, want)
		}
	}
}

func TestScreenerEngine_EndToEndAndHelpers(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Hour)
	evalTS := now.Unix()
	bars4hBTC := makeSyntheticBars(evalTS-60*screener4hSec, screener4hSec, 60, 90000, 100, 400, 50_000_000)
	bars1dBTC := makeSyntheticBars(evalTS-120*screener1dSec, screener1dSec, 120, 75000, 150, 800, 200_000_000)
	bars4hSOL := makeSyntheticBars(evalTS-60*screener4hSec, screener4hSec, 60, 180, 0.8, 0.8, 25_000_000)
	bars1dSOL := makeSyntheticBars(evalTS-120*screener1dSec, screener1dSec, 120, 120, 0.9, 1.5, 80_000_000)
	bars4hETH := makeSyntheticBars(evalTS-60*screener4hSec, screener4hSec, 60, 3200, 10, 15, 35_000_000)
	bars1dETH := makeSyntheticBars(evalTS-120*screener1dSec, screener1dSec, 120, 2500, 8, 25, 120_000_000)

	fetcher := &mockScreenerFetcher{
		name: "bybit",
		tickers: map[string]*types.Ticker{
			"BTC/USDT:USDT":  {Symbol: "BTC/USDT:USDT", LastPrice: fptr(95900), QuoteVolume: fptr(800_000_000), ChangePct: fptr(1.2), OpenInterest: fptr(300_000_000), FundingRate: fptr(0.0001)},
			"ETH/USDT:USDT":  {Symbol: "ETH/USDT:USDT", LastPrice: fptr(3790), QuoteVolume: fptr(400_000_000), ChangePct: fptr(1.8), OpenInterest: fptr(150_000_000), FundingRate: fptr(0.0001)},
			"SOL/USDT:USDT":  {Symbol: "SOL/USDT:USDT", LastPrice: fptr(227), QuoteVolume: fptr(300_000_000), ChangePct: fptr(6.5), OpenInterest: fptr(90_000_000), FundingRate: fptr(0.00012)},
			"USDC/USDT:USDT": {Symbol: "USDC/USDT:USDT", LastPrice: fptr(1.0), QuoteVolume: fptr(500_000_000), ChangePct: fptr(0.0), OpenInterest: fptr(50_000_000)},
		},
		bars: map[string][]types.Candle{
			"BTC/USDT:USDT|4h": bars4hBTC,
			"BTC/USDT:USDT|1d": bars1dBTC,
			"ETH/USDT:USDT|4h": bars4hETH,
			"ETH/USDT:USDT|1d": bars1dETH,
			"SOL/USDT:USDT|4h": bars4hSOL,
			"SOL/USDT:USDT|1d": bars1dSOL,
		},
	}

	eng := NewScreenerEngine(ScreenerDeps{
		FetchOIHistory: func(_ context.Context, _, _ string, _ int) ([]ScreenerOIPoint, error) {
			return []ScreenerOIPoint{
				{TimestampSec: evalTS - 24*3600, OI: 100},
				{TimestampSec: evalTS - 4*3600, OI: 108},
				{TimestampSec: evalTS - 3600, OI: 112},
				{TimestampSec: evalTS, OI: 115},
			}, nil
		},
		GetWatchlist:  func(context.Context) map[string]bool { return map[string]bool{"SOL/USDT:USDT": true} },
		GetPulseState: func() types.MarketState { return types.MarketStateQuiet },
	})

	snap := eng.Get(context.Background(), fetcher, true)
	if snap.Error != "" || len(snap.Items) < 2 {
		t.Fatalf("screener scan failed: err=%q items=%d", snap.Error, len(snap.Items))
	}
	cached := eng.Get(context.Background(), fetcher, false)
	if cached.Stale || len(cached.Items) != len(snap.Items) {
		t.Fatalf("expected fresh SWR cache hit: stale=%v len=%d", cached.Stale, len(cached.Items))
	}

	oi1h := computeOIDeltaPct([]ScreenerOIPoint{{TimestampSec: evalTS - 3600, OI: 100}, {TimestampSec: evalTS, OI: 106}}, screenerOI1hMinAgeSec, screenerOI1hMaxAgeSec)
	oi4h := computeOIDeltaPct([]ScreenerOIPoint{{TimestampSec: evalTS - 4*3600, OI: 100}, {TimestampSec: evalTS, OI: 109}}, screenerOI4hMinAgeSec, screenerOI4hMaxAgeSec)
	oi24h := computeOIDeltaPct([]ScreenerOIPoint{{TimestampSec: evalTS - 24*3600, OI: 100}, {TimestampSec: evalTS, OI: 120}}, screenerOI24hMinAgeSec, screenerOI24hMaxAgeSec)
	if oi1h == nil || oi4h == nil || oi24h == nil {
		t.Fatalf("expected OI deltas, got 1h=%v 4h=%v 24h=%v", oi1h, oi4h, oi24h)
	}
	_ = computeBBWPctile(bars4hSOL, screenerBBWPeriod)
	_, _ = computeATRSqueeze(bars4hSOL, screenerATRPeriod)
	_ = computeHeadroomLookback(bars1dSOL, 227, screenerHeadroomLookback1d)
	_ = computeRSResilience4h(bars4hSOL, bars4hBTC)
	_ = computeActivity14d(bars1dSOL)
	_ = computeEMASeries(bars4hSOL, 20)
	_ = computeSeedScore(15, 0.7, 72, 6, "quiet_build", oi4h, oi24h, 2.8, 5.0, false)
	if got := classifyScreenerRegime("quiet_build", oi4h, 2.0, 20, 0.7, 4, 65); got != "oi_anomaly" {
		t.Fatalf("unexpected regime: %q", got)
	}
	tags := buildScreenerTags(15, 0.7, "quiet_build", oi1h, oi4h, oi24h, 70, 3, 2.8, true)
	if len(tags) < 4 {
		t.Fatalf("expected rich screener tags, got %v", tags)
	}
	if recTierOrder("top") <= recTierOrder("watch") || recTierOrder("watch") <= recTierOrder("other") {
		t.Fatal("recTierOrder invariant broken")
	}
}

func TestInPlayScanner_EndToEndAndHelpers(t *testing.T) {
	t.Parallel()
	baseTime := time.Unix(1750000200, 0).UTC()
	evalTS := (baseTime.Unix() / 300) * 300
	btc15m := makeSyntheticBars(evalTS-100*inPlay15mSec, inPlay15mSec, 100, 90000, 5, 100, 20_000_000)
	btc1h := makeSyntheticBars(evalTS-40*inPlay1hSec, inPlay1hSec, 40, 89800, 20, 200, 80_000_000)
	alt15m := makeSyntheticBars(evalTS-100*inPlay15mSec, inPlay15mSec, 100, 100, 0.05, 0.2, 1_000_000)
	alt1h := makeSyntheticBars(evalTS-40*inPlay1hSec, inPlay1hSec, 40, 100, 0.05, 0.4, 4_000_000)
	// Inject clean breakout + volume surge on latest closed 15m and 1h bars.
	alt15m[len(alt15m)-1].Close = 109.5
	alt15m[len(alt15m)-1].High = 110.0
	alt15m[len(alt15m)-1].QuoteVol = 6_000_000
	alt1h[len(alt1h)-1].Close = 109.5
	alt1h[len(alt1h)-1].High = 110.0
	alt1h[len(alt1h)-1].QuoteVol = 18_000_000

	fetcher := &mockScreenerFetcher{
		name: "bybit",
		tickers: map[string]*types.Ticker{
			"BTC/USDT:USDT": {Symbol: "BTC/USDT:USDT", LastPrice: fptr(90500), QuoteVolume: fptr(600_000_000), ChangePct: fptr(0.5), OpenInterest: fptr(300_000_000)},
			"SOL/USDT:USDT": {Symbol: "SOL/USDT:USDT", LastPrice: fptr(109.5), QuoteVolume: fptr(150_000_000), ChangePct: fptr(8.5), OpenInterest: fptr(40_000_000)},
		},
		bars: map[string][]types.Candle{
			"BTC/USDT:USDT|15m": btc15m,
			"BTC/USDT:USDT|1h":  btc1h,
			"SOL/USDT:USDT|15m": alt15m,
			"SOL/USDT:USDT|1h":  alt1h,
		},
	}

	scanner := NewInPlayScanner(types.InPlayConfig{Enabled: true}, nil)
	scanner.SetWatchlistFunc(func(sym string) bool { return sym == "SOL/USDT:USDT" })
	scanner.SetPulseActiveFunc(func() bool { return false })
	if scanner.Interval() <= 0 {
		t.Fatalf("expected positive interval, got %v", scanner.Interval())
	}

	// Warm OI baseline 20m prior, then scan at baseTime with elevated OI.
	if _, err := scanner.ScanOnce(context.Background(), fetcher, baseTime.Add(-20*time.Minute)); err != nil {
		t.Fatalf("warm scan failed: %v", err)
	}
	fetcher.tickers["SOL/USDT:USDT"].OpenInterest = fptr(44_000_000)
	res, err := scanner.ScanOnce(context.Background(), fetcher, baseTime)
	if err != nil {
		t.Fatalf("scan failed: %v", err)
	}
	if res.UniverseSize < 2 || res.Evaluated == 0 {
		t.Fatalf("unexpected scan stats: %+v", res)
	}
	if !isUSDTPerp("SOL/USDT:USDT") || isUSDTPerp("SOL/BTC") || !isStablecoinBase("USDC/USDT:USDT") {
		t.Fatal("symbol predicate mismatch")
	}
	closed := filterClosedBars(btc15m, inPlay15mSec, evalTS)
	if len(closed) == 0 {
		t.Fatal("expected closed bars")
	}
	if _, ok := alignedBarReturn(closed, closed[len(closed)-1].Timestamp); !ok {
		t.Fatal("expected aligned bar return")
	}
	if med := medianCandleQuoteVol(closed); med <= 0 {
		t.Fatalf("expected positive median quote vol, got %v", med)
	}
	if v, ok := findOIBaseline([]oiSample{{at: baseTime.Add(-30 * time.Minute), value: 100}}, baseTime); !ok || v != 100 {
		t.Fatalf("unexpected OI baseline: %v %v", v, ok)
	}
}
