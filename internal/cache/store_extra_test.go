package cache_test

import (
	"context"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func openTempStore(t *testing.T) *cache.Store {
	t.Helper()
	store, err := cache.Open(t.TempDir() + "/cache.db")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestStore_TradersStoreCRUD(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := openTempStore(t)

	// Nil receiver safety.
	var nilStore *cache.Store
	if _, ok, err := nilStore.GetTraderListCache(ctx, "k"); err != nil || ok {
		t.Fatalf("nil GetTraderListCache: ok=%v err=%v", ok, err)
	}
	if err := nilStore.UpsertTraderListCache(ctx, cache.TraderListCacheRow{}); err != nil {
		t.Fatalf("nil UpsertTraderListCache: %v", err)
	}
	if _, ok, err := nilStore.GetTraderRecordsCache(ctx, "id"); err != nil || ok {
		t.Fatalf("nil GetTraderRecordsCache: ok=%v err=%v", ok, err)
	}
	if err := nilStore.UpsertTraderRecordsCache(ctx, cache.TraderRecordsCacheRow{}); err != nil {
		t.Fatalf("nil UpsertTraderRecordsCache: %v", err)
	}
	if list, err := nilStore.ListImportedTraders(ctx); err != nil || len(list) != 0 {
		t.Fatalf("nil ListImportedTraders: len=%d err=%v", len(list), err)
	}
	if _, ok, err := nilStore.GetImportedTrader(ctx, "id"); err != nil || ok {
		t.Fatalf("nil GetImportedTrader: ok=%v err=%v", ok, err)
	}
	if err := nilStore.UpsertImportedTrader(ctx, cache.ImportedTraderRow{}); err != nil {
		t.Fatalf("nil UpsertImportedTrader: %v", err)
	}
	if deleted, err := nilStore.DeleteImportedTrader(ctx, "id"); err != nil || deleted {
		t.Fatalf("nil DeleteImportedTrader: deleted=%v err=%v", deleted, err)
	}

	// Trader list cache miss -> upsert -> hit -> update.
	if _, ok, err := store.GetTraderListCache(ctx, "all:roi"); err != nil || ok {
		t.Fatalf("expected miss, got ok=%v err=%v", ok, err)
	}
	row := cache.TraderListCacheRow{
		CacheKey:    "all:roi",
		Source:      "all",
		PayloadJSON: `{"traders":[]}`,
		FetchedAt:   1700000000,
	}
	if err := store.UpsertTraderListCache(ctx, row); err != nil {
		t.Fatalf("UpsertTraderListCache: %v", err)
	}
	got, ok, err := store.GetTraderListCache(ctx, "all:roi")
	if err != nil || !ok || got.PayloadJSON != row.PayloadJSON || got.FetchedAt != row.FetchedAt {
		t.Fatalf("GetTraderListCache = %+v ok=%v err=%v", got, ok, err)
	}
	row.PayloadJSON = `{"traders":[{"id":"okx:1"}]}`
	row.FetchedAt = 1700000100
	if err := store.UpsertTraderListCache(ctx, row); err != nil {
		t.Fatalf("UpsertTraderListCache update: %v", err)
	}
	got, ok, err = store.GetTraderListCache(ctx, "all:roi")
	if err != nil || !ok || got.FetchedAt != 1700000100 {
		t.Fatalf("GetTraderListCache after update = %+v ok=%v err=%v", got, ok, err)
	}

	// Trader records cache miss -> upsert -> hit.
	if _, ok, err := store.GetTraderRecordsCache(ctx, "okx:1"); err != nil || ok {
		t.Fatalf("expected records miss, got ok=%v err=%v", ok, err)
	}
	recRow := cache.TraderRecordsCacheRow{
		TraderID:    "okx:1",
		Source:      "okx",
		ExternalID:  "ext-1",
		PayloadJSON: `{"deliveries":[]}`,
		FetchedAt:   1700000200,
	}
	if err := store.UpsertTraderRecordsCache(ctx, recRow); err != nil {
		t.Fatalf("UpsertTraderRecordsCache: %v", err)
	}
	gotRec, ok, err := store.GetTraderRecordsCache(ctx, "okx:1")
	if err != nil || !ok || gotRec.ExternalID != "ext-1" {
		t.Fatalf("GetTraderRecordsCache = %+v ok=%v err=%v", gotRec, ok, err)
	}

	// Imported traders CRUD.
	if _, ok, err := store.GetImportedTrader(ctx, "imp:1"); err != nil || ok {
		t.Fatalf("expected imported miss, got ok=%v err=%v", ok, err)
	}
	imp := cache.ImportedTraderRow{
		ID:             "imp:1",
		Nickname:       "Alpha",
		ProfileJSON:    `{"id":"imp:1"}`,
		DeliveriesJSON: `[{"symbol":"BTC/USDT:USDT"}]`,
		CreatedAt:      1700000000,
		UpdatedAt:      1700000000,
	}
	if err := store.UpsertImportedTrader(ctx, imp); err != nil {
		t.Fatalf("UpsertImportedTrader: %v", err)
	}
	list, err := store.ListImportedTraders(ctx)
	if err != nil || len(list) != 1 || list[0].Nickname != "Alpha" {
		t.Fatalf("ListImportedTraders = %+v err=%v", list, err)
	}
	gotImp, ok, err := store.GetImportedTrader(ctx, "imp:1")
	if err != nil || !ok || gotImp.DeliveriesJSON != imp.DeliveriesJSON {
		t.Fatalf("GetImportedTrader = %+v ok=%v err=%v", gotImp, ok, err)
	}
	deleted, err := store.DeleteImportedTrader(ctx, "imp:1")
	if err != nil || !deleted {
		t.Fatalf("DeleteImportedTrader: deleted=%v err=%v", deleted, err)
	}
	deleted, err = store.DeleteImportedTrader(ctx, "imp:1")
	if err != nil || deleted {
		t.Fatalf("DeleteImportedTrader second time: deleted=%v err=%v", deleted, err)
	}
}

func TestStore_TrainerStoreCRUD(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := openTempStore(t)

	// Nil receiver safety.
	var nilStore *cache.Store
	if err := nilStore.UpsertTrainerSession(ctx, cache.TrainerSessionRow{}); err != nil {
		t.Fatalf("nil UpsertTrainerSession: %v", err)
	}
	if _, ok, err := nilStore.GetTrainerSession(ctx, "s1"); err != nil || ok {
		t.Fatalf("nil GetTrainerSession: ok=%v err=%v", ok, err)
	}
	if err := nilStore.UpsertTrainerAttempt(ctx, cache.TrainerAttemptRow{}); err != nil {
		t.Fatalf("nil UpsertTrainerAttempt: %v", err)
	}
	if err := nilStore.UpdateTrainerAttemptContaminated(ctx, "a1", true); err != nil {
		t.Fatalf("nil UpdateTrainerAttemptContaminated: %v", err)
	}
	if _, ok, err := nilStore.GetTrainerAttempt(ctx, "a1"); err != nil || ok {
		t.Fatalf("nil GetTrainerAttempt: ok=%v err=%v", ok, err)
	}
	if list, err := nilStore.ListTrainerAttempts(ctx, "s1"); err != nil || len(list) != 0 {
		t.Fatalf("nil ListTrainerAttempts: len=%d err=%v", len(list), err)
	}
	if recent, err := nilStore.RecentTrainerScenarioIDs(ctx, 14); err != nil || len(recent) != 0 {
		t.Fatalf("nil RecentTrainerScenarioIDs: len=%d err=%v", len(recent), err)
	}

	// Session miss -> upsert -> get -> update.
	if _, ok, err := store.GetTrainerSession(ctx, "sess-1"); err != nil || ok {
		t.Fatalf("expected session miss, got ok=%v err=%v", ok, err)
	}
	sess := cache.TrainerSessionRow{
		ID:               "sess-1",
		PackID:           "pack-1",
		Mode:             "standard",
		FocusBucket:      "breakout",
		BatchSize:        10,
		BankrollUSD:      10000,
		DefaultRiskUSD:   100,
		ConsecutiveAMiss: 0,
		CreatedAt:        1700000000,
		UpdatedAt:        1700000000,
	}
	if err := store.UpsertTrainerSession(ctx, sess); err != nil {
		t.Fatalf("UpsertTrainerSession: %v", err)
	}
	gotSess, ok, err := store.GetTrainerSession(ctx, "sess-1")
	if err != nil || !ok || gotSess.PackID != "pack-1" || gotSess.BatchSize != 10 {
		t.Fatalf("GetTrainerSession = %+v ok=%v err=%v", gotSess, ok, err)
	}

	// Attempts CRUD + contaminated toggle + recent scenarios.
	if _, ok, err := store.GetTrainerAttempt(ctx, "att-1"); err != nil || ok {
		t.Fatalf("expected attempt miss, got ok=%v err=%v", ok, err)
	}
	if err := store.UpdateTrainerAttemptContaminated(ctx, "att-missing", true); err == nil {
		t.Fatal("expected error updating missing attempt")
	}
	nowMs := time.Now().UnixMilli()
	att := cache.TrainerAttemptRow{
		ID:               "att-1",
		SessionID:        "sess-1",
		SeqNo:            1,
		ScenarioID:       "scen-btc-1",
		Bucket:           "breakout",
		Stage:            "stage1",
		BlindProfileJSON: `{}`,
		Stage1JSON:       `{}`,
		Stage2JSON:       `{}`,
		CommitJSON:       `{}`,
		ProcessJSON:      `{}`,
		RevealJSON:       `{}`,
		Contaminated:     false,
		StartedAtMs:      nowMs,
	}
	if err := store.UpsertTrainerAttempt(ctx, att); err != nil {
		t.Fatalf("UpsertTrainerAttempt: %v", err)
	}
	if err := store.UpdateTrainerAttemptContaminated(ctx, "att-1", true); err != nil {
		t.Fatalf("UpdateTrainerAttemptContaminated: %v", err)
	}
	gotAtt, ok, err := store.GetTrainerAttempt(ctx, "att-1")
	if err != nil || !ok || !gotAtt.Contaminated {
		t.Fatalf("GetTrainerAttempt = %+v ok=%v err=%v", gotAtt, ok, err)
	}
	attempts, err := store.ListTrainerAttempts(ctx, "sess-1")
	if err != nil || len(attempts) != 1 || attempts[0].ID != "att-1" {
		t.Fatalf("ListTrainerAttempts = %+v err=%v", attempts, err)
	}
	recent, err := store.RecentTrainerScenarioIDs(ctx, 14)
	if err != nil || !recent["scen-btc-1"] {
		t.Fatalf("RecentTrainerScenarioIDs = %+v err=%v", recent, err)
	}
	if recentZero, err := store.RecentTrainerScenarioIDs(ctx, 0); err != nil || len(recentZero) != 0 {
		t.Fatalf("RecentTrainerScenarioIDs(0) = %+v err=%v", recentZero, err)
	}
}

func TestStore_WatchlistAndExchangeMeta(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := openTempStore(t)

	// Nil receiver safety.
	var nilStore *cache.Store
	if items, err := nilStore.ListWatchlist(ctx); err != nil || len(items) != 0 {
		t.Fatalf("nil ListWatchlist: %+v err=%v", items, err)
	}
	if _, err := nilStore.UpsertWatchlistItem(ctx, cache.WatchlistItem{Symbol: "BTC/USDT:USDT"}); err == nil {
		t.Fatal("expected error on nil UpsertWatchlistItem")
	}
	if err := nilStore.DeleteWatchlistItem(ctx, "BTC/USDT:USDT"); err != nil {
		t.Fatalf("nil DeleteWatchlistItem: %v", err)
	}
	if set, err := nilStore.WatchlistSymbolSet(ctx); err != nil || len(set) != 0 {
		t.Fatalf("nil WatchlistSymbolSet: %+v err=%v", set, err)
	}

	// Validation errors.
	if _, err := store.UpsertWatchlistItem(ctx, cache.WatchlistItem{Symbol: "   "}); err == nil {
		t.Fatal("expected error for blank symbol")
	}
	if err := store.DeleteWatchlistItem(ctx, " "); err == nil {
		t.Fatal("expected error for blank delete symbol")
	}

	// Upsert, list, set, update, delete.
	item, err := store.UpsertWatchlistItem(ctx, cache.WatchlistItem{
		Symbol: " btc/usdt:usdt ",
		Tier:   0,
		Note:   " watch ",
	})
	if err != nil || item.Symbol != "BTC/USDT:USDT" || item.Tier != 1 || item.Note != "watch" {
		t.Fatalf("UpsertWatchlistItem = %+v err=%v", item, err)
	}
	items, err := store.ListWatchlist(ctx)
	if err != nil || len(items) != 1 {
		t.Fatalf("ListWatchlist = %+v err=%v", items, err)
	}
	set, err := store.WatchlistSymbolSet(ctx)
	if err != nil || !set["BTC/USDT:USDT"] {
		t.Fatalf("WatchlistSymbolSet = %+v err=%v", set, err)
	}
	if err := store.DeleteWatchlistItem(ctx, "btc/usdt:usdt"); err != nil {
		t.Fatalf("DeleteWatchlistItem: %v", err)
	}
	items, err = store.ListWatchlist(ctx)
	if err != nil || len(items) != 0 {
		t.Fatalf("ListWatchlist after delete = %+v err=%v", items, err)
	}

	// Exchange-scoped meta, synced trades, open positions, and flip fills deletion.
	if err := store.SetExchangeMeta(ctx, "bybit", "wallet_balance_usd", "999.50"); err != nil {
		t.Fatalf("SetExchangeMeta: %v", err)
	}
	meta, err := store.GetAllExchangeMeta(ctx, "bybit")
	if err != nil || meta["wallet_balance_usd"] != "999.50" {
		t.Fatalf("GetAllExchangeMeta = %+v err=%v", meta, err)
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "bybit", []cache.SyncedTrade{
		{ID: "tr-1", Symbol: "ETH/USDT:USDT", Direction: "long", EntryPrice: 3000, Qty: 1, EntryTimeMs: 1000, Status: "closed"},
	}); err != nil {
		t.Fatalf("ReplaceSyncedTradesForExchange: %v", err)
	}
	trades, err := store.ListSyncedTradesForExchange(ctx, "bybit", "ETH/USDT:USDT")
	if err != nil || len(trades) != 1 || trades[0].ID != "tr-1" {
		t.Fatalf("ListSyncedTradesForExchange = %+v err=%v", trades, err)
	}
	if err := store.ReplaceOpenPositionsForExchange(ctx, "bybit", []cache.OpenPosition{
		{Symbol: "ETH/USDT:USDT", PositionSide: "LONG", Qty: 1, EntryPrice: 3000},
	}); err != nil {
		t.Fatalf("ReplaceOpenPositionsForExchange: %v", err)
	}
	positions, err := store.ListOpenPositionsForExchange(ctx, "bybit")
	if err != nil || len(positions) != 1 || positions[0].Symbol != "ETH/USDT:USDT" {
		t.Fatalf("ListOpenPositionsForExchange = %+v err=%v", positions, err)
	}
	if err := store.UpsertTradeFillsForExchange(ctx, "bybit", []cache.TradeFill{
		{FillID: "f-1:flip", Symbol: "ETH/USDT:USDT", Side: "BUY", TimeMs: 1000},
		{FillID: "f-2", Symbol: "ETH/USDT:USDT", Side: "BUY", TimeMs: 2000},
	}); err != nil {
		t.Fatalf("UpsertTradeFillsForExchange: %v", err)
	}
	if err := store.DeleteFlipTradeFillsForExchange(ctx, "bybit"); err != nil {
		t.Fatalf("DeleteFlipTradeFillsForExchange: %v", err)
	}
	fills, err := store.ListTradeFillsForExchange(ctx, "bybit", "ETH/USDT:USDT", 0)
	if err != nil || len(fills) != 1 || fills[0].FillID != "f-2" {
		t.Fatalf("ListTradeFillsForExchange after delete flip = %+v err=%v", fills, err)
	}
}
