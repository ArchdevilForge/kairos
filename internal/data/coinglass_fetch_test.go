package data

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
	if encodeCoinGlassParams(nil) != "" {
		t.Fatal("nil params")
	}
	got := encodeCoinGlassParams(map[string]string{"a": "1", "b": "2"})
	if got != "a=1,b=2" && got != "b=2,a=1" {
		t.Fatalf("params: %q", got)
	}
}

func TestUnwrapCoinGlassPayload(t *testing.T) {
	inner := unwrapCoinGlassPayload(map[string]any{"data": map[string]any{"x": 1}, "code": "0"})
	if m, ok := inner.(map[string]any); !ok || m["x"] != 1 {
		t.Fatalf("unwrap: %+v", inner)
	}
}

func TestFetchCoinGlassEndpointInto_DirectDecode(t *testing.T) {
	t.Setenv(envCoinGlassUsePy, "0")
	type row struct {
		Symbol       string  `json:"symbol"`
		OpenInterest float64 `json:"openInterest"`
	}

	// Plain JSON wrapped in {"data": [...]}
	plainSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": "0",
			"data": []map[string]any{
				{"symbol": "BTC", "openInterest": 12345.5},
				{"symbol": "ETH", "openInterest": 6789.0},
			},
		})
	}))
	defer plainSrv.Close()

	var rows []row
	if err := FetchCoinGlassEndpointInto(context.Background(), plainSrv.URL, nil, 2*time.Second, &rows); err != nil {
		t.Fatalf("plain FetchCoinGlassEndpointInto: %v", err)
	}
	if len(rows) != 2 || rows[0].Symbol != "BTC" || rows[0].OpenInterest != 12345.5 || rows[1].Symbol != "ETH" {
		t.Fatalf("unexpected decoded rows: %+v", rows)
	}

	// Encrypted response
	expectedJSON := `[{"symbol":"SOL","openInterest":4200.25}]`
	actualKey := "0123456789abcdef0123456789abcdef"
	body, userToken, err := buildCoinGlassResponse(expectedJSON, actualKey, keyTable["55"], "55")
	if err != nil {
		t.Fatal(err)
	}
	encSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("user", userToken)
		w.Header().Set("v", "55")
		_, _ = w.Write(body)
	}))
	defer encSrv.Close()

	var encRows []row
	if err := FetchCoinGlassEndpointInto(context.Background(), encSrv.URL, nil, 2*time.Second, &encRows); err != nil {
		t.Fatalf("encrypted FetchCoinGlassEndpointInto: %v", err)
	}
	if len(encRows) != 1 || encRows[0].Symbol != "SOL" || encRows[0].OpenInterest != 4200.25 {
		t.Fatalf("unexpected encrypted decoded rows: %+v", encRows)
	}
}

func TestFetchCoinGlassEndpoint_SharedTimeoutBudget(t *testing.T) {
	tmp := t.TempDir()
	// Stub decrypt.py so resolveCoinGlassDecryptRoot succeeds.
	if err := os.WriteFile(filepath.Join(tmp, "decrypt.py"), []byte("# stub\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Case 1: Python fails after ~120ms, native hangs; combined must finish within single 250ms budget.
	slowFailScript := filepath.Join(tmp, "slow_fail.sh")
	if err := os.WriteFile(slowFailScript, []byte("#!/bin/sh\nsleep 0.12\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	var nativeHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nativeHits.Add(1)
		select {
		case <-time.After(1 * time.Second):
			_, _ = w.Write([]byte(`{"data":{"ok":true}}`))
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()

	t.Setenv(envCoinGlassUsePy, "1")
	t.Setenv(envCoinGlassDecrypt, tmp)
	t.Setenv(envCoinGlassFetchScript, slowFailScript)
	t.Setenv(envCoinGlassPython, "/bin/sh")

	start := time.Now()
	_, err := FetchCoinGlassEndpoint(context.Background(), srv.URL, nil, 250*time.Millisecond)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if elapsed > 450*time.Millisecond {
		t.Fatalf("shared timeout budget exceeded (doubled?): elapsed=%v", elapsed)
	}
	if nativeHits.Load() != 1 {
		t.Fatalf("expected native fallback to be attempted once with remaining budget, got %d", nativeHits.Load())
	}

	// Case 2: Python hangs past the entire 150ms budget; native must NOT be called at all.
	nativeHits.Store(0)
	hangScript := filepath.Join(tmp, "hang.sh")
	if err := os.WriteFile(hangScript, []byte("#!/bin/sh\nexec sleep 2\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envCoinGlassFetchScript, hangScript)

	start = time.Now()
	_, err = FetchCoinGlassEndpoint(context.Background(), srv.URL, nil, 150*time.Millisecond)
	elapsed = time.Since(start)
	if err == nil {
		t.Fatal("expected deadline error")
	}
	if elapsed > 350*time.Millisecond {
		t.Fatalf("timeout exceeded when python hung: elapsed=%v", elapsed)
	}
	if nativeHits.Load() != 0 {
		t.Fatalf("expected native fallback to be skipped after budget exhausted, got %d hits", nativeHits.Load())
	}
}
