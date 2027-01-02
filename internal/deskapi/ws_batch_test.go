package deskapi

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestWSHubKlineWriteLoopBatchesClosedCandles(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "ws-batch.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	srv := &Server{cache: store}
	hubCtx, cancel := context.WithCancel(context.Background())

	var (
		mu          sync.Mutex
		batchCalls  int
		totalStored int
		doneCh      = make(chan struct{}, 4)
	)
	hub := &wsHub{
		server:             srv,
		ctx:                hubCtx,
		cancel:             cancel,
		clients:            make(map[*wsClient]struct{}),
		klineSubs:          make(map[klineSubKey]*upstreamKlineSub),
		lastTickerAt:       make(map[string]int64),
		closedKlineCh:      make(chan closedKlineWrite, 256),
		klineFlushInterval: 40 * time.Millisecond,
		klineBatchCap:      16,
		upsertKlinesFn: func(c context.Context, symbol, tf, source string, candles []types.Candle) error {
			err := store.UpsertKlines(c, symbol, tf, source, candles)
			mu.Lock()
			batchCalls++
			totalStored += len(candles)
			stored := totalStored
			mu.Unlock()
			if stored >= 12 {
				select {
				case doneCh <- struct{}{}:
				default:
				}
			}
			return err
		},
	}
	hub.wg.Add(1)
	go hub.klineWriteLoop()

	// Send a burst of 12 closed candles across 2 (symbol, tf, source) groups.
	for i := 0; i < 6; i++ {
		hub.closedKlineCh <- closedKlineWrite{
			source: "bybit",
			sym:    "BTC/USDT:USDT",
			tf:     "1m",
			candle: types.Candle{Timestamp: 1700000000 + int64(i)*60, Open: 50000, High: 50100, Low: 49900, Close: 50050, Volume: 10},
		}
		hub.closedKlineCh <- closedKlineWrite{
			source: "bybit",
			sym:    "ETH/USDT:USDT",
			tf:     "1m",
			candle: types.Candle{Timestamp: 1700000000 + int64(i)*60, Open: 3000, High: 3010, Low: 2990, Close: 3005, Volume: 20},
		}
	}

	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for batched kline flush")
	}
	hub.close()

	mu.Lock()
	calls := batchCalls
	stored := totalStored
	mu.Unlock()

	if stored != 12 {
		t.Fatalf("expected 12 candles stored, got %d", stored)
	}
	// 12 candles across 2 groups should flush in far fewer than 12 UpsertKlines calls (ideally 2).
	if calls >= 12 {
		t.Fatalf("expected batched UpsertKlines calls (< 12), got %d", calls)
	}

	btc, err := store.GetKlinesForSource(ctx, "BTC/USDT:USDT", "1m", "bybit", 20, 0)
	if err != nil || len(btc) != 6 {
		t.Fatalf("BTC persisted candles=%d err=%v", len(btc), err)
	}
	eth, err := store.GetKlinesForSource(ctx, "ETH/USDT:USDT", "1m", "bybit", 20, 0)
	if err != nil || len(eth) != 6 {
		t.Fatalf("ETH persisted candles=%d err=%v", len(eth), err)
	}
}

func TestWSHubCloseDrainsBufferedKlines(t *testing.T) {
	ctx := context.Background()
	store, err := cache.Open(filepath.Join(t.TempDir(), "ws-drain.db"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	srv := &Server{cache: store}
	hubCtx, cancel := context.WithCancel(context.Background())
	hub := &wsHub{
		server:             srv,
		ctx:                hubCtx,
		cancel:             cancel,
		clients:            make(map[*wsClient]struct{}),
		klineSubs:          make(map[klineSubKey]*upstreamKlineSub),
		lastTickerAt:       make(map[string]int64),
		closedKlineCh:      make(chan closedKlineWrite, 256),
		klineFlushInterval: 10 * time.Second, // long enough that timer will NOT fire before close()
		klineBatchCap:      100,
	}
	hub.wg.Add(1)
	go hub.klineWriteLoop()

	for i := 0; i < 5; i++ {
		hub.closedKlineCh <- closedKlineWrite{
			source: "bybit",
			sym:    "SOL/USDT:USDT",
			tf:     "5m",
			candle: types.Candle{Timestamp: 1700000000 + int64(i)*300, Open: 100, High: 105, Low: 99, Close: 102, Volume: 50},
		}
	}

	// Close immediately before the 10s flush timer fires; close() must drain and persist all 5 candles.
	hub.close()

	sol, err := store.GetKlinesForSource(ctx, "SOL/USDT:USDT", "5m", "bybit", 20, 0)
	if err != nil {
		t.Fatalf("GetKlinesForSource: %v", err)
	}
	if len(sol) != 5 {
		t.Fatalf("expected 5 drained candles on close, got %d", len(sol))
	}
}
