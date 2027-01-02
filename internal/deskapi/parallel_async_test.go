package deskapi

import (
	"context"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
)

type stubHistExchange struct {
	candles []types.Candle
	calls   atomic.Int32
}

func (e *stubHistExchange) Name() string { return "binance" }
func (e *stubHistExchange) SubscribeTickers(context.Context, []string, chan<- types.Ticker) error {
	return nil
}
func (e *stubHistExchange) FetchTickers(context.Context) (map[string]*types.Ticker, error) {
	return nil, nil
}
func (e *stubHistExchange) FetchOHLCV(_ context.Context, _, _ string, _ int, _ int64) ([]types.Candle, error) {
	e.calls.Add(1)
	return append([]types.Candle(nil), e.candles...), nil
}
func (e *stubHistExchange) Close() error { return nil }

func TestGetNonBlockingCycle_SingleflightAndDefensiveCopy(t *testing.T) {
	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()

	var computeCalls atomic.Int32
	s := &Server{
		bgCtx:      bgCtx,
		bgCancel:   bgCancel,
		cycleCache: make(map[string]cachedCycle),
		computeCycleFn: func(ctx context.Context, symbol string, asOfUnix int64, strictCacheOnly bool) (types.CycleMap, bool) {
			computeCalls.Add(1)
			time.Sleep(50 * time.Millisecond)
			return types.CycleMap{
				AsOfUnix:         asOfUnix,
				PrimaryDirection: types.CycleDirectionUp,
				Nodes: map[string]types.CycleNode{
					"1d": {
						Timeframe: "1d",
						Direction: types.CycleDirectionUp,
						Evidence:  []types.Evidence{{Code: "E1", Description: "trend up"}},
					},
				},
				Summary: []string{"aligned"},
			}, true
		},
	}

	const callers = 10
	var wg sync.WaitGroup
	results := make([]types.CycleMap, callers)
	oks := make([]bool, callers)

	// One caller cancels early; others must still receive the shared computation.
	cancelCtx, cancel := context.WithCancel(context.Background())
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(10 * time.Millisecond)
		cancel()
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = s.getNonBlockingCycle(cancelCtx, "BTC/USDT:USDT", 1700000000)
	}()

	for i := 0; i < callers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], oks[i] = s.getNonBlockingCycle(context.Background(), "BTC/USDT:USDT", 1700000000)
		}()
	}
	wg.Wait()

	if computeCalls.Load() != 1 {
		t.Fatalf("expected 1 computeCycleMap execution across %d concurrent callers, got %d", callers, computeCalls.Load())
	}
	for i := 0; i < callers; i++ {
		if !oks[i] || results[i].PrimaryDirection != types.CycleDirectionUp {
			t.Fatalf("caller %d unexpected result=%+v ok=%v", i, results[i], oks[i])
		}
	}

	// Mutate caller 0's map/slices and verify caller 1 is isolated.
	results[0].Summary[0] = "MUTATED"
	node := results[0].Nodes["1d"]
	node.Evidence[0].Code = "MUTATED"
	results[0].Nodes["1d"] = node
	results[0].Nodes["extra"] = types.CycleNode{Timeframe: "extra"}

	if results[1].Summary[0] != "aligned" {
		t.Fatalf("CycleMap.Summary was shared across callers")
	}
	if results[1].Nodes["1d"].Evidence[0].Code != "E1" {
		t.Fatalf("CycleNode.Evidence was shared across callers")
	}
	if _, exists := results[1].Nodes["extra"]; exists {
		t.Fatalf("CycleMap.Nodes map was shared across callers")
	}
}

func TestLoadHistWindowForSource_InMemoryMergeAndAsyncUpsertOnShutdown(t *testing.T) {
	store, err := cache.Open(filepath.Join(t.TempDir(), "hist-async.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ctx := context.Background()
	const (
		source   = "binance"
		sym      = "BTC/USDT:USDT"
		tf       = "5m"
		tfSec    = int64(300)
		beforeTS = int64(1700003000)
		limit    = 5
	)

	// Seed 2 newer cached bars in SQLite (incomplete window -> triggers fetchHistoricalPages).
	cachedSeed := []types.Candle{
		{Timestamp: beforeTS - 2*tfSec, Open: 103, High: 104, Low: 102, Close: 103.5, Volume: 10},
		{Timestamp: beforeTS - 1*tfSec, Open: 104, High: 105, Low: 103, Close: 104.5, Volume: 12},
	}
	if err := store.UpsertKlines(ctx, sym, tf, source, cachedSeed); err != nil {
		t.Fatal(err)
	}

	// Mock exchange returns 3 older bars.
	fetchedBars := []types.Candle{
		{Timestamp: beforeTS - 5*tfSec, Open: 100, High: 101, Low: 99, Close: 100.5, Volume: 5},
		{Timestamp: beforeTS - 4*tfSec, Open: 101, High: 102, Low: 100, Close: 101.5, Volume: 6},
		{Timestamp: beforeTS - 3*tfSec, Open: 102, High: 103, Low: 101, Close: 102.5, Volume: 7},
	}
	stubEx := &stubHistExchange{candles: fetchedBars}

	bgCtx, bgCancel := context.WithCancel(context.Background())
	var getKlinesCalls atomic.Int32
	s := &Server{
		cache:          store,
		marketExchange: source,
		marketClients:  map[string]exchange.Exchange{source: stubEx},
		bgCtx:          bgCtx,
		bgCancel:       bgCancel,
		histMem:        newHistMemCache(64, time.Minute),
		barsFetchAt:    make(map[string]time.Time),
		barsWarming:    make(map[string]bool),
		barsInFlight:   make(map[string]*barsFetchCall),
		onHistGetKlines: func() {
			getKlinesCalls.Add(1)
		},
	}

	bars, ok := s.loadHistWindowForSource(ctx, source, sym, tf, limit, beforeTS, tfSec, 2*time.Second)
	if !ok {
		t.Fatalf("expected loadHistWindowForSource ok=true")
	}
	if getKlinesCalls.Load() != 1 {
		t.Fatalf("expected GetKlinesForSource to be called only once (no synchronous readback), got %d", getKlinesCalls.Load())
	}
	if len(bars) != 5 {
		t.Fatalf("expected 5 merged candles (3 fetched + 2 cached), got %d: %+v", len(bars), bars)
	}
	for i := 1; i < len(bars); i++ {
		if bars[i].Timestamp <= bars[i-1].Timestamp {
			t.Fatalf("merged candles not strictly ascending: %+v", bars)
		}
	}

	// histMem must be populated immediately.
	memBars, memOK := s.histMem.get(source, sym, tf, limit, beforeTS)
	if !memOK || len(memBars) != 5 {
		t.Fatalf("expected histMem to hold 5 merged candles immediately, got ok=%v len=%d", memOK, len(memBars))
	}

	// Shutdown must drain the async UpsertKlines goroutine cleanly and persist rows.
	s.Close()

	persisted, err := store.GetKlinesForSource(ctx, sym, tf, source, 10, beforeTS)
	if err != nil {
		t.Fatalf("read persisted klines after Close: %v", err)
	}
	if len(persisted) != 5 {
		t.Fatalf("expected all 5 candles persisted in SQLite before shutdown, got %d", len(persisted))
	}
}
