package deskapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestBootstrapStatsReplayPaginationAndEnrichment(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()
	store, err := cache.Open(filepath.Join(tmpDir, "desktop-cache.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Configure a minimal journal with 2 tickets: one linked to an OLD open trade,
	// and one linked to an OLD closed trade, both older than the first bootstrap page.
	scfg := types.StorageConfig{DatabasePath: filepath.Join(tmpDir, "kairos.db")}
	j, err := storage.NewJournal(scfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{
		ID:        "tk-old-open",
		Symbol:    "OLDOPEN/USDT:USDT",
		Direction: types.CycleDirectionUp,
		CreatedAt: 1700000001,
		Status:    types.TicketStatusAccepted,
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{
		ID:        "tk-old-closed",
		Symbol:    "OLDCLOSED/USDT:USDT",
		Direction: types.CycleDirectionDown,
		CreatedAt: 1700000002,
		Status:    types.TicketStatusClosed,
	}); err != nil {
		t.Fatal(err)
	}

	cfg := &types.Config{
		Storage:     scfg,
		Opportunity: types.OpportunityConfig{Enabled: true},
		Exchanges: types.ExchangesConfig{
			Primary: "bybit",
		},
	}
	pipe := engine.NewPipeline(cfg, nil)

	// Seed 215 trades on bybit (exceeding bootstrap default of 200):
	// - index 0: old open trade linked to tk-old-open on OLDOPEN/USDT:USDT
	// - index 1: old closed trade linked to tk-old-closed on OLDCLOSED/USDT:USDT
	// - index 2: old unplanned trade on RAREOLD/USDT:USDT
	// - indices 3..214: recent closed unplanned trades on BTC/USDT:USDT
	const totalTrades = 215
	trades := make([]cache.SyncedTrade, totalTrades)
	for i := 0; i < totalTrades; i++ {
		ts := int64(1700000000000 + int64(i)*60_000)
		tr := cache.SyncedTrade{
			ID:           fmt.Sprintf("tr-%03d", i),
			Exchange:     "bybit",
			Symbol:       "BTC/USDT:USDT",
			Direction:    "long",
			PositionSide: "LONG",
			MarginMode:   "isolated",
			Leverage:     3,
			EntryPrice:   50000,
			ExitPrice:    50100,
			Qty:          0.01,
			EntryTimeMs:  ts,
			ExitTimeMs:   ts + 30_000,
			RealizedPnL:  1.0,
			NetPnL:       0.95,
			Status:       "closed",
		}
		switch i {
		case 0:
			tr.Symbol = "OLDOPEN/USDT:USDT"
			tr.Status = "open"
			tr.ExitTimeMs = 0
			tr.LinkedTicketID = "tk-old-open"
		case 1:
			tr.Symbol = "OLDCLOSED/USDT:USDT"
			tr.LinkedTicketID = "tk-old-closed"
		case 2:
			tr.Symbol = "RAREOLD/USDT:USDT"
		}
		trades[i] = tr
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", trades); err != nil {
		t.Fatal(err)
	}

	// Seed open position corresponding to the old open trade.
	if err := store.ReplaceOpenPositionsForExchange(ctx, "bybit", []cache.OpenPosition{
		{
			Exchange:     "bybit",
			Symbol:       "OLDOPEN/USDT:USDT",
			PositionSide: "LONG",
			MarginMode:   "isolated",
			Qty:          0.01,
			EntryPrice:   10,
			MarkPrice:    11,
			UpdatedAt:    1700050000,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Seed 520 fills (exceeding bootstrap/replay default of 500), including fills for the old linked trades.
	const totalFills = 520
	fills := make([]cache.TradeFill, totalFills)
	for i := 0; i < totalFills; i++ {
		ts := int64(1700000000000 + int64(i)*10_000)
		sym := "BTC/USDT:USDT"
		tradeID := fmt.Sprintf("tr-%03d", 3+(i%(totalTrades-3)))
		if i == 0 {
			sym = "OLDOPEN/USDT:USDT"
			tradeID = "tr-000"
		} else if i == 1 {
			sym = "OLDCLOSED/USDT:USDT"
			tradeID = "tr-001"
		}
		fills[i] = cache.TradeFill{
			FillID:       fmt.Sprintf("fl-%03d", i),
			Exchange:     "bybit",
			OrderID:      fmt.Sprintf("ord-%03d", i),
			Symbol:       sym,
			Side:         "BUY",
			PositionSide: "LONG",
			Price:        50000,
			Qty:          0.01,
			TimeMs:       ts,
			TradeID:      tradeID,
		}
	}
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", fills); err != nil {
		t.Fatal(err)
	}

	// Seed a 1m candle for BTC so replay/state has valid market data.
	if err := store.UpsertKlines(ctx, "BTC/USDT:USDT", "1m", "bybit", []types.Candle{
		{Timestamp: 1700000000, Open: 50000, High: 50100, Low: 49900, Close: 50050, Volume: 100},
	}); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(pipe, store, "test-tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	getJSON := func(path string, dst any) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer test-tok")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d", path, resp.StatusCode)
		}
		if err := json.NewDecoder(resp.Body).Decode(dst); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
	}

	// 1. /api/v1/bootstrap default bounds + full enrichment of open positions, linked tickets, and active symbols.
	var boot deskapi.BootstrapPayload
	getJSON("/api/v1/bootstrap", &boot)

	if boot.TradesPage == nil || boot.TradesPage.Limit != 200 || boot.TradesPage.Returned != 200 || !boot.TradesPage.HasMore || boot.TradesPage.NextCursor == "" {
		t.Fatalf("unexpected default bootstrap trades_page: %+v", boot.TradesPage)
	}
	if boot.FillsPage == nil || boot.FillsPage.Limit != 500 || boot.FillsPage.Returned != 500 || !boot.FillsPage.HasMore || boot.FillsPage.NextCursor == "" {
		t.Fatalf("unexpected default bootstrap fills_page: %+v", boot.FillsPage)
	}
	if len(boot.UnplannedTrades) != 200 {
		t.Fatalf("expected 200 unplanned trades on page 1, got %d", len(boot.UnplannedTrades))
	}

	// Open position must still be enriched with tk-old-open even though tr-000 is outside the 200-trade page!
	if len(boot.OpenPositions) != 1 || boot.OpenPositions[0].LinkedTicketID != "tk-old-open" {
		t.Fatalf("open position not enriched with linked ticket: %+v", boot.OpenPositions)
	}

	// Both old journal tickets must still be enriched with LinkedTrade and Fills!
	ticketLinked := make(map[string]string)
	ticketFillCount := make(map[string]int)
	for _, b := range boot.Tickets {
		if b.LinkedTrade != nil {
			ticketLinked[b.Ticket.ID] = b.LinkedTrade.ID
		}
		ticketFillCount[b.Ticket.ID] = len(b.Fills)
	}
	if ticketLinked["tk-old-open"] != "tr-000" || ticketFillCount["tk-old-open"] != 1 {
		t.Fatalf("tk-old-open not enriched: linked=%q fills=%d", ticketLinked["tk-old-open"], ticketFillCount["tk-old-open"])
	}
	if ticketLinked["tk-old-closed"] != "tr-001" || ticketFillCount["tk-old-closed"] != 1 {
		t.Fatalf("tk-old-closed not enriched: linked=%q fills=%d", ticketLinked["tk-old-closed"], ticketFillCount["tk-old-closed"])
	}

	// Distinct symbol from an old paginated trade must still be present in AvailableSymbols.
	avail := make(map[string]bool)
	for _, s := range boot.Status.AvailableSymbols {
		avail[s] = true
	}
	if !avail["RAREOLD/USDT:USDT"] || !avail["OLDOPEN/USDT:USDT"] {
		t.Fatalf("expected old trade symbols in AvailableSymbols, got %v", boot.Status.AvailableSymbols)
	}

	// Paginate bootstrap trades using NextCursor -> should return the remaining 15 trades (13 unplanned + 2 linked).
	var bootPage2 deskapi.BootstrapPayload
	getJSON("/api/v1/bootstrap?trades_cursor="+boot.TradesPage.NextCursor, &bootPage2)
	if bootPage2.TradesPage == nil || bootPage2.TradesPage.Returned != 15 || bootPage2.TradesPage.HasMore {
		t.Fatalf("unexpected bootstrap page 2 trades_page: %+v", bootPage2.TradesPage)
	}
	if len(bootPage2.UnplannedTrades) != 13 {
		t.Fatalf("expected 13 unplanned trades on page 2, got %d", len(bootPage2.UnplannedTrades))
	}

	// 2. /api/v1/stats respects limit and cursor pagination.
	var stats1 deskapi.StatsPayload
	getJSON("/api/v1/stats?limit=50", &stats1)
	if stats1.TradesPage == nil || stats1.TradesPage.Limit != 50 || stats1.TradesPage.Returned != 50 || !stats1.TradesPage.HasMore || stats1.TradesPage.NextCursor == "" {
		t.Fatalf("unexpected stats page 1: %+v", stats1.TradesPage)
	}
	if stats1.WalletReconciliation.ClosedTradesCount != 50 {
		t.Fatalf("expected 50 closed trades in stats page 1, got %d", stats1.WalletReconciliation.ClosedTradesCount)
	}
	var stats2 deskapi.StatsPayload
	getJSON("/api/v1/stats?limit=200&cursor="+stats1.TradesPage.NextCursor, &stats2)
	if stats2.TradesPage == nil || stats2.TradesPage.Returned != 165 || stats2.TradesPage.HasMore {
		t.Fatalf("unexpected stats page 2: %+v", stats2.TradesPage)
	}

	// 3. /api/v1/replay/state respects fills_limit/trades_limit and returns older pages via fills_cursor.
	cursorTS := int64(1700010000) // after all 520 fills (max fill is 1700005190s)
	var rep1 deskapi.ReplayStateResponse
	getJSON(fmt.Sprintf("/api/v1/replay/state?symbol=BTC/USDT:USDT&cursor_ts=%d&tfs=1m&fills_limit=100&trades_limit=50", cursorTS), &rep1)
	if rep1.FillsPage == nil || rep1.FillsPage.Limit != 100 || rep1.FillsPage.Returned != 100 || !rep1.FillsPage.HasMore || rep1.FillsPage.NextCursor == "" {
		t.Fatalf("unexpected replay fills_page 1: %+v", rep1.FillsPage)
	}
	if rep1.TradesPage == nil || rep1.TradesPage.Limit != 50 || rep1.TradesPage.Returned != 50 || !rep1.TradesPage.HasMore || rep1.TradesPage.NextCursor == "" {
		t.Fatalf("unexpected replay trades_page 1: %+v", rep1.TradesPage)
	}
	if len(rep1.Fills) != 100 {
		t.Fatalf("expected 100 fills in replay page 1, got %d", len(rep1.Fills))
	}

	var rep2 deskapi.ReplayStateResponse
	getJSON(fmt.Sprintf("/api/v1/replay/state?symbol=BTC/USDT:USDT&cursor_ts=%d&tfs=1m&fills_limit=100&fills_cursor=%s", cursorTS, rep1.FillsPage.NextCursor), &rep2)
	if rep2.FillsPage == nil || rep2.FillsPage.Returned != 100 || !rep2.FillsPage.HasMore {
		t.Fatalf("unexpected replay fills_page 2: %+v", rep2.FillsPage)
	}
	// Verify page 2 fills are strictly older than page 1's oldest fill.
	if rep2.Fills[len(rep2.Fills)-1].TimeMs >= rep1.Fills[0].TimeMs {
		t.Fatalf("expected replay page 2 fills to be strictly older than page 1: p2_last=%d p1_first=%d",
			rep2.Fills[len(rep2.Fills)-1].TimeMs, rep1.Fills[0].TimeMs)
	}
}
