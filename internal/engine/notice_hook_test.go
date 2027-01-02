package engine

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestPipeline_NoticeHook_LogsIndependentNoticeJournal(t *testing.T) {
	t.Parallel()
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

type noticeFetchMockExchange struct {
	delay     time.Duration
	inFlight  atomic.Int32
	maxActive atomic.Int32
	mu        sync.Mutex
	calls     map[string]int
}

func newNoticeFetchMockExchange(delay time.Duration) *noticeFetchMockExchange {
	return &noticeFetchMockExchange{
		delay: delay,
		calls: make(map[string]int),
	}
}

func (m *noticeFetchMockExchange) Name() string { return "mock" }
func (m *noticeFetchMockExchange) SubscribeTickers(ctx context.Context, _ []string, _ chan<- types.Ticker) error {
	<-ctx.Done()
	return ctx.Err()
}
func (m *noticeFetchMockExchange) FetchTickers(context.Context) (map[string]*types.Ticker, error) {
	return nil, nil
}
func (m *noticeFetchMockExchange) Close() error { return nil }

func (m *noticeFetchMockExchange) FetchOHLCV(ctx context.Context, symbol, _ string, limit int, _ int64) ([]types.Candle, error) {
	cur := m.inFlight.Add(1)
	defer m.inFlight.Add(-1)
	for {
		prev := m.maxActive.Load()
		if cur <= prev || m.maxActive.CompareAndSwap(prev, cur) {
			break
		}
	}
	m.mu.Lock()
	m.calls[symbol]++
	m.mu.Unlock()

	if m.delay > 0 {
		timer := time.NewTimer(m.delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-timer.C:
		}
	}

	if limit < 2 {
		limit = 2
	}
	out := make([]types.Candle, limit)
	base := time.Now().Unix() - int64(limit*14400)
	for i := range out {
		out[i] = types.Candle{
			Timestamp: base + int64(i*14400),
			Open:      100,
			High:      105,
			Low:       98,
			Close:     104,
			Volume:    1000,
			QuoteVol:  100000,
		}
	}
	return out, nil
}

func (m *noticeFetchMockExchange) callCount(symbol string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.calls[symbol]
}

func TestDeliverNotice_ParallelColdFetchCacheAndDirectObserverPush(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 0,
			MaxNoticesPerDay:      12,
			EventDedupSeconds:     0,
		},
	}
	suppress := false
	cfg.Notice.SuppressInsideBox = &suppress

	p := NewPipeline(cfg, nil)
	ex := newNoticeFetchMockExchange(80 * time.Millisecond)
	p.exchanges["mock"] = ex
	p.cfg.Exchanges.Primary = "mock"

	clockMu := sync.Mutex{}
	fakeNow := time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC)
	p.noticeCandleCache = newCandleCache(60 * time.Second)
	p.noticeCandleCache.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}

	var (
		obsMu   sync.Mutex
		notices []types.Notice
	)
	p.SetDesktopObserver(DesktopObserver{
		OnNotice: func(n types.Notice) {
			obsMu.Lock()
			notices = append(notices, n)
			obsMu.Unlock()
		},
	})

	// 1st cold fetch: SOL 4h and BTC 4h must run concurrently.
	evt1 := types.AnomalyEvent{
		Symbol:    "SOL/USDT:USDT",
		EventType: "volume_spike",
		Exchange:  "mock",
		Timestamp: float64(fakeNow.Unix()),
		Data:      map[string]any{"price": 188.5, "ratio": 6.4, "window_minutes": 5},
	}
	start := time.Now()
	p.deliverNotice(context.Background(), evt1)
	elapsed := time.Since(start)
	if ex.maxActive.Load() < 2 {
		t.Fatalf("expected SOL and BTC cold fetches to overlap, maxActive=%d", ex.maxActive.Load())
	}
	if elapsed >= 150*time.Millisecond {
		t.Fatalf("expected parallel cold fetch < 150ms (2x80ms serial), took %s", elapsed)
	}
	if ex.callCount("SOL/USDT:USDT") != 1 || ex.callCount(noticeBTCSymbol) != 1 {
		t.Fatalf("unexpected cold fetch counts: sol=%d btc=%d", ex.callCount("SOL/USDT:USDT"), ex.callCount(noticeBTCSymbol))
	}

	// Direct push without calling emitNewNotices.
	obsMu.Lock()
	gotCount := len(notices)
	obsMu.Unlock()
	if gotCount != 1 {
		t.Fatalf("expected 1 notice pushed directly to DesktopObserver, got %d", gotCount)
	}

	// 2nd call within TTL: both SOL and BTC must be served from cache (0 extra FetchOHLCV calls).
	evt2 := evt1
	evt2.EventID = "sol-2"
	evt2.Timestamp = float64(fakeNow.Add(10 * time.Second).Unix())
	p.deliverNotice(context.Background(), evt2)
	if ex.callCount("SOL/USDT:USDT") != 1 || ex.callCount(noticeBTCSymbol) != 1 {
		t.Fatalf("expected cache hits within TTL, got sol=%d btc=%d", ex.callCount("SOL/USDT:USDT"), ex.callCount(noticeBTCSymbol))
	}

	// 3rd call after TTL expiry: both SOL and BTC must re-fetch.
	clockMu.Lock()
	fakeNow = fakeNow.Add(61 * time.Second)
	clockMu.Unlock()
	evt3 := evt1
	evt3.EventID = "sol-3"
	evt3.Timestamp = float64(fakeNow.Unix())
	p.deliverNotice(context.Background(), evt3)
	if ex.callCount("SOL/USDT:USDT") != 2 || ex.callCount(noticeBTCSymbol) != 2 {
		t.Fatalf("expected cache expiry re-fetch, got sol=%d btc=%d", ex.callCount("SOL/USDT:USDT"), ex.callCount(noticeBTCSymbol))
	}
}
