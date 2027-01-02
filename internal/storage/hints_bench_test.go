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

func BenchmarkHintStore_ActiveBoosts_2000Lines(b *testing.B) {
	dir := b.TempDir()
	path := filepath.Join(dir, "watch-hints.jsonl")
	var sb strings.Builder
	expiredAt := time.Now().UTC().Add(-48 * time.Hour)
	activeAt := time.Now().UTC().Add(-10 * time.Minute)
	for i := 0; i < 1950; i++ {
		raw, _ := json.Marshal(watchHint{
			Symbol:    fmt.Sprintf("OLD%d/USDT:USDT", i%50),
			EventType: "volume_spike",
			Exchange:  "okx",
			At:        expiredAt,
		})
		sb.Write(raw)
		sb.WriteByte('\n')
	}
	for i := 0; i < 50; i++ {
		raw, _ := json.Marshal(watchHint{
			Symbol:    fmt.Sprintf("ACT%d/USDT:USDT", i),
			EventType: "price_velocity",
			Exchange:  "bybit",
			At:        activeAt,
		})
		sb.Write(raw)
		sb.WriteByte('\n')
	}
	if err := os.WriteFile(path, []byte(sb.String()), 0o644); err != nil {
		b.Fatal(err)
	}

	store, err := NewHintStore(types.StorageConfig{
		WatchHintsPath:          path,
		WatchHintRetentionHours: 24,
		WatchHintScoreBoost:     0.5,
	})
	if err != nil {
		b.Fatal(err)
	}
	// Warm up initial load + compaction.
	if got := store.ActiveBoosts(); len(got) != 50 {
		b.Fatalf("expected 50 active boosts, got %d", len(got))
	}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		got := store.ActiveBoosts()
		if len(got) != 50 {
			b.Fatalf("expected 50 active boosts, got %d", len(got))
		}
	}
}
