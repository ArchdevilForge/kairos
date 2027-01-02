package engine

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/config"
	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestNewPipeline_Defaults(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	if p == nil {
		t.Fatal("nil pipeline")
	}
	if p.minSeverityRank != severityRank("LOW") {
		t.Fatalf("min severity rank: %d", p.minSeverityRank)
	}
	if p.PrimaryExchange() != "bybit" {
		t.Fatalf("default PrimaryExchange = %q, want bybit", p.PrimaryExchange())
	}
	cfg.Exchanges.WSEndpoints.Bybit = "wss://stream.example.test/v5/public/linear"
	cfg.Exchanges.WSEndpoints.OKX = "wss://ws.example.test:443/ws/v5/public"
	eps := p.exchangeEndpoints()
	if eps.Bybit != cfg.Exchanges.WSEndpoints.Bybit || eps.OKX != cfg.Exchanges.WSEndpoints.OKX {
		t.Fatalf("exchangeEndpoints mismatch: %+v", eps)
	}
}

func TestSeverityRank(t *testing.T) {
	t.Parallel()
	if severityRank("HIGH") <= severityRank("MEDIUM") {
		t.Fatal("HIGH should outrank MEDIUM")
	}
	if severityRank("LOW") >= severityRank("MEDIUM") {
		t.Fatal("LOW should rank below MEDIUM")
	}
}

func TestDiffSymbols(t *testing.T) {
	t.Parallel()
	added := diffSymbols([]string{"A", "B", "C"}, []string{"A", "B"})
	if len(added) != 1 || added[0] != "C" {
		t.Fatalf("added: %v", added)
	}
}

func TestFloatFromMap(t *testing.T) {
	t.Parallel()
	m := map[string]any{"x": 1.5, "y": 2.5}
	v, ok := floatFromMap(m, "x")
	if !ok || v != 1.5 {
		t.Fatalf("x: %v %v", v, ok)
	}
	v, ok = floatFromMap(m, "y")
	if !ok || v != 2.5 {
		t.Fatalf("y: %v %v", v, ok)
	}
	if def := floatFromMapDefault(m, "missing", 9); def != 9 {
		t.Fatalf("default: %v", def)
	}
}

func TestBuildCondition_OpenInterest(t *testing.T) {
	t.Parallel()
	evt := types.AnomalyEvent{
		EventType: "open_interest_change",
		Data: map[string]any{
			"open_interest":          100.0,
			"previous_open_interest": 90.0,
			"change_pct":             11.1,
		},
	}
	cond := buildCondition(evt)
	if cond == "" {
		t.Fatal("expected non-empty condition")
	}
}

func TestPassesMarketEventPolicy_NoLiquidityWeight(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString(`
alertPolicy:
  enabled: true
  allowedEventTypes: ["market_impulse", "price_velocity"]
  minSeverity: "LOW"
`)
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	evt := types.AnomalyEvent{
		Symbol:    "MARKET",
		EventType: "market_impulse",
		Severity:  types.SeverityHigh,
		Data:      map[string]any{"direction": "up"},
	}
	if !p.passesAlertPolicy(evt) {
		t.Fatal("market event should pass without liquidity weight")
	}
}

