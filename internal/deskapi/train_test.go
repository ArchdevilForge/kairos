package deskapi_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/trainer"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestTrainAPIEndToEnd(t *testing.T) {
	t.Parallel()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-train.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Seed a tiny valid pack directly via PackStore.
	packsDir := filepath.Join(t.TempDir(), "packs")
	ps := trainer.NewPackStore(packsDir)

	baseTS := int64(1704067200)
	makeBars := func(n int, stepSec int64, px float64) []types.Candle {
		out := make([]types.Candle, n)
		for i := 0; i < n; i++ {
			p := px * (1 + float64(i)*0.0005)
			out[i] = types.Candle{
				Timestamp: baseTS + int64(i)*stepSec,
				Open:      p,
				High:      p * 1.003,
				Low:       p * 0.997,
				Close:     p * 1.001,
				Volume:    500,
			}
		}
		return out
	}
	bars5m := makeBars(120, 300, 100)
	cursorTS := bars5m[len(bars5m)-1].Timestamp + 300
	fwd5m := makeBars(30, 300, bars5m[len(bars5m)-1].Close)
	for i := range fwd5m {
		fwd5m[i].Timestamp = cursorTS + int64(i)*300
	}

	sc := trainer.Scenario{
		ID:            "sc-btc-1",
		Symbol:        "BTC/USDT:USDT",
		Source:        "test",
		CursorTS:      cursorTS,
		Bucket:        trainer.BucketChopPass,
		WaveClusterID: "wave_1",
		FundingRate:   0.0001,
		ATR15mPct:     1.2,
		BarsByTF: map[string][]types.Candle{
			"5m":  bars5m,
			"15m": makeBars(60, 900, 100),
			"1h":  makeBars(60, 3600, 100),
			"4h":  makeBars(60, 14400, 100),
			"1d":  makeBars(50, 86400, 100),
		},
		FutureBars5m: fwd5m,
		Benchmark: trainer.BenchmarkSnapshot{
			UpBreadth:       0.45,
			DownBreadth:     0.50,
			MedianReturn1h:  -0.1,
			BenchmarkSeries: []float64{100, 100.1, 99.9},
			RSSeries:        []float64{0, 0.1, -0.05},
			Peers:           []trainer.PeerSnapshot{{Alias: "P1", Change1hPct: -0.2}},
		},
		LegacySeason: "WINTER",
	}
	// Fix timestamps of higher TFs so open + tfSec <= cursorTS.
	for tf, sec := range map[string]int64{"15m": 900, "1h": 3600, "4h": 14400, "1d": 86400} {
		list := sc.BarsByTF[tf]
		for i := range list {
			list[i].Timestamp = cursorTS - int64(len(list)-i)*sec
		}
	}

	if _, err := ps.SavePack(trainer.PackManifest{PackID: "e2e-pack", Source: "test", Symbols: []string{"BTC/USDT:USDT"}}, []trainer.Scenario{sc}); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	svc := trainer.NewService(ps, store)
	svc.SetSeed(123)
	srv.SetTrainerService(svc)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, path string, body any, dst any) {
		t.Helper()
		var rBody *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rBody = bytes.NewReader(b)
		} else {
			rBody = bytes.NewReader(nil)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rBody)
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode >= 300 {
			var errBody map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&errBody)
			t.Fatalf("%s %s -> status %d body=%+v", method, path, resp.StatusCode, errBody)
		}
		if dst != nil {
			if err := json.NewDecoder(resp.Body).Decode(dst); err != nil {
				t.Fatal(err)
			}
		}
	}

	var packs []trainer.PackManifest
	doJSON("GET", "/api/v1/train/packs", nil, &packs)
	if len(packs) != 1 || packs[0].PackID != "e2e-pack" {
		t.Fatalf("unexpected packs: %+v", packs)
	}

	var sess trainer.SessionSummary
	doJSON("POST", "/api/v1/train/session", trainer.SessionConfig{PackID: "e2e-pack", Mode: trainer.DrillModeKairos, BatchSize: 10}, &sess)

	var d1 trainer.DrillPayload
	doJSON("POST", "/api/v1/train/next", map[string]string{"session_id": sess.ID}, &d1)
	if d1.Stage != trainer.StageContext || len(d1.BarsByTF["4h"]) == 0 || len(d1.BarsByTF["5m"]) != 0 {
		t.Fatalf("Stage 1 unlock violation: stage=%s tfs=%+v", d1.Stage, d1.UnlockedTFs)
	}

	var d2 trainer.DrillPayload
	doJSON("POST", "/api/v1/train/stage", map[string]any{
		"attempt_id": d1.AttemptID,
		"stage":      "context",
		"stage1":     trainer.Stage1Submission{Direction: types.CycleDirectionNeutral, Phase: types.WavePhaseWinter, Tradeable: false, ElapsedMs: 3000},
	}, &d2)
	if d2.Stage != trainer.StageSetup {
		t.Fatalf("expected stage setup, got %s", d2.Stage)
	}

	var d3 trainer.DrillPayload
	doJSON("POST", "/api/v1/train/stage", map[string]any{
		"attempt_id": d1.AttemptID,
		"stage":      "setup",
		"stage2":     trainer.Stage2Submission{RelativeRole: "neutral", HoldQuality: "average", ElapsedMs: 2500},
	}, &d3)
	if d3.Stage != trainer.StageTrigger || len(d3.BarsByTF["5m"]) == 0 {
		t.Fatalf("expected stage trigger with 5m bars")
	}

	var committed trainer.DrillPayload
	doJSON("POST", "/api/v1/train/commit", trainer.CommitRequest{
		AttemptID:   d1.AttemptID,
		Decision:    trainer.DecisionPass,
		ReasonCodes: []string{"structure_bad"},
		Confidence:  4,
	}, &committed)
	if committed.ProcessPreReveal == nil || committed.ProcessPreReveal.P0Failed {
		t.Fatalf("expected clean Pass pre-reveal score, got %+v", committed.ProcessPreReveal)
	}

	var rev trainer.RevealResult
	doJSON("POST", "/api/v1/train/reveal", map[string]string{"attempt_id": d1.AttemptID}, &rev)
	if rev.GroundTruth.ActualSymbol != "BTC/USDT:USDT" {
		t.Fatalf("expected revealed symbol BTC/USDT:USDT, got %s", rev.GroundTruth.ActualSymbol)
	}

	var summary trainer.BlockSummary
	doJSON("GET", "/api/v1/train/block/summary?session_id="+sess.ID, nil, &summary)
	if summary.TotalDrills != 1 || summary.PassCount != 1 {
		t.Fatalf("unexpected block summary: %+v", summary)
	}

	// Session validation returns HTTP 400 for explicit invalid mode, batch_size, or focus_bucket.
	doExpectStatus := func(method, path string, body any, wantStatus int) {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s %s -> status %d, want %d", method, path, resp.StatusCode, wantStatus)
		}
	}
	doExpectStatus("POST", "/api/v1/train/session", trainer.SessionConfig{PackID: "e2e-pack", Mode: "bad_mode"}, http.StatusBadRequest)
	doExpectStatus("POST", "/api/v1/train/session", trainer.SessionConfig{PackID: "e2e-pack", BatchSize: 999}, http.StatusBadRequest)
	doExpectStatus("POST", "/api/v1/train/session", trainer.SessionConfig{PackID: "e2e-pack", FocusBucket: "unknown_bucket"}, http.StatusBadRequest)

	// Naked session: check wrong-side target 400 and negative risk / missing stop_basis P0 gates.
	var nakedSess trainer.SessionSummary
	doJSON("POST", "/api/v1/train/session", trainer.SessionConfig{PackID: "e2e-pack", Mode: trainer.DrillModeNaked, BatchSize: 10}, &nakedSess)
	var nd trainer.DrillPayload
	doJSON("POST", "/api/v1/train/next", map[string]string{"session_id": nakedSess.ID}, &nd)
	doExpectStatus("POST", "/api/v1/train/commit", trainer.CommitRequest{
		AttemptID:        nd.AttemptID,
		Decision:         trainer.DecisionLong,
		StopPriceBlind:   nd.CurrentPrice * 0.98,
		TargetPriceBlind: nd.CurrentPrice * 0.95,
		RiskUSD:          3,
		StopBasis:        "5m_hl",
	}, http.StatusBadRequest)

	var ndCommitted trainer.DrillPayload
	doJSON("POST", "/api/v1/train/commit", trainer.CommitRequest{
		AttemptID:      nd.AttemptID,
		Decision:       trainer.DecisionLong,
		StopPriceBlind: nd.CurrentPrice * 0.98,
		RiskUSD:        -5,
		ReasonCodes:    []string{"structure_good"},
		StopBasis:      "",
	}, &ndCommitted)
	if ndCommitted.ProcessPreReveal == nil || !ndCommitted.ProcessPreReveal.P0Failed {
		t.Fatalf("expected P0Failed on negative risk + empty stop_basis, got %+v", ndCommitted.ProcessPreReveal)
	}
}

