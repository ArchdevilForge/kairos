package deskapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestStatsFiltersTagBreakdownDrillDownAndSources(t *testing.T) {
	dir := t.TempDir()
	cfg := &types.Config{
		Exchanges: types.ExchangesConfig{
			Primary: "bybit",
		},
		Storage: types.StorageConfig{
			DatabasePath: filepath.Join(dir, "kairos.db"),
		},
		RiskGate: types.RiskGateConfig{
			Enabled:            true,
			Timezone:           "Asia/Shanghai",
			WindowStartHour:    19,
			WindowEndHour:      3,
			TradingBankrollUSD: 100.0,
			MaxLossUSD:         10.0,
		},
	}

	p := engine.NewPipeline(cfg, nil)
	if err := p.EnsureDeskStorage(); err != nil {
		t.Fatal(err)
	}
	store, err := cache.OpenFromStorageConfig(cfg.Storage)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	p.SetCacheStore(store)
	journal := p.Journal()

	loc := decision.ResolveLocation("Asia/Shanghai")
	t1Entry := time.Date(2026, 4, 10, 20, 0, 0, 0, loc) // in live window (19-03)
	t1Exit := t1Entry.Add(2 * time.Hour)
	t2Entry := time.Date(2026, 4, 20, 10, 0, 0, 0, loc) // outside live window
	t2Exit := t2Entry.Add(1 * time.Hour)
	paperEntry := time.Date(2026, 4, 15, 21, 0, 0, 0, loc)
	paperExit := paperEntry.Add(3 * time.Hour)
	impEntry := time.Date(2026, 4, 18, 22, 0, 0, 0, loc)
	impExit := impEntry.Add(90 * time.Minute)

	// 1. Live ticket (linked to live trade 1) with Playbook, Grade, ReasonCodes, and GateAnnotation.
	journal.SetMetadata(storage.ResearchMeta{Mode: "live"})
	maxLoss10 := 10.0
	if err := journal.SaveTicket(types.DecisionTicket{
		ID:               "tkt-live-1",
		Symbol:           "BTC/USDT:USDT",
		PlaybookID:       "leader_pullback_v1",
		SetupPoint:       types.SetupPoint("S1"),
		Direction:        types.CycleDirectionUp,
		Grade:            types.TicketGradeA,
		Status:           types.TicketStatusAccepted,
		RiskPlan:         types.RiskPlan{EntryPrice: 50000, StopPrice: 49500, MaxLeverage: 5},
		CreatedAt:        t1Entry.Unix(),
		SignalAt:         t1Entry.Unix(),
		EntryTriggeredAt: t1Entry.Unix(),
		ClosedAt:         t1Exit.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := journal.SaveDecision(types.DecisionRecord{
		TicketID:          "tkt-live-1",
		Decision:          types.DecisionAccepted,
		ReasonCodes:       []string{types.ReasonStructureGood, types.ReasonFearOfLoss},
		PlannedMaxLossUSD: &maxLoss10,
		DecidedAt:         t1Entry.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := journal.SaveOutcome(storage.CounterfactualOutcome{
		TicketID:    "tkt-live-1",
		Symbol:      "BTC/USDT:USDT",
		Direction:   types.CycleDirectionUp,
		Decision:    types.DecisionAccepted,
		NetR:        2.5,
		PathEndUnix: t1Exit.Unix(),
		ExitPrice:   51250,
	}); err != nil {
		t.Fatal(err)
	}
	if err := journal.SaveAnnotation(storage.GateAnnotation{
		TicketID: "tkt-live-1",
		At:       t1Entry.Unix(),
		Codes:    []string{decision.GateOutsideWindow},
		Override: true,
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Paper ticket with Mode="paper".
	journal.SetMetadata(storage.ResearchMeta{Mode: "paper"})
	maxLoss5 := 5.0
	if err := journal.SaveTicket(types.DecisionTicket{
		ID:               "tkt-paper-1",
		Symbol:           "SOL/USDT:USDT",
		PlaybookID:       "box_breakout_v1",
		Direction:        types.CycleDirectionDown,
		Grade:            types.TicketGradeB,
		Status:           types.TicketStatusAccepted,
		RiskPlan:         types.RiskPlan{EntryPrice: 150, StopPrice: 155, MaxLeverage: 3, SuggestedNotional: 150},
		CreatedAt:        paperEntry.Unix(),
		SignalAt:         paperEntry.Unix(),
		EntryTriggeredAt: paperEntry.Unix(),
		ClosedAt:         paperExit.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := journal.SaveDecision(types.DecisionRecord{
		TicketID:          "tkt-paper-1",
		Decision:          types.DecisionAccepted,
		ReasonCodes:       []string{types.ReasonStructureGood},
		PlannedMaxLossUSD: &maxLoss5,
		DecidedAt:         paperEntry.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := journal.SaveOutcome(storage.CounterfactualOutcome{
		TicketID:       "tkt-paper-1",
		Symbol:         "SOL/USDT:USDT",
		Direction:      types.CycleDirectionDown,
		Decision:       types.DecisionAccepted,
		NetR:           1.8,
		RealizedFeeUSD: 0.2,
		PathEndUnix:    paperExit.Unix(),
		ExitPrice:      141,
	}); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	// Live synced trades: 1 linked BTC long winner, 1 unplanned ETH short loser (no stop).
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{
			Exchange:       "bybit",
			ID:             "trd-btc-1",
			Symbol:         "BTC/USDT:USDT",
			Direction:      "long",
			PositionSide:   "BOTH",
			MarginMode:     "cross",
			Leverage:       5,
			EntryPrice:     50000,
			ExitPrice:      51250,
			Qty:            0.02,
			EntryTimeMs:    t1Entry.UnixMilli(),
			ExitTimeMs:     t1Exit.UnixMilli(),
			RealizedPnL:    25.5,
			FeeUSD:         0.5,
			NetPnL:         25.0,
			Status:         "closed",
			LinkedTicketID: "tkt-live-1",
		},
		{
			Exchange:     "bybit",
			ID:           "trd-eth-2",
			Symbol:       "ETH/USDT:USDT",
			Direction:    "short",
			PositionSide: "BOTH",
			MarginMode:   "cross",
			Leverage:     10,
			EntryPrice:   2500,
			ExitPrice:    2550,
			Qty:          0.2,
			EntryTimeMs:  t2Entry.UnixMilli(),
			ExitTimeMs:   t2Exit.UnixMilli(),
			RealizedPnL:  -9.5,
			FeeUSD:       0.5,
			NetPnL:       -10.0,
			Status:       "closed",
			GateCode:     decision.GateNoValidTicket,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.ReplaceOpenPositionsForExchange(ctx, "bybit", []cache.OpenPosition{
		{
			Exchange:      "bybit",
			Symbol:        "ETH/USDT:USDT",
			PositionSide:  "SHORT",
			MarginMode:    "cross",
			Leverage:      5,
			Qty:           -0.1,
			EntryPrice:    2520,
			MarkPrice:     2500,
			UnrealizedPnL: 2.0,
			UpdatedAt:     t2Exit.Unix(),
		},
	}); err != nil {
		t.Fatal(err)
	}
	_ = store.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "130.0")
	_ = store.SetExchangeMeta(ctx, "bybit", "total_equity_usd", "132.0")
	_ = store.SetExchangeMeta(ctx, "bybit", "last_sync_at", "1776007200")

	// 3. Imported CSV trader pack.
	impDeliveries, err := json.Marshal([]exchange.TraderDelivery{
		{
			ID:          "imp-del-1",
			TraderID:    "imp-pack-1",
			TraderName:  "CSV History",
			Source:      "imported",
			Symbol:      "DOGE/USDT:USDT",
			Side:        "long",
			OpenTime:    impEntry.Unix(),
			CloseTime:   impExit.Unix(),
			EntryPrice:  0.12,
			ExitPrice:   0.132,
			Leverage:    4,
			Size:        1000,
			Margin:      30,
			RealizedPnL: 12.0,
			Status:      "closed",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertImportedTrader(ctx, cache.ImportedTraderRow{
		ID:             "imp-pack-1",
		Nickname:       "CSV History",
		ProfileJSON:    `{"id":"imp-pack-1","nickname":"CSV History","source":"imported"}`,
		DeliveriesJSON: string(impDeliveries),
		CreatedAt:      impEntry.Unix(),
		UpdatedAt:      impExit.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	srv := deskapi.NewServer(p, store, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	getStats := func(query string) deskapi.StatsPayload {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/stats"+query, nil)
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("GET /api/v1/stats%s: %v", query, err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/stats%s status=%d", query, resp.StatusCode)
		}
		var out deskapi.StatsPayload
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode /api/v1/stats%s: %v", query, err)
		}
		return out
	}

	// A. Default (unfiltered live) preserves backward compatibility + populates TagBreakdown & drill-down metadata.
	live := getStats("")
	if live.Source != "live" {
		t.Fatalf("expected default source=live, got %q", live.Source)
	}
	if live.RDistribution.TotalTrades != 2 || live.RDistribution.WithoutStop != 1 {
		t.Fatalf("unexpected live rdist: %+v", live.RDistribution)
	}
	if live.RDistribution.MedianR != 2.5 || live.RDistribution.MeanR != 2.5 {
		t.Fatalf("expected mean_r=2.5 median_r=2.5, got %+v", live.RDistribution)
	}
	if live.WalletReconciliation.DiscrepancyUSD == 0 || live.WalletReconciliation.WalletBalanceUSD != 130.0 {
		t.Fatalf("expected live wallet reconciliation on unfiltered live view, got %+v", live.WalletReconciliation)
	}
	// EquityCurve points carry drill-down metadata.
	if len(live.EquityCurve) != 3 {
		t.Fatalf("expected 3 equity points (baseline + 2 trades), got %d", len(live.EquityCurve))
	}
	if live.EquityCurve[1].TradeID != "trd-btc-1" || live.EquityCurve[1].Symbol != "BTC/USDT:USDT" || live.EquityCurve[1].TicketID != "tkt-live-1" {
		t.Fatalf("missing drill-down metadata on equity point[1]: %+v", live.EquityCurve[1])
	}
	// RBucket sample metadata populated for 2R..3R bucket.
	foundBucket := false
	for _, b := range live.RDistribution.Buckets {
		if b.Label == "2R..3R" {
			foundBucket = true
			if b.Count != 1 || b.SampleTradeID != "trd-btc-1" || b.SampleSymbol != "BTC/USDT:USDT" || b.SampleTicketID != "tkt-live-1" {
				t.Fatalf("unexpected 2R..3R bucket: %+v", b)
			}
		}
	}
	if !foundBucket {
		t.Fatalf("missing 2R..3R bucket")
	}
	// HourlyUTC8 hour 20 is in live window and carries sample metadata.
	if live.HourlyUTC8[20].Count != 1 || !live.HourlyUTC8[20].InLiveWindow || live.HourlyUTC8[20].SampleTradeID != "trd-btc-1" {
		t.Fatalf("unexpected hourly[20]: %+v", live.HourlyUTC8[20])
	}
	if live.HourlyUTC8[10].Count != 1 || live.HourlyUTC8[10].InLiveWindow || live.HourlyUTC8[10].SampleTradeID != "trd-eth-2" {
		t.Fatalf("unexpected hourly[10]: %+v", live.HourlyUTC8[10])
	}
	// TagBreakdown populated across SetupTags, ErrorTags, Grades, Emotions.
	if len(live.TagBreakdown.SetupTags) == 0 || len(live.TagBreakdown.ErrorTags) == 0 ||
		len(live.TagBreakdown.Grades) == 0 || len(live.TagBreakdown.Emotions) == 0 {
		t.Fatalf("expected all TagBreakdown categories populated, got %+v", live.TagBreakdown)
	}

	// B. Filter by symbol + direction suppresses wallet discrepancy and narrows all sections.
	ethShort := getStats("?symbol=ETH&direction=short")
	if ethShort.RDistribution.TotalTrades != 1 || len(ethShort.BySymbol) != 1 || ethShort.BySymbol[0].Symbol != "ETH/USDT:USDT" {
		t.Fatalf("symbol+direction filter mismatch: rdist=%+v bySym=%+v", ethShort.RDistribution, ethShort.BySymbol)
	}
	if ethShort.WalletReconciliation.DiscrepancyUSD != 0 || ethShort.WalletReconciliation.WalletBalanceUSD != 0 {
		t.Fatalf("expected wallet reconciliation suppressed on filtered slice, got %+v", ethShort.WalletReconciliation)
	}

	// C. Filter by date range (from/to) isolates BTC trade only.
	aprEarly := getStats("?from=2026-04-09&to=2026-04-12")
	if aprEarly.RDistribution.TotalTrades != 1 || aprEarly.WalletReconciliation.NetPnLUSD != 25.0 {
		t.Fatalf("date filter mismatch: rdist=%+v recon=%+v", aprEarly.RDistribution, aprEarly.WalletReconciliation)
	}

	// D. Filter by tag (fear_of_loss emotion or leader_pullback_v1 playbook).
	byTag := getStats("?tag=fear_of_loss")
	if byTag.RDistribution.TotalTrades != 1 || byTag.BySymbol[0].Symbol != "BTC/USDT:USDT" {
		t.Fatalf("tag filter mismatch: rdist=%+v bySym=%+v", byTag.RDistribution, byTag.BySymbol)
	}

	// E. Source = paper returns only paper trades and suppresses live wallet reconciliation.
	paper := getStats("?source=paper")
	if paper.Source != "paper" || paper.RDistribution.TotalTrades != 1 || len(paper.BySymbol) != 1 || paper.BySymbol[0].Symbol != "SOL/USDT:USDT" {
		t.Fatalf("paper source mismatch: source=%q rdist=%+v bySym=%+v", paper.Source, paper.RDistribution, paper.BySymbol)
	}
	if paper.WalletReconciliation.NetPnLUSD != 9.0 || paper.WalletReconciliation.DiscrepancyUSD != 0 {
		t.Fatalf("unexpected paper wallet reconciliation: %+v", paper.WalletReconciliation)
	}

	// F. Source = imported returns CSV-imported deliveries.
	imported := getStats("?source=imported")
	if imported.Source != "imported" || imported.RDistribution.TotalTrades != 1 || len(imported.BySymbol) != 1 || imported.BySymbol[0].Symbol != "DOGE/USDT:USDT" {
		t.Fatalf("imported source mismatch: source=%q rdist=%+v bySym=%+v", imported.Source, imported.RDistribution, imported.BySymbol)
	}
	if imported.WalletReconciliation.NetPnLUSD != 12.0 || imported.WalletReconciliation.DiscrepancyUSD != 0 {
		t.Fatalf("unexpected imported wallet reconciliation: %+v", imported.WalletReconciliation)
	}

	// G. Source = all combines live (2) + paper (1) + imported (1) = 4 closed trades.
	all := getStats("?source=all")
	if all.Source != "all" || all.RDistribution.TotalTrades != 4 {
		t.Fatalf("all source mismatch: source=%q rdist=%+v", all.Source, all.RDistribution)
	}
	if all.WalletReconciliation.DiscrepancyUSD != 0 {
		t.Fatalf("expected wallet discrepancy suppressed on source=all, got %+v", all.WalletReconciliation)
	}
}
