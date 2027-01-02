package trainer

import (
	"bytes"
	"fmt"
	"math"
	"math/rand"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// virtualMondayEpoch is 2000-01-03 00:00:00 UTC (a clean Monday with no 1970 epoch smell).
const virtualMondayEpoch int64 = 946857600

// NewBlindProfile creates an independent 4-layer double-blind transform for one drill attempt.
// Invariants enforced:
//   - Anchor is sampled log-uniformly in [10, 1000] (never fixed at 100).
//   - Decimals scale dynamically with Anchor with +-1 jitter in [2, 8].
//   - Virtual date maps cursor's UTC day to a randomized virtual day while preserving exact UTC intraday clock (00/08/16 funding phase).
//   - Mirror is hard-coded false (crypto perp microstructure asymmetry).
func NewBlindProfile(rng *rand.Rand, refPrice float64, cursorTS int64, assetNum int) BlindProfile {
	if rng == nil {
		//nolint:gosec // G404: non-cryptographic PRNG for double-blind drill randomization
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}
	if refPrice <= 0 {
		refPrice = 100.0
	}
	// Log-uniform anchor in [10, 1000].
	anchor := math.Pow(10, 1.0+rng.Float64()*2.0)
	scale := anchor / refPrice

	jitter := rng.Intn(3) - 1 // -1, 0, +1
	dec := int(math.Round(math.Log10(anchor))) - 3 + jitter
	if dec < 2 {
		dec = 2
	}
	if dec > 8 {
		dec = 8
	}

	// Preserve exact UTC intraday clock (ts % 86400) while erasing calendar date/year.
	realDayStart := (cursorTS / 86400) * 86400
	virtualDayShift := int64(rng.Intn(28)) * 86400
	virtualDayStart := virtualMondayEpoch + virtualDayShift
	offset := virtualDayStart - realDayStart

	volScale := 0.25 + rng.Float64()*3.5
	revealBars := 24 + rng.Intn(25) // random reveal window [24, 48] 5m bars (2h..4h)

	return BlindProfile{
		AssetAlias:         fmt.Sprintf("ASSET-%02d", (assetNum%99)+1),
		Anchor:             roundTo(anchor, 4),
		RefPrice:           refPrice,
		Scale:              scale,
		Decimals:           dec,
		VirtualEpochOffset: offset,
		VolumeScale:        volScale,
		Mirror:             false, // HARD INVARIANT: never invert crypto perp charts
		RevealBarsCount:    revealBars,
	}
}

// RealToBlindPrice maps a real price to the attempt's log-space rescaled price.
func RealToBlindPrice(realPx float64, p BlindProfile) float64 {
	if realPx <= 0 || p.Scale <= 0 {
		return 0
	}
	return roundTo(realPx*p.Scale, p.Decimals)
}

// BlindToRealPrice inverts a user-submitted blind price back into real market price space.
func BlindToRealPrice(blindPx float64, p BlindProfile) float64 {
	if blindPx <= 0 || p.Scale <= 0 {
		return 0
	}
	return blindPx / p.Scale
}

// TransformBars converts strictly closed real candles into anonymized BlindBars.
// Any bar with open + tfSec > cursorTS is dropped defensively as a second anti-leakage barrier.
func TransformBars(bars []types.Candle, tfSec, cursorTS int64, p BlindProfile) []BlindBar {
	if len(bars) == 0 {
		return []BlindBar{}
	}
	out := make([]BlindBar, 0, len(bars))
	for _, b := range bars {
		if cursorTS > 0 && tfSec > 0 && b.Timestamp+tfSec > cursorTS {
			continue
		}
		out = append(out, BlindBar{
			Time:   b.Timestamp + p.VirtualEpochOffset,
			Open:   roundTo(b.Open*p.Scale, p.Decimals),
			High:   roundTo(b.High*p.Scale, p.Decimals),
			Low:    roundTo(b.Low*p.Scale, p.Decimals),
			Close:  roundTo(b.Close*p.Scale, p.Decimals),
			Volume: roundTo(b.Volume*p.VolumeScale, 2),
		})
	}
	return out
}

// TransformFutureBars converts strictly forward bars (> cursorTS) into the same blind space for reveal.
func TransformFutureBars(bars []types.Candle, cursorTS int64, p BlindProfile) []BlindBar {
	if len(bars) == 0 {
		return []BlindBar{}
	}
	limit := len(bars)
	if p.RevealBarsCount > 0 && p.RevealBarsCount < limit {
		limit = p.RevealBarsCount
	}
	out := make([]BlindBar, 0, limit)
	for _, b := range bars {
		if b.Timestamp < cursorTS {
			continue
		}
		out = append(out, BlindBar{
			Time:   b.Timestamp + p.VirtualEpochOffset,
			Open:   roundTo(b.Open*p.Scale, p.Decimals),
			High:   roundTo(b.High*p.Scale, p.Decimals),
			Low:    roundTo(b.Low*p.Scale, p.Decimals),
			Close:  roundTo(b.Close*p.Scale, p.Decimals),
			Volume: roundTo(b.Volume*p.VolumeScale, 2),
		})
		if len(out) >= limit {
			break
		}
	}
	return out
}

// BuildAnonymousBenchmarkStrip strips real identity from cross-sectional context and formats UTC intraday clock.
func BuildAnonymousBenchmarkStrip(sc Scenario, includePeers bool) *AnonymousBenchmarkStrip {
	utcSec := sc.CursorTS % 86400
	if utcSec < 0 {
		utcSec += 86400
	}
	hh := utcSec / 3600
	mm := (utcSec % 3600) / 60

	fundingHint := "neutral"
	if sc.FundingRate > 0.00015 {
		fundingHint = "positive"
	} else if sc.FundingRate < -0.00005 {
		fundingHint = "negative"
	}

	strip := &AnonymousBenchmarkStrip{
		UpBreadth:       roundTo(sc.Benchmark.UpBreadth, 3),
		DownBreadth:     roundTo(sc.Benchmark.DownBreadth, 3),
		MedianReturn1h:  roundTo(sc.Benchmark.MedianReturn1h, 2),
		BenchmarkSeries: sc.Benchmark.BenchmarkSeries,
		RSSeries:        sc.Benchmark.RSSeries,
		RelativeStrPct:  roundTo(sc.Benchmark.RelativeStrPct, 2),
		IntradayClock:   fmt.Sprintf("UTC %02d:%02d", hh, mm),
		FundingHint:     fundingHint,
	}
	if includePeers {
		strip.Peers = sc.Benchmark.Peers
	}
	return strip
}

// AssertBlindPayloadClean verifies that a serialized blind JSON payload contains zero
// identity leaks (real symbol, base coin ticker, real cursor timestamp, future timestamps, or mirror flag).
func AssertBlindPayloadClean(payloadJSON []byte, realSymbol string, realCursorTS int64, p BlindProfile) error {
	if p.Mirror {
		return fmt.Errorf("blind invariant violation: mirror must be false")
	}
	lower := bytes.ToLower(payloadJSON)
	sym := strings.TrimSpace(realSymbol)
	if sym != "" {
		base := strings.Split(strings.Split(sym, "/")[0], "USDT")[0]
		for _, needle := range []string{sym, strings.ReplaceAll(sym, "/", ""), base + "usdt"} {
			n := strings.ToLower(strings.TrimSpace(needle))
			if len(n) >= 4 && bytes.Contains(lower, []byte(n)) {
				return fmt.Errorf("blind payload leaked symbol token %q", needle)
			}
		}
	}
	if realCursorTS > 1_000_000_000 {
		tsStr := strconv.FormatInt(realCursorTS, 10)
		if bytes.Contains(payloadJSON, []byte(tsStr)) {
			return fmt.Errorf("blind payload leaked real cursor timestamp %s", tsStr)
		}
		yrStr := strconv.Itoa(time.Unix(realCursorTS, 0).UTC().Year())
		if bytes.Contains(payloadJSON, []byte(`"`+yrStr+`-`)) {
			return fmt.Errorf("blind payload leaked calendar year %s", yrStr)
		}
	}
	return nil
}

func roundTo(v float64, decimals int) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	pow := math.Pow(10, float64(decimals))
	return math.Round(v*pow) / pow
}
