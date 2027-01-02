package exchange

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGeoRestrictedErrors_BinanceOKXBybit(t *testing.T) {
	t.Run("binance HTTP 451", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnavailableForLegalReasons)
			_, _ = w.Write([]byte(`{"code":0,"msg":"Service unavailable from a restricted location"}`))
		}))
		defer srv.Close()

		cli := &BinanceAccountClient{
			apiKey:    "test-key-12345678",
			apiSecret: "test-secret-12345678",
			baseURL:   srv.URL,
			httpCli:   srv.Client(),
		}
		_, err := cli.GetAccount(context.Background())
		if err == nil {
			t.Fatal("expected geo-restriction error, got nil")
		}
		msg := err.Error()
		if !strings.Contains(msg, "region restricted") || !strings.Contains(msg, "451") || !strings.Contains(strings.ToLower(msg), "proxy") {
			t.Fatalf("expected actionable proxy guidance for HTTP 451, got: %s", msg)
		}
	})

	t.Run("okx HTTP 451", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnavailableForLegalReasons)
			_, _ = w.Write([]byte(`restricted region`))
		}))
		defer srv.Close()

		cli := &OKXAccountClient{
			apiKey:     "okx-key-12345678",
			apiSecret:  "okx-secret-12345678",
			passphrase: "okx-pass-1234",
			baseURL:    srv.URL,
			httpCli:    srv.Client(),
		}
		_, err := cli.TestConnection(context.Background(), srv.Client(), "", "", "")
		if err == nil {
			t.Fatal("expected geo-restriction error, got nil")
		}
		msg := err.Error()
		if !strings.Contains(msg, "region restricted") || !strings.Contains(msg, "451") || !strings.Contains(strings.ToLower(msg), "proxy") {
			t.Fatalf("expected actionable proxy guidance for OKX HTTP 451, got: %s", msg)
		}
	})

	t.Run("bybit HTTP 451", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnavailableForLegalReasons)
			_, _ = w.Write([]byte(`<html>Access denied from restricted region</html>`))
		}))
		defer srv.Close()

		cli := &BybitAccountClient{
			apiKey:    "bybit-key-12345678",
			apiSecret: "bybit-secret-12345678",
			baseURL:   srv.URL,
			httpCli:   srv.Client(),
		}
		_, err := cli.GetWalletBalance(context.Background())
		if err == nil {
			t.Fatal("expected geo-restriction error, got nil")
		}
		msg := err.Error()
		if !strings.Contains(msg, "region restricted") || !strings.Contains(msg, "451") || !strings.Contains(strings.ToLower(msg), "proxy") {
			t.Fatalf("expected actionable proxy guidance for Bybit HTTP 451, got: %s", msg)
		}
	})
}

func TestClearReadonlyKeys_PreservesOtherEntriesAndPermissions(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)
	t.Setenv("BINANCE_READONLY_API_KEY", "")
	t.Setenv("BINANCE_READONLY_API_SECRET", "")
	t.Setenv("BYBIT_READONLY_API_KEY", "")
	t.Setenv("BYBIT_READONLY_API_SECRET", "")
	t.Setenv("OKX_READONLY_API_KEY", "")
	t.Setenv("OKX_READONLY_API_SECRET", "")
	t.Setenv("OKX_READONLY_API_PASSPHRASE", "")

	if err := SaveBinanceReadonlyKeys("bnc_key_12345678", "bnc_sec_12345678"); err != nil {
		t.Fatalf("save binance keys: %v", err)
	}
	if err := SaveBybitReadonlyKeys("byb_key_12345678", "byb_sec_12345678"); err != nil {
		t.Fatalf("save bybit keys: %v", err)
	}
	if err := SaveOKXReadonlyKeys("okx_key_12345678", "okx_sec_12345678", "okx_pass_1234"); err != nil {
		t.Fatalf("save okx keys: %v", err)
	}

	if err := ClearBinanceReadonlyKeys(); err != nil {
		t.Fatalf("clear binance keys: %v", err)
	}

	bk, bs := LoadBinanceReadonlyKeys()
	if bk != "" || bs != "" {
		t.Fatalf("expected binance keys cleared, got key=%q secret=%q", bk, bs)
	}
	yk, ys := LoadBybitReadonlyKeys()
	if yk != "byb_key_12345678" || ys != "byb_sec_12345678" {
		t.Fatalf("expected bybit keys preserved, got key=%q secret=%q", yk, ys)
	}
	ok, osSec, op := LoadOKXReadonlyKeys()
	if ok != "okx_key_12345678" || osSec != "okx_sec_12345678" || op != "okx_pass_1234" {
		t.Fatalf("expected okx keys preserved, got key=%q secret=%q pass=%q", ok, osSec, op)
	}

	secretsPath := filepath.Join(tmpHome, ".config", "kairos", "secrets.env")
	fi, err := os.Stat(secretsPath)
	if err != nil {
		t.Fatalf("stat secrets.env: %v", err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions on secrets.env, got %o", perm)
	}
}

func TestNewEphemeralHTTPClient_DoesNotMutateGlobalProxy(t *testing.T) {
	defer func() { _ = SetProxyURL("") }()
	if err := SetProxyURL("http://127.0.0.1:7897"); err != nil {
		t.Fatalf("set global proxy: %v", err)
	}

	bad := "ftp://127.0.0.1:9999"
	if _, _, err := NewEphemeralHTTPClient(5*time.Second, &bad); err == nil {
		t.Fatal("expected error for unsupported ftp proxy scheme")
	}

	candidate := "socks5://127.0.0.1:1080"
	cli, cleanup, err := NewEphemeralHTTPClient(5*time.Second, &candidate)
	if err != nil {
		t.Fatalf("unexpected error creating ephemeral client: %v", err)
	}
	defer cleanup()
	if cli.Timeout != 5*time.Second {
		t.Fatalf("expected 5s timeout, got %v", cli.Timeout)
	}
	if got := GetProxyURL(); got != "http://127.0.0.1:7897" {
		t.Fatalf("expected global proxy unchanged, got %q", got)
	}
}

func TestBinanceTestConnection_UsesEphemeralCredentialsWithoutMutation(t *testing.T) {
	var seenKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenKey = r.Header.Get("X-MBX-APIKEY")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"totalWalletBalance":"123.45","totalUnrealizedProfit":"1.50","assets":[{"asset":"USDT","walletBalance":"123.45","unrealizedProfit":"1.50"}]}`))
	}))
	defer srv.Close()

	live := &BinanceAccountClient{
		apiKey:    "stored_key_11111111",
		apiSecret: "stored_sec_11111111",
		baseURL:   srv.URL,
		httpCli:   srv.Client(),
	}

	bal, err := live.TestConnection(context.Background(), srv.Client(), "candidate_key_9999", "candidate_sec_9999", "")
	if err != nil {
		t.Fatalf("TestConnection failed: %v", err)
	}
	if bal != 123.45 {
		t.Fatalf("expected balance 123.45, got %v", bal)
	}
	if seenKey != "candidate_key_9999" {
		t.Fatalf("expected candidate key used, got %q", seenKey)
	}
	if live.APIKeyMasked() != MaskAPIKey("stored_key_11111111") {
		t.Fatalf("expected live client credentials unchanged, got %q", live.APIKeyMasked())
	}
}