func TestTrainAPIPackIDValidationAndErrorSanitization(t *testing.T) {
	t.Parallel()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-train-sec.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	rootDir := t.TempDir()
	packsDir := filepath.Join(rootDir, "packs")
	ps := trainer.NewPackStore(packsDir)

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	svc := trainer.NewService(ps, store)
	srv.SetTrainerService(svc)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postExpectError := func(path string, body any, wantStatus int) map[string]any {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != wantStatus {
			t.Fatalf("POST %s -> status %d, want %d", path, resp.StatusCode, wantStatus)
		}
		var errBody map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&errBody); err != nil {
			t.Fatal(err)
		}
		return errBody
	}

	traversalIDs := []string{"../escape", `..\escape`, "/tmp/abs", "nested/id", "..", ".hidden"}
	for _, bad := range traversalIDs {
		bootErr := postExpectError("/api/v1/train/packs/bootstrap", map[string]string{
			"pack_id": bad,
			"source":  "bybit",
		}, http.StatusBadRequest)
		msg, _ := bootErr["error"].(string)
		if msg != "invalid pack_id" {
			t.Fatalf("bootstrap(%q) error = %q, want %q", bad, msg, "invalid pack_id")
		}
		if strings.Contains(msg, rootDir) || strings.Contains(msg, packsDir) {
			t.Fatalf("bootstrap(%q) leaked host path in error: %q", bad, msg)
		}

		sessErr := postExpectError("/api/v1/train/session", trainer.SessionConfig{
			PackID: bad,
			Mode:   trainer.DrillModeKairos,
		}, http.StatusBadRequest)
		sMsg, _ := sessErr["error"].(string)
		if sMsg != "invalid pack_id" {
			t.Fatalf("session(%q) error = %q, want %q", bad, sMsg, "invalid pack_id")
		}
		if strings.Contains(sMsg, rootDir) || strings.Contains(sMsg, packsDir) {
			t.Fatalf("session(%q) leaked host path in error: %q", bad, sMsg)
		}
	}

	// Missing valid pack must return HTTP 400 with a safe message that omits host paths.
	missingErr := postExpectError("/api/v1/train/session", trainer.SessionConfig{
		PackID: "nonexistent-pack-v1",
		Mode:   trainer.DrillModeKairos,
	}, http.StatusBadRequest)
	mMsg, _ := missingErr["error"].(string)
	if mMsg != "training pack not found" {
		t.Fatalf("missing pack error = %q, want %q", mMsg, "training pack not found")
	}
	if strings.Contains(mMsg, rootDir) || strings.Contains(mMsg, packsDir) || strings.Contains(mMsg, "scenarios.jsonl.gz") {
		t.Fatalf("missing pack error leaked filesystem details: %q", mMsg)
	}

	// ListPacks failure (BaseDir is a regular file, causing *fs.PathError) must not leak host paths.
	notADir := filepath.Join(rootDir, "not-a-dir")
	if err := os.WriteFile(notADir, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.SetTrainerService(trainer.NewService(trainer.NewPackStore(notADir), store))
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/train/packs", nil)
	req.Header.Set("Authorization", "Bearer tok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("GET /api/v1/train/packs -> status %d, want 500", resp.StatusCode)
	}
	var listErr map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&listErr); err != nil {
		t.Fatal(err)
	}
	lMsg, _ := listErr["error"].(string)
	if lMsg != "failed to list training packs" {
		t.Fatalf("list packs error = %q, want %q", lMsg, "failed to list training packs")
	}
	if strings.Contains(lMsg, rootDir) || strings.Contains(lMsg, notADir) {
		t.Fatalf("list packs error leaked host path: %q", lMsg)
	}
}
