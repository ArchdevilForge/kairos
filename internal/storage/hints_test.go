package storage

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestHintStore_RecordAndBoost(t *testing.T) {
	dir := t.TempDir()
	cfg := types.StorageConfig{
		DatabasePath:            filepath.Join(dir, "kairos.db"),
		WatchHintRetentionHours: 24,
		WatchHintScoreBoost:     1.0,
	}
	store, err := NewHintStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Record("ETH/USDT:USDT", "volume_spike", "okx"); err != nil {
		t.Fatal(err)
	}
	boosts := store.ActiveBoosts()
	if boosts["ETH/USDT:USDT"] != 1.0 {
		t.Fatalf("boost: %v", boosts)
	}
}

func TestHintStore_ExpiredHintIgnored(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "watch-hints.jsonl")
	old := time.Now().UTC().Add(-48 * time.Hour).Format(time.RFC3339Nano)
	if err := os.WriteFile(path, []byte(`{"symbol":"BTC/USDT:USDT","event_type":"price_velocity","exchange":"okx","at":"`+old+`"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	store := &HintStore{path: path, retention: 24 * time.Hour, boost: 0.5}
	if len(store.ActiveBoosts()) != 0 {
		t.Fatal("expected expired hint ignored")
	}
}

func TestHintStore_IncrementalTailReadAndAtomicCompaction(t *testing.T) {
	dir := t.TempDir()
	cfg := types.StorageConfig{
		DatabasePath:            filepath.Join(dir, "kairos.db"),
		WatchHintRetentionHours: 24,
		WatchHintScoreBoost:     1.25,
	}
	store, err := NewHintStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := NewHintStore(cfg)
	if err != nil {
		t.Fatal(err)
	}

	// Write 300 expired hints + 2 active hints to the file.
	var sb strings.Builder
	expiredAt := time.Now().UTC().Add(-48 * time.Hour).Round(0)
	for i := 0; i < 300; i++ {
		raw, _ := json.Marshal(watchHint{
			Symbol: fmt.Sprintf("OLD%d/USDT:USDT", i), EventType: "price_velocity", Exchange: "okx", At: expiredAt,
		})
		sb.Write(raw)
		sb.WriteByte('\n')
	}
	activeAt := time.Now().UTC().Add(-10 * time.Minute).Round(0)
	for _, sym := range []string{"BTC/USDT:USDT", "SOL/USDT:USDT"} {
		raw, _ := json.Marshal(watchHint{Symbol: sym, EventType: "volume_spike", Exchange: "okx", At: activeAt})
		sb.Write(raw)
		sb.WriteByte('\n')
	}
	if err := os.WriteFile(store.path, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	// Reader loads initially before compaction.
	if b := reader.ActiveBoosts(); len(b) != 2 || b["BTC/USDT:USDT"] != 1.25 || b["SOL/USDT:USDT"] != 1.25 {
		t.Fatalf("reader pre-compact boosts=%v", b)
	}

	// Automatic compaction triggers on ActiveBoosts because totalLines=302 >= 256 and > 2*2.
	boosts := store.ActiveBoosts()
	if len(boosts) != 2 || boosts["BTC/USDT:USDT"] != 1.25 || boosts["SOL/USDT:USDT"] != 1.25 {
		t.Fatalf("store boosts=%v", boosts)
	}
	data, err := os.ReadFile(store.path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 compacted lines on disk, got %d", len(lines))
	}

	// In-process Record updates memory index without rebuild or tail read.
	rebuildsBefore := store.cursor.fullRebuilds
	tailsBefore := store.cursor.tailReads
	if err := store.Record("ETH/USDT:USDT", "volume_spike", "okx"); err != nil {
		t.Fatal(err)
	}
	boosts = store.ActiveBoosts()
	if len(boosts) != 3 || boosts["ETH/USDT:USDT"] != 1.25 {
		t.Fatalf("expected 3 boosts after Record, got %v", boosts)
	}
	if store.cursor.fullRebuilds != rebuildsBefore || store.cursor.tailReads != tailsBefore {
		t.Fatalf("Record should not trigger rebuild or tail read: rebuilds %d->%d tails %d->%d",
			rebuildsBefore, store.cursor.fullRebuilds, tailsBefore, store.cursor.tailReads)
	}

	// Second reader transparently detects atomic rename inode and observes active + new hint.
	readerBoosts := reader.ActiveBoosts()
	if len(readerBoosts) != 3 || readerBoosts["ETH/USDT:USDT"] != 1.25 ||
		readerBoosts["BTC/USDT:USDT"] != 1.25 || readerBoosts["SOL/USDT:USDT"] != 1.25 {
		t.Fatalf("reader post-compact boosts=%v", readerBoosts)
	}

	// External FD append triggers incremental tail read on store.
	tailsBefore = store.cursor.tailReads
	rebuildsBefore = store.cursor.fullRebuilds
	extRaw, _ := json.Marshal(watchHint{Symbol: "AVAX/USDT:USDT", EventType: "oi_spike", Exchange: "okx", At: time.Now().UTC().Round(0)})
	f, err := os.OpenFile(store.path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(append(extRaw, '\n')); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	boosts = store.ActiveBoosts()
	if len(boosts) != 4 || boosts["AVAX/USDT:USDT"] != 1.25 {
		t.Fatalf("expected AVAX boost after external append, got %v", boosts)
	}
	if store.cursor.tailReads != tailsBefore+1 || store.cursor.fullRebuilds != rebuildsBefore {
		t.Fatalf("expected 1 tailRead and no rebuild, tails %d->%d rebuilds %d->%d",
			tailsBefore, store.cursor.tailReads, rebuildsBefore, store.cursor.fullRebuilds)
	}

	// Explicit Compact succeeds cleanly.
	if err := store.Compact(); err != nil {
		t.Fatalf("Compact: %v", err)
	}
	if b := store.ActiveBoosts(); len(b) != 4 {
		t.Fatalf("expected 4 active boosts after explicit Compact, got %v", b)
	}
}
