package deskapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
)

func TestTraderNormalizationAndParseHelpers(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct{ in, want string }{
		{"", "all"},
		{"ALL", "all"},
		{"snapshot", "snapshot"},
		{"imported", "imported"},
		{"bn", "binance"},
		{"okex", "okx"},
		{"hl", "hyperliquid"},
		{"unknown", "all"},
	} {
		if got := normalizeTraderListSource(tc.in); got != tc.want {
			t.Errorf("normalizeTraderListSource(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	for _, tc := range []struct{ in, want string }{
		{"bn", "binance"},
		{"okex", "okx"},
		{"hl", "hyperliquid"},
		{"imported", ""},
	} {
		if got := normalizePublicSource(tc.in); got != tc.want {
			t.Errorf("normalizePublicSource(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	if traderListCacheKey("binance") != "list:v1:binance" {
		t.Fatalf("unexpected cache key: %q", traderListCacheKey("binance"))
	}

	if !isSafeImportedID("imp-abc123_XYZ") || isSafeImportedID("snapshot:bitlanglang") || isSafeImportedID("imp-") || isSafeImportedID("imp-bad/id") {
		t.Fatal("isSafeImportedID validation mismatch")
	}

	if normalizeImportSide("做多") != "long" || normalizeImportSide("SELL") != "short" || normalizeImportSide("invalid") != "" {
		t.Fatal("normalizeImportSide mismatch")
	}

	if v, ok := parseImportFloatOptional("12.5%"); !ok || v != 12.5 {
		t.Fatalf("parseImportFloatOptional(12.5%%) = %v, %v", v, ok)
	}
	if v, ok := parseImportFloatOptional(json.Number("42.5")); !ok || v != 42.5 {
		t.Fatalf("parseImportFloatOptional(json.Number) = %v, %v", v, ok)
	}
	if _, ok := parseImportFloatOptional(nil); ok {
		t.Fatal("nil should not parse as float")
	}
	if _, ok := parseImportFloatOptional("not-a-number"); ok {
		t.Fatal("garbage string should not parse as float")
	}

	if parseImportEpochSec(int64(1700000000000)) != 1700000000 {
		t.Fatal("millisecond epoch should normalize to seconds")
	}
	if parseImportEpochSec("2025-01-02T03:04:05Z") <= 0 {
		t.Fatal("RFC3339 timestamp should parse")
	}
	if parseImportEpochSec("bad-time") != 0 {
		t.Fatal("invalid time should return 0")
	}
}

func TestTraderMemCachesAndFiltering(t *testing.T) {
	t.Parallel()
	srv := NewServer(nil, nil, "tok")
	defer srv.Close()

	// List mem cache miss -> put -> hit.
	if _, _, ok := srv.getTraderListMem("list:v1:okx"); ok {
		t.Fatal("expected list mem cache miss")
	}
	srv.putTraderListMem("list:v1:okx", exchange.TraderListResult{
		Traders:   []exchange.TraderProfile{{ID: "okx:1", Nickname: "Alice"}},
		FetchedAt: 1700000000,
	})
	gotList, ts, ok := srv.getTraderListMem("list:v1:okx")
	if !ok || ts != 1700000000 || len(gotList.Traders) != 1 {
		t.Fatalf("getTraderListMem = %+v ts=%d ok=%v", gotList, ts, ok)
	}

	// Records mem cache LRU eviction beyond maxTraderRecMemEntries.
	for i := 0; i <= maxTraderRecMemEntries+2; i++ {
		id := "okx:" + string(rune('a'+i%26)) + "-" + string(rune('0'+i/26))
		srv.putTraderRecMem(id, exchange.TraderRecordsResult{
			TraderID:  id,
			FetchedAt: int64(1700000000 + i),
		})
	}
	if len(srv.traderRecMem) > maxTraderRecMemEntries {
		t.Fatalf("traderRecMem exceeded cap: %d > %d", len(srv.traderRecMem), maxTraderRecMemEntries)
	}

	// filterTraderRecords filters by symbol and applies limit.
	base := exchange.TraderRecordsResult{
		TraderID: "okx:1",
		Deliveries: []exchange.TraderDelivery{
			{ID: "1", Symbol: "BTC/USDT:USDT"},
			{ID: "2", Symbol: "ETH/USDT:USDT"},
			{ID: "3", Symbol: "BTC/USDT:USDT"},
		},
		Positions: []exchange.TraderLivePosition{
			{Symbol: "BTC/USDT:USDT"},
			{Symbol: "SOL/USDT:USDT"},
		},
	}
	filtered := filterTraderRecords(base, "BTCUSDT", 1)
	if len(filtered.Deliveries) != 1 || filtered.Deliveries[0].ID != "1" || len(filtered.Positions) != 1 {
		t.Fatalf("filterTraderRecords = %+v", filtered)
	}
}

func TestHandleImportAndDeleteTrader_HTTP(t *testing.T) {
	t.Parallel()
	store, err := cache.Open(t.TempDir() + "/traders.db")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	srv := NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doJSON := func(method, path string, body any) (int, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rdr = bytes.NewReader(raw)
		}
		req, _ := http.NewRequest(method, ts.URL+path, rdr)
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b
	}

	// 1. Validation errors.
	if st, _ := doJSON(http.MethodPost, "/api/v1/traders/import", map[string]any{"nickname": "", "deliveries": []any{}}); st != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty nickname, got %d", st)
	}
	if st, _ := doJSON(http.MethodPost, "/api/v1/traders/import", map[string]any{"nickname": "Test", "deliveries": []any{}}); st != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty deliveries, got %d", st)
	}
	if st, _ := doJSON(http.MethodPost, "/api/v1/traders/import", map[string]any{
		"nickname": "AllBad",
		"deliveries": []map[string]any{
			{"symbol": "", "side": "long", "open_time": 1700000000, "entry_price": 100, "exit_price": 110},
			{"symbol": "BTCUSDT", "side": "bad", "open_time": 1700000000, "entry_price": 100, "exit_price": 110},
			{"symbol": "BTCUSDT", "side": "long", "open_time": 0, "entry_price": 100, "exit_price": 110},
			{"symbol": "BTCUSDT", "side": "long", "open_time": 1700000000, "entry_price": 0, "exit_price": 110},
		},
	}); st != http.StatusBadRequest {
		t.Fatalf("expected 400 when all rows invalid, got %d", st)
	}

	// 2. Valid import (mix of valid + skipped rows, long/short ROI calculation).
	now := time.Now().Unix()
	status, raw := doJSON(http.MethodPost, "/api/v1/traders/import", map[string]any{
		"nickname": "DeskImportAlpha",
		"deliveries": []map[string]any{
			{
				"symbol":       "BTCUSDT",
				"side":         "long",
				"open_time":    now - 86400*2,
				"close_time":   now - 86400,
				"entry_price":  60000,
				"exit_price":   63000,
				"leverage":     5,
				"size":         0.1,
				"realized_pnl": 300,
			},
			{
				"symbol":       "ETH-USDT-SWAP",
				"side":         "short",
				"open_time":    now - 3600,
				"entry_price":  3000,
				"exit_price":   2900,
				"leverage":     3,
				"realized_pnl": 50,
			},
			{
				"symbol": "INVALID",
				"side":   "unknown",
			},
		},
	})
	if status != http.StatusCreated {
		t.Fatalf("POST import status=%d body=%s", status, string(raw))
	}
	var impResp struct {
		Trader  exchange.TraderProfile `json:"trader"`
		Count   int                    `json:"count"`
		Skipped int                    `json:"skipped"`
	}
	if err := json.Unmarshal(raw, &impResp); err != nil {
		t.Fatal(err)
	}
	if impResp.Count != 2 || impResp.Skipped != 1 || impResp.Trader.ID == "" {
		t.Fatalf("unexpected import resp: %+v", impResp)
	}

	// 3. List imported traders returns the new profile.
	status, raw = doJSON(http.MethodGet, "/api/v1/traders?source=imported&q=DeskImportAlpha", nil)
	if status != http.StatusOK {
		t.Fatalf("GET imported traders status=%d", status)
	}
	var listRes exchange.TraderListResult
	if err := json.Unmarshal(raw, &listRes); err != nil || len(listRes.Traders) != 1 {
		t.Fatalf("expected 1 imported trader, got %+v err=%v", listRes, err)
	}

	// 4. Records endpoint returns imported deliveries.
	status, raw = doJSON(http.MethodGet, "/api/v1/traders/records?source=imported&id="+impResp.Trader.ID+"&symbol=BTC/USDT:USDT", nil)
	if status != http.StatusOK {
		t.Fatalf("GET imported records status=%d body=%s", status, string(raw))
	}
	var recRes exchange.TraderRecordsResult
	if err := json.Unmarshal(raw, &recRes); err != nil || len(recRes.Deliveries) != 1 {
		t.Fatalf("expected 1 filtered BTC delivery, got %+v err=%v", recRes, err)
	}

	// 5. Delete imported trader succeeds once, then 404 on second delete.
	if st, _ := doJSON(http.MethodDelete, "/api/v1/traders/import/"+impResp.Trader.ID, nil); st != http.StatusOK {
		t.Fatalf("DELETE imported status=%d, want 200", st)
	}
	if st, _ := doJSON(http.MethodDelete, "/api/v1/traders/import/"+impResp.Trader.ID, nil); st != http.StatusNotFound {
		t.Fatalf("second DELETE imported status=%d, want 404", st)
	}

	// 6. Persist list/records helpers round-trip to SQLite.
	srv.persistTraderList(context.Background(), "list:v1:binance", "binance", exchange.TraderListResult{
		Traders:   []exchange.TraderProfile{{ID: "bn:1", Source: "binance", Nickname: "BNTop"}},
		FetchedAt: now,
	})
	if res, _, cached, _ := srv.loadCachedPublicList(context.Background(), "binance", "list:v1:binance"); !cached || len(res.Traders) != 1 {
		t.Fatalf("loadCachedPublicList = %+v cached=%v", res, cached)
	}
}
