package trainer

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// VisionSeedConfig configures offline dataset harvesting from Binance Vision.
type VisionSeedConfig struct {
	PackID             string
	Symbols            []string
	Months             []string // e.g. ["2024-01", "2024-02"]
	Concurrency        int
	CacheDB            *cache.Store // optional: to mix anonymized own historical trades as 5% probe bucket
	HTTPClient         *http.Client
	MaxPerSymbolBucket int
	OnProgress         func(msg string)
}

// GenerateMonths returns an inclusive list of YYYY-MM strings from startYM to endYM.
func GenerateMonths(startYM, endYM string) ([]string, error) {
	t0, err := time.Parse("2006-01", strings.TrimSpace(startYM))
	if err != nil {
		return nil, fmt.Errorf("invalid start month %q (want YYYY-MM): %w", startYM, err)
	}
	t1, err := time.Parse("2006-01", strings.TrimSpace(endYM))
	if err != nil {
		return nil, fmt.Errorf("invalid end month %q (want YYYY-MM): %w", endYM, err)
	}
	if t1.Before(t0) {
		return nil, fmt.Errorf("end month %s before start month %s", endYM, startYM)
	}
	var out []string
	for cur := t0; !cur.After(t1); cur = cur.AddDate(0, 1, 0) {
		out = append(out, cur.Format("2006-01"))
	}
	return out, nil
}

// SeedFromBinanceVision downloads monthly 5m UM futures archives from Binance Vision,
// mines multi-bucket double-blind scenarios, mixes own historical trades if CacheDB is provided,
// and saves a versioned offline pack.
func SeedFromBinanceVision(ctx context.Context, store *PackStore, cfg VisionSeedConfig) (PackManifest, error) {
	if store == nil {
		store = NewPackStore("")
	}
	if strings.TrimSpace(cfg.PackID) == "" {
		cfg.PackID = "vision-" + time.Now().UTC().Format("20060102")
	}
	if err := ValidatePackID(cfg.PackID); err != nil {
		return PackManifest{}, err
	}
	symbols := cfg.Symbols
	if len(symbols) == 0 {
		symbols = DefaultVisionSymbols()
	}
	months := cfg.Months
	if len(months) == 0 {
		// Default to 6 months of rich mixed regimes including delisted coin windows when available.
		months = []string{"2024-01", "2024-02", "2024-03", "2024-04", "2024-05", "2024-06"}
	}
	conc := cfg.Concurrency
	if conc <= 0 {
		conc = 4
	}
	cli := binanceVisionHTTPClient(cfg.HTTPClient)

	type fetchJob struct {
		sym   string
		month string
	}
	var jobs []fetchJob
	for _, rawSym := range symbols {
		s, _, _, err := validateBinanceVisionParams(rawSym, "5m", "2024-01")
		if err != nil {
			return PackManifest{}, err
		}
		// For delisted coins, automatically include their iconic collapse months so they yield real dead-coin scenarios.
		symMonths := months
		switch s {
		case "FTTUSDT":
			symMonths = mergeUniqueStrings(months, []string{"2022-09", "2022-10", "2022-11"})
		case "LUNAUSDT":
			symMonths = mergeUniqueStrings(months, []string{"2022-03", "2022-04", "2022-05"})
		}
		for _, m := range symMonths {
			_, _, cleanYM, err := validateBinanceVisionParams(s, "5m", m)
			if err != nil {
				return PackManifest{}, err
			}
			jobs = append(jobs, fetchJob{sym: s, month: cleanYM})
		}
	}

	var (
		mu       sync.Mutex
		bySym    = make(map[string][]types.Candle)
		sem      = make(chan struct{}, conc)
		wg       sync.WaitGroup
		firstErr error
		doneCnt  int
	)
	for _, job := range jobs {
		job := job
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			bars, err := FetchBinanceVisionMonthlyKlines(ctx, cli, job.sym, "5m", job.month)
			mu.Lock()
			defer mu.Unlock()
			doneCnt++
			if err != nil {
				if firstErr == nil {
					firstErr = err
				}
				return
			}
			if len(bars) > 0 {
				canon := canonicalizePackSymbol(job.sym)
				bySym[canon] = append(bySym[canon], bars...)
			}
			if cfg.OnProgress != nil && (doneCnt%5 == 0 || doneCnt == len(jobs)) {
				cfg.OnProgress(fmt.Sprintf("fetched %d/%d archives (%d symbols with data)", doneCnt, len(jobs), len(bySym)))
			}
		}()
	}
	wg.Wait()

	if len(bySym) == 0 {
		if firstErr != nil {
			return PackManifest{}, fmt.Errorf("binance vision seed failed: %w", firstErr)
		}
		return PackManifest{}, fmt.Errorf("binance vision seed yielded 0 bars across %d jobs", len(jobs))
	}

	// Sort and dedupe each symbol's bars.
	loadedSymbols := make([]string, 0, len(bySym))
	for sym, bars := range bySym {
		sort.Slice(bars, func(i, j int) bool { return bars[i].Timestamp < bars[j].Timestamp })
		bySym[sym] = dedupeCandles(bars)
		loadedSymbols = append(loadedSymbols, sym)
	}
	sort.Strings(loadedSymbols)

	var ownTrades []cache.SyncedTrade
	if cfg.CacheDB != nil {
		if st, err := cfg.CacheDB.ListSyncedTrades(ctx, ""); err == nil {
			ownTrades = st
		}
	}

	scenarios := MineScenariosFromSeries(bySym, MineOptions{
		Source:             "binance_vision",
		MaxPerSymbolBucket: cfg.MaxPerSymbolBucket,
		OwnTrades:          ownTrades,
	})
	if len(scenarios) == 0 {
		return PackManifest{}, fmt.Errorf("mined 0 scenarios from %d symbols", len(loadedSymbols))
	}

	manifest := PackManifest{
		PackID:  cfg.PackID,
		Source:  "binance_vision",
		Symbols: loadedSymbols,
		Months:  months,
	}
	return store.SavePack(manifest, scenarios)
}

