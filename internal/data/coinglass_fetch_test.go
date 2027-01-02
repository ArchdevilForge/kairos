package data

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestFetchCoinGlassEndpoint_PlainJSON(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"ok": true}})
	}))
	defer srv.Close()

	got, err := fetchCoinGlassNative(context.Background(), srv.URL, nil, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	m, ok := got.(map[string]any)
	if !ok || m["ok"] != true {
		t.Fatalf("payload: %+v", got)
	}
}

func TestFetchCoinGlassEndpoint_Encrypted(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	expectedJSON := `{"rsi":55.5}`
	actualKey := "0123456789abcdef0123456789abcdef"
	body, userToken, err := buildCoinGlassResponse(expectedJSON, actualKey, keyTable["55"], "55")
	if err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("user", userToken)
		w.Header().Set("v", "55")
		_, _ = w.Write(body)
	}))
	defer srv.Close()

	got, err := fetchCoinGlassNative(context.Background(), srv.URL, nil, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	m, ok := got.(map[string]any)
	if !ok {
		t.Fatalf("type: %T", got)
	}
	if m["rsi"] != 55.5 {
		t.Fatalf("decrypted: %+v", m)
	}
}

func TestEncodeCoinGlassParams(t *testing.T) {
	t.Parallel()
	if encodeCoinGlassParams(nil) != "" {
		t.Fatal("nil params")
	}
	got := encodeCoinGlassParams(map[string]string{"a": "1", "b": "2"})
	if got != "a=1,b=2" && got != "b=2,a=1" {
		t.Fatalf("params: %q", got)
	}
}

func TestUnwrapCoinGlassPayload(t *testing.T) {
	t.Parallel()
	inner := unwrapCoinGlassPayload(map[string]any{"data": map[string]any{"x": 1}, "code": "0"})
	if m, ok := inner.(map[string]any); !ok || m["x"] != 1 {
		t.Fatalf("unwrap: %+v", inner)
	}
}

func TestFetchCoinGlassNative_OversizedBody(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		chunk := bytes.Repeat([]byte("a"), 64*1024)
		remaining := int(maxHTTPResponseBytes) + 1
		for remaining > 0 {
			n := len(chunk)
			if remaining < n {
				n = remaining
			}
			if _, err := w.Write(chunk[:n]); err != nil {
				return
			}
			remaining -= n
		}
	}))
	defer srv.Close()

	_, err := fetchCoinGlassNative(context.Background(), srv.URL, nil, 5*time.Second)
	if err == nil {
		t.Fatal("expected error for oversized HTTP body, got nil")
	}
	var apiErr *CoinGlassAPIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected *CoinGlassAPIError, got %T (%v)", err, err)
	}
	if !strings.Contains(err.Error(), "exceeds limit") {
		t.Errorf("unexpected error message: %v", err)
	}
}

func TestFetchCoinGlassNative_RejectsCrossHostRedirect(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	var targetHits atomic.Int32
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"ok": true}})
	}))
	defer otherSrv.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, otherSrv.URL+"/redirected", http.StatusFound)
	}))
	defer srv.Close()

	_, err := fetchCoinGlassNative(context.Background(), srv.URL, nil, 5*time.Second)
	if err == nil {
		t.Fatal("expected cross-host redirect error, got nil")
	}
	if !strings.Contains(err.Error(), "cross-host redirect") {
		t.Errorf("unexpected error message: %v", err)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target should not have been contacted, got %d hits", targetHits.Load())
	}
}

func TestFetchCoinGlassNative_AllowsSameHostRedirect(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/start" {
			http.Redirect(w, r, "/final", http.StatusFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"ok": true}})
	}))
	defer srv.Close()

	got, err := fetchCoinGlassNative(context.Background(), srv.URL+"/start", nil, 5*time.Second)
	if err != nil {
		t.Fatalf("expected same-host redirect to succeed, got: %v", err)
	}
	m, ok := got.(map[string]any)
	if !ok || m["ok"] != true {
		t.Fatalf("unexpected payload: %+v", got)
	}
}

func TestFetchCoinGlassNative_RejectsExcessiveRedirects(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/loop", http.StatusFound)
	}))
	defer srv.Close()

	_, err := fetchCoinGlassNative(context.Background(), srv.URL+"/loop", nil, 5*time.Second)
	if err == nil {
		t.Fatal("expected excessive redirect error, got nil")
	}
	if !strings.Contains(err.Error(), "stopped after") {
		t.Errorf("unexpected error message: %v", err)
	}
}

func TestSafeCheckRedirect_Policies(t *testing.T) {
	mustReq := func(raw string) *http.Request {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Request{URL: u}
	}

	if err := safeCheckRedirect(
		mustReq("http://capi.coinglass.com/api"),
		[]*http.Request{mustReq("https://capi.coinglass.com/api")},
	); err == nil || !strings.Contains(err.Error(), "downgrade") {
		t.Fatalf("expected https->http downgrade error, got %v", err)
	}

	if err := safeCheckRedirect(
		mustReq("https://evil.example.com/api"),
		[]*http.Request{mustReq("https://capi.coinglass.com/api")},
	); err == nil || !strings.Contains(err.Error(), "cross-host") {
		t.Fatalf("expected cross-host error, got %v", err)
	}

	if err := safeCheckRedirect(
		mustReq("https://capi.coinglass.com:443/v2"),
		[]*http.Request{mustReq("https://capi.coinglass.com/v1")},
	); err != nil {
		t.Fatalf("expected default-port https redirect to succeed, got %v", err)
	}

	if err := safeCheckRedirect(
		mustReq("https://capi.coinglass.com/v2"),
		[]*http.Request{mustReq("http://capi.coinglass.com/v1")},
	); err != nil {
		t.Fatalf("expected http->https same-host upgrade to succeed, got %v", err)
	}
}
