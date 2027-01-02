package engine

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/notify"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// dingTestServer is a controllable DingTalk endpoint: fail=true → HTTP 500.
type dingTestServer struct {
	srv      *httptest.Server
	fail     atomic.Bool
	requests atomic.Int32
	lastBody atomic.Value
}

func newDingTestServer() *dingTestServer {
	d := &dingTestServer{}
	d.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.requests.Add(1)
		buf := make([]byte, 8192)
		n, _ := r.Body.Read(buf)
		d.lastBody.Store(string(buf[:n]))
		if d.fail.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok"}`))
	}))
	return d
}

func newDeliveryPipeline(t *testing.T, cfg *types.Config) (*Pipeline, *dingTestServer) {
	t.Helper()
	ding := newDingTestServer()
	t.Cleanup(ding.srv.Close)
	client, err := notify.NewDingTalkClient(ding.srv.URL+"?access_token=t", "")
	if err != nil {
		t.Fatal(err)
	}
	p := NewPipeline(cfg, nil)
	p.hints = nil // avoid writing watch-hints.jsonl into the repo during tests
	p.SetDingTalk(client)
	return p, ding
}

func highVelocityEvent(symbol string) types.AnomalyEvent {
	return annotateEvent(types.AnomalyEvent{
		Symbol:    symbol,
		EventType: "price_velocity",
		Severity:  types.SeverityHigh,
		Data:      map[string]any{"change_pct": 2.0, "price_to": 100.0, "window_seconds": 60, "threshold": 0.9},
	}, "okx")
}

// The long symbol cooldown must commit only after a successful delivery: a
// transient channel outage must not suppress the next event for 45 minutes.
func TestDeliverEvent_CooldownCommitsOnlyOnSuccess(t *testing.T) {
	t.Parallel()
	p, ding := newDeliveryPipeline(t, &types.Config{})
	p.dedupWindowSeconds = 0 // isolate cooldown semantics
	p.symbolCooldownSeconds = 3600

	ctx := context.Background()

	// 1st attempt: channel down → delivered=false → no cooldown commit.
	ding.fail.Store(true)
	p.deliverEvent(ctx, highVelocityEvent("ETH/USDT:USDT"))
	if got := ding.requests.Load(); got != 1 {
		t.Fatalf("first attempt requests=%d", got)
	}

	// 2nd attempt: channel back → must NOT be cooldown-gated, must deliver.
	ding.fail.Store(false)
	p.deliverEvent(ctx, highVelocityEvent("ETH/USDT:USDT"))
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("recovered attempt must reach the channel, requests=%d", got)
	}

	// 3rd attempt: now the cooldown is committed → gated, no request.
	p.deliverEvent(ctx, highVelocityEvent("ETH/USDT:USDT"))
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("cooldown after success must gate, requests=%d", got)
	}
}

// The short dedup window commits on every attempt so a flapping channel is
// rate-limited even before any success.
func TestDeliverEvent_DedupWindowCommitsOnAttempt(t *testing.T) {
	t.Parallel()
	p, ding := newDeliveryPipeline(t, &types.Config{})
	p.dedupWindowSeconds = 3600
	p.symbolCooldownSeconds = 7200

	ding.fail.Store(true)
	ctx := context.Background()
	p.deliverEvent(ctx, highVelocityEvent("ETH/USDT:USDT"))
	p.deliverEvent(ctx, highVelocityEvent("ETH/USDT:USDT"))
	if got := ding.requests.Load(); got != 1 {
		t.Fatalf("dedup window must rate-limit failing retries, requests=%d", got)
	}
}

// Market events bypass the generic per-symbol cooldown: MarketPulse has its
// own direction/state cooldowns, and an up-impulse must not silence a
// legitimate down-impulse minutes later.
func TestDeliverEvent_MarketEventsBypassSymbolCooldown(t *testing.T) {
	t.Parallel()
	p, ding := newDeliveryPipeline(t, &types.Config{})
	p.dedupWindowSeconds = 0
	p.symbolCooldownSeconds = 3600

	ctx := context.Background()
	up := annotateEvent(types.AnomalyEvent{
		Symbol: "MARKET", EventType: "market_impulse", Severity: types.SeverityHigh,
		Data: map[string]any{"direction": "up", "state_from": "QUIET", "state_to": "IMPULSE_UP"},
	}, "okx")
	down := annotateEvent(types.AnomalyEvent{
		Symbol: "MARKET", EventType: "market_impulse", Severity: types.SeverityHigh,
		Data: map[string]any{"direction": "down", "state_from": "DECAY", "state_to": "IMPULSE_DOWN"},
	}, "okx")

	p.deliverEvent(ctx, up)
	p.deliverEvent(ctx, down)
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("reversal within cooldown must still deliver, requests=%d", got)
	}
}

