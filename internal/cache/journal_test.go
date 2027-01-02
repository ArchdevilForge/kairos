package cache_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func TestTradeJournalPersistenceAcrossReopen(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "desktop-cache.db")

	store, err := cache.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}

	entry := cache.TradeJournalEntry{
		SubjectKind: "trade",
		SubjectID:   "trd-1",
		Symbol:      "BTC/USDT:USDT",
		Notes:       "## Post-trade\nClean breakout retest.",
		Checklist: map[string]bool{
			"followed_plan":  true,
			"stop_respected": true,
			"sized_ok":       false,
		},
		SetupTags:   []string{"Breakout", "Retest", "breakout"},
		MistakeTags: []string{"Late Entry"},
	}
	saved, err := store.UpsertTradeJournalEntry(ctx, entry)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if len(saved.SetupTags) != 2 {
		t.Fatalf("expected deduplicated setup tags, got %+v", saved.SetupTags)
	}
	origCreated := saved.CreatedAt

	// Update notes & verify created_at is preserved.
	saved.Notes = "Updated note"
	updated, err := store.UpsertTradeJournalEntry(ctx, saved)
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.CreatedAt != origCreated {
		t.Fatalf("expected created_at=%d preserved, got %d", origCreated, updated.CreatedAt)
	}

	// Close and reopen SQLite DB to verify durability.
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	reopened, err := cache.Open(dbPath)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = reopened.Close() }()

	got, ok, err := reopened.GetTradeJournalEntry(ctx, "trade", "trd-1")
	if err != nil || !ok || got == nil {
		t.Fatalf("expected entry after reopen, ok=%v err=%v", ok, err)
	}
	if got.Notes != "Updated note" || !got.Checklist["followed_plan"] || got.Checklist["sized_ok"] {
		t.Fatalf("unexpected entry after reopen: %+v", got)
	}

	// Delete entry.
	deleted, err := reopened.DeleteTradeJournalEntry(ctx, "trade", "trd-1")
	if err != nil || !deleted {
		t.Fatalf("expected deleted=true, got deleted=%v err=%v", deleted, err)
	}
	_, ok, err = reopened.GetTradeJournalEntry(ctx, "trade", "trd-1")
	if err != nil || ok {
		t.Fatalf("expected entry deleted, ok=%v err=%v", ok, err)
	}
}

func TestUpsertImportedSyncedTradesDeduplicatesAndProtectsLiveExchangeRows(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "desktop-cache.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Seed a live exchange trade.
	liveTrade := cache.SyncedTrade{
		Exchange:    "binance",
		ID:          "live-1",
		Symbol:      "ETH/USDT:USDT",
		Direction:   "long",
		EntryPrice:  3000,
		ExitPrice:   3100,
		Qty:         1,
		EntryTimeMs: 1700000000000,
		ExitTimeMs:  1700003600000,
		RealizedPnL: 100,
		NetPnL:      99,
		Status:      "closed",
	}
	if err := store.ReplaceSyncedTradesForExchange(ctx, "binance", []cache.SyncedTrade{liveTrade}); err != nil {
		t.Fatalf("seed live: %v", err)
	}

	imported := []cache.SyncedTrade{
		{
			ID:          "csvimp-aaa111",
			Symbol:      "BTC/USDT:USDT",
			Direction:   "long",
			EntryPrice:  50000,
			ExitPrice:   51000,
			Qty:         0.1,
			EntryTimeMs: 1700010000000,
			ExitTimeMs:  1700013600000,
			RealizedPnL: 100,
			NetPnL:      100,
			Status:      "closed",
		},
		// Attempt collision with existing live ID must be ignored (never overwrite live fill).
		{
			ID:          "live-1",
			Symbol:      "ETH/USDT:USDT",
			Direction:   "short",
			EntryPrice:  1,
			ExitPrice:   1,
			Qty:         1,
			EntryTimeMs: 1,
			ExitTimeMs:  2,
			RealizedPnL: -999,
			NetPnL:      -999,
			Status:      "closed",
		},
	}

	ins, dups, err := store.UpsertImportedSyncedTrades(ctx, imported)
	if err != nil {
		t.Fatalf("upsert imported: %v", err)
	}
	if ins != 1 || dups != 1 {
		t.Fatalf("expected inserted=1 duplicates=1, got ins=%d dups=%d", ins, dups)
	}

	// Re-uploading the same CSV should deduplicate completely.
	ins2, dups2, err := store.UpsertImportedSyncedTrades(ctx, imported[:1])
	if err != nil {
		t.Fatalf("re-upsert imported: %v", err)
	}
	if ins2 != 0 || dups2 != 1 {
		t.Fatalf("expected inserted=0 duplicates=1 on re-import, got ins=%d dups=%d", ins2, dups2)
	}

	// Live exchange trade remains intact.
	combined, err := store.ListSyncedTradesForExchanges(ctx, []string{"binance", cache.ImportedExchangeSource}, "")
	if err != nil {
		t.Fatalf("list combined: %v", err)
	}
	if len(combined) != 2 {
		t.Fatalf("expected 2 trades combined, got %d", len(combined))
	}
	for _, tr := range combined {
		if tr.ID == "live-1" && (tr.Exchange != "binance" || tr.NetPnL != 99) {
			t.Fatalf("live trade was corrupted: %+v", tr)
		}
		if tr.ID == "csvimp-aaa111" && tr.Exchange != cache.ImportedExchangeSource {
			t.Fatalf("imported trade missing exchange marker: %+v", tr)
		}
	}
}
