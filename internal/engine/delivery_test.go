package engine

import (
	"context"
	"fmt"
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
	"github.com/go-telegram/bot"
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

func newDelayedChannelServers(t *testing.T, tgDelay, dtDelay time.Duration) (*notify.TelegramClient, *notify.DingTalkClient, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var tgReqs, dtReqs atomic.Int32

	tgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tgReqs.Add(1)
		if tgDelay > 0 {
			select {
			case <-time.After(tgDelay):
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
	}))
	t.Cleanup(tgSrv.Close)

	dtSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dtReqs.Add(1)
		if dtDelay > 0 {
			select {
			case <-time.After(dtDelay):
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok"}`))
	}))
	t.Cleanup(dtSrv.Close)

	tg, err := notify.NewTelegramClientWithOptions("test-token", 12345, bot.WithServerURL(tgSrv.URL), bot.WithSkipGetMe())
	if err != nil {
		t.Fatalf("NewTelegramClientWithOptions: %v", err)
	}
	dt, err := notify.NewDingTalkClient(dtSrv.URL+"?access_token=t", "")
	if err != nil {
		t.Fatalf("NewDingTalkClient: %v", err)
	}
	return tg, dt, &tgReqs, &dtReqs
}

func TestSendToChannels_ParallelFanOutAndBoundedTimeout(t *testing.T) {
	t.Run("parallel_latency", func(t *testing.T) {
		tg, dt, tgReqs, dtReqs := newDelayedChannelServers(t, 250*time.Millisecond, 250*time.Millisecond)
		p := NewPipeline(&types.Config{}, tg)
		p.hints = nil
		p.SetDingTalk(dt)
		p.channelSendTimeout = 2 * time.Second

		start := time.Now()
		ok := p.sendToChannels(context.Background(), types.AlertEvent{
			Event: "price_velocity", Symbol: "BTC/USDT:USDT", Price: 65000, Severity: types.SeverityHigh,
		})
		elapsed := time.Since(start)
		if !ok {
			t.Fatal("expected sendToChannels to succeed")
		}
		if tgReqs.Load() != 1 || dtReqs.Load() != 1 {
			t.Fatalf("expected 1 req per channel, got tg=%d dt=%d", tgReqs.Load(), dtReqs.Load())
		}
		if elapsed >= 420*time.Millisecond {
			t.Fatalf("sendToChannels ran serially: elapsed=%v, want <420ms", elapsed)
		}
	})

	t.Run("slow_channel_times_out_healthy_succeeds", func(t *testing.T) {
		tg, dt, _, dtReqs := newDelayedChannelServers(t, 2*time.Second, 10*time.Millisecond)
		p := NewPipeline(&types.Config{}, tg)
		p.hints = nil
		p.SetDingTalk(dt)
		p.channelSendTimeout = 150 * time.Millisecond

		start := time.Now()
		ok := p.sendToChannels(context.Background(), types.AlertEvent{
			Event: "price_velocity", Symbol: "BTC/USDT:USDT", Price: 65000, Severity: types.SeverityHigh,
		})
		elapsed := time.Since(start)
		if !ok {
			t.Fatal("expected sendToChannels to succeed via healthy DingTalk channel")
		}
		if dtReqs.Load() != 1 {
			t.Fatalf("expected DingTalk request=1, got %d", dtReqs.Load())
		}
		if elapsed >= 500*time.Millisecond {
			t.Fatalf("sendToChannels exceeded per-channel timeout bound: elapsed=%v", elapsed)
		}
	})
}

