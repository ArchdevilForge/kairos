package trainer

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"path/filepath"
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
	rng := rand.New(rand.NewSource(42))
	cursorTS := int64(1710483900) // 2024-03-15 06:25:00 UTC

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
}

func TestRiskPreviewInvariantsAndFeeR(t *testing.T) {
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