// Resonance is delivered through the same policy gate as everything else: an
// allow-list without "resonance" must block it.
func TestResonance_GoesThroughAlertPolicy(t *testing.T) {
	t.Parallel()
	blockCfg := &types.Config{
		AlertPolicy: types.AlertPolicyConfig{
			Enabled:           true,
			AllowedEventTypes: []string{"price_velocity"},
			MinSeverity:       "LOW",
		},
		ResonanceScorer: types.ResonanceScorerConfig{Enabled: true, MinScore: 10},
	}
	p, ding := newDeliveryPipeline(t, blockCfg)
	re := detector.ResonanceEvent{
		Symbol: "SOL/USDT:USDT", SignalScore: 80, DimensionCount: 2,
		Dimensions: map[string]types.AnomalyEvent{
			"price_velocity": {EventType: "price_velocity", Data: map[string]any{"change_pct": 1.2}},
			"volume_spike":   {EventType: "volume_spike", Data: map[string]any{"ratio": 4.0}},
		},
	}
	p.sendResonanceAlert(context.Background(), re)
	if got := ding.requests.Load(); got != 0 {
		t.Fatalf("resonance outside allow-list must be gated, requests=%d", got)
	}

	allowCfg := &types.Config{
		AlertPolicy: types.AlertPolicyConfig{
			Enabled:           true,
			AllowedEventTypes: []string{"resonance"},
			MinSeverity:       "LOW",
		},
		ResonanceScorer: types.ResonanceScorerConfig{Enabled: true, MinScore: 10},
	}
	p2, ding2 := newDeliveryPipeline(t, allowCfg)
	p2.sendResonanceAlert(context.Background(), re)
	if got := ding2.requests.Load(); got != 1 {
		t.Fatalf("allowed resonance must deliver, requests=%d", got)
	}
	body, _ := ding2.lastBody.Load().(string)
	if !strings.Contains(body, "信号质量") {
		t.Fatalf("resonance body: %s", body)
	}
}

// buildAlert must preserve provenance end to end.
func TestBuildAlert_CarriesTimestampExchangeEventID(t *testing.T) {
	t.Parallel()
	p := NewPipeline(&types.Config{}, nil)
	evt := annotateEvent(types.AnomalyEvent{
		Symbol:    "BTC/USDT:USDT",
		EventType: "price_velocity",
		Severity:  types.SeverityHigh,
		Timestamp: 1753500000,
		Data:      map[string]any{"change_pct": 1.5, "price_to": 65000.0},
	}, "bybit")

	alert := p.buildAlert(evt)
	if alert.Exchange != "bybit" {
		t.Fatalf("exchange lost: %+v", alert)
	}
	if alert.EventID == "" || alert.EventID != evt.EventID {
		t.Fatalf("event id lost: %+v", alert)
	}
	want := time.Unix(1753500000, 0).UTC().Format(time.RFC3339)
	if alert.Timestamp != want {
		t.Fatalf("timestamp = %q, want %q", alert.Timestamp, want)
	}

	// A second annotate of the same event yields the same deterministic id.
	again := annotateEvent(types.AnomalyEvent{
		Symbol:    "BTC/USDT:USDT",
		EventType: "price_velocity",
		Severity:  types.SeverityHigh,
		Timestamp: 1753500000,
		Data:      map[string]any{"change_pct": 1.5, "price_to": 65000.0},
	}, "bybit")
	if again.EventID != evt.EventID {
		t.Fatalf("event id not deterministic: %s vs %s", again.EventID, evt.EventID)
	}
}

