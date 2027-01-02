package detector

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// VolumeSpikeDetector detects abnormal volume surges by comparing recent
// per-minute deltas against a rolling baseline.
// Ported from src/kairos/detectors/volume_spike.py.
type VolumeSpikeDetector struct {
	BaseDetector

	enabled           bool
	multiplier        float64
	windowMinutes     int
	minHistorySeconds float64
	minNotifyInterval time.Duration

	// symbol -> ring of (timestamp_s, cumulative_volume)
	volumeHistory map[string]*volPointRing
	volMu         sync.RWMutex
	// symbol -> last price
	lastPrice map[string]float64
	priceMu   sync.RWMutex
	// symbol -> last notify time
	lastNotify map[string]time.Time
	notifyMu   sync.Mutex
}

type volPoint struct {
	ts  float64
	vol float64
}

const maxVolumeSamples = 600

type volPointRing struct {
	buf   [maxVolumeSamples]volPoint
	head  int
	count int
}

func (r *volPointRing) push(p volPoint) {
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

func (r *volPointRing) at(i int) volPoint {
	idx := r.head + i
	if idx >= len(r.buf) {
		idx -= len(r.buf)
	}
	return r.buf[idx]
}

// NewVolumeSpikeDetector creates a detector from config.
func NewVolumeSpikeDetector(cfg types.VolumeSpikeConfig) *VolumeSpikeDetector {
	d := &VolumeSpikeDetector{
		BaseDetector: BaseDetector{
			Logger: slog.Default().With("detector", "volume_spike"),
			events: make(chan types.AnomalyEvent, 64),
		},
		enabled:           cfg.Enabled,
		multiplier:        cfg.Multiplier,
		windowMinutes:     cfg.WindowMinutes,
		minNotifyInterval: parseDuration(cfg.MinNotifyInterval),
		volumeHistory:     make(map[string]*volPointRing),
		lastPrice:         make(map[string]float64),
		lastNotify:        make(map[string]time.Time),
	}
	if d.multiplier <= 0 {
		d.multiplier = 3.0
	}
	if d.windowMinutes <= 0 {
		d.windowMinutes = 10
	}
	if d.minNotifyInterval <= 0 {
		d.minNotifyInterval = 2 * time.Minute
	}
	d.minHistorySeconds = float64(d.windowMinutes * 60)
	if cfg.MinHistorySeconds > 0 {
		d.minHistorySeconds = float64(cfg.MinHistorySeconds)
	}
	return d
}

// OnTicker processes a ticker update — records both the cumulative volume
// and the latest price.
func (d *VolumeSpikeDetector) OnTicker(_ context.Context, ticker types.Ticker) {
	d.mu.RLock()
	enabled := d.enabled
	d.mu.RUnlock()
	if !enabled {
		return
	}
	now := float64(time.Now().UnixMilli()) / 1000

	if ticker.QuoteVolume != nil {
		d.volMu.Lock()
		ring := d.volumeHistory[ticker.Symbol]
		if ring == nil {
			ring = &volPointRing{}
			d.volumeHistory[ticker.Symbol] = ring
		}
		// Keep at most 600 samples (same as Python _MAX_SAMPLES).
		ring.push(volPoint{ts: now, vol: *ticker.QuoteVolume})
		d.volMu.Unlock()
	}

	if ticker.LastPrice != nil {
		d.priceMu.Lock()
		d.lastPrice[ticker.Symbol] = *ticker.LastPrice
		d.priceMu.Unlock()
	}

	d.checkSpike(ticker.Symbol, now)
}

func (d *VolumeSpikeDetector) Events() <-chan types.AnomalyEvent { return d.events }

func (d *VolumeSpikeDetector) checkSpike(symbol string, now float64) {
	d.volMu.RLock()
	ring := d.volumeHistory[symbol]
	if ring == nil || ring.count < 10 {
		d.volMu.RUnlock()
		return
	}
	if ring.at(ring.count-1).ts-ring.at(0).ts < d.minHistorySeconds {
		d.volMu.RUnlock()
		return
	}

	windowStart := now - float64(d.windowMinutes)*60
	recentCutoff := now - 60 // last 1 minute

	// Sample time-normalized rates (quote volume per second) so the ratio is
	// independent of WS push frequency: a delta over 2s and a delta over 10s
	// contribute comparable values.
	var recentSum, windowSum float64
	var recentCount, windowCount int
	prev := ring.at(0)
	for i := 1; i < ring.count; i++ {
		curr := ring.at(i)
		delta := curr.vol - prev.vol
		dt := curr.ts - prev.ts
		prev = curr
		if delta < 0 {
			continue // volume counter reset (new 24h window)
		}
		if dt <= 0 {
			continue
		}
		rate := delta / dt

		if curr.ts >= recentCutoff {
			recentSum += rate
			recentCount++
		} else if curr.ts >= windowStart {
			windowSum += rate
			windowCount++
		}
	}
	d.volMu.RUnlock()

	if recentCount == 0 || windowCount == 0 {
		return
	}

	recentAvg := recentSum / float64(recentCount)
	windowAvg := windowSum / float64(windowCount)

	if windowAvg <= 0 {
		return
	}

	ratio := recentAvg / windowAvg

	nowTime := time.Now()

	d.notifyMu.Lock()
	last := d.lastNotify[symbol]
	if ratio < d.multiplier || nowTime.Sub(last) < d.minNotifyInterval {
		d.notifyMu.Unlock()
		return
	}
	d.lastNotify[symbol] = nowTime
	d.notifyMu.Unlock()

	var severity types.Severity
	switch {
	case ratio >= d.multiplier*2:
		severity = types.SeverityHigh
	case ratio >= d.multiplier*1.5:
		severity = types.SeverityMedium
	default:
		severity = types.SeverityLow
	}

	d.priceMu.RLock()
	lastPx := d.lastPrice[symbol]
	d.priceMu.RUnlock()

	evt := NewEvent(symbol, "volume_spike", string(severity), map[string]any{
		"price": round(lastPx, 8),
		"ratio": round(ratio, 2),
		// Quote volume per second, averaged over the last minute vs the
		// baseline window — explicit units in the key names.
		"recent_rate_quote_per_s": round(recentAvg, 2),
		"window_rate_quote_per_s": round(windowAvg, 2),
		"window_minutes":          d.windowMinutes,
	})
	evt.Timestamp = now

	select {
	case d.events <- evt:
	default:
		d.Logger.Warn("volume_spike event channel full, dropping event")
	}
}

// parseDuration converts a duration string ("30s", "2m", "1h") or plain
// number (seconds) to time.Duration.  Ported from Python _parse_seconds.
func parseDuration(value string) time.Duration {
	if value == "" {
		return 0
	}
	// Try parsing as Go duration first for standard formats.
	if d, err := time.ParseDuration(value); err == nil {
		return d
	}
	// Plain number string → seconds.
	var f float64
	if _, err := fmt.Sscanf(value, "%f", &f); err == nil {
		return time.Duration(f * float64(time.Second))
	}
	return 0
}