func TestShouldGateIndividualAlert_Quiet(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString(`
marketPulse:
  enabled: true
  shadowMode: false
  gateIndividualAlertsWhenQuiet: true
`)
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	evt := types.AnomalyEvent{EventType: "price_velocity", Symbol: "DOGE/USDT:USDT"}

	// Without detector, gate is inactive.
	p.marketPulseDet = nil
	if p.shouldGateIndividualAlert(evt) {
		t.Fatal("nil detector must not gate")
	}

	// A detector with no data must not gate: no vision, no opinion.
	blind := detector.NewMarketPulseDetector(cfg.MarketPulse)
	p.marketPulseDet = blind
	if blind.State() != types.MarketStateQuiet {
		t.Fatalf("state=%s", blind.State())
	}
	if p.shouldGateIndividualAlert(evt) {
		t.Fatal("a detector without data must not suppress single-symbol alerts")
	}

	// Healthy but quiet market → suppress.
	d := quietHealthyDetector(t, cfg.MarketPulse)
	p.marketPulseDet = d
	if d.State() != types.MarketStateQuiet {
		t.Fatalf("state=%s", d.State())
	}
	if !d.LastSnapshot().DataOK {
		t.Fatalf("test setup: snapshot must be healthy, gate=%s", d.LastSnapshot().GateReason)
	}
	if !p.shouldGateIndividualAlert(evt) {
		t.Fatal("QUIET should gate price_velocity")
	}

	// Shadow mode must never change single-symbol behaviour.
	p.cfg.MarketPulse.ShadowMode = true
	if p.shouldGateIndividualAlert(evt) {
		t.Fatal("shadow mode must not gate single-symbol alerts")
	}
	p.cfg.MarketPulse.ShadowMode = false

	// Gate switch off → allow.
	p.cfg.MarketPulse.GateIndividualAlertsWhenQuiet = false
	if p.shouldGateIndividualAlert(evt) {
		t.Fatal("gate switch off must allow")
	}
}

func TestBuildCondition_MarketImpulse(t *testing.T) {
	t.Parallel()
	cond := buildCondition(types.AnomalyEvent{
		EventType: "market_impulse",
		Data: map[string]any{
			"direction":  "up",
			"state_from": "QUIET",
			"state_to":   "IMPULSE_UP",
		},
	})
	if cond != "up_QUIET_IMPULSE_UP" {
		t.Fatalf("cond=%q", cond)
	}
}

func TestIsMarketPulseEvent(t *testing.T) {
	t.Parallel()
	if !isMarketPulseEvent("market_impulse") || isMarketPulseEvent("price_velocity") {
		t.Fatal("isMarketPulseEvent")
	}
}

func TestRecordMarketPulseSnapshot(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	store, err := storage.NewMarketPulseStore(types.StorageConfig{
		DatabasePath: filepath.Join(dir, "kairos.db"),
	})
	if err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadString(`
marketPulse:
  enabled: true
  shadowMode: true
  minValidSymbols: 15
  minFreshRatio: 0.5
  warmupSeconds: 1
  freshnessSeconds: 60
`)
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)

	// Nil detector / store: no-op.
	p.recordMarketPulseSnapshot()

	d := quietHealthyDetector(t, cfg.MarketPulse)
	p.marketPulseDet = d
	p.mpStore = store
	p.recordMarketPulseSnapshot()

	b, err := os.ReadFile(store.SnapshotPath())
	if err != nil {
		t.Fatal(err)
	}
	line := string(b)
	if !strings.Contains(line, "QUIET") || !strings.Contains(line, "data_ok") {
		t.Fatalf("snapshot line: %s", line)
	}
	// Second call within 60s of snap time is throttled → still one line.
	p.recordMarketPulseSnapshot()
	b2, err := os.ReadFile(store.SnapshotPath())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(b2), "\n") != 1 {
		t.Fatalf("want 1 line after throttle, got %q", b2)
	}
}

// quietHealthyDetector returns a MarketPulse detector fed with a flat but
// fully-covered market: DataOK is true and the state stays QUIET, which is the
// only situation in which the quiet gate is allowed to suppress anything.
func quietHealthyDetector(t *testing.T, cfg types.MarketPulseConfig) *detector.MarketPulseDetector {
	t.Helper()
	d := detector.NewMarketPulseDetector(cfg)
	clock := 1_000_000.0
	d.SetNowFunc(func() float64 { return clock })

	syms := make([]string, 0, 20)
	for i := 0; i < 20; i++ {
		syms = append(syms, fmt.Sprintf("Q%02d/USDT:USDT", i))
	}
	d.UpdateUniverse(syms)

	price := 100.0
	for step := 0; step < 90; step++ { // 450s > warmup, flat prices → QUIET
		for _, s := range syms {
			p := price
			d.OnTicker(context.Background(), types.Ticker{Symbol: s, LastPrice: &p})
		}
		d.EvaluateAt(clock)
		clock += 5
	}
	return d
}