// MARKET-level events and outcomes must not become resonance dimensions.
func TestIsResonanceInput_ExcludesMarketAndOutcome(t *testing.T) {
	t.Parallel()
	for _, typ := range []string{"market_impulse", "market_trend", "market_stress", "market_decay", "market_outcome", "resonance"} {
		if isResonanceInput(typ) {
			t.Fatalf("%s must not feed the resonance scorer", typ)
		}
	}
	for _, typ := range []string{"price_velocity", "volume_spike", "open_interest_change", "funding_rate_anomaly", "long_short_ratio", "liquidation"} {
		if !isResonanceInput(typ) {
			t.Fatalf("%s must feed the resonance scorer", typ)
		}
	}
}

// Beyond the daily budget routine market chatter is suppressed, but stress —
// the extreme tail the budget exists to protect — still gets through.
func TestAttentionBudget_CapsRoutineMarketAlerts(t *testing.T) {
	t.Parallel()
	cfg := &types.Config{
		MarketPulse: types.MarketPulseConfig{MaxAlertsPerDay: 2},
	}
	p, ding := newDeliveryPipeline(t, cfg)
	p.dedupWindowSeconds = 0
	p.symbolCooldownSeconds = 0

	ctx := context.Background()
	impulse := func(dir string) types.AnomalyEvent {
		return annotateEvent(types.AnomalyEvent{
			Symbol: "MARKET", EventType: "market_impulse", Severity: types.SeverityHigh,
			Data: map[string]any{"direction": dir, "state_from": "QUIET", "state_to": "IMPULSE_UP"},
		}, "okx")
	}

	// Two impulses fill the quota. Alternate direction so the dedup key differs.
	p.deliverEvent(ctx, impulse("up"))
	p.deliverEvent(ctx, impulse("down"))
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("first two market alerts must deliver, requests=%d", got)
	}

	// The third routine alert is over budget.
	p.deliverEvent(ctx, impulse("up"))
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("over-budget impulse must be gated, requests=%d", got)
	}

	// Stress bypasses the budget.
	stress := annotateEvent(types.AnomalyEvent{
		Symbol: "MARKET", EventType: "market_stress", Severity: types.SeverityHigh,
		Data: map[string]any{"direction": "down", "state_from": "IMPULSE_DOWN", "state_to": "STRESS_DOWN"},
	}, "okx")
	p.deliverEvent(ctx, stress)
	if got := ding.requests.Load(); got != 3 {
		t.Fatalf("stress must bypass the attention budget, requests=%d", got)
	}
}

// A quota of 0 disables the budget entirely.
func TestAttentionBudget_DisabledByZero(t *testing.T) {
	t.Parallel()
	p, ding := newDeliveryPipeline(t, &types.Config{
		MarketPulse: types.MarketPulseConfig{MaxAlertsPerDay: 0},
	})
	p.dedupWindowSeconds = 0
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		dir := "up"
		if i%2 == 1 {
			dir = "down"
		}
		p.deliverEvent(ctx, annotateEvent(types.AnomalyEvent{
			Symbol: "MARKET", EventType: "market_impulse", Severity: types.SeverityHigh,
			Data: map[string]any{"direction": dir},
		}, "okx"))
	}
	if got := ding.requests.Load(); got != 5 {
		t.Fatalf("budget disabled: all 5 should deliver, requests=%d", got)
	}
}

// Detector-health alerts must reach the user even when the allow-list would
// never have named them: forgetting to allow-list them would reproduce exactly
// the silent blindness they exist to reveal.
func TestOperationalAlerts_BypassAllowList(t *testing.T) {
	t.Parallel()
	cfg := &types.Config{
		AlertPolicy: types.AlertPolicyConfig{
			Enabled:           true,
			AllowedEventTypes: []string{"price_velocity"}, // deliberately omits health events
			MinSeverity:       "LOW",
		},
	}
	p, ding := newDeliveryPipeline(t, cfg)
	ctx := context.Background()

	p.deliverEvent(ctx, annotateEvent(types.AnomalyEvent{
		Symbol: "MARKET", EventType: "market_data_stale", Severity: types.SeverityHigh,
		Data: map[string]any{
			"gate_reason": "insufficient_fresh_data", "outage_seconds": 1800.0,
			"coverage": 0.4, "valid_symbols": 8, "universe_size": 30,
		},
	}, "okx"))
	if got := ding.requests.Load(); got != 1 {
		t.Fatalf("health alert must bypass the allow-list, requests=%d", got)
	}
	body, _ := ding.lastBody.Load().(string)
	if !strings.Contains(body, "数据不足") {
		t.Fatalf("unexpected health alert body: %s", body)
	}

	p.deliverEvent(ctx, annotateEvent(types.AnomalyEvent{
		Symbol: "MARKET", EventType: "market_data_recovered", Severity: types.SeverityLow,
		Data: map[string]any{"outage_seconds": 1800.0, "coverage": 1.0, "valid_symbols": 30, "universe_size": 30},
	}, "okx"))
	if got := ding.requests.Load(); got != 2 {
		t.Fatalf("recovery alert must deliver, requests=%d", got)
	}

	// Health events must never be treated as resonance dimensions.
	if isResonanceInput("market_data_stale") || isResonanceInput("market_data_recovered") {
		t.Fatal("health events must not feed the resonance scorer")
	}
}

