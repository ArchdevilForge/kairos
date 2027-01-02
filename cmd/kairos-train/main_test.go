package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/trainer"
)

func TestDefaultCacheDBPath_WithXDG(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_DATA_HOME", xdg)
	t.Setenv("HOME", t.TempDir())

	got := defaultCacheDBPath()
	want := filepath.Join(xdg, "kairos", "desktop-cache.db")
	if got != want {
		t.Fatalf("defaultCacheDBPath() = %q, want %q", got, want)
	}

	// Create the XDG DB file so statErr == nil branch is exercised.
	if err := os.MkdirAll(filepath.Dir(want), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(want, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if got2 := defaultCacheDBPath(); got2 != want {
		t.Fatalf("defaultCacheDBPath() with existing file = %q, want %q", got2, want)
	}
}

func TestDefaultCacheDBPath_WithoutXDG(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("HOME", home)

	got := defaultCacheDBPath()
	want := filepath.Join(home, ".local", "share", "kairos", "desktop-cache.db")
	if got != want {
		t.Fatalf("defaultCacheDBPath() = %q, want %q", got, want)
	}
}

func TestRunListAndInspect(t *testing.T) {
	t.Parallel()
	packsDir := t.TempDir()

	// Empty packs dir.
	if err := runList([]string{"--packs-dir", packsDir}); err != nil {
		t.Fatalf("runList empty: %v", err)
	}

	// Inspect requires --pack.
	if err := runInspect([]string{"--packs-dir", packsDir}); err == nil || !strings.Contains(err.Error(), "--pack is required") {
		t.Fatalf("expected --pack required error, got %v", err)
	}

	// Inspect missing pack returns error.
	if err := runInspect([]string{"--packs-dir", packsDir, "--pack", "missing-pack"}); err == nil {
		t.Fatal("expected error for missing pack")
	}

	// Save a synthetic pack and verify list + inspect succeed.
	ps := trainer.NewPackStore(packsDir)
	_, err := ps.SavePack(trainer.PackManifest{
		PackID:    "unit-pack-1",
		Source:    "unit-test",
		Symbols:   []string{"BTC/USDT:USDT"},
		CreatedAt: time.Now().Unix(),
	}, []trainer.Scenario{
		{
			ID:     "scen-1",
			Symbol: "BTC/USDT:USDT",
			Bucket: trainer.BucketOwnTradeProbe,
		},
	})
	if err != nil {
		t.Fatalf("SavePack: %v", err)
	}

	if err := runList([]string{"--packs-dir", packsDir}); err != nil {
		t.Fatalf("runList populated: %v", err)
	}
	if err := runInspect([]string{"--packs-dir", packsDir, "--pack", "unit-pack-1"}); err != nil {
		t.Fatalf("runInspect populated: %v", err)
	}
}

func TestRunSeed_ValidationErrors(t *testing.T) {
	t.Parallel()
	packsDir := t.TempDir()

	// --from-cache with nonexistent cache DB.
	err := runSeed([]string{
		"--from-cache",
		"--packs-dir", packsDir,
		"--cache-db", filepath.Join(t.TempDir(), "does-not-exist.db"),
	})
	if err == nil || !strings.Contains(err.Error(), "cache DB not found") {
		t.Fatalf("expected cache DB not found error, got %v", err)
	}

	// --from-cache with empty cache DB fails gracefully.
	dbPath := filepath.Join(t.TempDir(), "empty.db")
	st, err := cache.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_ = st.Close()
	if err := runSeed([]string{
		"--from-cache",
		"--packs-dir", packsDir,
		"--cache-db", dbPath,
	}); err == nil {
		t.Fatal("expected error seeding from empty cache DB")
	}

	// Invalid month format for Binance Vision mode.
	if err := runSeed([]string{
		"--packs-dir", packsDir,
		"--cache-db", filepath.Join(t.TempDir(), "none.db"),
		"--from", "bad-month",
		"--to", "2024-03",
	}); err == nil {
		t.Fatal("expected invalid month error")
	}

	// Bad flag returns error.
	if err := runSeed([]string{"--unknown-flag"}); err == nil {
		t.Fatal("expected flag parse error")
	}
	if err := runList([]string{"--unknown-flag"}); err == nil {
		t.Fatal("expected list flag parse error")
	}
	if err := runInspect([]string{"--unknown-flag"}); err == nil {
		t.Fatal("expected inspect flag parse error")
	}
	printUsage()
}
