package trainer

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func synthTrendAndChopSeries(startTS int64, count int, basePrice float64, mode string) []types.Candle {
	bars := make([]types.Candle, count)
	px := basePrice
	for i := 0; i < count; i++ {
		ts := startTS + int64(i)*300
		var delta float64
		switch mode {
		case "up":
			delta = px * (0.0018 + 0.0006*math.Sin(float64(i)*0.25))
		case "down":
			delta = -px * (0.0018 + 0.0006*math.Sin(float64(i)*0.25))
		case "chop":
			delta = px * 0.0012 * math.Sin(float64(i)*0.9)
		default:
			delta = px * 0.001 * math.Sin(float64(i)*0.4)
		}
		o := px
		c := px + delta
		h := math.Max(o, c) * 1.0025
		l := math.Min(o, c) * 0.9975
		// Inject a fakeout sweep & wick every 60 bars.
		if i > 30 && i%60 == 0 {
			h = math.Max(o, c) * 1.022
			c = o * 0.999
		}
		bars[i] = types.Candle{
			Timestamp: ts,
			Open:      o,
			High:      h,
			Low:       l,
			Close:     c,
			Volume:    1000 + float64(i%20)*50,
			QuoteVol:  (1000 + float64(i%20)*50) * c,
		}
		px = c
	}
	return bars
}

func TestBlindProfileAndAntiLeakageInvariants(t *testing.T) {
	t.Parallel()
	rng := rand.New(rand.NewSource(42)) //nolint:gosec // G404: deterministic test RNG
	cursorTS := int64(1710483900)       // 2024-03-15 06:25:00 UTC

	seenAnchors := make(map[float64]bool)
	for i := 0; i < 20; i++ {
		p := NewBlindProfile(rng, 68420.5, cursorTS, i)
		if p.Mirror {
			t.Fatalf("Mirror MUST always be false for crypto perp training")
		}
		if p.Anchor < 10 || p.Anchor > 1000 {
			t.Fatalf("Anchor out of [10,1000]: %v", p.Anchor)
		}
		if p.Decimals < 2 || p.Decimals > 8 {
			t.Fatalf("Decimals out of [2,8]: %d", p.Decimals)
		}
		// Exact UTC intraday clock preservation: (ts + offset) % 86400 == ts % 86400.
		if (cursorTS+p.VirtualEpochOffset)%86400 != cursorTS%86400 {
			t.Fatalf("UTC intraday phase corrupted: orig=%d shifted=%d", cursorTS%86400, (cursorTS+p.VirtualEpochOffset)%86400)
		}
		// Price round-trip inversion.
		blindPx := RealToBlindPrice(68420.5, p)
		back := BlindToRealPrice(blindPx, p)
		if math.Abs(back-68420.5)/68420.5 > 0.005 {
			t.Fatalf("price roundtrip drift too large: got %v want 68420.5", back)
		}
		seenAnchors[p.Anchor] = true
	}
	if len(seenAnchors) < 15 {
		t.Fatalf("expected randomized per-attempt anchors, got only %d distinct", len(seenAnchors))
	}

	// AssertBlindPayloadClean catches leaks.
	p := NewBlindProfile(rng, 68420.5, cursorTS, 1)
	if err := AssertBlindPayloadClean([]byte(`{"asset":"BTCUSDT"}`), "BTC/USDT:USDT", cursorTS, p); err == nil {
		t.Fatalf("expected leak error for real symbol")
	}
	if err := AssertBlindPayloadClean([]byte(fmt.Sprintf(`{"ts":%d}`, cursorTS)), "BTC/USDT:USDT", cursorTS, p); err == nil {
		t.Fatalf("expected leak error for real cursor timestamp")
	}
	if err := AssertBlindPayloadClean([]byte(`{"asset":"ASSET-02","clock":"UTC 06:25"}`), "BTC/USDT:USDT", cursorTS, p); err != nil {
		t.Fatalf("clean payload falsely flagged: %v", err)
	}
}

