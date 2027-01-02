package exchange

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func TestPersistAccountSyncAtomicAndRollback(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "exchange-sync.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Initial commit for binance (verifies both prefixed and legacy meta keys).
	trades1 := []cache.SyncedTrade{
		{ID: "b-1", Symbol: "BTC/USDT:USDT", Direction: "long", PositionSide: "LONG", MarginMode: "isolated", EntryTimeMs: 1000, Status: "closed"},
	}
	fills1 := []cache.TradeFill{
		{FillID: "bf-1", OrderID: "o1", Symbol: "BTC/USDT:USDT", Side: "BUY", PositionSide: "LONG", TimeMs: 1000, TradeID: "b-1"},
	}
	pos1 := []cache.OpenPosition{
		{Symbol: "BTC/USDT:USDT", PositionSide: "LONG", MarginMode: "isolated", Qty: 0.5, UpdatedAt: 100},
	}
	if err := persistAccountSync(ctx, store, "binance", trades1, fills1, pos1, 123.45, 6.78, 1700000100); err != nil {
		t.Fatalf("persistAccountSync commit: %v", err)
	}

	allMeta, err := store.GetAllAccountMeta(ctx)
	if err != nil {
		t.Fatalf("GetAllAccountMeta: %v", err)
	}
	if allMeta["binance:wallet_balance_usd"] != "123.450000" || allMeta["wallet_balance_usd"] != "123.450000" {
		t.Fatalf("unexpected binance meta: %+v", allMeta)
	}

	// Failing sync with duplicate open position primary key must roll back all tables.
	trades2 := []cache.SyncedTrade{
		{ID: "b-2-rollback", Symbol: "ETH/USDT:USDT", Direction: "short", PositionSide: "SHORT", MarginMode: "isolated", EntryTimeMs: 2000, Status: "closed"},
	}
	fills2 := []cache.TradeFill{
		{FillID: "bf-2-rollback", OrderID: "o2", Symbol: "ETH/USDT:USDT", Side: "SELL", PositionSide: "SHORT", TimeMs: 2000, TradeID: "b-2-rollback"},
	}
	dupPos := []cache.OpenPosition{
		{Symbol: "ETH/USDT:USDT", PositionSide: "SHORT", MarginMode: "isolated", Qty: 1, UpdatedAt: 200},
		{Symbol: "ETH/USDT:USDT", PositionSide: "SHORT", MarginMode: "isolated", Qty: 2, UpdatedAt: 200},
	}
	if err := persistAccountSync(ctx, store, "binance", trades2, fills2, dupPos, 999.0, 1.0, 1700000200); err == nil {
		t.Fatal("expected persistAccountSync to fail on duplicate open position PK")
	}

	gotTrades, _ := store.ListSyncedTradesForExchange(ctx, "binance", "")
	if len(gotTrades) != 1 || gotTrades[0].ID != "b-1" {
		t.Fatalf("trades not rolled back: %+v", gotTrades)
	}
	gotFills, _ := store.ListTradeFillsForExchange(ctx, "binance", "", 0)
	if len(gotFills) != 1 || gotFills[0].FillID != "bf-1" {
		t.Fatalf("fills not rolled back: %+v", gotFills)
	}
	gotPos, _ := store.ListOpenPositionsForExchange(ctx, "binance")
	if len(gotPos) != 1 || gotPos[0].Symbol != "BTC/USDT:USDT" {
		t.Fatalf("positions not rolled back: %+v", gotPos)
	}
	metaAfter, _ := store.GetAllAccountMeta(ctx)
	if metaAfter["binance:wallet_balance_usd"] != "123.450000" || metaAfter["wallet_balance_usd"] != "123.450000" {
		t.Fatalf("meta not rolled back: %+v", metaAfter)
	}
}