type fakeAlertChannel struct {
	delay time.Duration
	err   error
	calls atomic.Int32
}

func (f *fakeAlertChannel) IsConfigured() bool { return true }

func (f *fakeAlertChannel) SendEvent(ctx context.Context, _ types.AlertEvent) error {
	f.calls.Add(1)
	if f.delay > 0 {
		timer := time.NewTimer(f.delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	return f.err
}

func (f *fakeAlertChannel) SendText(ctx context.Context, _ string) error {
	return f.SendEvent(ctx, types.AlertEvent{})
}

func TestSendToChannels_ParallelFanOutAndBoundedTimeout(t *testing.T) {
	t.Parallel()
	p := NewPipeline(&types.Config{}, nil)
	p.hints = nil
	tg := &fakeAlertChannel{delay: 150 * time.Millisecond}
	dt := &fakeAlertChannel{delay: 120 * time.Millisecond}
	p.tg = tg
	p.dingTalk = dt
	p.channelSendTimeout = 500 * time.Millisecond

	start := time.Now()
	ok := p.sendToChannels(context.Background(), types.AlertEvent{Symbol: "BTC/USDT:USDT", Event: "price_velocity"})
	elapsed := time.Since(start)
	if !ok {
		t.Fatal("expected sendToChannels to succeed")
	}
	if elapsed >= 230*time.Millisecond {
		t.Fatalf("expected parallel fan-out near max(150ms,120ms), took %s", elapsed)
	}

	// Slow channel hits per-channel timeout while healthy channel succeeds cleanly.
	p.tg = &fakeAlertChannel{delay: 2 * time.Second}
	p.dingTalk = &fakeAlertChannel{delay: 20 * time.Millisecond}
	p.channelSendTimeout = 120 * time.Millisecond

	start = time.Now()
	ok = p.sendToChannels(context.Background(), types.AlertEvent{Symbol: "ETH/USDT:USDT", Event: "price_velocity"})
	elapsed = time.Since(start)
	if !ok {
		t.Fatal("expected healthy DingTalk channel to keep sendToChannels succeeding")
	}
	if elapsed >= 400*time.Millisecond {
		t.Fatalf("expected per-channel timeout ~120ms, took %s", elapsed)
	}
}

func TestDeliverEvent_ConcurrentWorkersEnforceDedupCooldownAndBudget(t *testing.T) {
	t.Parallel()
	cfg := &types.Config{
		MarketPulse: types.MarketPulseConfig{MaxAlertsPerDay: 1},
	}
	p := NewPipeline(cfg, nil)
	p.hints = nil
	p.dedupWindowSeconds = 0 // isolate in-flight symbol cooldown and market budget
	p.symbolCooldownSeconds = 3600

	ch := &fakeAlertChannel{delay: 60 * time.Millisecond}
	p.dingTalk = ch

	var wg sync.WaitGroup
	start := make(chan struct{})
	// 4 concurrent workers sending the SAME symbol with distinct event types.
	eventTypes := []string{"price_velocity", "volume_spike", "open_interest_change", "funding_rate_anomaly"}
	for _, et := range eventTypes {
		et := et
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			p.deliverEvent(context.Background(), annotateEvent(types.AnomalyEvent{
				Symbol:    "SOL/USDT:USDT",
				EventType: et,
				Severity:  types.SeverityHigh,
				Data:      map[string]any{"change_pct": 2.0, "price_to": 100.0},
			}, "okx"))
		}()
	}
	close(start)
	wg.Wait()
	if got := ch.calls.Load(); got != 1 {
		t.Fatalf("concurrent same-symbol deliveries must enforce cooldown, got %d sends", got)
	}

	// 4 concurrent workers sending routine market alerts with budget=1.
	ch.calls.Store(0)
	start = make(chan struct{})
	dirs := []string{"up", "down", "flat", "rebound"}
	for _, dir := range dirs {
		dir := dir
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			p.deliverEvent(context.Background(), annotateEvent(types.AnomalyEvent{
				Symbol:    "MARKET",
				EventType: "market_impulse",
				Severity:  types.SeverityHigh,
				Data:      map[string]any{"direction": dir},
			}, "okx"))
		}()
	}
	close(start)
	wg.Wait()
	if got := ch.calls.Load(); got != 1 {
		t.Fatalf("concurrent market deliveries must enforce budget=1, got %d sends", got)
	}
}

