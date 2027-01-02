package cache_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestCacheStore_Comprehensive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	cfg := types.StorageConfig{DatabasePath: filepath.Join(tmp, "kairos.db")}
	if got := cache.DBPath(cfg); !strings.HasSuffix(got, "desktop-cache.db") {
		t.Fatalf("DBPath = %q", got)
	}

	store, err := cache.OpenFromStorageConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	if store.Path() == "" {
		t.Fatal("expected non-empty store path")
	}

	// Nil store guards.
	var nilStore *cache.Store
	if nilStore.Path() != "" || nilStore.Close() != nil {
		t.Fatal("nil store Path/Close failed")
	}
	if err := nilStore.UpsertKlines(ctx, "BTC/USDT:USDT", "5m", "binance", []types.Candle{{Timestamp: 100}}); err != nil {
		t.Fatal(err)
	}
	if _, err := nilStore.CreateDrawing(ctx, cache.ChartDrawing{}); err == nil {
		t.Fatal("expected error creating drawing on nil store")
	}

	// Klines CRUD + queries.
	err = store.UpsertKlines(ctx, "BTC/USDT:USDT", "5m", "binance", []types.Candle{
		{Timestamp: 1700001000, Open: 100, High: 105, Low: 99, Close: 104, Volume: 10, QuoteVol: 1040},
		{Timestamp: 1700001300, Open: 104, High: 108, Low: 103, Close: 107, Volume: 12, QuoteVol: 1284},
		{Timestamp: 1700001600, Open: 107, High: 110, Low: 106, Close: 109, Volume: 15, QuoteVol: 1635},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertKline(ctx, "BTC/USDT:USDT", "5m", "binance", types.Candle{Timestamp: 1700001900_000, Open: 109, High: 112, Low: 108, Close: 111, Volume: 20, QuoteVol: 2220}); err != nil {
		t.Fatal(err)
	}
	kl, err := store.GetKlinesForSource(ctx, "BTC/USDT:USDT", "5m", "binance", 10, 0)
	if err != nil || len(kl) != 4 || kl[3].Timestamp != 1700001900 {
		t.Fatalf("GetKlinesForSource: len=%d kl=%+v err=%v", len(kl), kl, err)
	}
	klBefore, err := store.GetKlinesForSource(ctx, "BTC/USDT:USDT", "5m", "binance", 10, 1700001600)
	if err != nil || len(klBefore) != 2 {
		t.Fatalf("GetKlinesForSource before: len=%d err=%v", len(klBefore), err)
	}
	klUpTo, err := store.GetKlinesUpToForSource(ctx, "BTC/USDT:USDT", "5m", "binance", 1700001600, 10)
	if err != nil || len(klUpTo) != 3 {
		t.Fatalf("GetKlinesUpToForSource: len=%d err=%v", len(klUpTo), err)
	}
	klRange, err := store.GetKlinesRangeForSource(ctx, "BTC/USDT:USDT", "5m", "binance", 1700001300, 1700001600)
	if err != nil || len(klRange) != 2 {
		t.Fatalf("GetKlinesRangeForSource: len=%d err=%v", len(klRange), err)
	}
	latestTS, err := store.LatestKlineTime(ctx, "BTC/USDT:USDT", "5m")
	if err != nil || latestTS != 1700001900 {
		t.Fatalf("LatestKlineTime = %d err=%v", latestTS, err)
	}
	if missingTS, err := store.LatestKlineTime(ctx, "NONE/USDT:USDT", "5m"); err != nil || missingTS != 0 {
		t.Fatalf("missing LatestKlineTime = %d err=%v", missingTS, err)
	}
	syms, err := store.ListCachedSymbols(ctx)
	if err != nil || len(syms) != 1 || syms[0] != "BTC/USDT:USDT" {
		t.Fatalf("ListCachedSymbols = %v err=%v", syms, err)
	}

	// Fills, Income, SyncedTrades, OpenPositions.
	fills := []cache.TradeFill{
		{FillID: "f1", OrderID: "o1", Symbol: "BTC/USDT:USDT", Side: "BUY", PositionSide: "BOTH", Price: 100, Qty: 1, QuoteQty: 100, Commission: 0.1, CommissionAsset: "USDT", TimeMs: 1000_000, TradeID: "tr1"},
		{FillID: "f2", OrderID: "o2", Symbol: "BTC/USDT:USDT", Side: "SELL", PositionSide: "BOTH", Price: 110, Qty: 1, QuoteQty: 110, Commission: 0.1, CommissionAsset: "USDT", RealizedPnL: 10, TimeMs: 2000_000, TradeID: "tr1"},
	}
	if err := store.UpsertTradeFillsForExchange(ctx, "binance", fills); err != nil {
		t.Fatal(err)
	}
	if got, err := store.ListTradeFillsForExchange(ctx, "binance", "BTC/USDT:USDT", 1500_000); err != nil || len(got) != 1 {
		t.Fatalf("ListTradeFillsForExchange filtered: %d %v", len(got), err)
	}
	if ms, err := store.LatestFillTimeMsForExchange(ctx, "binance", "BTC/USDT:USDT"); err != nil || ms != 2000_000 {
		t.Fatalf("LatestFillTimeMsForExchange: %d %v", ms, err)
	}
	if ms, err := store.LatestFillTimeMsForExchange(ctx, "binance", ""); err != nil || ms != 2000_000 {
		t.Fatalf("LatestFillTimeMsForExchange overall: %d %v", ms, err)
	}

	if err := store.UpsertIncomeRecordsForExchange(ctx, "binance", []cache.IncomeRecord{
		{TranID: "inc1", Symbol: "BTC/USDT:USDT", IncomeType: "FUNDING_FEE", Income: -0.25, Asset: "USDT", TimeMs: 1500_000},
	}); err != nil {
		t.Fatal(err)
	}
	if inc, err := store.ListIncomeRecordsForExchange(ctx, "binance", "BTC/USDT:USDT"); err != nil || len(inc) != 1 {
		t.Fatalf("ListIncomeRecordsForExchange: %d %v", len(inc), err)
	}
	if incAll, err := store.ListIncomeRecordsForExchange(ctx, "binance", ""); err != nil || len(incAll) != 1 {
		t.Fatalf("ListIncomeRecordsForExchange all: %d %v", len(incAll), err)
	}
	if ms, err := store.LatestIncomeTimeMsForExchange(ctx, "binance"); err != nil || ms != 1500_000 {
		t.Fatalf("LatestIncomeTimeMsForExchange: %d %v", ms, err)
	}

	trades := []cache.SyncedTrade{
		{ID: "tr1", Symbol: "BTC/USDT:USDT", Direction: "long", PositionSide: "BOTH", MarginMode: "isolated", Leverage: 10, EntryPrice: 100, ExitPrice: 110, Qty: 1, EntryTimeMs: 1000_000, ExitTimeMs: 2000_000, RealizedPnL: 10, FeeUSD: 0.2, FundingUSD: -0.25, NetPnL: 9.55, Margin: 10, Status: "closed"},
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "binance", trades); err != nil {
		t.Fatal(err)
	}
	if st, err := store.ListSyncedTrades(ctx, "BTC/USDT:USDT"); err != nil || len(st) != 1 || st[0].NetPnL != 9.55 {
		t.Fatalf("ListSyncedTrades: %+v err=%v", st, err)
	}

	if err := store.ReplaceOpenPositionsForExchange(ctx, "binance", []cache.OpenPosition{
		{Symbol: "ETH/USDT:USDT", PositionSide: "BOTH", MarginMode: "cross", Leverage: 5, Qty: 1, EntryPrice: 3000, MarkPrice: 3050, UnrealizedPnL: 50, UpdatedAt: 2000},
	}); err != nil {
		t.Fatal(err)
	}
	if op, err := store.ListOpenPositions(ctx); err != nil || len(op) != 1 {
		t.Fatalf("ListOpenPositions: %+v err=%v", op, err)
	}

	// Drawings CRUD + zero-lookahead filter.
	d1, err := store.CreateDrawing(ctx, cache.ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "hline",
		Points: []cache.ChartDrawingPoint{{Time: 1000, Price: 64000}},
		Label:  "support",
	})
	if err != nil || d1.ID <= 0 {
		t.Fatalf("CreateDrawing d1: %+v err=%v", d1, err)
	}
	d2, err := store.CreateDrawing(ctx, cache.ChartDrawing{
		Symbol: "BTC/USDT:USDT",
		Kind:   "ruler",
		Points: []cache.ChartDrawingPoint{{Time: 1500, Price: 64000}, {Time: 2500, Price: 66000}},
	})
	if err != nil || d2.ID <= 0 {
		t.Fatalf("CreateDrawing d2: %+v err=%v", d2, err)
	}
	newLbl := "key-level"
	upd, err := store.UpdateDrawing(ctx, d1.ID, []cache.ChartDrawingPoint{{Time: 1000, Price: 64100}}, &newLbl)
	if err != nil || upd.Label != "key-level" {
		t.Fatalf("UpdateDrawing with label: %+v err=%v", upd, err)
	}
	updNoLbl, err := store.UpdateDrawing(ctx, d1.ID, []cache.ChartDrawingPoint{{Time: 1000, Price: 64200}}, nil)
	if err != nil || updNoLbl.Label != "key-level" {
		t.Fatalf("UpdateDrawing without label: %+v err=%v", updNoLbl, err)
	}
	if _, err := store.UpdateDrawing(ctx, 99999, nil, nil); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected sql.ErrNoRows, got %v", err)
	}
	dlFiltered, err := store.ListDrawings(ctx, "BTC/USDT:USDT", 2000)
	if err != nil || len(dlFiltered) != 1 || dlFiltered[0].ID != d1.ID {
		t.Fatalf("ListDrawings zero-lookahead failed: %+v err=%v", dlFiltered, err)
	}
	if err := store.DeleteDrawing(ctx, d1.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteDrawingsForSymbol(ctx, "BTC/USDT:USDT"); err != nil {
		t.Fatal(err)
	}
	if remaining, err := store.ListDrawings(ctx, "", 0); err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 drawings remaining, got %d err=%v", len(remaining), err)
	}

	// Account meta CRUD.
	if err := store.SetAccountMeta(ctx, "wallet_balance_usd", "123.45"); err != nil {
		t.Fatal(err)
	}
	if all, err := store.GetAllAccountMeta(ctx); err != nil || all["wallet_balance_usd"] != "123.45" || all["nonexistent"] != "" {
		t.Fatalf("GetAllAccountMeta = %+v err=%v", all, err)
	}
}
