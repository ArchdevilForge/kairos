package deskapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

func readWSFrame(t *testing.T, ctx context.Context, conn *websocket.Conn) map[string]any {
	t.Helper()
	rCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, raw, err := conn.Read(rCtx)
	if err != nil {
		t.Fatalf("read ws frame: %v", err)
	}
	var msg map[string]any
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatalf("unmarshal ws frame %q: %v", string(raw), err)
	}
	return msg
}

func TestWSHubObserverAndBroadcastHelpers(t *testing.T) {
	store := newTestCacheStore(t)
	srv := NewServer(nil, store, "tok")
	defer srv.Close()

	// Seed klineMem so onUpstreamKline exercises upsertOne + markBarsCacheFetched.
	srv.klineMem.put("bybit", "BTC/USDT:USDT", "15m", []types.Candle{
		{Timestamp: 1700000000, Open: 60000, High: 60500, Low: 59800, Close: 60200, Volume: 100, QuoteVol: 6020000},
	})

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer tok"}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	// 1. Invalid JSON produces an error frame.
	if err := conn.Write(ctx, websocket.MessageText, []byte("{not-json")); err != nil {
		t.Fatalf("write invalid json: %v", err)
	}
	errFrame := readWSFrame(t, ctx, conn)
	if errFrame["type"] != "error" || errFrame["message"] == "" {
		t.Fatalf("expected error frame, got %+v", errFrame)
	}

	// 2. Subscribe to symbol without TFs first to avoid upstream network dials, then test subscribed.subs.
	subReq := `{"type":"subscribe","subs":[{"symbol":"BTCUSDT","tfs":[]}]}`
	if err := conn.Write(ctx, websocket.MessageText, []byte(subReq)); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}
	subFrame := readWSFrame(t, ctx, conn)
	if subFrame["type"] != "subscribed" || subFrame["symbol"] != "BTC/USDT:USDT" {
		t.Fatalf("unexpected subscribed frame: %+v", subFrame)
	}
	subs, ok := subFrame["subs"].([]any)
	if !ok || len(subs) != 1 {
		t.Fatalf("expected subs array with 1 entry, got %+v", subFrame["subs"])
	}

	// Register kline subscription directly on client so we can test kline/bars_updated without live WS dials.
	srv.wsHub.mu.Lock()
	var activeClient *wsClient
	for c := range srv.wsHub.clients {
		activeClient = c
	}
	srv.wsHub.mu.Unlock()
	if activeClient == nil {
		t.Fatal("expected connected ws client in hub")
	}
	activeClient.subMu.Lock()
	activeClient.subKlines[klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}] = true
	activeClient.subMu.Unlock()

	if !activeClient.wantsSymbol("BTC/USDT:USDT") || !activeClient.wantsKline("BTC/USDT:USDT", "15m") {
		t.Fatal("expected wantsSymbol and wantsKline to be true")
	}

	// 3. Test Observer callbacks: OnTicker (and throttle), OnPulse (up/down), OnAnomaly, OnNotice, OnKlineBatch.
	obs := srv.Observer()
	px := 61234.5
	chg := 2.5
	vol := 1.2e9
	oi := 5e8
	fr := 0.0001
	obs.OnTicker("bybit", types.Ticker{
		Symbol:       "BTC/USDT:USDT",
		LastPrice:    &px,
		ChangePct:    &chg,
		QuoteVolume:  &vol,
		OpenInterest: &oi,
		FundingRate:  &fr,
	})
	// Second immediate ticker is throttled.
	obs.OnTicker("bybit", types.Ticker{Symbol: "BTC/USDT:USDT", LastPrice: &px})

	obs.OnPulse(engine.MarketPulseView{
		State:        types.MarketStateImpulseUp,
		UpdatedAt:    1700000100,
		SeasonRegime: types.SeasonRegimeSummer,
		Snapshot: types.MarketSnapshot{
			DataOK:           true,
			MedianReturn60s:  0.45,
			MedianReturn300s: 0.9,
			MedianZ60s:       2.1,
			UpBreadth60s:     0.75,
			DownBreadth60s:   0.15,
		},
	})
	obs.OnAnomaly(types.AnomalyEvent{
		Symbol:    "BTC/USDT:USDT",
		EventType: "volume_surge",
		Severity:  types.SeverityHigh,
		Data:      map[string]any{"volume_ratio": 3.2},
		Timestamp: 1700000101,
		Exchange:  "bybit",
		EventID:   "evt-1",
	})
	obs.OnNotice(types.Notice{
		SchemaVersion:  "kairos.notice.v1",
		NoticeID:       "not-1",
		CreatedAt:      time.Unix(1700000100, 0).UTC(),
		Symbol:         "BTC/USDT:USDT",
		DeliveryStatus: types.NoticeStatusSent,
		TriggerFacts:   types.NoticeTriggerFacts{EventType: "volume_surge", FactSummary: "3.2x vol"},
		Env:            types.NoticeEnvTags{BoxState: types.NoticeBoxOutside},
		Disclaimer:     "read-only alert",
	})
	obs.OnKlineBatch("bybit", "ETH/USDT:USDT", "15m", []types.Candle{
		{Timestamp: 1700000000, Open: 3000, High: 3050, Low: 2990, Close: 3020, Volume: 50, QuoteVol: 151000},
	})

	// 4. Test broadcastBarsUpdated, onUpstreamKline (both open and closed), broadcastAccountUpdated, broadcastCatalogUpdated.
	srv.wsHub.broadcastBarsUpdated("BTC/USDT:USDT", "15m", []Bar{
		{Time: 1700000000, Open: 60000, High: 60500, Low: 59800, Close: 60200, Volume: 100, QuoteVol: 6020000},
	})
	srv.wsHub.onUpstreamKline("bybit", "BTC/USDT:USDT", "15m", types.Candle{
		Timestamp: 1700000900, Open: 60200, High: 60800, Low: 60100, Close: 60700, Volume: 120, QuoteVol: 7284000,
	}, true)
	// Non-closed update for same timestamp should preserve closed=true in coalescing buffer.
	coalesceClient := &wsClient{klines: make(map[klineSubKey]wsKlineMsg)}
	kKey := klineSubKey{symbol: "BTC/USDT:USDT", tf: "15m"}
	coalesceClient.enqueueKline(kKey, wsKlineMsg{
		Type:   "kline",
		Symbol: "BTC/USDT:USDT",
		TF:     "15m",
		Bar:    Bar{Time: 1700000900, Open: 60200, High: 60800, Low: 60100, Close: 60700, Volume: 120, QuoteVol: 7284000},
		Closed: true,
	})
	coalesceClient.enqueueKline(kKey, wsKlineMsg{
		Type:   "kline",
		Symbol: "BTC/USDT:USDT",
		TF:     "15m",
		Bar:    Bar{Time: 1700000900, Open: 60200, High: 60800, Low: 60100, Close: 60750, Volume: 125, QuoteVol: 7500000},
		Closed: false,
	})
	if got := coalesceClient.klines[kKey]; !got.Closed || got.Bar.Close != 60750 {
		t.Fatalf("expected coalesced kline to preserve closed=true and latest bar, got %+v", got)
	}
	srv.wsHub.broadcastAccountUpdated(
		AccountStatusView{Exchange: "bybit", Configured: true, APIKeyMasked: "abc***xyz", WalletBalanceUSD: 1000},
		[]cache.OpenPosition{{Exchange: "bybit", Symbol: "BTC/USDT:USDT", PositionSide: "BOTH", MarginMode: "cross", Leverage: 5, Qty: 0.1, EntryPrice: 60000, MarkPrice: 60700, UpdatedAt: 1700000900}},
		1, 2,
	)
	srv.wsHub.broadcastCatalogUpdated(
		[]string{"BTC/USDT:USDT"},
		[]exchange.TradableInstrument{{Symbol: "BTC/USDT:USDT"}},
	)

	// Collect all expected frame types from the client connection.
	seen := make(map[string]map[string]any)
	wantTypes := []string{"ticker", "pulse", "anomaly", "notice", "bars_updated", "kline", "account_updated", "catalog_updated"}
	deadline := time.Now().Add(4 * time.Second)
	for len(seen) < len(wantTypes) && time.Now().Before(deadline) {
		frame := readWSFrame(t, ctx, conn)
		if tp, ok := frame["type"].(string); ok {
			seen[tp] = frame
		}
	}
	for _, wt := range wantTypes {
		if _, ok := seen[wt]; !ok {
			t.Errorf("missing expected WS frame type %q; got types: %v", wt, seen)
		}
	}
	if kl, ok := seen["kline"]; ok {
		if closed, _ := kl["closed"].(bool); !closed {
			t.Errorf("expected coalesced kline to preserve closed=true, got %+v", kl)
		}
	}
	if bars, ok := srv.klineMem.get("bybit", "ETH/USDT:USDT", "15m", 10); !ok || len(bars) != 1 {
		t.Fatalf("expected OnKlineBatch to populate klineMem, got ok=%v len=%d", ok, len(bars))
	}
}
