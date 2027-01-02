package deskapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
)

func TestBackupAPIEndpoints(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desk-backup.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	srv := deskapi.NewServer(nil, store, "secret-tok")
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doReq := func(method, path string, body []byte) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, ts.URL+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer secret-tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. Empty export returns schema_version=1 and zero counts.
	resp := doReq(http.MethodGet, "/api/v1/backup/export", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("empty export status = %d", resp.StatusCode)
	}
	var emptyOut deskapi.BackupExportResponse
	if err := json.NewDecoder(resp.Body).Decode(&emptyOut); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if emptyOut.SchemaVersion != cache.BackupSchemaVersion {
		t.Fatalf("schema_version = %d, want %d", emptyOut.SchemaVersion, cache.BackupSchemaVersion)
	}
	if emptyOut.Counts.ChartDrawings != 0 || emptyOut.Counts.ImportedTraders != 0 ||
		emptyOut.Counts.TrainerSessions != 0 || emptyOut.Counts.TrainerAttempts != 0 {
		t.Fatalf("expected empty counts, got %+v", emptyOut.Counts)
	}

	// 2. Seed records and export; verify no secret keys appear in output.
	if _, err := store.CreateDrawing(ctx, cache.ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "hline",
		Points: []cache.ChartDrawingPoint{{Time: 1700000000, Price: 65000}},
		Label:  "resistance",
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertImportedTrader(ctx, cache.ImportedTraderRow{
		ID:             "tr-1",
		Nickname:       "DeskPro",
		ProfileJSON:    `{"nickname":"DeskPro"}`,
		DeliveriesJSON: `[]`,
		CreatedAt:      1700000001,
		UpdatedAt:      1700000002,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTrainerSession(ctx, cache.TrainerSessionRow{
		ID:             "ts-1",
		PackID:         "pack-a",
		Mode:           "drill",
		BatchSize:      5,
		BankrollUSD:    500,
		DefaultRiskUSD: 10,
		CreatedAt:      1700000003,
		UpdatedAt:      1700000004,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertTrainerAttempt(ctx, cache.TrainerAttemptRow{
		ID:               "ta-1",
		SessionID:        "ts-1",
		SeqNo:            1,
		ScenarioID:       "sc-1",
		Bucket:           "A",
		Stage:            "committed",
		BlindProfileJSON: `{}`,
		StartedAtMs:      1700000005000,
	}); err != nil {
		t.Fatal(err)
	}

	resp = doReq(http.MethodGet, "/api/v1/backup/export", nil)
	rawExport, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("populated export status = %d body=%s", resp.StatusCode, string(rawExport))
	}
	lowerRaw := strings.ToLower(string(rawExport))
	for _, banned := range []string{"api_key", "api_secret", "passphrase", "secret-tok"} {
		if strings.Contains(lowerRaw, banned) {
			t.Fatalf("export payload unexpectedly contains %q", banned)
		}
	}

	var exported deskapi.BackupExportResponse
	if err := json.Unmarshal(rawExport, &exported); err != nil {
		t.Fatal(err)
	}
	if exported.Counts.ChartDrawings != 1 || exported.Counts.ImportedTraders != 1 ||
		exported.Counts.TrainerSessions != 1 || exported.Counts.TrainerAttempts != 1 {
		t.Fatalf("unexpected populated counts: %+v", exported.Counts)
	}

	// 3. Reject malformed JSON.
	resp = doReq(http.MethodPost, "/api/v1/backup/import", []byte("{not-json"))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed JSON status = %d, want 400", resp.StatusCode)
	}

	// 4. Reject unsupported schema_version.
	badSchema, _ := json.Marshal(map[string]any{
		"schema_version": 99,
		"mode":           "merge",
		"tables":         exported.Tables,
	})
	resp = doReq(http.MethodPost, "/api/v1/backup/import", badSchema)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsupported schema status = %d, want 400", resp.StatusCode)
	}

	// 5. Reject payload containing forbidden secret keys.
	secretPayload, _ := json.Marshal(map[string]any{
		"schema_version": 1,
		"mode":           "merge",
		"api_secret":     "should-be-rejected",
		"tables":         exported.Tables,
	})
	resp = doReq(http.MethodPost, "/api/v1/backup/import", secretPayload)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("secret field status = %d, want 400", resp.StatusCode)
	}

	// 6. Reject invalid mode.
	badMode, _ := json.Marshal(map[string]any{
		"schema_version": 1,
		"mode":           "overwrite-all",
		"tables":         exported.Tables,
	})
	resp = doReq(http.MethodPost, "/api/v1/backup/import", badMode)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid mode status = %d, want 400", resp.StatusCode)
	}

	// 7. Import into a fresh server with replace mode.
	dstStore, err := cache.Open(filepath.Join(t.TempDir(), "desk-backup-dst.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = dstStore.Close() }()
	dstSrv := deskapi.NewServer(nil, dstStore, "secret-tok")
	defer dstSrv.Close()
	dstTS := httptest.NewServer(dstSrv.Handler())
	defer dstTS.Close()

	importBody, _ := json.Marshal(deskapi.BackupImportRequest{
		SchemaVersion: cache.BackupSchemaVersion,
		Mode:          cache.BackupModeReplace,
		Tables:        &exported.Tables,
	})
	req, _ := http.NewRequest(http.MethodPost, dstTS.URL+"/api/v1/backup/import", bytes.NewReader(importBody))
	req.Header.Set("Authorization", "Bearer secret-tok")
	req.Header.Set("Content-Type", "application/json")
	importResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = importResp.Body.Close() }()
	if importResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(importResp.Body)
		t.Fatalf("import status = %d body=%s", importResp.StatusCode, string(b))
	}
	var importOut deskapi.BackupImportResponse
	if err := json.NewDecoder(importResp.Body).Decode(&importOut); err != nil {
		t.Fatal(err)
	}
	if !importOut.OK || importOut.Counts != exported.Counts {
		t.Fatalf("unexpected import response: %+v", importOut)
	}
}