// SeedFromLocalCache mines an offline training pack directly from Kairos's existing local SQLite cache
// (including anonymized own historical synced_trades probes). Useful for instant zero-download training.
func SeedFromLocalCache(ctx context.Context, packStore *PackStore, cacheStore *cache.Store, packID, source string) (PackManifest, error) {
	if packStore == nil {
		packStore = NewPackStore("")
	}
	if strings.TrimSpace(packID) == "" {
		packID = "local-cache-" + time.Now().UTC().Format("20060102")
	}
	if err := ValidatePackID(packID); err != nil {
		return PackManifest{}, err
	}
	if cacheStore == nil {
		return PackManifest{}, fmt.Errorf("cache store is nil")
	}

	var syms []string
	var err error
	if source != "" {
		syms, err = cacheStore.ListCachedSymbolsForSource(ctx, source)
	} else {
		syms, err = cacheStore.ListCachedSymbols(ctx)
	}
	if err != nil {
		return PackManifest{}, err
	}
	if len(syms) == 0 {
		return PackManifest{}, fmt.Errorf("no cached klines found in local SQLite cache")
	}

	nowSec := time.Now().Unix()
	series5m := make(map[string][]types.Candle)
	htfSeries := make(map[string]map[string][]types.Candle)
	var loadedSyms []string
	for _, sym := range syms {
		chosenSrc, bars5m := loadBest5mSeriesFromCache(ctx, cacheStore, sym, source, nowSec)
		if len(bars5m) < 120 {
			continue
		}
		series5m[sym] = bars5m
		loadedSyms = append(loadedSyms, sym)

		tfMap := make(map[string][]types.Candle, 4)
		for _, tf := range []string{"15m", "1h", "4h", "1d"} {
			htfBars, err := cacheStore.GetKlinesRangeForSource(ctx, sym, tf, chosenSrc, 0, nowSec)
			if (err != nil || len(htfBars) == 0) && chosenSrc != "" {
				htfBars, err = cacheStore.GetKlinesRangeForSource(ctx, sym, tf, "", 0, nowSec)
			}
			if err == nil && len(htfBars) > 0 {
				tfMap[tf] = dedupeCandles(htfBars)
			}
		}
		if len(tfMap) > 0 {
			htfSeries[sym] = tfMap
		}
	}
	if len(series5m) == 0 {
		return PackManifest{}, fmt.Errorf("insufficient 5m cached bars (need >= 120 bars per symbol)")
	}
	sort.Strings(loadedSyms)

	var ownTrades []cache.SyncedTrade
	if st, err := cacheStore.ListSyncedTrades(ctx, ""); err == nil {
		ownTrades = st
	}

	scenarios := MineScenariosFromSeries(series5m, MineOptions{
		Source:             "local_cache",
		MinSpacingBars:     24,
		MaxPerSymbolBucket: 25,
		OwnTrades:          ownTrades,
		HTFSeries:          htfSeries,
	})
	if len(scenarios) == 0 {
		return PackManifest{}, fmt.Errorf("mined 0 scenarios from local cache (%d symbols)", len(loadedSyms))
	}

	return packStore.SavePack(PackManifest{
		PackID:  packID,
		Source:  "local_cache",
		Symbols: loadedSyms,
	}, scenarios)
}

// loadBest5mSeriesFromCache selects the single exchange source with the longest
// 5m history when source is empty, avoiding mixed-exchange 5m bars while falling
// back to a wildcard query if no preferred source meets the 120-bar minimum.
func loadBest5mSeriesFromCache(ctx context.Context, cacheStore *cache.Store, sym, source string, nowSec int64) (string, []types.Candle) {
	if source != "" {
		bars, err := cacheStore.GetKlinesRangeForSource(ctx, sym, "5m", source, 0, nowSec)
		if err != nil {
			return source, nil
		}
		return source, dedupeCandles(bars)
	}
	bestSrc := ""
	var bestBars []types.Candle
	for _, cand := range []string{"bybit", "binance"} {
		bars, err := cacheStore.GetKlinesRangeForSource(ctx, sym, "5m", cand, 0, nowSec)
		if err == nil && len(bars) > len(bestBars) {
			bestSrc = cand
			bestBars = bars
		}
	}
	if len(bestBars) >= 120 {
		return bestSrc, dedupeCandles(bestBars)
	}
	bars, err := cacheStore.GetKlinesRangeForSource(ctx, sym, "5m", "", 0, nowSec)
	if err != nil {
		return "", nil
	}
	return "", dedupeCandles(bars)
}

func mergeUniqueStrings(a, b []string) []string {
	seen := make(map[string]bool, len(a)+len(b))
	out := make([]string, 0, len(a)+len(b))
	for _, s := range a {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	for _, s := range b {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
