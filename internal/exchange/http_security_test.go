package exchange

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func TestHTTPClientsRejectRedirectsWithoutForwardingAuthHeaders(t *testing.T) {
	statuses := []int{
		http.StatusMovedPermanently,  // 301
		http.StatusFound,             // 302
		http.StatusTemporaryRedirect, // 307
		http.StatusPermanentRedirect, // 308
	}

	clients := []struct {
		name string
		cli  *http.Client
	}{
		{name: "newHTTPClient", cli: newHTTPClient()},
		{name: "newPooledHTTPClient", cli: newPooledHTTPClient(5 * time.Second)},
		{name: "newBybitPooledHTTPClient", cli: newBybitPooledHTTPClient(5 * time.Second)},
		{name: "newWSDialOptions", cli: newWSDialOptions().HTTPClient},
	}

	for _, c := range clients {
		for _, status := range statuses {
			t.Run(c.name+"_"+http.StatusText(status), func(t *testing.T) {
				var targetHits atomic.Int32
				target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					targetHits.Add(1)
					w.WriteHeader(http.StatusOK)
				}))
				defer target.Close()

				origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					http.Redirect(w, r, target.URL+"/steal", status)
				}))
				defer origin.Close()

				req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, origin.URL+"/api", nil)
				if err != nil {
					t.Fatalf("new request: %v", err)
				}
				req.Header.Set("OK-ACCESS-KEY", "okx-secret-key")
				req.Header.Set("OK-ACCESS-PASSPHRASE", "okx-secret-pass")
				req.Header.Set("X-BAPI-API-KEY", "bybit-secret-key")
				req.Header.Set("X-MBX-APIKEY", "binance-secret-key")

				resp, err := c.cli.Do(req)
				if err != nil {
					t.Fatalf("Do returned error: %v", err)
				}
				_ = resp.Body.Close()

				if resp.StatusCode != status {
					t.Fatalf("status = %d, want %d", resp.StatusCode, status)
				}
				if got := targetHits.Load(); got != 0 {
					t.Fatalf("redirect target received %d requests, want 0", got)
				}
			})
		}
	}
}

