package deskapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
)

type stubTestableClient struct {
	exName   string
	apiKey   string
	secret   string
	balance  float64
	testErr  error
	cleared  bool
	lastKey  string
	lastSec  string
	lastPass string
}

func (s *stubTestableClient) Exchange() string { return s.exName }
func (s *stubTestableClient) HasKeys() bool    { return s.apiKey != "" && s.secret != "" }
func (s *stubTestableClient) APIKeyMasked() string {
	return exchange.MaskAPIKey(s.apiKey)
}
func (s *stubTestableClient) SetKeys(k, sec string) {
	if k != "" {
		s.apiKey = k
	}
	if sec != "" {
		s.secret = sec
	}
}
func (s *stubTestableClient) ReloadKeys() {}
func (s *stubTestableClient) ClearKeys() {
	s.apiKey = ""
	s.secret = ""
	s.cleared = true
}
func (s *stubTestableClient) SyncToCache(_ context.Context, _ *cache.Store, _ *storage.Journal, _ []string) (*exchange.AccountSyncOutcome, error) {
	return &exchange.AccountSyncOutcome{WalletBalanceUSD: s.balance}, nil
}
func (s *stubTestableClient) TestConnection(_ context.Context, _ *http.Client, apiKey, apiSecret, passphrase string) (float64, error) {
	s.lastKey = apiKey
	s.lastSec = apiSecret
	s.lastPass = passphrase
	if s.testErr != nil {
		return 0, s.testErr
	}
	if apiKey == "" && s.apiKey == "" {
		return 0, exchange.ErrIncompleteCredentials
	}
	return s.balance, nil
}