func TestDeliveryQueue_PriorityAndOverflow(t *testing.T) {
	t.Parallel()
	p := NewPipeline(&types.Config{}, nil)
	buf := &syncTestLogBuffer{}
	p.log = slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	q := newDeliveryQueue(2)
	// Fill normal queue.
	if !p.enqueueDelivery(q, types.AnomalyEvent{Symbol: "A", EventType: "price_velocity"}) {
		t.Fatal("first normal enqueue failed")
	}
	if !p.enqueueDelivery(q, types.AnomalyEvent{Symbol: "B", EventType: "price_velocity"}) {
		t.Fatal("second normal enqueue failed")
	}
	// Overflow normal queue: must drop non-blockingly and log WARN.
	if p.enqueueDelivery(q, types.AnomalyEvent{Symbol: "C", EventType: "price_velocity"}) {
		t.Fatal("expected normal overflow drop")
	}
	if q.dropped.Load() != 1 || !strings.Contains(buf.String(), "delivery queue full, dropping event") {
		t.Fatalf("expected drop counter=1 and WARN log, dropped=%d logs=%s", q.dropped.Load(), buf.String())
	}

	// Operational and market_stress alerts bypass normal overflow into q.high.
	if !p.enqueueDelivery(q, types.AnomalyEvent{Symbol: "MARKET", EventType: "market_data_stale"}) {
		t.Fatal("operational event must enqueue")
	}
	if !p.enqueueDelivery(q, types.AnomalyEvent{Symbol: "MARKET", EventType: "market_stress"}) {
		t.Fatal("market_stress event must enqueue")
	}
	if len(q.high) != 2 {
		t.Fatalf("expected 2 high-priority events queued, got %d", len(q.high))
	}

	// Worker must drain high-priority alerts before normal events.
	ch := &fakeAlertChannel{}
	var orderMu sync.Mutex
	var order []string
	fourDelivered := make(chan struct{})
	var fourOnce sync.Once
	p.dingTalk = &orderCapturingChannel{
		fakeAlertChannel: ch,
		onEvent: func(e types.AlertEvent) {
			orderMu.Lock()
			order = append(order, e.Event)
			doneNow := len(order) >= 4
			orderMu.Unlock()
			if doneNow {
				fourOnce.Do(func() { close(fourDelivered) })
			}
		},
	}
	p.cfg.DataManager.DeliveryWorkers = 1
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.runDeliveryPool(ctx, q)
	}()
	select {
	case <-fourDelivered:
	case <-time.After(2 * time.Second):
	}
	cancel()
	<-done
	orderMu.Lock()
	defer orderMu.Unlock()
	if len(order) != 4 || order[0] != "market_data_stale" || order[1] != "market_stress" {
		t.Fatalf("expected high-priority alerts delivered first, got order=%v", order)
	}
}

type orderCapturingChannel struct {
	*fakeAlertChannel
	onEvent func(types.AlertEvent)
}

func (o *orderCapturingChannel) SendEvent(ctx context.Context, evt types.AlertEvent) error {
	o.onEvent(evt)
	return o.fakeAlertChannel.SendEvent(ctx, evt)
}

