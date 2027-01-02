package detector

import (
	"context"
	"math"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// Reference linear-scan implementations used to verify exact numerical parity
// against the ring-buffer + binary-search + scalar-accumulator implementations.

func refLookupPrice(points []mpPricePoint, target, maxGap float64) (float64, bool) {
	var (
		best   float64
		bestTS float64
		found  bool
	)
	for _, p := range points {
		if p.ts <= target && (!found || p.ts >= bestTS) {
			best = p.price
			bestTS = p.ts
			found = true
		}
	}
	if !found || target-bestTS > maxGap {
		return 0, false
	}
	return best, true
}

func refUpsertPricePoint(points []mpPricePoint, ts, price float64) []mpPricePoint {
	for i, p := range points {
		if int64(p.ts) == int64(ts) {
			points[i].price = price
			points[i].ts = ts
			return points
		}
		if p.ts > ts {
			points = append(points, mpPricePoint{})
			copy(points[i+1:], points[i:])
			points[i] = mpPricePoint{ts: ts, price: price}
			return points
		}
	}
	return append(points, mpPricePoint{ts: ts, price: price})
}

func refPrune(points []mpPricePoint, cut float64) []mpPricePoint {
	i := 0
	for i < len(points) && points[i].ts < cut {
		i++
	}
	if i > 0 {
		return append([]mpPricePoint(nil), points[i:]...)
	}
	return points
}

func refSeriesReturn(points []mpPricePoint, now float64, windowSeconds int, maxGap float64) (float64, bool) {
	if len(points) == 0 {
		return 0, false
	}
	cur, ok := refLookupPrice(points, now, maxGap)
	if !ok || cur <= 0 {
		cur, ok = refLookupPrice(points, now+1, maxGap+1)
		if !ok || cur <= 0 {
			return 0, false
		}
	}
	past, ok := refLookupPrice(points, now-float64(windowSeconds), maxGap)
	if !ok || past <= 0 {
		return 0, false
	}
	return (cur/past - 1) * 100, true
}

func refVasicekBeta(points []mpPricePoint, btcSeries []mpTSReturn, maxGap float64) float64 {
	if len(points) == 0 || len(btcSeries) < 5 {
		return 1.0
	}
	type pair struct{ x, y float64 }
	paired := make([]pair, 0, len(btcSeries))
	for _, bp := range btcSeries {
		if sr, ok := refSeriesReturn(points, bp.ts, 60, maxGap); ok {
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

func refVolumeSpikeRatio(points []volPoint, now float64, windowMinutes int, minHistorySeconds float64) (ratio, recentAvg, windowAvg float64, ok bool) {
	if len(points) < 10 {
		return 0, 0, 0, false
	}
	if points[len(points)-1].ts-points[0].ts < minHistorySeconds {
		return 0, 0, 0, false
	}
	windowStart := now - float64(windowMinutes)*60
	recentCutoff := now - 60
	var recentRates, windowRates []float64
	for i := 1; i < len(points); i++ {
		delta := points[i].vol - points[i-1].vol
		if delta < 0 {
			continue
		}
		dt := points[i].ts - points[i-1].ts
		if dt <= 0 {
			continue
		}
		rate := delta / dt
		if points[i].ts >= recentCutoff {
			recentRates = append(recentRates, rate)
		} else if points[i].ts >= windowStart {
			windowRates = append(windowRates, rate)
		}
	}
	if len(recentRates) == 0 || len(windowRates) == 0 {
		return 0, 0, 0, false
	}
	var recentSum, windowSum float64
	for _, v := range recentRates {
		recentSum += v
	}
	for _, v := range windowRates {
		windowSum += v
	}
	recentAvg = recentSum / float64(len(recentRates))
	windowAvg = windowSum / float64(len(windowRates))
	if windowAvg <= 0 {
		return 0, 0, 0, false
	}
	return recentAvg / windowAvg, recentAvg, windowAvg, true
}

func TestLookupPriceAndVasicekBetaParity(t *testing.T) {
	type tick struct {
		ts    float64
		price float64
	}
	buildNormal := func() []tick {
		out := make([]tick, 0, 900)
		for i := 0; i < 900; i++ {
			out = append(out, tick{ts: 10_000 + float64(i), price: 100 + math.Sin(float64(i)/30)*5})
		}
		return out
	}
	buildWrapAround := func() []tick {
		// 2400 ticks at 1s interval wraps a 916-slot ring buffer multiple times.
		out := make([]tick, 0, 2400)
		for i := 0; i < 2400; i++ {
			out = append(out, tick{ts: 10_000 + float64(i), price: 200 + math.Cos(float64(i)/25)*10 + float64(i)*0.01})
		}
		return out
	}
	buildOutOfOrder := func() []tick {
		out := make([]tick, 0, 1200)
		for i := 0; i < 1100; i++ {
			out = append(out, tick{ts: 10_000 + float64(i), price: 50 + float64(i%17)*0.5})
		}
		// Inject out-of-order updates (both existing seconds and new fractional gaps)
		// after the ring has already wrapped.
		out = append(out,
			tick{ts: 10_850.4, price: 61.25},
			tick{ts: 10_500.7, price: 58.75},
			tick{ts: 10_999.2, price: 63.0},
			tick{ts: 10_210.5, price: 55.5},
			tick{ts: 11_099.9, price: 64.5},
		)
		return out
	}

	cases := []struct {
		name  string
		ticks []tick
	}{
		{name: "normal", ticks: buildNormal()},
		{name: "wrap_around", ticks: buildWrapAround()},
		{name: "out_of_order", ticks: buildOutOfOrder()},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testMPConfig()
			cfg.HistoryRetentionSeconds = 900
			d := NewMarketPulseDetector(cfg)
			var clock float64
			d.SetNowFunc(func() float64 { return clock })

			var refPts []mpPricePoint
			for _, tk := range tc.ticks {
				clock = tk.ts
				p := tk.price
				d.OnTicker(context.Background(), types.Ticker{Symbol: "ALT/USDT:USDT", LastPrice: &p})

				if len(refPts) > 0 && tk.ts < refPts[len(refPts)-1].ts {
					refPts = refUpsertPricePoint(refPts, tk.ts, tk.price)
				} else if len(refPts) > 0 && int64(refPts[len(refPts)-1].ts) == int64(tk.ts) {
					refPts[len(refPts)-1] = mpPricePoint{ts: tk.ts, price: tk.price}
				} else {
					refPts = append(refPts, mpPricePoint{ts: tk.ts, price: tk.price})
				}
				refPts = refPrune(refPts, tk.ts-float64(cfg.HistoryRetentionSeconds))
			}

			d.mu.RLock()
			ser := d.symbols["ALT/USDT:USDT"]
			defer d.mu.RUnlock()

			if ser.points.len() != len(refPts) {
				t.Fatalf("point count mismatch: ring=%d ref=%d", ser.points.len(), len(refPts))
			}
			for i := range refPts {
				got := ser.points.at(i)
				if got != refPts[i] {
					t.Fatalf("point[%d] mismatch: ring=%+v ref=%+v", i, got, refPts[i])
				}
			}

			lastTS := refPts[len(refPts)-1].ts
			maxGap := float64(cfg.MaxLookupGapSeconds)
			// Verify lookupPrice parity across exact, intermediate, out-of-range, and boundary targets.
			for offset := -950.0; offset <= 30.0; offset += 7.5 {
				target := lastTS + offset
				gotP, gotOK := lookupPrice(&ser.points, target, maxGap)
				wantP, wantOK := refLookupPrice(refPts, target, maxGap)
				if gotOK != wantOK || gotP != wantP {
					t.Fatalf("lookupPrice(target=%.1f): got=(%v,%v) want=(%v,%v)", target, gotP, gotOK, wantP, wantOK)
				}
			}

			// Verify vasicekBeta parity across 15 BTC timestamps.
			btcSeries := make([]mpTSReturn, 0, 15)
			for i := 0; i < 15; i++ {
				ts := lastTS - float64(i*60)
				btcSeries = append(btcSeries, mpTSReturn{ts: ts, ret: math.Sin(float64(i+1)) * 0.4})
			}
			gotBeta := vasicekBeta(ser, btcSeries, maxGap)
			wantBeta := refVasicekBeta(refPts, btcSeries, maxGap)
			if math.Abs(gotBeta-wantBeta) > 1e-12 {
				t.Fatalf("vasicekBeta mismatch: got=%v want=%v", gotBeta, wantBeta)
			}
		})
	}
}

func TestVolumeSpikeCheckSpikeParity(t *testing.T) {
	type sample struct {
		ts  float64
		vol float64
	}
	makeSeq := func(n int, step float64, withReset bool) ([]sample, float64) {
		now := 200_000.0
		start := now - float64(n-1)*step
		out := make([]sample, 0, n)
		cum := 1000.0
		for i := 0; i < n; i++ {
			ts := start + float64(i)*step
			rate := 100.0
			if ts >= now-60 {
				rate = 450.0
			}
			if withReset && i == n/2 {
				cum = 10.0 // 24h counter reset
			} else {
				cum += rate * step
			}
			out = append(out, sample{ts: ts, vol: cum})
		}
		return out, now
	}

	normalSeq, normalNow := makeSeq(350, 2.0, false)
	wrapSeq, wrapNow := makeSeq(1350, 1.5, false)
	resetSeq, resetNow := makeSeq(750, 1.5, true)

	cases := []struct {
		name    string
		samples []sample
		now     float64
	}{
		{name: "normal", samples: normalSeq, now: normalNow},
		{name: "wrap_around", samples: wrapSeq, now: wrapNow},
		{name: "wrap_with_counter_reset", samples: resetSeq, now: resetNow},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := types.VolumeSpikeConfig{
				Enabled:           true,
				Multiplier:        2.5,
				WindowMinutes:     10,
				MinHistorySeconds: 60,
				MinNotifyInterval: "0s",
			}
			d := NewVolumeSpikeDetector(cfg)
			d.minNotifyInterval = 0

			ring := &volPointRing{}
			var ref []volPoint
			for _, s := range tc.samples {
				vp := volPoint{ts: s.ts, vol: s.vol}
				ring.push(vp)
				if len(ref) >= maxVolumeSamples {
					ref = ref[1:]
				}
				ref = append(ref, vp)
			}
			d.volumeHistory["BTC/USDT:USDT"] = ring
			d.lastPrice["BTC/USDT:USDT"] = 50000

			wantRatio, wantRecent, wantWindow, wantOK := refVolumeSpikeRatio(ref, tc.now, d.windowMinutes, d.minHistorySeconds)
			if !wantOK {
				t.Fatal("expected reference spike ratio to be valid")
			}

			d.checkSpike("BTC/USDT:USDT", tc.now)
			select {
			case evt := <-d.Events():
				if got := evt.Data["ratio"].(float64); got != round(wantRatio, 2) {
					t.Fatalf("ratio mismatch: got=%v want=%v", got, round(wantRatio, 2))
				}
				if got := evt.Data["recent_rate_quote_per_s"].(float64); got != round(wantRecent, 2) {
					t.Fatalf("recent_rate mismatch: got=%v want=%v", got, round(wantRecent, 2))
				}
				if got := evt.Data["window_rate_quote_per_s"].(float64); got != round(wantWindow, 2) {
					t.Fatalf("window_rate mismatch: got=%v want=%v", got, round(wantWindow, 2))
				}
			default:
				t.Fatal("expected volume_spike event")
			}
		})
	}
}