func TestHandleTestConnection_ValidationSuccessAndNoLeakage(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)
	defer func() { _ = exchange.SetProxyURL("") }()
	if err := exchange.SetProxyURL("http://127.0.0.1:7897"); err != nil {
		t.Fatalf("set initial proxy: %v", err)
	}

	store, err := cache.Open(filepath.Join(t.TempDir(), "test-conn.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	srv := deskapi.NewServer(nil, store, "test-token")
	defer srv.Close()

	stub := &stubTestableClient{exName: "binance", balance: 456.78}
	srv.SetAccountClient("binance", stub)
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	postTest := func(payload any) *http.Response {
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, httpSrv.URL+"/api/v1/settings/test-connection", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST test-connection: %v", err)
		}
		return resp
	}

	// 1. Invalid proxy scheme -> 400
	badProxy := "ftp://127.0.0.1:8888"
	resp := postTest(deskapi.TestConnectionRequest{
		Exchange:  "binance",
		ProxyURL:  &badProxy,
		APIKey:    "cand_key_12345678",
		APISecret: "cand_secret_NEVER_ECHO",
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad proxy, got %d", resp.StatusCode)
	}

	// 2. Incomplete credentials (no stored keys, empty candidate) -> 400
	resp = postTest(deskapi.TestConnectionRequest{Exchange: "binance"})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for incomplete credentials, got %d", resp.StatusCode)
	}

	// 3. Valid unsaved credentials + candidate proxy -> 200, no mutation, no secret echo
	candProxy := "socks5://127.0.0.1:1080"
	resp = postTest(deskapi.TestConnectionRequest{
		Exchange:  "binance",
		ProxyURL:  &candProxy,
		APIKey:    "cand_key_12345678",
		APISecret: "cand_secret_NEVER_ECHO",
	})
	var bodyBuf bytes.Buffer
	_, _ = bodyBuf.ReadFrom(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, bodyBuf.String())
	}
	if strings.Contains(bodyBuf.String(), "cand_secret_NEVER_ECHO") {
		t.Fatalf("response must never echo API secret: %s", bodyBuf.String())
	}
	var out deskapi.TestConnectionResponse
	if err := json.Unmarshal(bodyBuf.Bytes(), &out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !out.Ok || out.WalletBalanceUSD != 456.78 || out.Exchange != "binance" {
		t.Fatalf("unexpected test-connection response: %+v", out)
	}
	if got := exchange.GetProxyURL(); got != "http://127.0.0.1:7897" {
		t.Fatalf("global proxy must not be mutated by test-connection, got %q", got)
	}
	secretsPath := filepath.Join(tmpHome, ".config", "kairos", "secrets.env")
	if _, err := os.Stat(secretsPath); !os.IsNotExist(err) {
		t.Fatalf("test-connection must not persist secrets.env")
	}

	// 4. Upstream error (e.g. HTTP 451 geo-block) -> 200 with ok=false and actionable error
	stub.testErr = errors.New("binance /fapi/v2/account: region restricted (HTTP 451) — configure an HTTP or SOCKS5 proxy in Settings > Network")
	resp = postTest(deskapi.TestConnectionRequest{
		Exchange:  "binance",
		APIKey:    "cand_key_12345678",
		APISecret: "cand_secret_NEVER_ECHO",
	})
	var failOut deskapi.TestConnectionResponse
	if err := json.NewDecoder(resp.Body).Decode(&failOut); err != nil {
		t.Fatalf("decode fail response: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || failOut.Ok || !strings.Contains(failOut.Error, "451") {
		t.Fatalf("expected ok=false with 451 guidance, got status=%d resp=%+v", resp.StatusCode, failOut)
	}
}

func TestHandleUpdateSettings_ClearCredentials(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)
	t.Setenv("BINANCE_READONLY_API_KEY", "")
	t.Setenv("BINANCE_READONLY_API_SECRET", "")
	t.Setenv("BYBIT_READONLY_API_KEY", "")
	t.Setenv("BYBIT_READONLY_API_SECRET", "")

	if err := exchange.SaveBinanceReadonlyKeys("bnc_key_12345678", "bnc_sec_12345678"); err != nil {
		t.Fatalf("save binance keys: %v", err)
	}
	if err := exchange.SaveBybitReadonlyKeys("byb_key_12345678", "byb_sec_12345678"); err != nil {
		t.Fatalf("save bybit keys: %v", err)
	}

	store, err := cache.Open(filepath.Join(t.TempDir(), "clear-creds.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	_ = store.SetExchangeMeta(ctx, "binance", "sync_error", "binance /fapi/v2/account: region restricted (HTTP 451)")
	_ = store.SetAccountMeta(ctx, "sync_error", "binance /fapi/v2/account: region restricted (HTTP 451)")

	srv := deskapi.NewServer(nil, store, "test-token")
	defer srv.Close()

	bncStub := &stubTestableClient{exName: "binance", apiKey: "bnc_key_12345678", secret: "bnc_sec_12345678"}
	srv.SetAccountClient("binance", bncStub)
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	clearEx := "binance"
	payload, _ := json.Marshal(deskapi.UpdateSettingsRequest{
		ClearAccountExchange: &clearEx,
	})
	req, _ := http.NewRequest(http.MethodPut, httpSrv.URL+"/api/v1/settings", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer test-token")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PUT settings clear: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 clearing credentials, got %d", resp.StatusCode)
	}

	if !bncStub.cleared || bncStub.HasKeys() {
		t.Fatalf("expected in-memory binance client cleared")
	}
	bk, bs := exchange.LoadBinanceReadonlyKeys()
	if bk != "" || bs != "" {
		t.Fatalf("expected binance keys removed from secrets.env, got %q / %q", bk, bs)
	}
	yk, ys := exchange.LoadBybitReadonlyKeys()
	if yk != "byb_key_12345678" || ys != "byb_sec_12345678" {
		t.Fatalf("expected bybit keys preserved, got %q / %q", yk, ys)
	}

	meta, err := store.GetAllExchangeMeta(ctx, "binance")
	if err != nil {
		t.Fatalf("get exchange meta: %v", err)
	}
	if meta["sync_error"] != "" {
		t.Fatalf("expected binance sync_error cleared, got %q", meta["sync_error"])
	}
}
