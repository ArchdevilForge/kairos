package detector

import (
	"context"
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func setupMarketPulseBenchDetector(numSymbols, numPoints int) (*MarketPulseDetector, []string, *float64) {
	cfg := types.MarketPulseConfig{
		Enabled:                 true,
		HistoryRetentionSeconds: 900,
		WarmupSeconds:           300,
		FreshnessSeconds:        30,
		MaxLookupGapSeconds:     15,
		MinValidSymbols:         15,
		MinFreshRatio:           0.80,
		NoiseReturnPct:          0.08,
		PrimarySymbols:          []string{"BTC/USDT:USDT", "ETH/USDT:USDT"},
		Leaders:                 types.MarketPulseLeadersConfig{Limit: 5},
		Volatility:              types.MarketPulseVolatilityConfig{Enabled: true, FloorPct: 0.03},
	}
	d := NewMarketPulseDetector(cfg)
	clock := 100_000.0
	d.SetNowFunc(func() float64 { return clock })

	syms := make([]string, 0, numSymbols)
	syms = append(syms, "BTC/USDT:USDT", "ETH/USDT:USDT")
	for len(syms) < numSymbols {
		syms = append(syms, fmt.Sprintf("SYM%03d/USDT:USDT", len(syms)))
	}
	d.UpdateUniverse(syms)

	ctx := context.Background()
	for i := 0; i < numPoints; i++ {
		clock = 100_000.0 + float64(i)
		for idx, sym := range syms {
			px := 100.0 + float64(idx%10) + math.Sin(float64(i+idx)/20.0)*2.0
			d.OnTicker(ctx, types.Ticker{Symbol: sym, LastPrice: &px})
		}
	}
	return d, syms, &clock
}

func BenchmarkMarketPulseOnTicker100Symbols900Pts(b *testing.B) {
	d, syms, clock := setupMarketPulseBenchDetector(100, 900)
	ctx := context.Background()
	px := 105.0
	tk := types.Ticker{LastPrice: &px}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		symIdx := i % len(syms)
		if symIdx == 0 {
			*clock += 1.0
		}
		tk.Symbol = syms[symIdx]
		px = 105.0 + float64(i%7)*0.01
		d.OnTicker(ctx, tk)
	}
}

func BenchmarkMarketPulseComputeSnapshot100Symbols900Pts(b *testing.B) {
	d, _, clock := setupMarketPulseBenchDetector(100, 900)
	now := *clock

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap := d.computeSnapshot(now)
		if !snap.DataOK {
			b.Fatalf("expected DataOK snapshot, got gate=%s", snap.GateReason)
		}
	}
}

func BenchmarkVolumeSpikeCheckSpike600Pts(b *testing.B) {
	d := NewVolumeSpikeDetector(types.VolumeSpikeConfig{
		Enabled:           true,
		Multiplier:        3.0,
		WindowMinutes:     10,
		MinHistorySeconds: 60,
		MinNotifyInterval: "10m",
	})
	now := 200_000.0
	ring := &volPointRing{}
	cum := 1000.0
	for i := 0; i < 600; i++ {
		ts := now - float64(599-i)*2.0
		cum += 200.0 // steady baseline (no spike emitted)
		ring.push(volPoint{ts: ts, vol: cum})
	}
	d.volumeHistory["BTC/USDT:USDT"] = ring
	d.lastPrice["BTC/USDT:USDT"] = 50000

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		d.checkSpike("BTC/USDT:USDT", now)
	}
}

func BenchmarkPriceVelocityCheckVelocity300Pts(b *testing.B) {
	d := NewPriceVelocityDetector(types.PriceVelocityConfig{
		Enabled:         true,
		CooldownSeconds: 60,
	})
	nowTime := time.Unix(300_000, 0)
	now := float64(nowTime.UnixMilli()) / 1000
	ring := &pricePointRing{}
	for i := 0; i < 300; i++ {
		ring.push(pricePoint{ts: now - float64(299-i), price: 100.0})
	}
	d.priceHistory["BTC/USDT:USDT"] = ring

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		d.checkVelocity("BTC/USDT:USDT", 100.1, now, nowTime)
	}
}
