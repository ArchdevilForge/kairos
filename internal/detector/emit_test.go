package detector

import (
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestVolumeSpikeDetector_Emits(t *testing.T) {
	t.Parallel()
	d := NewVolumeSpikeDetector(types.VolumeSpikeConfig{
		Enabled:           true,
		Multiplier:        2.0,
		WindowMinutes:     10,
		MinNotifyInterval: "0s",
	})
	d.minNotifyInterval = 0
	d.windowMinutes = 10
	d.minHistorySeconds = 600

	now := float64(time.Now().UnixMilli()) / 1000
	ring := &volPointRing{}
	baseVol := 1000.0
	var lastVol float64
	for i := 0; i < 620; i++ {
		ts := now - float64(620-i)*60
		lastVol = baseVol + float64(i)*5
		ring.push(volPoint{ts: ts, vol: lastVol})
	}
	ring.push(volPoint{ts: now, vol: lastVol + 50000})
	d.volumeHistory["BTC/USDT:USDT"] = ring
	d.lastPrice["BTC/USDT:USDT"] = 100

	d.checkSpike("BTC/USDT:USDT", now)
	select {
	case evt := <-d.Events():
		if evt.EventType != "volume_spike" {
			t.Fatalf("event: %+v", evt)
		}
	default:
		t.Fatal("expected volume_spike event")
	}
}

func TestPriceVelocityDetector_Emits(t *testing.T) {
	t.Parallel()
	d := NewPriceVelocityDetector(types.PriceVelocityConfig{
		Enabled:         true,
		Windows:         []types.PriceWindow{{Seconds: 30, Threshold: 0.5}},
		CooldownSeconds: 0,
	})
	d.cooldown = 0

	now := time.Now()
	ts := float64(now.UnixMilli()) / 1000
	ring := &pricePointRing{}
	for _, pt := range []pricePoint{
		{ts: ts - 90, price: 100},
		{ts: ts - 60, price: 100},
		{ts: ts - 45, price: 100},
		{ts: ts - 5, price: 100},
		{ts: ts, price: 102},
	} {
		ring.push(pt)
	}
	d.priceHistory["BTC/USDT:USDT"] = ring
	d.checkVelocity("BTC/USDT:USDT", 102, ts, now)

	select {
	case evt := <-d.Events():
		if evt.EventType != "price_velocity" {
			t.Fatalf("event: %+v", evt)
		}
	default:
		t.Fatal("expected price_velocity event")
	}
}

func TestParseDuration(t *testing.T) {
	t.Parallel()
	if parseDuration("30s") != 30*time.Second {
		t.Fatal("30s")
	}
	if parseDuration("120") != 120*time.Second {
		t.Fatal("plain seconds")
	}
	if parseDuration("") != 0 {
		t.Fatal("empty")
	}
}