func TestExchangeHelpersReject3xxResponses(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"code":"0","retCode":0,"ok":true}`))
	}))
	defer target.Close()

	// Return a 302 redirect whose body is valid JSON to verify callers never parse 3xx payloads as JSON.
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", target.URL+"/leaked")
		w.WriteHeader(http.StatusFound)
		_, _ = w.Write([]byte(`{"code":"0","retCode":0,"result":{},"data":[]}`))
	}))
	defer origin.Close()

	ctx := context.Background()

	if _, err := doHTTPGet(ctx, newHTTPClient(), origin.URL+"/test"); err == nil {
		t.Fatal("doHTTPGet expected error on 302 redirect, got nil")
	}

	var dst map[string]any
	if err := httpGetJSON(ctx, newPooledHTTPClient(5*time.Second), origin.URL+"/test", &dst); err == nil {
		t.Fatal("httpGetJSON expected error on 302 redirect, got nil")
	}

	okxCli := &OKXAccountClient{
		apiKey:     "okx-key",
		apiSecret:  "okx-sec",
		passphrase: "okx-pass-secret",
		baseURL:    origin.URL,
		httpCli:    newHTTPClient(),
	}
	if err := okxCli.signedGet(ctx, "/api/v5/account/balance", &dst); err == nil {
		t.Fatal("OKXAccountClient.signedGet expected error on 302 redirect, got nil")
	}

	bybitCli := &BybitAccountClient{
		apiKey:    "bybit-key",
		apiSecret: "bybit-sec",
		baseURL:   origin.URL,
		httpCli:   newBybitPooledHTTPClient(5 * time.Second),
	}
	if _, err := bybitCli.signedGet(ctx, "/v5/account/info", nil); err == nil {
		t.Fatal("BybitAccountClient.signedGet expected error on 302 redirect, got nil")
	}

	binanceCli := &BinanceAccountClient{
		apiKey:    "binance-key",
		apiSecret: "binance-sec",
		baseURL:   origin.URL,
		httpCli:   newPooledHTTPClient(5 * time.Second),
	}
	if _, err := binanceCli.signedGet(ctx, "/fapi/v2/account", nil); err == nil {
		t.Fatal("BinanceAccountClient.signedGet expected error on 302 redirect, got nil")
	}

	if got := targetHits.Load(); got != 0 {
		t.Fatalf("redirect target received %d requests, want 0", got)
	}
}

func TestReadBoundedBody(t *testing.T) {
	t.Run("under limit", func(t *testing.T) {
		payload := bytes.Repeat([]byte("a"), 100)
		got, err := readBoundedBody(bytes.NewReader(payload), 128)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("payload mismatch: len=%d, want %d", len(got), len(payload))
		}
	})

	t.Run("exact limit", func(t *testing.T) {
		payload := bytes.Repeat([]byte("b"), 128)
		got, err := readBoundedBody(bytes.NewReader(payload), 128)
		if err != nil {
			t.Fatalf("unexpected error at exact limit: %v", err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("payload mismatch at exact limit: len=%d, want %d", len(got), len(payload))
		}
	})

	t.Run("exceeds limit by 1 byte", func(t *testing.T) {
		payload := bytes.Repeat([]byte("c"), 129)
		if _, err := readBoundedBody(bytes.NewReader(payload), 128); err == nil {
			t.Fatal("expected size-limit error when exceeding limit by 1 byte")
		}
	})

	t.Run("exceeds limit by many bytes", func(t *testing.T) {
		payload := bytes.Repeat([]byte("d"), 4096)
		if _, err := readBoundedBody(bytes.NewReader(payload), 128); err == nil {
			t.Fatal("expected size-limit error when exceeding limit by many bytes")
		}
	})
}

func TestTruncateErrorSnippet(t *testing.T) {
	if got := truncateErrorSnippet("  hello \r\n\t  world\x00\x1b!  "); got != "hello world!" {
		t.Fatalf("got %q, want %q", got, "hello world!")
	}

	exact := strings.Repeat("x", maxErrorSnippetBytes)
	if got := truncateErrorSnippet(exact + "   \n\t "); got != exact {
		t.Fatalf("exact length with trailing space: len=%d, want %d", len(got), maxErrorSnippetBytes)
	}

	over := strings.Repeat("y", maxErrorSnippetBytes+100)
	gotOver := truncateErrorSnippet(over)
	if len(gotOver) > maxErrorSnippetBytes {
		t.Fatalf("truncated ASCII length = %d, want <= %d", len(gotOver), maxErrorSnippetBytes)
	}
	if !strings.HasSuffix(gotOver, "...") {
		t.Fatalf("expected ellipsis suffix, got %q", gotOver[len(gotOver)-10:])
	}

	utf8Over := strings.Repeat("错误", 200) // 6 bytes * 200 = 1200 bytes
	gotUTF8 := truncateErrorSnippet(utf8Over)
	if len(gotUTF8) > maxErrorSnippetBytes {
		t.Fatalf("truncated UTF-8 length = %d, want <= %d", len(gotUTF8), maxErrorSnippetBytes)
	}
	if !utf8.ValidString(gotUTF8) {
		t.Fatalf("truncated UTF-8 string is invalid UTF-8")
	}
	if !strings.HasSuffix(gotUTF8, "...") {
		t.Fatalf("expected ellipsis suffix on UTF-8 truncation")
	}
}

func TestAccountClientsTruncateOversizedErrorInSQLiteSyncError(t *testing.T) {
	oversizedHTML := "<html>\r\n\t<body>\x00\x1b" + strings.Repeat("ERR_GATEWAY_PAYLOAD ", 1000) + "</body></html>"
	statuses := []int{http.StatusBadRequest, http.StatusBadGateway}

	for _, status := range statuses {
		statusName := http.StatusText(status)

		t.Run("okx_"+statusName, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
				_, _ = w.Write([]byte(oversizedHTML))
			}))
			defer srv.Close()

			store, err := cache.Open(filepath.Join(t.TempDir(), "okx.db"))
			if err != nil {
				t.Fatalf("cache.Open: %v", err)
			}
			defer func() { _ = store.Close() }()

			cli := &OKXAccountClient{ //nolint:gosec // G101: dummy test credentials
				apiKey:     "OKX_SENSITIVE_KEY",
				apiSecret:  "OKX_SENSITIVE_SECRET",
				passphrase: "OKX_SENSITIVE_PASSPHRASE",
				baseURL:    srv.URL,
				httpCli:    newHTTPClient(),
			}
			if _, err := cli.SyncToCache(context.Background(), store, nil, nil); err == nil {
				t.Fatal("expected OKX SyncToCache error")
			}

			meta, err := store.GetAllExchangeMeta(context.Background(), "okx")
			if err != nil {
				t.Fatalf("GetAllExchangeMeta: %v", err)
			}
			assertSanitizedSyncError(t, meta["sync_error"], "OKX_SENSITIVE_KEY", "OKX_SENSITIVE_SECRET", "OKX_SENSITIVE_PASSPHRASE")
		})

		t.Run("bybit_"+statusName, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v5/account/info" {
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"unifiedMarginStatus":4,"marginMode":"REGULAR_MARGIN"}}`))
					return
				}
				w.WriteHeader(status)
				_, _ = w.Write([]byte(oversizedHTML))
			}))
			defer srv.Close()

			store, err := cache.Open(filepath.Join(t.TempDir(), "bybit.db"))
			if err != nil {
				t.Fatalf("cache.Open: %v", err)
			}
			defer func() { _ = store.Close() }()

			cli := &BybitAccountClient{
				apiKey:    "BYBIT_SENSITIVE_KEY",
				apiSecret: "BYBIT_SENSITIVE_SECRET",
				baseURL:   srv.URL,
				httpCli:   newBybitPooledHTTPClient(5 * time.Second),
			}
			if _, err := cli.SyncToCache(context.Background(), store, nil, nil); err == nil {
				t.Fatal("expected Bybit SyncToCache error")
			}

			meta, err := store.GetAllExchangeMeta(context.Background(), "bybit")
			if err != nil {
				t.Fatalf("GetAllExchangeMeta: %v", err)
			}
			assertSanitizedSyncError(t, meta["sync_error"], "BYBIT_SENSITIVE_KEY", "BYBIT_SENSITIVE_SECRET")
		})

		t.Run("binance_"+statusName, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
				_, _ = w.Write([]byte(oversizedHTML))
			}))
			defer srv.Close()

			store, err := cache.Open(filepath.Join(t.TempDir(), "binance.db"))
			if err != nil {
				t.Fatalf("cache.Open: %v", err)
			}
			defer func() { _ = store.Close() }()

			cli := &BinanceAccountClient{ //nolint:gosec // G101: dummy test credentials
				apiKey:    "BINANCE_SENSITIVE_KEY",
				apiSecret: "BINANCE_SENSITIVE_SECRET",
				baseURL:   srv.URL,
				httpCli:   newPooledHTTPClient(5 * time.Second),
			}
			if _, err := cli.SyncToCache(context.Background(), store, nil, nil); err == nil {
				t.Fatal("expected Binance SyncToCache error")
			}

			exMeta, err := store.GetAllExchangeMeta(context.Background(), "binance")
			if err != nil {
				t.Fatalf("GetAllExchangeMeta: %v", err)
			}
			assertSanitizedSyncError(t, exMeta["sync_error"], "BINANCE_SENSITIVE_KEY", "BINANCE_SENSITIVE_SECRET")

			acctMeta, err := store.GetAllAccountMeta(context.Background())
			if err != nil {
				t.Fatalf("GetAllAccountMeta: %v", err)
			}
			assertSanitizedSyncError(t, acctMeta["sync_error"], "BINANCE_SENSITIVE_KEY", "BINANCE_SENSITIVE_SECRET")
		})
	}
}

func assertSanitizedSyncError(t *testing.T, syncErr string, forbidden ...string) {
	t.Helper()
	if syncErr == "" {
		t.Fatal("expected non-empty sync_error in SQLite metadata")
	}
	if len(syncErr) > maxErrorSnippetBytes {
		t.Fatalf("sync_error length = %d, want <= %d: %q", len(syncErr), maxErrorSnippetBytes, syncErr)
	}
	if !utf8.ValidString(syncErr) {
		t.Fatalf("sync_error is not valid UTF-8")
	}
	for _, r := range syncErr {
		if unicode.IsControl(r) {
			t.Fatalf("sync_error contains control character %U: %q", r, syncErr)
		}
	}
	for _, secret := range forbidden {
		if strings.Contains(syncErr, secret) {
			t.Fatalf("sync_error leaked secret %q", secret)
		}
	}
}