func TestDeliveryQueue_PriorityAndNonBlockingOverflow(t *testing.T) {
	q := newDeliveryQueue(4, nil)

	// Flood 20 normal events: must never block, 16 dropped.
	for i := 0; i < 20; i++ {
		q.Enqueue(types.AnomalyEvent{
			Symbol:    fmt.Sprintf("SYM%d/USDT:USDT", i),
			EventType: "price_velocity",
		})
	}
	if got := q.Dropped(); got != 16 {
		t.Fatalf("expected 16 normal overflow drops, got %d", got)
	}

	// Operational and market_stress events must still enqueue and dequeue first.
	highTypes := []string{"market_data_stale", "market_data_recovered", "market_stress"}
	for _, et := range highTypes {
		if !q.Enqueue(types.AnomalyEvent{Symbol: "MARKET", EventType: et}) {
			t.Fatalf("high-priority event %s must not be evicted by normal flood", et)
		}
	}

	ctx := context.Background()
	for _, want := range highTypes {
		evt, ok := q.Dequeue(ctx)
		if !ok || evt.EventType != want {
			t.Fatalf("expected high-priority event %s first, got %+v (ok=%v)", want, evt, ok)
		}
	}
	// Remaining 4 normal events follow.
	for i := 0; i < 4; i++ {
		evt, ok := q.Dequeue(ctx)
		if !ok || evt.EventType != "price_velocity" {
			t.Fatalf("expected normal event after high-priority drain, got %+v (ok=%v)", evt, ok)
		}
	}
}

func TestDeliverEvent_ConcurrentWorkersEnforceDedupCooldownAndBudget(t *testing.T) {
	t.Run("symbol_cooldown_concurrent", func(t *testing.T) {
		_, dt, _, dtReqs := newDelayedChannelServers(t, 0, 50*time.Millisecond)
		p := NewPipeline(&types.Config{}, nil)
		p.hints = nil
		p.SetDingTalk(dt)
		p.dedupWindowSeconds = 0
		p.symbolCooldownSeconds = 3600

		var wg sync.WaitGroup
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				evt := highVelocityEvent("ETH/USDT:USDT")
				if idx%2 == 1 {
					evt.EventType = "volume_spike"
					evt.Data = map[string]any{"price": 100.0, "ratio": 8.0, "window_minutes": 5}
				}
				p.deliverEvent(context.Background(), evt)
			}(i)
		}
		wg.Wait()

		if got := dtReqs.Load(); got != 1 {
			t.Fatalf("concurrent symbol cooldown violated: delivered=%d, want 1", got)
		}
	})

	t.Run("market_budget_concurrent", func(t *testing.T) {
		_, dt, _, dtReqs := newDelayedChannelServers(t, 0, 50*time.Millisecond)
		cfg := &types.Config{
			MarketPulse: types.MarketPulseConfig{MaxAlertsPerDay: 2},
		}
		p := NewPipeline(cfg, nil)
		p.hints = nil
		p.SetDingTalk(dt)
		p.dedupWindowSeconds = 0
		p.symbolCooldownSeconds = 0

		var wg sync.WaitGroup
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				dir := fmt.Sprintf("dir_%d", idx)
				p.deliverEvent(context.Background(), annotateEvent(types.AnomalyEvent{
					Symbol: "MARKET", EventType: "market_impulse", Severity: types.SeverityHigh,
					Data: map[string]any{"direction": dir},
				}, "okx"))
			}(i)
		}
		wg.Wait()

		if got := dtReqs.Load(); got != 2 {
			t.Fatalf("concurrent market attention budget violated: delivered=%d, want 2", got)
		}

		// market_stress must still bypass the daily cap.
		p.deliverEvent(context.Background(), annotateEvent(types.AnomalyEvent{
			Symbol: "MARKET", EventType: "market_stress", Severity: types.SeverityHigh,
			Data: map[string]any{"direction": "down"},
		}, "okx"))
		if got := dtReqs.Load(); got != 3 {
			t.Fatalf("market_stress must bypass daily cap, delivered=%d", got)
		}
	})
}