// syncTestLogBuffer captures pipeline slog output for watchdog assertions.
type syncTestLogBuffer struct {
	mu     sync.Mutex
	buf    bytes.Buffer
	notify chan struct{}
}

func (b *syncTestLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	n, err := b.buf.Write(p)
	notify := b.notify
	b.mu.Unlock()
	if notify != nil {
		select {
		case notify <- struct{}{}:
		default:
		}
	}
	return n, err
}

func (b *syncTestLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *syncTestLogBuffer) count(substr string) int { return strings.Count(b.String(), substr) }

func (b *syncTestLogBuffer) waitFor(t *testing.T, substr string, want int, timeout time.Duration) {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		if b.count(substr) >= want {
			return
		}
		select {
		case <-b.notify:
		case <-timer.C:
			t.Fatalf("timed out waiting for %d occurrence(s) of %q:\n%s", want, substr, b.String())
		}
	}
}

func waitUntil(t *testing.T, timeout, interval time.Duration, cond func() bool) {
	t.Helper()
	if cond() {
		return
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-ticker.C:
			if cond() {
				return
			}
		case <-timer.C:
			return
		}
	}
}

// watchdogFeed is a mock adapter reporting feed liveness like a real adapter, so
// the watchdog can be tested without sockets or real time.
type watchdogFeed struct {
	*startMockExchange
	mu     sync.Mutex
	st     exchange.FeedStats
	polled chan struct{}
}

func newWatchdogFeed() *watchdogFeed {
	return &watchdogFeed{
		startMockExchange: &startMockExchange{},
		polled:            make(chan struct{}, 64),
	}
}

func (w *watchdogFeed) FeedStats() exchange.FeedStats {
	w.mu.Lock()
	st := w.st
	w.mu.Unlock()
	select {
	case w.polled <- struct{}{}:
	default:
	}
	return st
}

func (w *watchdogFeed) waitPolls(t *testing.T, n int) {
	t.Helper()
	// Drain any queued poll signals first so we observe n fresh ticks.
	for {
		select {
		case <-w.polled:
		default:
			goto wait
		}
	}
wait:
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for i := 0; i < n; i++ {
		select {
		case <-w.polled:
		case <-timer.C:
			t.Fatalf("timed out waiting for %d watchdog polls (got %d)", n, i)
		}
	}
}

func (w *watchdogFeed) set(st exchange.FeedStats) {
	w.mu.Lock()
	w.st = st
	w.mu.Unlock()
}

// A subscribed feed that delivers nothing must announce itself (WARN) and repeat
// while silent, then report recovery (INFO). 29 minutes of zero bytes used to look
// exactly like a calm market. A feed that never subscribed is not silent — the
// dial/subscribe WARNs own that state.
func TestFeedWatchdog_SilentWarnRepeatAndResume(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	buf := &syncTestLogBuffer{notify: make(chan struct{}, 1)}
	p.log = slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	feed := newWatchdogFeed()
	es := &exchangeState{name: "okx", ex: feed, tickerCh: make(chan types.Ticker, 4)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go p.feedWatchdog(ctx, es, 60*time.Millisecond, 60*time.Millisecond)

	// Never subscribed: quiet across multiple watchdog polls (dial failures are logged by the adapter instead).
	feed.waitPolls(t, 4)
	if got := buf.count("feed silent"); got != 0 {
		t.Fatalf("watchdog must stay quiet before the feed subscribes, got %d WARN(s):\n%s", got, buf.String())
	}

	subscribedAt := time.Now()
	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: subscribedAt})
	buf.waitFor(t, "feed silent", 1, 2*time.Second)
	buf.waitFor(t, "feed silent", 2, 2*time.Second) // repeated while still silent

	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: subscribedAt, LastMessageAt: time.Now()})
	buf.waitFor(t, "feed resumed", 1, 2*time.Second)

	// While messages keep arriving there must be no new WARN (a feed that goes
	// quiet again is a new silence and warns again, which the previous step proved).
	before := buf.count("feed silent")
	for i := 0; i < 6; i++ {
		feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: subscribedAt, LastMessageAt: time.Now()})
		feed.waitPolls(t, 1)
	}
	if after := buf.count("feed silent"); after != before {
		t.Fatalf("watchdog kept warning while data was flowing (%d -> %d):\n%s", before, after, buf.String())
	}
}