func TestParseBinanceVisionZip(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	fw, err := zw.Create("FTTUSDT-5m-2022-10.csv")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte(
		"open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n" +
			"1664582400000,24.10,24.30,24.00,24.20,1200,1664582699999,29040,150,650,15730,0\n" +
			"1664582700000,24.20,24.50,24.15,24.45,1500,1664582999999,36675,180,800,19560,0\n",
	))
	_ = zw.Close()

	bars, err := ParseBinanceVisionZip(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(bars) != 2 || bars[0].Timestamp != 1664582400 || bars[1].Close != 24.45 {
		t.Fatalf("unexpected parsed bars: %+v", bars)
	}

	t.Run("rejects_excess_zip_entries", func(t *testing.T) {
		var zbuf bytes.Buffer
		w := zip.NewWriter(&zbuf)
		for i := 0; i < maxZipEntries+1; i++ {
			f, err := w.Create(fmt.Sprintf("e-%03d.csv", i))
			if err != nil {
				t.Fatal(err)
			}
			_, _ = f.Write([]byte("open_time,open,high,low,close,volume,close_time,quote_volume\n"))
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := ParseBinanceVisionZip(zbuf.Bytes()); err == nil || !strings.Contains(err.Error(), "maximum entry count") {
			t.Fatalf("expected maximum entry count error, got: %v", err)
		}
	})

	t.Run("rejects_per_entry_uncompressed_bomb", func(t *testing.T) {
		orig := maxZipEntryUncompressedBytes
		maxZipEntryUncompressedBytes = 64 * 1024
		t.Cleanup(func() { maxZipEntryUncompressedBytes = orig })
		if orig != 64<<20 {
			t.Fatalf("unexpected default maxZipEntryUncompressedBytes: %d", orig)
		}

		var zbuf bytes.Buffer
		w := zip.NewWriter(&zbuf)
		f, err := w.Create("bomb.csv")
		if err != nil {
			t.Fatal(err)
		}
		payload := append(bytes.Repeat([]byte("a"), int(maxZipEntryUncompressedBytes)+1024), '\n')
		if _, err := f.Write(payload); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := ParseBinanceVisionZip(zbuf.Bytes()); err == nil || !strings.Contains(err.Error(), "maximum uncompressed size") {
			t.Fatalf("expected per-entry maximum uncompressed size error, got: %v", err)
		}
	})

	t.Run("rejects_total_uncompressed_bomb_across_entries", func(t *testing.T) {
		origEntry := maxZipEntryUncompressedBytes
		origTotal := maxZipTotalUncompressedBytes
		maxZipEntryUncompressedBytes = 64 * 1024
		maxZipTotalUncompressedBytes = 128 * 1024
		t.Cleanup(func() {
			maxZipEntryUncompressedBytes = origEntry
			maxZipTotalUncompressedBytes = origTotal
		})
		if origTotal != 128<<20 {
			t.Fatalf("unexpected default maxZipTotalUncompressedBytes: %d", origTotal)
		}

		var zbuf bytes.Buffer
		w := zip.NewWriter(&zbuf)
		// 3 entries of 50 KiB each: each < 64 KiB per-entry cap, total 150 KiB > 128 KiB total cap.
		line := append(bytes.Repeat([]byte(" "), 1023), '\n')
		for i := 0; i < 3; i++ {
			f, err := w.Create(fmt.Sprintf("part-%d.csv", i))
			if err != nil {
				t.Fatal(err)
			}
			for j := 0; j < 50; j++ {
				if _, err := f.Write(line); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := ParseBinanceVisionZip(zbuf.Bytes()); err == nil || !strings.Contains(err.Error(), "maximum total uncompressed size") {
			t.Fatalf("expected total maximum uncompressed size error, got: %v", err)
		}
	})

	t.Run("rejects_excess_candle_rows", func(t *testing.T) {
		var zbuf bytes.Buffer
		w := zip.NewWriter(&zbuf)
		f, err := w.Create("rows.csv")
		if err != nil {
			t.Fatal(err)
		}
		line := []byte("1664582400000,1,2,1,2,1,0,1\n")
		for i := 0; i < maxZipCandleRows+1; i++ {
			if _, err := f.Write(line); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := ParseBinanceVisionZip(zbuf.Bytes()); err == nil || !strings.Contains(err.Error(), "maximum candle rows") {
			t.Fatalf("expected maximum candle rows error, got: %v", err)
		}
	})
}

func TestRiskPreviewInvariantsAndFeeR(t *testing.T) {
	t.Parallel()
	p := BlindProfile{Anchor: 100, RefPrice: 100, Scale: 1, Decimals: 2, Mirror: false}
	// 0.3% tight stop on $100 bankroll, $3 risk -> notional $1000 -> 10x lev (exceeds 5x alt cap!) + 33% fee_R!
	rp := ComputeRiskPreview("SOL/USDT:USDT", DecisionLong, 100.0, 99.7, 100.9, 3.0, 100.0, 0.0001, p)
	if !hasCode(rp.HardViolations, decision.GateLeverageExceeded) {
		t.Fatalf("expected GateLeverageExceeded on 10x alt implied leverage, got %+v", rp.HardViolations)
	}
	if rp.FeeR < 0.30 {
		t.Fatalf("expected fee_R >= 0.30 for 0.3%% stop, got %.3f", rp.FeeR)
	}
	if len(rp.Warnings) == 0 {
		t.Fatalf("expected narrow stop friction warning")
	}

	// Clean 2.0% stop on $100 bankroll, $3 risk -> notional $150 -> 1.5x implied lev -> liqDist >> 2*stopPct -> 0 violations!
	clean := ComputeRiskPreview("SOL/USDT:USDT", DecisionLong, 100.0, 98.0, 104.5, 3.0, 100.0, 0.0001, p)
	if len(clean.HardViolations) != 0 {
		t.Fatalf("expected zero violations on disciplined 2%% stop, got %+v", clean.HardViolations)
	}
	if clean.ImpliedLeverage != 1.5 || clean.TargetR != 2.25 {
		t.Fatalf("unexpected sizing math: lev=%.2f targetR=%.2f", clean.ImpliedLeverage, clean.TargetR)
	}
}

func TestFullStageGatedFlowDualLedgerAndToxicWinFreeze(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	startTS := int64(1704067200) // 2024-01-01 00:00:00 UTC

	// Build a multi-symbol 5m dataset large enough for 1d/4h/1h/15m/5m mining.
	series := map[string][]types.Candle{
		"BTC/USDT:USDT": synthTrendAndChopSeries(startTS, 1200, 42000, "up"),
		"ETH/USDT:USDT": synthTrendAndChopSeries(startTS, 1200, 2300, "up"),
		"SOL/USDT:USDT": synthTrendAndChopSeries(startTS, 1200, 100, "down"),
		"ARB/USDT:USDT": synthTrendAndChopSeries(startTS, 1200, 1.8, "chop"),
	}

	scenarios := MineScenariosFromSeries(series, MineOptions{
		Source:             "test_synth",
		MinSpacingBars:     24,
		MaxPerSymbolBucket: 10,
	})
	if len(scenarios) == 0 {
		t.Fatalf("expected mined scenarios > 0")
	}

	packsDir := filepath.Join(t.TempDir(), "packs")
	ps := NewPackStore(packsDir)
	manifest, err := ps.SavePack(PackManifest{
		PackID:  "unit-pack-v1",
		Source:  "test_synth",
		Symbols: []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT", "ARB/USDT:USDT"},
	}, scenarios)
	if err != nil {
		t.Fatal(err)
	}
	if manifest.ScenarioCount != len(scenarios) || manifest.SHA256 == "" {
		t.Fatalf("invalid manifest: %+v", manifest)
	}

	db, err := cache.Open(filepath.Join(t.TempDir(), "train.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	svc := NewService(ps, db)
	svc.SetSeed(7)

	sess, err := svc.CreateSession(ctx, SessionConfig{
		PackID:         "unit-pack-v1",
		Mode:           DrillModeKairos,
		BatchSize:      10,
		BankrollUSD:    100,
		DefaultRiskUSD: 3,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Drill 1: verify Stage 1 physically omits 1h/15m/5m bars!
	d1, err := svc.NextDrill(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if d1.Stage != StageContext {
		t.Fatalf("expected stage context, got %s", d1.Stage)
	}
	if _, leaked := d1.BarsByTF["5m"]; leaked {
		t.Fatalf("5m bars MUST NOT be present in Stage 1 Context payload")
	}
	if _, leaked := d1.BarsByTF["15m"]; leaked {
		t.Fatalf("15m bars MUST NOT be present in Stage 1 Context payload")
	}
	if d1.Benchmark == nil || len(d1.Benchmark.Peers) != 0 {
		t.Fatalf("expected anonymous benchmark without peers during Stage 1")
	}

	// Cannot commit directional trade before unlocking Stage 3 Trigger.
	if _, err := svc.Commit(ctx, CommitRequest{AttemptID: d1.AttemptID, Decision: DecisionLong}); err == nil {
		t.Fatalf("expected commit before stage unlock to fail")
	}

	// Unlock Stage 2 Setup (1h+15m + Peers).
	d1s2, err := svc.SubmitStage1(ctx, d1.AttemptID, Stage1Submission{
		Direction: types.CycleDirectionUp,
		Phase:     types.WavePhaseSummer,
		Tradeable: true,
		ElapsedMs: 4500,
	})
	if err != nil {
		t.Fatal(err)
	}
	if d1s2.Stage != StageSetup {
		t.Fatalf("expected stage setup, got %s", d1s2.Stage)
	}
	if _, leaked := d1s2.BarsByTF["5m"]; leaked {
		t.Fatalf("5m bars MUST NOT be present in Stage 2 Setup payload")
	}
	if len(d1s2.BarsByTF["15m"]) == 0 || len(d1s2.BarsByTF["1h"]) == 0 {
		t.Fatalf("expected 1h and 15m bars unlocked at Stage 2")
	}
	if d1s2.Benchmark == nil || len(d1s2.Benchmark.Peers) == 0 {
		t.Fatalf("expected anonymous peers unlocked at Stage 2")
	}

	// Unlock Stage 3 Trigger (5m).
	d1s3, err := svc.SubmitStage2(ctx, d1.AttemptID, Stage2Submission{
		RelativeRole: "leader",
		HoldQuality:  "strong_hold",
		ElapsedMs:    3200,
	})
	if err != nil {
		t.Fatal(err)
	}
	if d1s3.Stage != StageTrigger || len(d1s3.BarsByTF["5m"]) == 0 {
		t.Fatalf("expected 5m unlocked at Stage 3")
	}

	// Commit with StopWidened=true (P0 hard gate!) -> ProcessScore MUST be 0 BEFORE reveal.
	committed, err := svc.Commit(ctx, CommitRequest{
		AttemptID:        d1.AttemptID,
		Decision:         DecisionLong,
		StopPriceBlind:   d1s3.CurrentPrice * 0.98,
		TargetPriceBlind: d1s3.CurrentPrice * 1.04,
		RiskUSD:          3.0,
		ReasonCodes:      []string{"structure_good"},
		StopBasis:        "5m_hl",
		Confidence:       4,
		StopWidened:      true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if committed.ProcessPreReveal == nil || !committed.ProcessPreReveal.P0Failed || committed.ProcessPreReveal.TotalScore != 0 {
		t.Fatalf("expected P0 failure & 0 pre-reveal process score, got %+v", committed.ProcessPreReveal)
	}
	if !hasCode(committed.ProcessPreReveal.P0Codes, GateStopWidened) {
		t.Fatalf("expected GATE_STOP_WIDENED in P0 codes: %+v", committed.ProcessPreReveal.P0Codes)
	}

	// Reveal: verify LegacyClimateDisplayOnly=true and FutureBars populated.
	rev, err := svc.Reveal(ctx, d1.AttemptID)
	if err != nil {
		t.Fatal(err)
	}
	if !rev.GroundTruth.LegacyClimateDisplayOnly {
		t.Fatalf("LegacyClimateDisplayOnly MUST be true")
	}
	if len(rev.FutureBars5m) == 0 {
		t.Fatalf("expected future bars on reveal")
	}
	if rev.GroundTruth.UserPlanNetR > 0 && (rev.Quadrant != QuadrantToxicWin || !rev.RewardFrozen) {
		t.Fatalf("expected TOXIC_WIN + RewardFrozen when P0 failed with positive NetR, got quad=%s frozen=%v", rev.Quadrant, rev.RewardFrozen)
	}

	// Verify BlockSummary zero-residual attribution invariant.
	bs, err := svc.BlockSummary(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if bs.Attribution.Residual != 0 {
		t.Fatalf("expected 0.000R attribution residual, got %v", bs.Attribution.Residual)
	}

	// Verify serialized Stage 1 payload passes clean check against real symbol & cursor.
	raw, _ := json.Marshal(d1)
	if err := AssertBlindPayloadClean(raw, rev.GroundTruth.ActualSymbol, rev.GroundTruth.ActualCursorTS, BlindProfile{Mirror: false}); err != nil {
		t.Fatalf("Stage 1 payload leaked ground truth: %v", err)
	}
}

func TestWrongSideStopTargetRiskGatesAndRevealConsistency(t *testing.T) {
	t.Parallel()
	p := BlindProfile{Anchor: 100, RefPrice: 100, Scale: 1, Decimals: 2, Mirror: false, RevealBarsCount: 24}

	// Wrong-side stop on Long & Short must flag GateNoStop + warning.
	badStopLong := ComputeRiskPreview("SOL/USDT:USDT", DecisionLong, 100.0, 102.0, 105.0, 3.0, 100.0, 0.0001, p)
	if !hasCode(badStopLong.HardViolations, decision.GateNoStop) || len(badStopLong.Warnings) == 0 {
		t.Fatalf("expected GateNoStop + warning for long stop >= entry, got viol=%+v warn=%+v", badStopLong.HardViolations, badStopLong.Warnings)
	}
	badStopShort := ComputeRiskPreview("SOL/USDT:USDT", DecisionShort, 100.0, 98.0, 95.0, 3.0, 100.0, 0.0001, p)
	if !hasCode(badStopShort.HardViolations, decision.GateNoStop) || len(badStopShort.Warnings) == 0 {
		t.Fatalf("expected GateNoStop + warning for short stop <= entry, got viol=%+v warn=%+v", badStopShort.HardViolations, badStopShort.Warnings)
	}

	// Wrong-side target must warn and keep TargetR == 0.
	badTargetLong := ComputeRiskPreview("SOL/USDT:USDT", DecisionLong, 100.0, 98.0, 95.0, 3.0, 100.0, 0.0001, p)
	if badTargetLong.TargetR != 0 || len(badTargetLong.Warnings) == 0 {
		t.Fatalf("expected TargetR=0 + warning for wrong-side long target, got targetR=%v warn=%+v", badTargetLong.TargetR, badTargetLong.Warnings)
	}
	badTargetShort := ComputeRiskPreview("SOL/USDT:USDT", DecisionShort, 100.0, 102.0, 105.0, 3.0, 100.0, 0.0001, p)
	if badTargetShort.TargetR != 0 || len(badTargetShort.Warnings) == 0 {
		t.Fatalf("expected TargetR=0 + warning for wrong-side short target, got targetR=%v warn=%+v", badTargetShort.TargetR, badTargetShort.Warnings)
	}

	// Continuous maxLossCap across bankroll=19, 20, 40, 100 (no step jump at 20).
	c19 := ComputeRiskPreview("BTC/USDT:USDT", DecisionLong, 100.0, 98.0, 104.0, 0.78, 19.0, 0.0001, p)
	c20 := ComputeRiskPreview("BTC/USDT:USDT", DecisionLong, 100.0, 98.0, 104.0, 0.80, 20.0, 0.0001, p)
	if !hasCode(c19.HardViolations, decision.GateRiskTooLarge) {
		t.Fatalf("expected risk=0.78 > 4%% of $19 to trigger GateRiskTooLarge, got %+v", c19.HardViolations)
	}
	if hasCode(c20.HardViolations, decision.GateRiskTooLarge) {
		t.Fatalf("expected risk=0.80 == 4%% of $20 to pass, got %+v", c20.HardViolations)
	}

	// EvaluateReveal must not produce stop_hit_first profit on wrong-side stop,
	// nor settle at bar 0 on wrong-side target, and must match RevealBarsCount horizon.
	cursorTS := int64(1704067200)
	fwd := make([]types.Candle, 48)
	for i := range fwd {
		px := 100.0
		if i >= 24 {
			px = 130.0 // spike ONLY after RevealBarsCount=24
		}
		fwd[i] = types.Candle{
			Timestamp: cursorTS + int64(i)*300,
			Open:      px,
			High:      px + 0.5,
			Low:       px - 0.5,
			Close:     px,
			Volume:    1000,
		}
	}
	sc := Scenario{
		ID:           "sc-reveal-guard",
		Symbol:       "BTC/USDT:USDT",
		CursorTS:     cursorTS,
		Bucket:       BucketChopPass,
		ATR15mPct:    1.0,
		FutureBars5m: fwd,
		LegacySeason: "WINTER",
	}

	preBadStop, prevBadStop := EvaluatePreReveal(DrillModeNaked, sc, p, nil, nil, CommitRequest{
		Decision:       DecisionLong,
		StopPriceBlind: 102.0,
		RiskUSD:        3.0,
		StopBasis:      "5m_hl",
	}, 100, 0)
	if !preBadStop.P0Failed || !hasCode(preBadStop.P0Codes, decision.GateNoStop) {
		t.Fatalf("expected P0 GateNoStop on wrong-side stop, got %+v", preBadStop)
	}
	revBadStop, _ := EvaluateReveal("att-bad-stop", DrillModeNaked, sc, p, CommitRequest{
		Decision:       DecisionLong,
		StopPriceBlind: 102.0,
		RiskUSD:        3.0,
		StopBasis:      "5m_hl",
	}, preBadStop, prevBadStop, 0, nil, 1, 10)
	if revBadStop.GroundTruth.StopHitFirst && revBadStop.GroundTruth.UserPlanNetR > 0 {
		t.Fatalf("wrong-side stop must never yield stop_hit_first profit: %+v", revBadStop.GroundTruth)
	}
	if len(revBadStop.FutureBars5m) != 24 {
		t.Fatalf("expected 24 revealed bars, got %d", len(revBadStop.FutureBars5m))
	}
	if revBadStop.GroundTruth.MaxRealizableR > 1.0 {
		t.Fatalf("expected outcome horizon matched to 24 revealed bars (flat at 100), got MaxRealizableR=%v", revBadStop.GroundTruth.MaxRealizableR)
	}

	preBadTgt, prevBadTgt := EvaluatePreReveal(DrillModeNaked, sc, p, nil, nil, CommitRequest{
		Decision:         DecisionLong,
		StopPriceBlind:   98.0,
		TargetPriceBlind: 95.0,
		RiskUSD:          3.0,
		StopBasis:        "5m_hl",
	}, 100, 0)
	revBadTgt, _ := EvaluateReveal("att-bad-tgt", DrillModeNaked, sc, p, CommitRequest{
		Decision:         DecisionLong,
		StopPriceBlind:   98.0,
		TargetPriceBlind: 95.0,
		RiskUSD:          3.0,
		StopBasis:        "5m_hl",
	}, preBadTgt, prevBadTgt, 0, nil, 1, 10)
	if revBadTgt.GroundTruth.TargetHitFirst {
		t.Fatalf("wrong-side target must not settle at bar 0 as target_hit_first: %+v", revBadTgt.GroundTruth)
	}
}

func TestOwnTradeProbeMechRSessionValidationAndMultiBlock(t *testing.T) {
	ctx := context.Background()
	startTS := int64(1704067200)
	upBars := synthTrendAndChopSeries(startTS, 300, 100, "up")
	probeEntryMs := upBars[120].Timestamp * 1000
	scenarios := MineScenariosFromSeries(map[string][]types.Candle{
		"BTC/USDT:USDT": upBars,
	}, MineOptions{
		Source:             "test_synth",
		MinSpacingBars:     24,
		MaxPerSymbolBucket: 10,
		OwnTrades: []cache.SyncedTrade{
			{
				ID:          "tr-1",
				Symbol:      "BTC/USDT:USDT",
				Direction:   "long",
				Status:      "closed",
				EntryTimeMs: probeEntryMs,
			},
		},
	})
	var probes []Scenario
	for _, sc := range scenarios {
		if sc.Bucket == BucketOwnTradeProbe {
			probes = append(probes, sc)
		}
	}
	if len(probes) == 0 {
		t.Fatalf("expected own_trade_probe scenarios")
	}
	hasNonZero := false
	for _, p := range probes {
		if p.LongMechR != 0 || p.ShortMechR != 0 {
			hasNonZero = true
			break
		}
	}
	if !hasNonZero {
		t.Fatalf("expected real LongMechR/ShortMechR on own_trade_probe, got all zeros: %+v", probes)
	}

	// XDG_DATA_HOME support in DefaultPacksDir.
	xdg := filepath.Join(t.TempDir(), "xdg-data")
	t.Setenv("XDG_DATA_HOME", xdg)
	if got := DefaultPacksDir(); !strings.HasPrefix(got, xdg) {
		t.Fatalf("DefaultPacksDir ignored XDG_DATA_HOME: got %q want prefix %q", got, xdg)
	}

	// SessionConfig validation & multi-block scoping.
	ps := NewPackStore(filepath.Join(t.TempDir(), "packs"))
	if _, err := ps.SavePack(PackManifest{PackID: "multi-pack", Source: "test", Symbols: []string{"BTC/USDT:USDT"}}, scenarios); err != nil {
		t.Fatal(err)
	}
	db, err := cache.Open(filepath.Join(t.TempDir(), "multi.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	svc := NewService(ps, db)
	svc.SetSeed(99)

	for _, bad := range []SessionConfig{
		{PackID: "multi-pack", Mode: "invalid_mode"},
		{PackID: "multi-pack", BatchSize: 999},
		{PackID: "multi-pack", BatchSize: -5},
		{PackID: "multi-pack", FocusBucket: "nonexistent_bucket"},
		{PackID: "multi-pack", BankrollUSD: -10},
	} {
		if _, err := svc.CreateSession(ctx, bad); err == nil {
			t.Fatalf("expected invalid SessionConfig %+v to fail", bad)
		}
	}

	sess, err := svc.CreateSession(ctx, SessionConfig{PackID: "multi-pack", Mode: DrillModeNaked})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Mode != DrillModeNaked || sess.BatchSize != 10 {
		t.Fatalf("expected defaults batch_size=10, got %+v", sess)
	}

	// Check Commit GATE_RISK_TOO_LARGE & GATE_NO_STOP_BASIS enforcement + resume block_progress.
	d1, err := svc.NextDrill(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	resumed, err := svc.NextDrill(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if d1.BlockProgress != 0 || resumed.BlockProgress != 0 {
		t.Fatalf("expected block_progress=0 on initial and resumed drill, got %d and %d", d1.BlockProgress, resumed.BlockProgress)
	}
	if _, err := svc.Commit(ctx, CommitRequest{
		AttemptID:        d1.AttemptID,
		Decision:         DecisionLong,
		StopPriceBlind:   d1.CurrentPrice * 0.98,
		TargetPriceBlind: d1.CurrentPrice * 0.95,
		RiskUSD:          3,
		StopBasis:        "5m_hl",
	}); err == nil {
		t.Fatalf("expected wrong-side target commit to fail")
	}
	cm1, err := svc.Commit(ctx, CommitRequest{
		AttemptID:      d1.AttemptID,
		Decision:       DecisionLong,
		StopPriceBlind: d1.CurrentPrice * 0.98,
		RiskUSD:        -5,
		StopBasis:      "",
		ReasonCodes:    []string{"structure_good"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if cm1.ProcessPreReveal == nil || !hasCode(cm1.ProcessPreReveal.P0Codes, decision.GateRiskTooLarge) || !hasCode(cm1.ProcessPreReveal.P0Codes, decision.GateNoStopBasis) {
		t.Fatalf("expected GATE_RISK_TOO_LARGE & GATE_NO_STOP_BASIS, got %+v", cm1.ProcessPreReveal)
	}
	rev1, err := svc.Reveal(ctx, d1.AttemptID)
	if err != nil {
		t.Fatal(err)
	}
	if rev1.BlockProgress != 1 || rev1.BlockReady {
		t.Fatalf("expected 1/10 not ready, got %d/%d ready=%v", rev1.BlockProgress, rev1.BlockSize, rev1.BlockReady)
	}

	// Complete drills 2..12 to verify Block 1 boundary (10/10) and Block 2 isolation (11 -> 1/10, 12 -> 2/10).
	for i := 2; i <= 12; i++ {
		d, err := svc.NextDrill(ctx, sess.ID)
		if err != nil {
			t.Fatal(err)
		}
		wantBefore := (i - 1) % 10
		if d.BlockProgress != wantBefore {
			t.Fatalf("drill %d before reveal: got block_progress=%d want %d", i, d.BlockProgress, wantBefore)
		}
		if _, err := svc.Commit(ctx, CommitRequest{
			AttemptID:   d.AttemptID,
			Decision:    DecisionPass,
			ReasonCodes: []string{"structure_bad"},
		}); err != nil {
			t.Fatal(err)
		}
		rv, err := svc.Reveal(ctx, d.AttemptID)
		if err != nil {
			t.Fatal(err)
		}
		wantAfter := (i-1)%10 + 1
		wantReady := i%10 == 0
		if rv.BlockProgress != wantAfter || rv.BlockReady != wantReady {
			t.Fatalf("drill %d reveal: got %d/10 ready=%v, want %d/10 ready=%v", i, rv.BlockProgress, rv.BlockReady, wantAfter, wantReady)
		}
		if i == 10 {
			bs1, err := svc.BlockSummary(ctx, sess.ID)
			if err != nil {
				t.Fatal(err)
			}
			if bs1.BlockIndex != 1 || bs1.TotalDrills != 10 {
				t.Fatalf("expected block 1 summary with 10 drills, got %+v", bs1)
			}
		}
	}
	bs2, err := svc.BlockSummary(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if bs2.BlockIndex != 2 || bs2.TotalDrills != 2 {
		t.Fatalf("expected block 2 summary scoped to 2 drills, got block=%d total=%d", bs2.BlockIndex, bs2.TotalDrills)
	}
}

func TestSeedFromLocalCacheMergesHTFHistoryZeroLookahead(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := cache.Open(filepath.Join(t.TempDir(), "cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	// Anchor 65 days before 5m window so 5m-only aggregation could produce at most 1 daily bar.
	baseDay := int64(1704067200) // 2024-01-01 00:00:00 UTC
	start5m := baseDay + 65*86400

	synthHTF := func(startTS, stepSec int64, count int, basePx float64) []types.Candle {
		out := make([]types.Candle, count)
		px := basePx
		for i := 0; i < count; i++ {
			ts := startTS + int64(i)*stepSec
			out[i] = types.Candle{
				Timestamp: ts,
				Open:      px,
				High:      px * 1.005,
				Low:       px * 0.995,
				Close:     px * 1.001,
				Volume:    100,
			}
			px *= 1.001
		}
		return out
	}

	btc5m := synthTrendAndChopSeries(start5m, 420, 50000, "up")
	eth5m := synthTrendAndChopSeries(start5m, 420, 2500, "down")
	if err := db.UpsertKlines(ctx, "BTC/USDT:USDT", "5m", "bybit", btc5m); err != nil {
		t.Fatal(err)
	}
	if err := db.UpsertKlines(ctx, "ETH/USDT:USDT", "5m", "bybit", eth5m); err != nil {
		t.Fatal(err)
	}

	// BTC has cached HTF on bybit; ETH has 4h/1h/15m on bybit and 1d on binance fallback.
	if err := db.UpsertKlines(ctx, "BTC/USDT:USDT", "1d", "bybit", synthHTF(baseDay, 86400, 70, 46000)); err != nil {
		t.Fatal(err)
	}
	if err := db.UpsertKlines(ctx, "ETH/USDT:USDT", "1d", "binance", synthHTF(baseDay, 86400, 70, 2300)); err != nil {
		t.Fatal(err)
	}
	for sym, basePx := range map[string]float64{"BTC/USDT:USDT": 46000, "ETH/USDT:USDT": 2300} {
		if err := db.UpsertKlines(ctx, sym, "4h", "bybit", synthHTF(start5m-100*14400, 14400, 120, basePx)); err != nil {
			t.Fatal(err)
		}
		h1Bars := synthHTF(start5m-120*3600, 3600, 140, basePx)
		// Poison a 1h bar that overlaps the closed 5m window; closed 5m aggregation must overwrite it.
		for idx := range h1Bars {
			if h1Bars[idx].Timestamp == start5m+3600 {
				h1Bars[idx].Close = 999999
			}
		}
		if err := db.UpsertKlines(ctx, sym, "1h", "bybit", h1Bars); err != nil {
			t.Fatal(err)
		}
		if err := db.UpsertKlines(ctx, sym, "15m", "bybit", synthHTF(start5m-140*900, 900, 200, basePx)); err != nil {
			t.Fatal(err)
		}
	}

	ps := NewPackStore(filepath.Join(t.TempDir(), "packs"))
	manifest, err := SeedFromLocalCache(ctx, ps, db, "local-cache-htf-test", "")
	if err != nil {
		t.Fatalf("SeedFromLocalCache failed: %v", err)
	}
	if manifest.ScenarioCount == 0 {
		t.Fatalf("expected mined scenarios > 0")
	}

	scenarios, err := ps.LoadScenarios("local-cache-htf-test")
	if err != nil {
		t.Fatalf("LoadScenarios failed: %v", err)
	}
	for _, sc := range scenarios {
		if got := len(sc.BarsByTF["5m"]); got != 240 {
			t.Fatalf("%s expected 240 5m bars, got %d", sc.ID, got)
		}
		if got := len(sc.BarsByTF["1d"]); got < 50 {
			t.Fatalf("%s expected >=50 1d bars from merged cache history, got %d", sc.ID, got)
		}
		if got := len(sc.BarsByTF["4h"]); got < 80 {
			t.Fatalf("%s expected >=80 4h bars, got %d", sc.ID, got)
		}
		if got := len(sc.BarsByTF["1h"]); got < 80 {
			t.Fatalf("%s expected >=80 1h bars, got %d", sc.ID, got)
		}
		if got := len(sc.BarsByTF["15m"]); got < 80 {
			t.Fatalf("%s expected >=80 15m bars, got %d", sc.ID, got)
		}
		for tf, bars := range sc.BarsByTF {
			tfSec := tfDurationSec(tf)
			var prevTS int64
			for _, b := range bars {
				if b.Timestamp <= prevTS {
					t.Fatalf("%s tf=%s non-increasing timestamp %d <= %d", sc.ID, tf, b.Timestamp, prevTS)
				}
				prevTS = b.Timestamp
				if b.Timestamp+tfSec > sc.CursorTS {
					t.Fatalf("%s tf=%s lookahead leak: bar open=%d close=%d > cursor=%d", sc.ID, tf, b.Timestamp, b.Timestamp+tfSec, sc.CursorTS)
				}
				if tf == "1h" && b.Timestamp == start5m+3600 && b.Close == 999999 {
					t.Fatalf("%s tf=1h overlapping cached bar was not overwritten by closed 5m aggregation", sc.ID)
				}
			}
		}
	}
}

func TestValidatePackIDAndPackStoreContainment(t *testing.T) {
	t.Parallel()
	validIDs := []string{
		"e2e-pack",
		"unit-pack-v1",
		"local-cache-20240101",
		"vision-20240101",
		"pack.1_2-3",
		strings.Repeat("a", 128),
	}
	for _, id := range validIDs {
		if err := ValidatePackID(id); err != nil {
			t.Fatalf("ValidatePackID(%q) unexpected error: %v", id, err)
		}
	}

	invalidIDs := []string{
		"",
		"../escape",
		`..\escape`,
		"/tmp/abs",
		"nested/id",
		`nested\id`,
		"..",
		".",
		".hidden",
		"-leading-dash",
		"_leading_underscore",
		"has space",
		strings.Repeat("a", 129),
	}

	root := t.TempDir()
	packsDir := filepath.Join(root, "packs")
	ps := NewPackStore(packsDir)

	for _, bad := range invalidIDs {
		if err := ValidatePackID(bad); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("ValidatePackID(%q) = %v, want ErrInvalidPackID", bad, err)
		}
		if _, err := ps.SavePack(PackManifest{PackID: bad, Source: "test"}, nil); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("SavePack(%q) = %v, want ErrInvalidPackID", bad, err)
		}
		if _, err := ps.ReadManifest(bad); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("ReadManifest(%q) = %v, want ErrInvalidPackID", bad, err)
		}
		if _, err := ps.LoadScenarios(bad); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("LoadScenarios(%q) = %v, want ErrInvalidPackID", bad, err)
		}
	}

	// Ensure no directory was created outside packsDir.
	if _, err := os.Stat(filepath.Join(root, "escape")); !os.IsNotExist(err) {
		t.Fatalf("traversal created unexpected path %q (err=%v)", filepath.Join(root, "escape"), err)
	}

	// Reject symlinked pack directory under BaseDir in SavePack, ReadManifest, LoadScenarios, and ListPacks.
	if err := os.MkdirAll(packsDir, 0o750); err != nil {
		t.Fatal(err)
	}
	outsideDir := filepath.Join(root, "outside-pack")
	if err := os.MkdirAll(outsideDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "manifest.json"), []byte(`{"pack_id":"sym-pack","version":"train_pack.v1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(packsDir, "sym-pack")); err != nil {
		t.Skipf("symlink creation unavailable: %v", err)
	}
	if _, err := ps.ReadManifest("sym-pack"); !errors.Is(err, ErrInvalidPackID) {
		t.Fatalf("ReadManifest(symlink) = %v, want ErrInvalidPackID", err)
	}
	if _, err := ps.LoadScenarios("sym-pack"); !errors.Is(err, ErrInvalidPackID) {
		t.Fatalf("LoadScenarios(symlink) = %v, want ErrInvalidPackID", err)
	}
	if _, err := ps.SavePack(PackManifest{PackID: "sym-pack", Source: "test"}, nil); !errors.Is(err, ErrInvalidPackID) {
		t.Fatalf("SavePack(symlink) = %v, want ErrInvalidPackID", err)
	}
	packs, err := ps.ListPacks()
	if err != nil {
		t.Fatalf("ListPacks failed: %v", err)
	}
	for _, p := range packs {
		if p.PackID == "sym-pack" {
			t.Fatalf("ListPacks should skip symlinked pack directory, got %+v", packs)
		}
	}
}

func TestSeedFailFastOnInvalidPackID(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	ps := NewPackStore(filepath.Join(t.TempDir(), "packs"))
	db, err := cache.Open(filepath.Join(t.TempDir(), "cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	badIDs := []string{"../escape", `..\escape`, "/tmp/abs", "nested/id", "..", ".hidden"}
	for _, bad := range badIDs {
		if _, err := SeedFromLocalCache(ctx, ps, db, bad, ""); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("SeedFromLocalCache(%q) = %v, want ErrInvalidPackID", bad, err)
		}
		if _, err := SeedFromBinanceVision(ctx, ps, VisionSeedConfig{PackID: bad}); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("SeedFromBinanceVision(%q) = %v, want ErrInvalidPackID", bad, err)
		}
	}

	// Empty pack_id still triggers default ID generation (and proceeds to cache check, not ErrInvalidPackID).
	_, err = SeedFromLocalCache(ctx, ps, db, "", "")
	if errors.Is(err, ErrInvalidPackID) {
		t.Fatalf("empty packID should trigger default ID generation, got ErrInvalidPackID: %v", err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func TestPackStoreSecurityHardening(t *testing.T) {
	root := t.TempDir()
	packsDir := filepath.Join(root, "packs")
	ps := NewPackStore(packsDir)

	validScenarios := []Scenario{
		{ID: "sc-1", Symbol: "BTC/USDT:USDT", Bucket: BucketTrendContinuation},
	}

	t.Run("atomic_save_and_sha256_verification", func(t *testing.T) {
		m, err := ps.SavePack(PackManifest{PackID: "good-pack", Source: "test"}, validScenarios)
		if err != nil {
			t.Fatalf("SavePack failed: %v", err)
		}
		if !validSHA256Re.MatchString(m.SHA256) {
			t.Fatalf("expected 64-char hex sha256, got %q", m.SHA256)
		}
		entries, err := os.ReadDir(filepath.Join(packsDir, "good-pack"))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".tmp") {
				t.Fatalf("unexpected leftover temp file: %s", e.Name())
			}
		}
		loaded, err := ps.LoadScenarios("good-pack")
		if err != nil {
			t.Fatalf("LoadScenarios failed: %v", err)
		}
		if len(loaded) != 1 || loaded[0].ID != "sc-1" {
			t.Fatalf("unexpected loaded scenarios: %+v", loaded)
		}

		// Tamper with scenarios.jsonl.gz without updating manifest.json.
		var tampered bytes.Buffer
		gz := gzip.NewWriter(&tampered)
		_, _ = gz.Write([]byte(`{"id":"tampered","symbol":"BTC/USDT:USDT"}` + "\n"))
		_ = gz.Close()
		if err := os.WriteFile(filepath.Join(packsDir, "good-pack", "scenarios.jsonl.gz"), tampered.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ps.LoadScenarios("good-pack"); err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
			t.Fatalf("expected sha256 mismatch error, got: %v", err)
		}
	})

	t.Run("rejects_missing_or_malformed_manifest_sha256", func(t *testing.T) {
		if _, err := ps.SavePack(PackManifest{PackID: "bad-hash-pack", Source: "test"}, validScenarios); err != nil {
			t.Fatal(err)
		}
		for _, badHash := range []string{"", "not-a-hash", strings.Repeat("z", 64), strings.Repeat("a", 63)} {
			raw, _ := json.Marshal(PackManifest{
				PackID:  "bad-hash-pack",
				Version: PackFormatVersion,
				SHA256:  badHash,
			})
			if err := os.WriteFile(filepath.Join(packsDir, "bad-hash-pack", "manifest.json"), raw, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := ps.LoadScenarios("bad-hash-pack"); err == nil || !strings.Contains(err.Error(), "invalid pack manifest sha256") {
				t.Fatalf("sha256=%q: expected invalid sha256 error, got: %v", badHash, err)
			}
		}
	})

	t.Run("rejects_gzip_decompression_bomb", func(t *testing.T) {
		orig := maxScenariosUncompressedBytes
		maxScenariosUncompressedBytes = 128 * 1024
		t.Cleanup(func() { maxScenariosUncompressedBytes = orig })
		if orig != 128<<20 {
			t.Fatalf("unexpected default maxScenariosUncompressedBytes: %d", orig)
		}

		packDir := filepath.Join(packsDir, "gzip-bomb")
		if err := os.MkdirAll(packDir, 0o750); err != nil {
			t.Fatal(err)
		}
		scenPath := filepath.Join(packDir, "scenarios.jsonl.gz")
		f, err := os.Create(scenPath) //nolint:gosec // G304: test fixture inside t.TempDir()
		if err != nil {
			t.Fatal(err)
		}
		hasher := sha256.New()
		gz := gzip.NewWriter(io.MultiWriter(f, hasher))
		line := append(bytes.Repeat([]byte(" "), 4095), '\n')
		for written := int64(0); written < maxScenariosUncompressedBytes+8192; {
			n, err := gz.Write(line)
			if err != nil {
				t.Fatal(err)
			}
			written += int64(n)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		mBytes, _ := json.Marshal(PackManifest{
			PackID:  "gzip-bomb",
			Version: PackFormatVersion,
			SHA256:  hex.EncodeToString(hasher.Sum(nil)),
		})
		if err := os.WriteFile(filepath.Join(packDir, "manifest.json"), mBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ps.LoadScenarios("gzip-bomb"); err == nil || !strings.Contains(err.Error(), "maximum uncompressed size") {
			t.Fatalf("expected maximum uncompressed size error, got: %v", err)
		}
	})

	t.Run("rejects_excess_scenario_count", func(t *testing.T) {
		packDir := filepath.Join(packsDir, "too-many-scenarios")
		if err := os.MkdirAll(packDir, 0o750); err != nil {
			t.Fatal(err)
		}
		scenPath := filepath.Join(packDir, "scenarios.jsonl.gz")
		f, err := os.Create(scenPath) //nolint:gosec // G304: test fixture inside t.TempDir()
		if err != nil {
			t.Fatal(err)
		}
		hasher := sha256.New()
		gz := gzip.NewWriter(io.MultiWriter(f, hasher))
		line := []byte("{}\n")
		for i := 0; i < maxScenarioCount+1; i++ {
			if _, err := gz.Write(line); err != nil {
				t.Fatal(err)
			}
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		mBytes, _ := json.Marshal(PackManifest{
			PackID:  "too-many-scenarios",
			Version: PackFormatVersion,
			SHA256:  hex.EncodeToString(hasher.Sum(nil)),
		})
		if err := os.WriteFile(filepath.Join(packDir, "manifest.json"), mBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ps.LoadScenarios("too-many-scenarios"); err == nil || !strings.Contains(err.Error(), "maximum scenario count") {
			t.Fatalf("expected maximum scenario count error, got: %v", err)
		}
	})

	t.Run("rejects_oversized_manifest", func(t *testing.T) {
		packDir := filepath.Join(packsDir, "big-manifest")
		if err := os.MkdirAll(packDir, 0o750); err != nil {
			t.Fatal(err)
		}
		big := bytes.Repeat([]byte(" "), int(maxManifestBytes)+1)
		if err := os.WriteFile(filepath.Join(packDir, "manifest.json"), big, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ps.ReadManifest("big-manifest"); err == nil || !strings.Contains(err.Error(), "exceeds maximum size") {
			t.Fatalf("expected oversized manifest error, got: %v", err)
		}
	})

	t.Run("rejects_symlinked_pack_files", func(t *testing.T) {
		outside := filepath.Join(root, "outside-secret.json")
		if err := os.WriteFile(outside, []byte(`{"pack_id":"file-sym","version":"train_pack.v1"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		packDir := filepath.Join(packsDir, "file-sym-manifest")
		if err := os.MkdirAll(packDir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(packDir, "manifest.json")); err != nil {
			t.Skipf("symlink creation unavailable: %v", err)
		}
		if _, err := ps.ReadManifest("file-sym-manifest"); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("ReadManifest(symlinked manifest.json) = %v, want ErrInvalidPackID", err)
		}
		if _, err := ps.LoadScenarios("file-sym-manifest"); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("LoadScenarios(symlinked manifest.json) = %v, want ErrInvalidPackID", err)
		}
		if _, err := ps.SavePack(PackManifest{PackID: "file-sym-manifest", Source: "test"}, validScenarios); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("SavePack(symlinked manifest.json) = %v, want ErrInvalidPackID", err)
		}

		// Now test symlinked scenarios.jsonl.gz with a valid regular manifest.json.
		if _, err := ps.SavePack(PackManifest{PackID: "file-sym-scen", Source: "test"}, validScenarios); err != nil {
			t.Fatal(err)
		}
		scenPath := filepath.Join(packsDir, "file-sym-scen", "scenarios.jsonl.gz")
		if err := os.Remove(scenPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, scenPath); err != nil {
			t.Fatal(err)
		}
		if _, err := ps.LoadScenarios("file-sym-scen"); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("LoadScenarios(symlinked scenarios.jsonl.gz) = %v, want ErrInvalidPackID", err)
		}
		if _, err := ps.SavePack(PackManifest{PackID: "file-sym-scen", Source: "test"}, validScenarios); !errors.Is(err, ErrInvalidPackID) {
			t.Fatalf("SavePack(symlinked scenarios.jsonl.gz) = %v, want ErrInvalidPackID", err)
		}
	})
}

func TestBinanceVisionFetchAndSeedSecurity(t *testing.T) {
	ctx := context.Background()

	t.Run("rejects_invalid_url_segments_before_http", func(t *testing.T) {
		noHTTP := &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				t.Fatalf("unexpected HTTP request for invalid params: %s", req.URL.String())
				return nil, errors.New("should not be called")
			}),
		}

		badSymbols := []string{"", "   ", "USDT", "../BTCUSDT", "BTC?x=1", "BTC#frag", "BTC%2FUSDT", strings.Repeat("A", 33)}
		for _, sym := range badSymbols {
			if _, err := FetchBinanceVisionMonthlyKlines(ctx, noHTTP, sym, "5m", "2024-01"); err == nil {
				t.Fatalf("FetchBinanceVisionMonthlyKlines(sym=%q) expected error, got nil", sym)
			}
		}
		badTFs := []string{"", "../5m", "2m", "5m?x=1", "5m/evil"}
		for _, tf := range badTFs {
			if _, err := FetchBinanceVisionMonthlyKlines(ctx, noHTTP, "BTCUSDT", tf, "2024-01"); err == nil {
				t.Fatalf("FetchBinanceVisionMonthlyKlines(tf=%q) expected error, got nil", tf)
			}
		}
		badMonths := []string{"", "2024-00", "2024-13", "2024-1", "../2024-01", "2024-01?x=1"}
		for _, ym := range badMonths {
			if _, err := FetchBinanceVisionMonthlyKlines(ctx, noHTTP, "BTCUSDT", "5m", ym); err == nil {
				t.Fatalf("FetchBinanceVisionMonthlyKlines(ym=%q) expected error, got nil", ym)
			}
		}

		ps := NewPackStore(filepath.Join(t.TempDir(), "packs"))
		if _, err := SeedFromBinanceVision(ctx, ps, VisionSeedConfig{
			PackID:     "bad-sym-seed",
			Symbols:    []string{"../BTCUSDT"},
			Months:     []string{"2024-01"},
			HTTPClient: noHTTP,
		}); err == nil {
			t.Fatalf("SeedFromBinanceVision expected error for invalid symbol")
		}
		if _, err := SeedFromBinanceVision(ctx, ps, VisionSeedConfig{
			PackID:     "bad-ym-seed",
			Symbols:    []string{"BTCUSDT"},
			Months:     []string{"2024-13"},
			HTTPClient: noHTTP,
		}); err == nil {
			t.Fatalf("SeedFromBinanceVision expected error for invalid month")
		}
	})

	t.Run("blocks_http_redirects", func(t *testing.T) {
		var targetHits atomic.Int32
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			targetHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer target.Close()

		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+"/evil.zip", http.StatusFound)
		}))
		defer redirector.Close()

		// Even if the caller passes a permissive CheckRedirect, the helper must override it.
		cli := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return nil },
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				cloned := req.Clone(req.Context())
				cloned.URL.Scheme = "http"
				cloned.URL.Host = strings.TrimPrefix(redirector.URL, "http://")
				return http.DefaultTransport.RoundTrip(cloned)
			}),
		}

		if _, err := FetchBinanceVisionMonthlyKlines(ctx, cli, "BTCUSDT", "5m", "2024-01"); err == nil || !strings.Contains(err.Error(), "HTTP 302") {
			t.Fatalf("expected HTTP 302 error on redirect, got: %v", err)
		}
		if targetHits.Load() != 0 {
			t.Fatalf("redirect target should never be requested, got %d hits", targetHits.Load())
		}

		ps := NewPackStore(filepath.Join(t.TempDir(), "packs"))
		if _, err := SeedFromBinanceVision(ctx, ps, VisionSeedConfig{
			PackID:     "redirect-seed",
			Symbols:    []string{"BTCUSDT"},
			Months:     []string{"2024-01"},
			HTTPClient: cli,
		}); err == nil || !strings.Contains(err.Error(), "HTTP 302") {
			t.Fatalf("SeedFromBinanceVision expected HTTP 302 error on redirect, got: %v", err)
		}
		if targetHits.Load() != 0 {
			t.Fatalf("SeedFromBinanceVision redirect target should never be requested, got %d hits", targetHits.Load())
		}
	})

	t.Run("rejects_oversized_compressed_zip_response", func(t *testing.T) {
		orig := maxVisionZipBytes
		maxVisionZipBytes = 64 * 1024
		t.Cleanup(func() { maxVisionZipBytes = orig })
		if orig != 128<<20 {
			t.Fatalf("unexpected default maxVisionZipBytes: %d", orig)
		}

		cli := &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(io.LimitReader(zeroReader{}, maxVisionZipBytes+1)),
					Header:     make(http.Header),
				}, nil
			}),
		}
		if _, err := FetchBinanceVisionMonthlyKlines(ctx, cli, "BTCUSDT", "5m", "2024-01"); err == nil || !strings.Contains(err.Error(), "exceeds maximum size") {
			t.Fatalf("expected oversized archive error, got: %v", err)
		}
	})
}