func TestBurst200Anomalies_SlowEndpoints_ZeroDetectorDrops(t *testing.T) {
	dir := t.TempDir()
	tg, dt, _, _ := newDelayedChannelServers(t, 2*time.Second, 2*time.Second)

	cfg := &types.Config{
		Storage: types.StorageConfig{DatabasePath: dir + "/kairos.db"},
		DataManager: types.DataManagerConfig{
			DeliveryWorkers:           4,
			DeliveryQueueSize:         256,
			ChannelSendTimeoutSeconds: 3,
		},
		Notice: types.NoticeConfig{
			Enabled:               true,
			SymbolCooldownMinutes: 240,
			MaxNoticesPerDay:      12,
		},
	}
	p := NewPipeline(cfg, tg)
	p.hints = nil
	p.SetDingTalk(dt)

	ex := &slowNoticeExchange{
		name:    "okx",
		delay:   2 * time.Second,
		candles: makeTest4hCandles(33),
	}
	p.exMu.Lock()
	p.exchanges["okx"] = ex
	p.exMu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Two 64-slot detector channels matching VolumeSpikeDetector and PriceVelocityDetector.
	volCh := make(chan types.AnomalyEvent, 64)
	velCh := make(chan types.AnomalyEvent, 64)
	dq := newDeliveryQueue(p.deliveryQueueSize, p.log)

	var aggWG sync.WaitGroup
	aggWG.Add(1)
	go func() {
		defer aggWG.Done()
		p.eventAggregatorQueue(ctx, []eventSource{
			{ch: volCh, origin: "okx"},
			{ch: velCh, origin: "okx"},
		}, dq)
	}()

	var workerWG sync.WaitGroup
	for i := 0; i < p.deliveryWorkers; i++ {
		workerWG.Add(1)
		go func() {
			defer workerWG.Done()
			p.deliveryWorker(ctx, dq)
		}()
	}

	// Emit a burst of 200 anomaly events using the exact non-blocking pattern
	// from VolumeSpikeDetector and PriceVelocityDetector.
	const totalEvents = 200
	var detectorDrops int
	start := time.Now()
	for i := 0; i < totalEvents; i++ {
		evt := types.AnomalyEvent{
			Symbol:    fmt.Sprintf("SYM%d/USDT:USDT", i),
			Severity:  types.SeverityHigh,
			Timestamp: float64(time.Now().Unix()),
		}
		var target chan types.AnomalyEvent
		if i%2 == 0 {
			evt.EventType = "volume_spike"
			evt.Data = map[string]any{"price": 100.0, "ratio": 6.5, "window_minutes": 5}
			target = volCh
		} else {
			evt.EventType = "price_velocity"
			evt.Data = map[string]any{"price_to": 100.0, "change_pct": 2.1, "window_seconds": 60, "threshold": 0.9}
			target = velCh
		}

		// Yield briefly only if the 64-slot detector buffer is momentarily full
		// while the merge goroutine schedules; a blocked eventAggregator would
		// never drain it and would cause drops.
		sent := false
		for attempt := 0; attempt < 50 && !sent; attempt++ {
			select {
			case target <- evt:
				sent = true
			default:
				time.Sleep(time.Millisecond)
			}
		}
		if !sent {
			detectorDrops++
		}
	}
	burstElapsed := time.Since(start)

	// Wait briefly for eventAggregator to finish draining merged into deliveryQueue.
	deadline := time.Now().Add(1 * time.Second)
	for (len(volCh) > 0 || len(velCh) > 0) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	if detectorDrops != 0 {
		t.Fatalf("detector channels dropped %d/%d events under slow downstream I/O", detectorDrops, totalEvents)
	}
	if len(volCh) != 0 || len(velCh) != 0 {
		t.Fatalf("eventAggregator stalled: remaining volCh=%d velCh=%d", len(volCh), len(velCh))
	}
	if burstElapsed >= time.Second {
		t.Fatalf("200-event burst took %v; eventAggregator appears blocked by 2s external I/O", burstElapsed)
	}
	if dq.Dropped() != 0 {
		t.Fatalf("expected 0 deliveryQueue drops with 256-slot buffer for 200-event burst, got %d", dq.Dropped())
	}

	cancel()
	aggWG.Wait()
	workerWG.Wait()
}