// Without FeedStatus the watchdog falls back to the consumer-observed ticker and
// stays quiet until that adapter has actually delivered something.
func TestFeedWatchdog_NoFeedStatusFallsBackToConsumedTicks(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	buf := &syncTestLogBuffer{notify: make(chan struct{}, 1)}
	p.log = slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	// A plain mock (no FeedStats method) exercises the fallback path.
	es := &exchangeState{name: "okx", ex: &mockTickerSource{}, tickerCh: make(chan types.Ticker, 4)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go p.feedWatchdog(ctx, es, 60*time.Millisecond, 60*time.Millisecond)

	// Let several watchdog cycles elapse before any tick is recorded.
	<-time.After(100 * time.Millisecond)
	if got := buf.count("feed silent"); got != 0 {
		t.Fatalf("fallback must stay quiet before any tick, got:\n%s", buf.String())
	}
	es.lastTickNano.Store(time.Now().Add(-time.Second).UnixNano())
	buf.waitFor(t, "feed silent", 1, 2*time.Second)
}

func TestFeedWatchdog_DisabledWithoutThreshold(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	buf := &syncTestLogBuffer{notify: make(chan struct{}, 1)}
	p.log = slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	feed := newWatchdogFeed()
	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: time.Now()})
	es := &exchangeState{name: "okx", ex: feed, tickerCh: make(chan types.Ticker, 4)}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.feedWatchdog(ctx, es, 0, 0) // 0 disables and returns immediately
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("disabled watchdog did not return immediately")
	}
	if buf.count("feed silent") != 0 {
		t.Fatalf("disabled watchdog must stay quiet, got:\n%s", buf.String())
	}
}

// mockTickerSource is a minimal adapter without FeedStatus (fallback path).
type mockTickerSource struct{}

func (m *mockTickerSource) Name() string { return "mock" }
func (m *mockTickerSource) SubscribeTickers(context.Context, []string, chan<- types.Ticker) error {
	return nil
}
func (m *mockTickerSource) FetchTickers(context.Context) (map[string]*types.Ticker, error) {
	return nil, nil
}
func (m *mockTickerSource) FetchOHLCV(context.Context, string, string, int, int64) ([]types.Candle, error) {
	return nil, nil
}
func (m *mockTickerSource) Close() error { return nil }

// A reconnect that only resubscribes is not recovery: the watchdog must wait for an
// actual message, and must stay quiet while the feed is disconnected (the adapter's
// dial/read WARNs own that state).
func TestFeedWatchdog_ResubscribeWithoutDataIsNotRecovery(t *testing.T) {
	t.Parallel()
	cfg, err := config.LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	buf := &syncTestLogBuffer{notify: make(chan struct{}, 1)}
	p.log = slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	feed := newWatchdogFeed()
	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: time.Now()})
	es := &exchangeState{name: "okx", ex: feed, tickerCh: make(chan types.Ticker, 4)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go p.feedWatchdog(ctx, es, 60*time.Millisecond, 60*time.Millisecond)

	buf.waitFor(t, "feed silent", 1, 2*time.Second)

	// Reconnect: new subscription timestamp, still no message.
	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: time.Now()})
	feed.waitPolls(t, 4)
	if got := buf.count("feed resumed"); got != 0 {
		t.Fatalf("resubscription without data must not be reported as recovery:\n%s", buf.String())
	}

	// Disconnected (the adapter cleared the subscription): watchdog goes quiet.
	feed.set(exchange.FeedStats{})
	before := buf.count("feed silent")
	feed.waitPolls(t, 6)
	if after := buf.count("feed silent"); after != before {
		t.Fatalf("watchdog must stay quiet while disconnected (%d -> %d):\n%s", before, after, buf.String())
	}

	// First message after the last warn is genuine recovery.
	feed.set(exchange.FeedStats{Subscribed: true, SubscribedAt: time.Now(), LastMessageAt: time.Now()})
	buf.waitFor(t, "feed resumed", 1, 2*time.Second)
}