func TestPriceVelocityCheckVelocityParity(t *testing.T) {
	nowTime := time.Unix(300_000, 0)
	now := float64(nowTime.UnixMilli()) / 1000

	buildNormal := func() []pricePoint {
		pts := make([]pricePoint, 0, 150)
		for i := 0; i < 150; i++ {
			ts := now - float64(149-i)
			px := 100.0
			if i == 149 {
				px = 101.5 // +1.5%
			}
			pts = append(pts, pricePoint{ts: ts, price: px})
		}
		return pts
	}
	buildWrapAround := func() []pricePoint {
		// 700 points wraps a 300-slot ring more than twice.
		pts := make([]pricePoint, 0, 700)
		for i := 0; i < 700; i++ {
			ts := now - float64(699-i)*0.5
			px := 200.0
			if ts > now-20 {
				px = 202.0 // +1.0% over 30s
			}
			pts = append(pts, pricePoint{ts: ts, price: px})
		}
		return pts
	}
	buildOutOfOrder := func() []pricePoint {
		pts := buildWrapAround()
		// Insert out-of-order ticks around the 30s and 60s boundaries.
		pts = append(pts,
			pricePoint{ts: now - 30.0, price: 198.0},
			pricePoint{ts: now - 60.0, price: 196.0},
			pricePoint{ts: now - 120.0, price: 195.0},
		)
		return pts
	}

	cases := []struct {
		name string
		pts  []pricePoint
	}{
		{name: "normal", pts: buildNormal()},
		{name: "wrap_around", pts: buildWrapAround()},
		{name: "out_of_order", pts: buildOutOfOrder()},
	}

	windows := []types.PriceWindow{
		{Seconds: 30, Threshold: 0.5},
		{Seconds: 60, Threshold: 0.8},
		{Seconds: 120, Threshold: 1.2},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := NewPriceVelocityDetector(types.PriceVelocityConfig{
				Enabled:         true,
				Windows:         windows,
				CooldownSeconds: 0,
			})
			d.cooldown = 0

			ring := &pricePointRing{}
			var ref []pricePoint
			for _, pt := range tc.pts {
				ring.push(pt)
				ref = append(ref, pt)
				sort.SliceStable(ref, func(i, j int) bool { return ref[i].ts < ref[j].ts })
				if len(ref) > maxPriceSamples {
					ref = ref[len(ref)-maxPriceSamples:]
				}
			}
			d.priceHistory["ETH/USDT:USDT"] = ring
			curPrice := ref[len(ref)-1].price

			// Compute reference linear-scan result.
			var wantWin types.PriceWindow
			var wantPast, wantPct float64
			wantFound := false
			for _, win := range windows {
				target := now - float64(win.Seconds)
				var past float64
				found := false
				for _, p := range ref {
					if p.ts <= target {
						past = p.price
						found = true
					}
				}
				if !found || past <= 0 {
					continue
				}
				pct := ((curPrice - past) / past) * 100
				if math.Abs(pct) < win.Threshold {
					continue
				}
				wantWin = win
				wantPast = past
				wantPct = pct
				wantFound = true
				break
			}
			if !wantFound {
				t.Fatal("expected reference velocity trigger")
			}

			d.checkVelocity("ETH/USDT:USDT", curPrice, now, nowTime)
			select {
			case evt := <-d.Events():
				if got := evt.Data["window_seconds"].(int); got != wantWin.Seconds {
					t.Fatalf("window_seconds: got=%d want=%d", got, wantWin.Seconds)
				}
				if got := evt.Data["change_pct"].(float64); got != round(wantPct, 2) {
					t.Fatalf("change_pct: got=%v want=%v", got, round(wantPct, 2))
				}
				if got := evt.Data["price_from"].(float64); got != round(wantPast, 8) {
					t.Fatalf("price_from: got=%v want=%v", got, round(wantPast, 8))
				}
			default:
				t.Fatal("expected price_velocity event")
			}
		})
	}
}

func TestDetectorsConcurrentReadWriteRaceFree(t *testing.T) {
	ctx := context.Background()

	vs := NewVolumeSpikeDetector(types.VolumeSpikeConfig{
		Enabled: true, Multiplier: 3.0, WindowMinutes: 10, MinHistorySeconds: 60,
	})
	pv := NewPriceVelocityDetector(types.PriceVelocityConfig{
		Enabled: true, CooldownSeconds: 1,
	})

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 400; i++ {
				px := 100.0 + float64((i+id)%10)*0.1
				vol := float64(i * 1000)
				tk := types.Ticker{
					Symbol:      "BTC/USDT:USDT",
					LastPrice:   &px,
					QuoteVolume: &vol,
				}
				vs.OnTicker(ctx, tk)
				pv.OnTicker(ctx, tk)
			}
		}(g)
	}
	wg.Wait()
}
