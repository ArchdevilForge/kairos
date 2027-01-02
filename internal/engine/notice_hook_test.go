package engine

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

type slowNoticeExchange struct {
	name    string
	delay   time.Duration
	candles []types.Candle

	mu    sync.Mutex
	calls map[string]int
}

func (e *slowNoticeExchange) Name() string { return e.name }
func (e *slowNoticeExchange) Close() error { return nil }
func (e *slowNoticeExchange) FetchTickers(context.Context) (map[string]*types.Ticker, error) {
	return nil, nil
}
func (e *slowNoticeExchange) FetchTicker(context.Context, string) (types.Ticker, error) {
	return types.Ticker{}, nil
}
func (e *slowNoticeExchange) FetchFundingRate(context.Context, string) (float64, error) {
	return 0, nil
}
func (e *slowNoticeExchange) FetchOpenInterest(context.Context, string) (float64, error) {
	return 0, nil
}
func (e *slowNoticeExchange) SubscribeTickers(context.Context, []string, chan<- types.Ticker) error {
	return nil
}
func (e *slowNoticeExchange) FetchOHLCV(ctx context.Context, symbol, _ string, _ int, _ int64) ([]types.Candle, error) {
	e.mu.Lock()
	if e.calls == nil {
		e.calls = make(map[string]int)
	}
	e.calls[symbol]++
	e.mu.Unlock()

	if e.delay > 0 {
		select {
		case <-time.After(e.delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	out := make([]types.Candle, len(e.candles))
	copy(out, e.candles)
	return out, nil
}

func (e *slowNoticeExchange) callCount(symbol string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.calls[symbol]
}

var _ exchange.Exchange = (*slowNoticeExchange)(nil)

func makeTest4hCandles(n int) []types.Candle {
	baseTS := int64(1_760_000_000)
	out := make([]types.Candle, n)
	for i := 0; i < n; i++ {
		c := 100.0 + float64(i)*0.5
		out[i] = types.Candle{
			Timestamp: baseTS + int64(i*14400),
			Open:      c - 0.2,
			High:      c + 0.5,
			Low:       c - 0.5,
			Close:     c,
			Volume:    1000,
			QuoteVol:  100_000,
		}
	}
	return out
}

func TestPipeline_NoticeHook_LogsIndependentNoticeJournal(t *testing.T) {
	dir := t.TempDir()
	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 240,
			MaxNoticesPerDay:      12,
		},
	}

	p := NewPipeline(cfg, nil)
	if p.notice == nil {
		t.Fatalf("expected p.notice initialized when cfg.Notice.Enabled=true")
	}

	now := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	p.deliverEvent(context.Background(), types.AnomalyEvent{
		Symbol:    "SOL/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "okx",
		Timestamp: float64(now.Unix()),
		Data:      map[string]any{"price": 188.5, "ratio": 6.4, "window_minutes": 5},
	})

	nj, err := storage.NewNoticeJournal(cfg.Storage)
	if err != nil {
		t.Fatalf("NewNoticeJournal: %v", err)
	}
	notices, err := nj.ListNotices()
	if err != nil {
		t.Fatalf("ListNotices: %v", err)
	}
	if len(notices) != 1 {
		t.Fatalf("expected 1 notice persisted in notice-journal.jsonl, got %d", len(notices))
	}
	if notices[0].Symbol != "SOL/USDT:USDT" || notices[0].DeliveryStatus != types.NoticeStatusDryRun {
		t.Fatalf("unexpected persisted notice: %+v", notices[0])
	}
}

func TestDeliverNotice_ParallelColdFetchAndTTLCacheReuse(t *testing.T) {
	dir := t.TempDir()
	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 240,
			MaxNoticesPerDay:      12,
		},
	}
	p := NewPipeline(cfg, nil)
	ex := &slowNoticeExchange{
		name:    "okx",
		delay:   150 * time.Millisecond,
		candles: makeTest4hCandles(33),
	}
	p.exMu.Lock()
	p.exchanges["okx"] = ex
	p.exMu.Unlock()

	cur := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	p.noticeCandleCache = newCandleCache(60 * time.Second)
	p.noticeCandleCache.nowFn = func() time.Time { return cur }

	// 1. Cold fetch: SOL 4h and BTC 4h must run in parallel (~150ms, not ~300ms).
	start := time.Now()
	p.deliverNotice(context.Background(), types.AnomalyEvent{
		Symbol:    "SOL/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "okx",
		Timestamp: float64(cur.Unix()),
		Data:      map[string]any{"price": 120.0, "ratio": 6.4, "window_minutes": 5},
	})
	elapsed := time.Since(start)
	if elapsed >= 270*time.Millisecond {
		t.Fatalf("cold 4h fetches ran sequentially: elapsed=%v, want <270ms", elapsed)
	}
	if ex.callCount("SOL/USDT:USDT") != 1 || ex.callCount("BTC/USDT:USDT") != 1 {
		t.Fatalf("unexpected cold fetch counts: SOL=%d BTC=%d", ex.callCount("SOL/USDT:USDT"), ex.callCount("BTC/USDT:USDT"))
	}

	// 2. Warm fetch for same symbol within TTL: 0 additional REST calls.
	cur = cur.Add(20 * time.Second)
	p.deliverNotice(context.Background(), types.AnomalyEvent{
		Symbol:    "SOL/USDT:USDT",
		EventType: "price_velocity",
		Exchange:  "okx",
		Timestamp: float64(cur.Unix()),
		Data:      map[string]any{"price_to": 121.0, "change_pct": 1.5, "window_seconds": 60},
	})
	if ex.callCount("SOL/USDT:USDT") != 1 || ex.callCount("BTC/USDT:USDT") != 1 {
		t.Fatalf("warm fetch should reuse cache: SOL=%d BTC=%d", ex.callCount("SOL/USDT:USDT"), ex.callCount("BTC/USDT:USDT"))
	}

	// 3. Another symbol within TTL: ETH fetched once, BTC reused from cache.
	p.deliverNotice(context.Background(), types.AnomalyEvent{
		Symbol:    "ETH/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "okx",
		Timestamp: float64(cur.Unix()),
		Data:      map[string]any{"price": 3200.0, "ratio": 5.5, "window_minutes": 5},
	})
	if ex.callCount("ETH/USDT:USDT") != 1 || ex.callCount("BTC/USDT:USDT") != 1 {
		t.Fatalf("BTC should be cached while ETH fetched once: ETH=%d BTC=%d", ex.callCount("ETH/USDT:USDT"), ex.callCount("BTC/USDT:USDT"))
	}

	// 4. Advance clock past TTL: both symbol and BTC refresh.
	cur = cur.Add(61 * time.Second)
	p.deliverNotice(context.Background(), types.AnomalyEvent{
		Symbol:    "ETH/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "okx",
		Timestamp: float64(cur.Unix()),
		Data:      map[string]any{"price": 3250.0, "ratio": 5.8, "window_minutes": 5},
	})
	if ex.callCount("ETH/USDT:USDT") != 2 || ex.callCount("BTC/USDT:USDT") != 2 {
		t.Fatalf("expired TTL should refresh: ETH=%d BTC=%d", ex.callCount("ETH/USDT:USDT"), ex.callCount("BTC/USDT:USDT"))
	}
}

func TestDeliverNotice_DirectDesktopPushWithoutJournalScan(t *testing.T) {
	dir := t.TempDir()
	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 240,
			MaxNoticesPerDay:      12,
		},
	}
	p := NewPipeline(cfg, nil)

	var pushed atomic.Int32
	var lastID atomic.Value
	p.SetDesktopObserver(DesktopObserver{
		OnNotice: func(n types.Notice) {
			pushed.Add(1)
			lastID.Store(n.NoticeID)
		},
	})

	now := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	p.deliverEvent(context.Background(), types.AnomalyEvent{
		Symbol:    "SOL/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "okx",
		Timestamp: float64(now.Unix()),
		Data:      map[string]any{"price": 188.5, "ratio": 6.4, "window_minutes": 5},
	})

	if got := pushed.Load(); got != 1 {
		t.Fatalf("expected direct desktop push count=1, got %d", got)
	}
	if id, _ := lastID.Load().(string); id == "" {
		t.Fatal("expected pushed notice to carry NoticeID")
	}
	if scans := p.NoticeJournal().DiskScanCount(); scans != 0 {
		t.Fatalf("expected zero disk scans during direct push delivery, got %d", scans)
	}
}
