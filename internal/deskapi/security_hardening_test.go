package deskapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/trainer"
)

func strPtr(s string) *string { return &s }

func TestSettings_RejectsControlCharsInCredentials(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	store, err := cache.Open(filepath.Join(t.TempDir(), "desktop-cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	secretsPath, err := exchange.SecretsFilePath()
	if err != nil {
		t.Fatal(err)
	}
	if err := exchange.SaveBybitReadonlyKeys("seed_key_1234", "seed_sec_5678"); err != nil {
		t.Fatal(err)
	}
	beforeBytes, err := os.ReadFile(secretsPath) //nolint:gosec // G304: reads temp test secrets.env path
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		req  deskapi.UpdateSettingsRequest
	}{
		{
			name: "bybit key newline",
			req: deskapi.UpdateSettingsRequest{
				BybitReadonlyAPIKey:    strPtr("abc\nKAIROS_PROXY=http://evil:1"),
				BybitReadonlyAPISecret: strPtr("valid_secret"),
			},
		},
		{
			name: "bybit secret carriage return",
			req: deskapi.UpdateSettingsRequest{
				BybitReadonlyAPIKey:    strPtr("valid_key"),
				BybitReadonlyAPISecret: strPtr("def\r"),
			},
		},
		{
			name: "binance key NUL",
			req: deskapi.UpdateSettingsRequest{
				BinanceReadonlyAPIKey:    strPtr("abc\x00def"),
				BinanceReadonlyAPISecret: strPtr("valid_secret"),
			},
		},
		{
			name: "okx passphrase newline",
			req: deskapi.UpdateSettingsRequest{
				OKXReadonlyAPIKey:     strPtr("okx_key"),
				OKXReadonlyAPISecret:  strPtr("okx_sec"),
				OKXReadonlyPassphrase: strPtr("pass\nword"),
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(tc.req)
			req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer tok")
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != http.StatusBadRequest {
				raw, _ := io.ReadAll(resp.Body)
				t.Fatalf("status = %d, want 400; body=%s", resp.StatusCode, string(raw))
			}
			var errObj map[string]string
			if err := json.NewDecoder(resp.Body).Decode(&errObj); err != nil {
				t.Fatal(err)
			}
			if errObj["code"] != "INVALID_CREDENTIAL" {
				t.Fatalf("code = %q, want INVALID_CREDENTIAL", errObj["code"])
			}
		})
	}

	afterBytes, err := os.ReadFile(secretsPath) //nolint:gosec // G304: reads temp test secrets.env path
	if err != nil {
		t.Fatal(err)
	}
	if string(afterBytes) != string(beforeBytes) {
		t.Fatalf("secrets.env modified after invalid credential requests:\ngot:\n%s\nwant:\n%s", string(afterBytes), string(beforeBytes))
	}
}

func TestProxyMigration_RedactedBootstrap_AndPreserveUnchanged(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("KAIROS_PROXY", "")
	defer func() { _ = exchange.SetProxyURL("") }()
	_ = exchange.SetProxyURL("")

	store, err := cache.Open(filepath.Join(t.TempDir(), "desktop-cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Seed legacy plaintext proxy credential in desktop-cache.db.
	const legacyProxy = "http://alice:supersecret99@127.0.0.1:8888" //nolint:gosec // G101: dummy test fixture
	const redactedLegacy = "http://alice:xxxxx@127.0.0.1:8888"      //nolint:gosec // G101: dummy test fixture
	if err := store.SetAccountMeta(context.Background(), "setting_proxy_url", legacyProxy); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Verify setting_proxy_url was cleared from SQLite after migration.
	meta, err := store.GetAllAccountMeta(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if v, ok := meta["setting_proxy_url"]; ok {
		t.Fatalf("setting_proxy_url was not cleared from SQLite: %q", v)
	}
	if got := exchange.LoadSavedProxyURL(); got != legacyProxy {
		t.Fatalf("migrated secrets.env KAIROS_PROXY = %q, want %q", got, legacyProxy)
	}
	if got := exchange.GetProxyURL(); got != legacyProxy {
		t.Fatalf("active proxy URL = %q, want %q", got, legacyProxy)
	}

	// GET /api/v1/bootstrap must return redacted proxy URL and never expose plaintext password.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/bootstrap", nil)
	req.Header.Set("Authorization", "Bearer tok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	rawBoot, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap status = %d, body=%s", resp.StatusCode, string(rawBoot))
	}
	if strings.Contains(string(rawBoot), "supersecret99") {
		t.Fatalf("bootstrap response leaked plaintext proxy password")
	}
	var boot deskapi.BootstrapPayload
	if err := json.Unmarshal(rawBoot, &boot); err != nil {
		t.Fatal(err)
	}
	if boot.Status.ProxyURL != redactedLegacy {
		t.Fatalf("bootstrap proxy_url = %q, want %q", boot.Status.ProxyURL, redactedLegacy)
	}

	// Submitting unchanged redacted proxy URL must preserve stored credentials.
	updateBody, _ := json.Marshal(deskapi.UpdateSettingsRequest{
		ProxyURL: strPtr(redactedLegacy),
		Timezone: strPtr("UTC"),
	})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(updateBody))
	putReq.Header.Set("Authorization", "Bearer tok")
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT settings with redacted proxy status = %d, want 200", putResp.StatusCode)
	}
	if got := exchange.GetProxyURL(); got != legacyProxy {
		t.Fatalf("stored proxy credentials were overwritten: got %q, want %q", got, legacyProxy)
	}
	if got := exchange.LoadSavedProxyURL(); got != legacyProxy {
		t.Fatalf("secrets.env proxy credentials were overwritten: got %q, want %q", got, legacyProxy)
	}

	// Updating to a new authenticated proxy stores in secrets.env, not SQLite, and redacts in bootstrap.
	const newProxy = "socks5://bob:newpass42@127.0.0.1:1080"
	const redactedNew = "socks5://bob:xxxxx@127.0.0.1:1080"
	updateBody2, _ := json.Marshal(deskapi.UpdateSettingsRequest{
		ProxyURL: strPtr(newProxy),
	})
	putReq2, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(updateBody2))
	putReq2.Header.Set("Authorization", "Bearer tok")
	putReq2.Header.Set("Content-Type", "application/json")
	putResp2, err := http.DefaultClient.Do(putReq2)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp2.Body.Close()
	if putResp2.StatusCode != http.StatusOK {
		t.Fatalf("PUT settings with new proxy status = %d, want 200", putResp2.StatusCode)
	}
	if got := exchange.GetRedactedProxyURL(); got != redactedNew {
		t.Fatalf("GetRedactedProxyURL() = %q, want %q", got, redactedNew)
	}
	if got := exchange.LoadSavedProxyURL(); got != newProxy {
		t.Fatalf("LoadSavedProxyURL() = %q, want %q", got, newProxy)
	}
	meta2, err := store.GetAllAccountMeta(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := meta2["setting_proxy_url"]; exists {
		t.Fatalf("setting_proxy_url should not be written back to SQLite")
	}

	// Clearing proxy removes it from secrets.env and memory.
	clearBody, _ := json.Marshal(deskapi.UpdateSettingsRequest{ProxyURL: strPtr("")})
	putReq3, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(clearBody))
	putReq3.Header.Set("Authorization", "Bearer tok")
	putReq3.Header.Set("Content-Type", "application/json")
	putResp3, err := http.DefaultClient.Do(putReq3)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp3.Body.Close()
	if putResp3.StatusCode != http.StatusOK {
		t.Fatalf("PUT settings clear proxy status = %d, want 200", putResp3.StatusCode)
	}
	if got := exchange.GetProxyURL(); got != "" {
		t.Fatalf("GetProxyURL() after clear = %q, want empty", got)
	}
	if got := exchange.LoadSavedProxyURL(); got != "" {
		t.Fatalf("LoadSavedProxyURL() after clear = %q, want empty", got)
	}
}

