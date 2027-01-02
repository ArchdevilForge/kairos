package detector

import (
	"context"
	"log/slog"
	"math"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// PriceVelocityDetector monitors price change percentage over configurable
// windows and emits AnomalyEvents when any window's threshold is exceeded.
// Ported from src/kairos/detectors/price_velocity.py.
type PriceVelocityDetector struct {
	BaseDetector

	enabled  bool
	windows  []types.PriceWindow
	cooldown time.Duration

	// symbol -> ring of (timestamp, price)
	priceHistory map[string]*pricePointRing
	priceMu      sync.RWMutex
	// "symbol_windowSeconds" -> last notify time
	lastNotify map[string]time.Time
	notifyMu   sync.Mutex
}

type pricePoint struct {
	ts    float64
	price float64
}

const maxPriceSamples = 300

type pricePointRing struct {
	buf   [maxPriceSamples]pricePoint
	head  int
	count int
}

func (r *pricePointRing) at(i int) pricePoint {
	idx := r.head + i
	if idx >= len(r.buf) {
		idx -= len(r.buf)
	}
	return r.buf[idx]
}

func (r *pricePointRing) ptrAt(i int) *pricePoint {
	idx := r.head + i
	if idx >= len(r.buf) {
		idx -= len(r.buf)
	}
	return &r.buf[idx]
}

func (r *pricePointRing) push(p pricePoint) {
	if r.count > 0 && p.ts < r.at(r.count-1).ts {
		r.insertSorted(p)
		return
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

func (r *pricePointRing) insertSorted(p pricePoint) {
	// Upper bound on p.ts so duplicate timestamps keep newer points last.
	lo, hi := 0, r.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if r.at(mid).ts <= p.ts {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if r.count < len(r.buf) {
		r.count++
		for j := r.count - 1; j > lo; j-- {
			*r.ptrAt(j) = r.at(j - 1)
		}
		*r.ptrAt(lo) = p
		return
	}
	if lo == 0 {
		return
	}
	for j := 0; j < lo-1; j++ {
		*r.ptrAt(j) = r.at(j + 1)
	}
	*r.ptrAt(lo - 1) = p
}

// lookupAtOrBefore returns the price of the latest point with ts <= targetTime.
func (r *pricePointRing) lookupAtOrBefore(targetTime float64) (float64, bool) {
	if r.count == 0 {
		return 0, false
	}
	lo, hi := 0, r.count
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if r.at(mid).ts <= targetTime {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo == 0 {
		return 0, false
	}
	return r.at(lo - 1).price, true
}

// NewPriceVelocityDetector creates a detector from config.
func NewPriceVelocityDetector(cfg types.PriceVelocityConfig) *PriceVelocityDetector {
	d := &PriceVelocityDetector{
		BaseDetector: BaseDetector{
			Logger: slog.Default().With("detector", "price_velocity"),
			events: make(chan types.AnomalyEvent, 64),
		},
		enabled:      cfg.Enabled,
		windows:      cfg.Windows,
		cooldown:     time.Duration(cfg.CooldownSeconds) * time.Second,
		priceHistory: make(map[string]*pricePointRing),
		lastNotify:   make(map[string]time.Time),
	}
	if len(d.windows) == 0 {
		d.windows = []types.PriceWindow{
			{Seconds: 30, Threshold: 0.5},
			{Seconds: 60, Threshold: 0.8},
			{Seconds: 120, Threshold: 1.2},
		}
	}
	if d.cooldown <= 0 {
		d.cooldown = 60 * time.Second
	}
	return d
}

// OnTicker processes a ticker update. The timestamp is taken from the
// system clock to match Python behaviour.
func (d *PriceVelocityDetector) OnTicker(_ context.Context, ticker types.Ticker) {
	if ticker.LastPrice == nil {
		return
	}
	now := time.Now()
	ts := float64(now.UnixMilli()) / 1000

	d.priceMu.Lock()
	ring := d.priceHistory[ticker.Symbol]
	if ring == nil {
		ring = &pricePointRing{}
		d.priceHistory[ticker.Symbol] = ring
	}
	// Keep at most 300 samples (same as Python _MAX_SAMPLES).
	ring.push(pricePoint{ts: ts, price: *ticker.LastPrice})
	d.priceMu.Unlock()

	d.checkVelocity(ticker.Symbol, *ticker.LastPrice, ts, now)
}

func (d *PriceVelocityDetector) Events() <-chan types.AnomalyEvent { return d.events }

func (d *PriceVelocityDetector) checkVelocity(symbol string, currentPrice float64, now float64, nowTime time.Time) {
	type triggeredWindow struct {
		win       types.PriceWindow
		pastPrice float64
		changePct float64
	}
	var trigBuf [4]triggeredWindow
	triggered := trigBuf[:0]

	d.priceMu.RLock()
	ring := d.priceHistory[symbol]
	if ring == nil || ring.count < 5 {
		d.priceMu.RUnlock()
		return
	}

	for _, win := range d.windows {
		targetTime := now - float64(win.Seconds)

		// Find the price closest to but not after target_time.
		pastPrice, found := ring.lookupAtOrBefore(targetTime)
		if !found || pastPrice <= 0 {
			continue
		}

		changePct := ((currentPrice - pastPrice) / pastPrice) * 100

		if math.Abs(changePct) < win.Threshold {
			continue
		}
		triggered = append(triggered, triggeredWindow{
			win:       win,
			pastPrice: pastPrice,
			changePct: changePct,
		})
	}
	d.priceMu.RUnlock()

	for _, tr := range triggered {
		win := tr.win
		pastPrice := tr.pastPrice
		changePct := tr.changePct

		// Cooldown per symbol+window.
		key := symbol + "_" + itoa(win.Seconds)
		d.notifyMu.Lock()
		last := d.lastNotify[key]
		if nowTime.Sub(last) < d.cooldown {
			d.notifyMu.Unlock()
			continue
		}
		d.lastNotify[key] = nowTime
		d.notifyMu.Unlock()

		absChange := math.Abs(changePct)
		var severity types.Severity
		switch {
		case absChange >= win.Threshold*3:
			severity = types.SeverityHigh
		case absChange >= win.Threshold*2:
			severity = types.SeverityMedium
		default:
			severity = types.SeverityLow
		}

		evt := NewEvent(symbol, "price_velocity", string(severity), map[string]any{
			"change_pct":     round(changePct, 2),
			"window_seconds": win.Seconds,
			"threshold":      win.Threshold,
			"price_from":     round(pastPrice, 8),
			"price_to":       round(currentPrice, 8),
		})
		evt.Timestamp = now

		select {
		case d.events <- evt:
		default:
			d.Logger.Warn("price_velocity event channel full, dropping event")
		}

		// Emit only for the shortest triggering window.
		break
	}
}

// itoa is a fast int-to-string for small ints (avoids strconv import).
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	buf := [12]byte{}
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

// round rounds f to ndigits decimal places.
func round(f float64, ndigits int) float64 {
	pow := math.Pow10(ndigits)
	return math.Round(f*pow) / pow
}
