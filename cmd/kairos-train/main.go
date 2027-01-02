package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/trainer"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(1)
	}
	cmd := os.Args[1]
	switch cmd {
	case "help", "-h", "--help":
		printUsage()
		return
	case "seed":
		if err := runSeed(os.Args[2:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintf(os.Stderr, "kairos-train seed error: %v\n", err)
			os.Exit(1)
		}
	case "list":
		if err := runList(os.Args[2:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintf(os.Stderr, "kairos-train list error: %v\n", err)
			os.Exit(1)
		}
	case "inspect":
		if err := runInspect(os.Args[2:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintf(os.Stderr, "kairos-train inspect error: %v\n", err)
			os.Exit(1)
		}
	default:
		printUsage()
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`kairos-train — Double-Blind K-Line Training Pack Tool

Usage:
  kairos-train seed [--from-cache] [--pack ID] [--symbols BTCUSDT,ETHUSDT,...] [--from 2024-01] [--to 2024-06] [--packs-dir DIR] [--cache-db PATH]
  kairos-train list [--packs-dir DIR]
  kairos-train inspect --pack ID [--packs-dir DIR]`)
}

func defaultCacheDBPath() string {
	home, err := os.UserHomeDir()
	homeDB := ""
	if err == nil && home != "" {
		homeDB = filepath.Join(home, ".local", "share", "kairos", "desktop-cache.db")
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		xdgDB := filepath.Join(filepath.Clean(xdg), "kairos", "desktop-cache.db")
		//nolint:gosec // G703: XDG_DATA_HOME is an operator-configured local data directory for CLI cache lookup
		if _, statErr := os.Stat(xdgDB); statErr == nil || homeDB == "" {
			return xdgDB
		}
		if _, statErr := os.Stat(homeDB); statErr != nil {
			return xdgDB
		}
	}
	if homeDB != "" {
		return homeDB
	}
	return filepath.Join(".", "data", "desktop-cache.db")
}

func runSeed(args []string) error {
	fs := flag.NewFlagSet("seed", flag.ContinueOnError)
	packID := fs.String("pack", "", "Pack ID (auto-generated if empty)")
	fromCache := fs.Bool("from-cache", false, "Build pack from local Kairos SQLite cache instead of Binance Vision")
	symbolsRaw := fs.String("symbols", "", "Comma-separated Binance symbols (default: 32 curated coins incl. FTT/LUNA)")
	fromYM := fs.String("from", "2024-01", "Start month YYYY-MM for Binance Vision")
	toYM := fs.String("to", "2024-03", "End month YYYY-MM for Binance Vision")
	packsDir := fs.String("packs-dir", trainer.DefaultPacksDir(), "Directory to store offline training packs")
	cacheDBPath := fs.String("cache-db", defaultCacheDBPath(), "Path to local Kairos SQLite cache DB (for --from-cache or own-trade probes)")
	source := fs.String("source", "", "Optional exchange source filter for --from-cache (binance|bybit)")
	concurrency := fs.Int("concurrency", 4, "Concurrent Binance Vision archive downloads")
	maxPerBucket := fs.Int("max-per-bucket", 18, "Max mined scenarios per (symbol, bucket)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ps := trainer.NewPackStore(*packsDir)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()

	var cs *cache.Store
	if _, err := os.Stat(*cacheDBPath); err == nil {
		if opened, err := cache.Open(*cacheDBPath); err == nil {
			cs = opened
			defer func() { _ = cs.Close() }()
		}
	}

	var manifest trainer.PackManifest
	var err error
	if *fromCache {
		if cs == nil {
			return fmt.Errorf("cache DB not found at %s", *cacheDBPath)
		}
		manifest, err = trainer.SeedFromLocalCache(ctx, ps, cs, *packID, *source)
	} else {
		months, mErr := trainer.GenerateMonths(*fromYM, *toYM)
		if mErr != nil {
			return mErr
		}
		var syms []string
		if strings.TrimSpace(*symbolsRaw) != "" {
			for _, p := range strings.Split(*symbolsRaw, ",") {
				if s := strings.TrimSpace(p); s != "" {
					syms = append(syms, s)
				}
			}
		}
		manifest, err = trainer.SeedFromBinanceVision(ctx, ps, trainer.VisionSeedConfig{
			PackID:             *packID,
			Symbols:            syms,
			Months:             months,
			Concurrency:        *concurrency,
			CacheDB:            cs,
			MaxPerSymbolBucket: *maxPerBucket,
			OnProgress: func(msg string) {
				fmt.Printf("  [seed] %s\n", msg)
			},
		})
	}
	if err != nil {
		return err
	}

	fmt.Printf("Pack saved: %s (%d scenarios, sha256=%s...)\n", manifest.PackID, manifest.ScenarioCount, manifest.SHA256[:12])
	for b, n := range manifest.BucketCounts {
		fmt.Printf("  %-20s : %d\n", b, n)
	}
	return nil
}

func runList(args []string) error {
	fs := flag.NewFlagSet("list", flag.ContinueOnError)
	packsDir := fs.String("packs-dir", trainer.DefaultPacksDir(), "Directory containing offline packs")
	if err := fs.Parse(args); err != nil {
		return err
	}
	ps := trainer.NewPackStore(*packsDir)
	packs, err := ps.ListPacks()
	if err != nil {
		return err
	}
	if len(packs) == 0 {
		fmt.Printf("No training packs found in %s\n", ps.BaseDir)
		return nil
	}
	for _, p := range packs {
		fmt.Printf("%-24s  source=%-14s  scenarios=%-4d  symbols=%-2d  created=%s\n",
			p.PackID, p.Source, p.ScenarioCount, len(p.Symbols), time.Unix(p.CreatedAt, 0).UTC().Format("2006-01-02"))
	}
	return nil
}

func runInspect(args []string) error {
	fs := flag.NewFlagSet("inspect", flag.ContinueOnError)
	packID := fs.String("pack", "", "Pack ID to inspect")
	packsDir := fs.String("packs-dir", trainer.DefaultPacksDir(), "Directory containing offline packs")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*packID) == "" {
		return fmt.Errorf("--pack is required")
	}
	ps := trainer.NewPackStore(*packsDir)
	m, err := ps.ReadManifest(*packID)
	if err != nil {
		return err
	}
	fmt.Printf("Pack:      %s (%s)\nSource:    %s\nScenarios: %d\nSymbols:   %s\nSHA256:    %s\nBuckets:\n",
		m.PackID, m.Version, m.Source, m.ScenarioCount, strings.Join(m.Symbols, ", "), m.SHA256)
	for b, n := range m.BucketCounts {
		fmt.Printf("  %-20s : %d\n", b, n)
	}
	return nil
}