func TestErrorSanitization_SQLiteSecretsAndTrainer(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	defer func() { _ = exchange.SetProxyURL("") }()
	_ = exchange.SetProxyURL("")

	dbDir := t.TempDir()
	dbPath := filepath.Join(dbDir, "desktop-cache.db")
	store, err := cache.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	packRoot := t.TempDir()
	notADir := filepath.Join(packRoot, "not-a-dir")
	if err := os.WriteFile(notADir, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	srv.SetTrainerService(trainer.NewService(trainer.NewPackStore(notADir), store))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Simulated secrets.env failure via symlink must not leak local paths or OS error strings.
	if runtime.GOOS != "windows" {
		secretsPath, err := exchange.SecretsFilePath()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(secretsPath), 0o700); err != nil {
			t.Fatal(err)
		}
		victim := filepath.Join(t.TempDir(), "victim-secrets")
		if err := os.WriteFile(victim, []byte("SAFE"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(victim, secretsPath); err != nil {
			t.Fatal(err)
		}

		body, _ := json.Marshal(deskapi.UpdateSettingsRequest{
			BybitReadonlyAPIKey:    strPtr("valid_key_1234"),
			BybitReadonlyAPISecret: strPtr("valid_sec_5678"),
		})
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/settings", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var errObj map[string]string
		_ = json.NewDecoder(resp.Body).Decode(&errObj)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusInternalServerError {
			t.Fatalf("symlink secrets save status = %d, want 500", resp.StatusCode)
		}
		if errObj["code"] != "SECRETS_SAVE_FAILED" {
			t.Fatalf("symlink secrets save code = %q, want SECRETS_SAVE_FAILED", errObj["code"])
		}
		msg := errObj["error"]
		if strings.Contains(msg, home) || strings.Contains(msg, victim) || strings.Contains(msg, "symlink") {
			t.Fatalf("secrets save error leaked internal details: %q", msg)
		}
		if got, _ := os.ReadFile(victim); string(got) != "SAFE" { //nolint:gosec // G304: reads temp test symlink target
			t.Fatalf("symlink target was modified: %q", string(got))
		}
	}

	// 2. Close SQLite store to simulate SQLite failures on drawing and trainer handlers.
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	checkSafeError := func(method, path string, payload any, wantStatus int) {
		t.Helper()
		var rBody io.Reader
		if payload != nil {
			b, _ := json.Marshal(payload)
			rBody = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rBody)
		req.Header.Set("Authorization", "Bearer tok")
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s %s status = %d, want %d", method, path, resp.StatusCode, wantStatus)
		}
		var errObj map[string]string
		if err := json.NewDecoder(resp.Body).Decode(&errObj); err != nil {
			t.Fatal(err)
		}
		msg := errObj["error"]
		if msg == "" {
			t.Fatalf("%s %s returned empty error message", method, path)
		}
		for _, forbidden := range []string{dbDir, dbPath, packRoot, notADir, "sql:", "SQLITE", "not a directory", "database is closed"} {
			if strings.Contains(msg, forbidden) {
				t.Fatalf("%s %s leaked internal detail %q in error %q", method, path, forbidden, msg)
			}
		}
	}

	checkSafeError(http.MethodGet, "/api/v1/drawings?symbol=BTCUSDT", nil, http.StatusInternalServerError)
	checkSafeError(http.MethodPost, "/api/v1/drawings", deskapi.CreateDrawingRequest{
		Symbol: "BTC/USDT:USDT",
		Kind:   "hline",
	}, http.StatusInternalServerError)
	checkSafeError(http.MethodPut, "/api/v1/drawings/1", deskapi.UpdateDrawingRequest{
		Label: strPtr("test"),
	}, http.StatusInternalServerError)
	checkSafeError(http.MethodDelete, "/api/v1/drawings/1", nil, http.StatusInternalServerError)
	checkSafeError(http.MethodDelete, "/api/v1/drawings?symbol=BTCUSDT", nil, http.StatusInternalServerError)

	// Trainer filesystem and DB error sanitization.
	checkSafeError(http.MethodGet, "/api/v1/train/packs", nil, http.StatusInternalServerError)
	checkSafeError(http.MethodGet, "/api/v1/train/session/sess-1", nil, http.StatusNotFound)
	checkSafeError(http.MethodPost, "/api/v1/train/next", map[string]string{"session_id": "sess-1"}, http.StatusBadRequest)
	checkSafeError(http.MethodGet, "/api/v1/train/block/summary?session_id=sess-1", nil, http.StatusNotFound)
}