func TestDeliveryBurst_NoAggregatorStallOrDetectorDrops(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		DataManager: types.DataManagerConfig{
			DeliveryWorkers:        8,
			DeliveryQueueSize:      256,
			DeliveryTimeoutSeconds: 3,
		},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 0,
			MaxNoticesPerDay:      0,
			EventDedupSeconds:     0,
		},
	}
	suppress := false
	cfg.Notice.SuppressInsideBox = &suppress

	p := NewPipeline(cfg, nil)
	p.hints = nil
	p.dedupWindowSeconds = 0
	p.symbolCooldownSeconds = 0
	p.cfg.Exchanges.Primary = "mock"

	// Artificial 2-second delays on FetchOHLCV, Telegram, and DingTalk.
	p.exchanges["mock"] = newNoticeFetchMockExchange(2 * time.Second)
	p.tg = &fakeAlertChannel{delay: 2 * time.Second}
	p.dingTalk = &fakeAlertChannel{delay: 2 * time.Second}

	q := newDeliveryQueue(p.deliveryQueueSize())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Two 64-slot channels mirroring VolumeSpikeDetector and PriceVelocityDetector buffers.
	volCh := make(chan types.AnomalyEvent, 64)
	velCh := make(chan types.AnomalyEvent, 64)

	aggDone := make(chan struct{})
	go func() {
		defer close(aggDone)
		p.eventAggregatorQueue(ctx, []eventSource{
			{ch: volCh, origin: "mock"},
			{ch: velCh, origin: "mock"},
		}, q)
	}()

	poolDone := make(chan struct{})
	go func() {
		defer close(poolDone)
		p.runDeliveryPool(ctx, q)
	}()

	// Wait for mergeChannels/eventAggregatorQueue to start draining before bursting 200 events.
	warmup := types.AnomalyEvent{
		Symbol:    "WARMUP/USDT:USDT",
		EventType: "volume_spike",
		Severity:  types.SeverityHigh,
		EventID:   "burst-warmup",
		Timestamp: float64(time.Now().Unix()),
		Data:      map[string]any{"price": 100.0, "price_to": 100.0, "ratio": 7.0, "change_pct": 2.5},
	}
	volCh <- warmup
	waitTick := time.NewTicker(time.Millisecond)
	waitTimer := time.NewTimer(time.Second)
	for len(volCh) > 0 {
		select {
		case <-waitTick.C:
		case <-waitTimer.C:
			waitTick.Stop()
			t.Fatal("eventAggregator did not start draining volCh")
		}
	}
	waitTick.Stop()
	waitTimer.Stop()

	// Emit 200 anomaly events rapidly while external endpoints are stalled for 2s.
	droppedOnDetector := 0
	start := time.Now()
	paceTick := time.NewTicker(time.Millisecond)
	defer paceTick.Stop()
	for i := 0; i < 200; i++ {
		et := "volume_spike"
		dst := volCh
		if i%2 == 1 {
			et = "price_velocity"
			dst = velCh
		}
		evt := types.AnomalyEvent{
			Symbol:    fmt.Sprintf("BURST%03d/USDT:USDT", i),
			EventType: et,
			Severity:  types.SeverityHigh,
			EventID:   fmt.Sprintf("burst-%d", i),
			Timestamp: float64(time.Now().Unix()),
			Data:      map[string]any{"price": 100.0, "price_to": 100.0, "ratio": 7.0, "change_pct": 2.5},
		}
		select {
		case dst <- evt:
		default:
			droppedOnDetector++
		}
		if i%16 == 15 {
			<-paceTick.C
		}
	}
	close(volCh)
	close(velCh)

	select {
	case <-aggDone:
	case <-time.After(1 * time.Second):
		t.Fatal("eventAggregator stalled waiting on slow delivery workers")
	}
	elapsed := time.Since(start)
	if droppedOnDetector != 0 {
		t.Fatalf("expected 0 dropped detector events, got %d", droppedOnDetector)
	}
	if q.dropped.Load() != 0 {
		t.Fatalf("expected 0 dropped queue events, got %d", q.dropped.Load())
	}
	if elapsed >= 1*time.Second {
		t.Fatalf("expected burst ingestion < 1s despite 2s endpoint delays, took %s", elapsed)
	}

	cancel()
	<-poolDone
}
