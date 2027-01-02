package deskapi_test

import (
	"bytes"
	"context"
	"encoding/csv"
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

func TestJournalCRUDAndExportEndpoints(t *testing.T) {
	store, err := cache.Open(filepath.Join(t.TempDir(), "journal.db"))
	if err != nil {
		t.Fatalf("open cache: %v", err)
	}
	defer func() { _ = store.Close() }()

	srv := deskapi.NewServer(nil, store, "secret-token")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Auth check: unauthenticated request must fail with 401.
	resp, err := ts.Client().Get(ts.URL + "/api/v1/journal")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	doReq := func(method, path string, body any) *http.Response {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("Authorization", "Bearer secret-token")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, reqErr := ts.Client().Do(req)
		if reqErr != nil {
			t.Fatalf("%s %s: %v", method, path, reqErr)
		}
		return res
	}

	// Upsert entries across personal trade and public delivery.
	putResp := doReq(http.MethodPut, "/api/v1/journal", map[string]any{
		"subject_kind": "trade",
		"subject_id":   "trd-42",
		"symbol":       "BTC/USDT:USDT",
		"notes":        "Held through pullback, exited at resistance.",
		"checklist":    map[string]bool{"followed_plan": true, "stop_respected": true},
		"setup_tags":   []string{"Breakout", "VWAP Reclaim"},
		"mistake_tags": []string{"Early Exit"},
	})
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT trade journal: expected 200, got %d", putResp.StatusCode)
	}
	_ = putResp.Body.Close()

	putDel := doReq(http.MethodPut, "/api/v1/journal", map[string]any{
		"subject_kind": "delivery",
		"subject_id":   "del-7",
		"symbol":       "ETH/USDT:USDT",
		"notes":        "Public trader scaled in twice.",
		"checklist":    map[string]bool{"valid_setup": true},
		"setup_tags":   []string{"Trend Pullback"},
		"mistake_tags": []string{},
	})
	if putDel.StatusCode != http.StatusOK {
		t.Fatalf("PUT delivery journal: expected 200, got %d", putDel.StatusCode)
	}
	_ = putDel.Body.Close()

	// List all entries.
	listResp := doReq(http.MethodGet, "/api/v1/journal", nil)
	var listBody struct {
		Entries []cache.TradeJournalEntry `json:"entries"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listBody)
	_ = listResp.Body.Close()
	if len(listBody.Entries) != 2 {
		t.Fatalf("expected 2 journal entries, got %d", len(listBody.Entries))
	}

	// Export JSON.
	expJSONResp := doReq(http.MethodGet, "/api/v1/journal/export?format=json", nil)
	if expJSONResp.StatusCode != http.StatusOK {
		t.Fatalf("export json status=%d", expJSONResp.StatusCode)
	}
	var expJSON struct {
		Count   int                       `json:"count"`
		Entries []cache.TradeJournalEntry `json:"entries"`
	}
	_ = json.NewDecoder(expJSONResp.Body).Decode(&expJSON)
	_ = expJSONResp.Body.Close()
	if expJSON.Count != 2 || len(expJSON.Entries) != 2 {
		t.Fatalf("unexpected json export: %+v", expJSON)
	}

	// Export CSV.
	expCSVResp := doReq(http.MethodGet, "/api/v1/journal/export?format=csv", nil)
	if expCSVResp.StatusCode != http.StatusOK {
		t.Fatalf("export csv status=%d", expCSVResp.StatusCode)
	}
	rawCSV, _ := io.ReadAll(expCSVResp.Body)
	_ = expCSVResp.Body.Close()
	records, err := csv.NewReader(strings.NewReader(string(rawCSV))).ReadAll()
	if err != nil {
		t.Fatalf("parse exported csv: %v", err)
	}
	if len(records) != 3 { // header + 2 entries
		t.Fatalf("expected 3 csv rows, got %d", len(records))
	}

	// Delete one entry.
	delResp := doReq(http.MethodDelete, "/api/v1/journal?subject_kind=delivery&subject_id=del-7", nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE journal status=%d", delResp.StatusCode)
	}
	_ = delResp.Body.Close()

	listAfter := doReq(http.MethodGet, "/api/v1/journal", nil)
	listBody.Entries = nil
	_ = json.NewDecoder(listAfter.Body).Decode(&listBody)
	_ = listAfter.Body.Close()
	if len(listBody.Entries) != 1 || listBody.Entries[0].SubjectID != "trd-42" {
		t.Fatalf("expected 1 remaining entry trd-42, got %+v", listBody.Entries)
	}
}

func TestPersonalCSVImportBootstrapAndStatsSourceFilter(t *testing.T) {
	store, err := cache.Open(filepath.Join(t.TempDir(), "personal-import.db"))
	if err != nil {
		t.Fatalf("open cache: %v", err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	// Seed one live exchange trade on default exchange (bybit/binance depending on default config).
	srv := deskapi.NewServer(nil, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doReq := func(method, path string, body any) *http.Response {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("Authorization", "Bearer tok")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, reqErr := ts.Client().Do(req)
		if reqErr != nil {
			t.Fatalf("%s %s: %v", method, path, reqErr)
		}
		return res
	}

	// Determine active account exchange from stats default.
	var initialStats deskapi.StatsPayload
	initResp := doReq(http.MethodGet, "/api/v1/stats", nil)
	_ = json.NewDecoder(initResp.Body).Decode(&initialStats)
	_ = initResp.Body.Close()
	activeEx := initialStats.WalletReconciliation.Exchange
	if activeEx == "" {
		activeEx = "bybit"
	}

	_ = store.ReplaceSyncedTradesForExchange(ctx, activeEx, []cache.SyncedTrade{
		{
			Exchange:     activeEx,
			ID:           "live-ex-1",
			Symbol:       "ETH/USDT:USDT",
			Direction:    "long",
			PositionSide: "LONG",
			MarginMode:   "cross",
			Leverage:     5,
			EntryPrice:   2000,
			ExitPrice:    2100,
			Qty:          1,
			EntryTimeMs:  1700000000000,
			ExitTimeMs:   1700003600000,
			RealizedPnL:  100,
			NetPnL:       100,
			Margin:       400,
			Status:       "closed",
		},
	})

	payload := map[string]any{
		"source_label": "okx-export.csv",
		"deliveries": []map[string]any{
			{
				"symbol":       "BTCUSDT",
				"side":         "long",
				"open_time":    1700100000,
				"close_time":   1700103600,
				"entry_price":  50000,
				"exit_price":   51000,
				"leverage":     5,
				"size":         0.1,
				"realized_pnl": 100,
				"fee_usd":      2,
			},
			{
				"symbol":       "SOLUSDT",
				"side":         "short",
				"open_time":    1700200000,
				"close_time":   1700203600,
				"entry_price":  100,
				"exit_price":   105,
				"leverage":     3,
				"size":         10,
				"realized_pnl": -50,
			},
		},
	}

	// First import inserts 2 rows.
	imp1 := doReq(http.MethodPost, "/api/v1/account/import-csv", payload)
	if imp1.StatusCode != http.StatusCreated {
		t.Fatalf("first import expected 201, got %d", imp1.StatusCode)
	}
	var imp1Body struct {
		OK         bool `json:"ok"`
		Inserted   int  `json:"inserted"`
		Duplicates int  `json:"duplicates"`
	}
	_ = json.NewDecoder(imp1.Body).Decode(&imp1Body)
	_ = imp1.Body.Close()
	if !imp1Body.OK || imp1Body.Inserted != 2 || imp1Body.Duplicates != 0 {
		t.Fatalf("unexpected first import result: %+v", imp1Body)
	}

	// Second identical import deduplicates both rows.
	imp2 := doReq(http.MethodPost, "/api/v1/account/import-csv", payload)
	var imp2Body struct {
		Inserted   int `json:"inserted"`
		Duplicates int `json:"duplicates"`
	}
	_ = json.NewDecoder(imp2.Body).Decode(&imp2Body)
	_ = imp2.Body.Close()
	if imp2Body.Inserted != 0 || imp2Body.Duplicates != 2 {
		t.Fatalf("expected 0 inserted / 2 duplicates on repeat upload, got %+v", imp2Body)
	}

	// Bootstrap includes live + imported trades (3 total).
	bootResp := doReq(http.MethodGet, "/api/v1/bootstrap", nil)
	var boot deskapi.BootstrapPayload
	_ = json.NewDecoder(bootResp.Body).Decode(&boot)
	_ = bootResp.Body.Close()
	if len(boot.UnplannedTrades) != 3 {
		t.Fatalf("expected 3 unplanned trades in bootstrap (1 live + 2 imported), got %d", len(boot.UnplannedTrades))
	}

	// Stats source=all has 3 closed trades (100 + 98 - 50 = 148 net PnL).
	var statsAll deskapi.StatsPayload
	rAll := doReq(http.MethodGet, "/api/v1/stats?source=all", nil)
	_ = json.NewDecoder(rAll.Body).Decode(&statsAll)
	_ = rAll.Body.Close()
	if statsAll.WalletReconciliation.ClosedTradesCount != 3 {
		t.Fatalf("stats all expected 3 closed trades, got %d", statsAll.WalletReconciliation.ClosedTradesCount)
	}
	if len(statsAll.AvailableSources) < 3 {
		t.Fatalf("expected available_sources to include imported, got %+v", statsAll.AvailableSources)
	}

	// Stats source=imported has 2 closed trades.
	var statsImp deskapi.StatsPayload
	rImp := doReq(http.MethodGet, "/api/v1/stats?source=imported", nil)
	_ = json.NewDecoder(rImp.Body).Decode(&statsImp)
	_ = rImp.Body.Close()
	if statsImp.WalletReconciliation.ClosedTradesCount != 2 {
		t.Fatalf("stats imported expected 2 closed trades, got %d", statsImp.WalletReconciliation.ClosedTradesCount)
	}

	// Stats source=exchange has 1 closed trade.
	var statsEx deskapi.StatsPayload
	rEx := doReq(http.MethodGet, "/api/v1/stats?source=exchange", nil)
	_ = json.NewDecoder(rEx.Body).Decode(&statsEx)
	_ = rEx.Body.Close()
	if statsEx.WalletReconciliation.ClosedTradesCount != 1 {
		t.Fatalf("stats exchange expected 1 closed trade, got %d", statsEx.WalletReconciliation.ClosedTradesCount)
	}
}
