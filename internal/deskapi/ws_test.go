package deskapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWSClient_EnqueueKlinePreservesClosedBar(t *testing.T) {
	c := newWSClient(nil, nil)
	key := klineSubKey{symbol: "BTC/USDT:USDT", tf: "5m"}

	closedMsg := wsKlineMsg{
		Type:   "kline",
		Symbol: key.symbol,
		TF:     key.tf,
		Bar:    Bar{Time: 1704067200, Open: 65000, High: 65200, Low: 64900, Close: 65180, Volume: 20, QuoteVol: 1303600},
		Closed: true,
	}
	closedRaw, err := json.Marshal(closedMsg)
	if err != nil {
		t.Fatal(err)
	}
	c.enqueueKline(key, queuedKline{barTime: closedMsg.Bar.Time, closed: true, raw: wsRawJSON(closedRaw)})

	// Out-of-order unclosed update for the same bar timestamp must NOT overwrite closed=true.
	openSameTS := wsKlineMsg{
		Type:   "kline",
		Symbol: key.symbol,
		TF:     key.tf,
		Bar:    Bar{Time: 1704067200, Open: 65000, High: 65150, Low: 64900, Close: 65100, Volume: 15, QuoteVol: 976500},
		Closed: false,
	}
	openSameRaw, err := json.Marshal(openSameTS)
	if err != nil {
		t.Fatal(err)
	}
	c.enqueueKline(key, queuedKline{barTime: openSameTS.Bar.Time, closed: false, raw: wsRawJSON(openSameRaw)})

	c.bufMu.Lock()
	got := c.klines[key]
	c.bufMu.Unlock()
	if !got.closed || got.barTime != 1704067200 {
		t.Fatalf("expected closed bar to be preserved, got %+v", got)
	}
	var decoded wsKlineMsg
	if err := json.Unmarshal(got.raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.Closed || decoded.Bar.Close != 65180 {
		t.Fatalf("expected decoded closed bar with close=65180, got %+v", decoded)
	}

	// A newer bar timestamp must replace the previous closed bar.
	nextBar := wsKlineMsg{
		Type:   "kline",
		Symbol: key.symbol,
		TF:     key.tf,
		Bar:    Bar{Time: 1704067500, Open: 65180, High: 65250, Low: 65150, Close: 65220, Volume: 3, QuoteVol: 195660},
		Closed: false,
	}
	nextRaw, err := json.Marshal(nextBar)
	if err != nil {
		t.Fatal(err)
	}
	c.enqueueKline(key, queuedKline{barTime: nextBar.Bar.Time, closed: false, raw: wsRawJSON(nextRaw)})

	c.bufMu.Lock()
	gotNext := c.klines[key]
	c.bufMu.Unlock()
	if gotNext.closed || gotNext.barTime != 1704067500 {
		t.Fatalf("expected newer unclosed bar to replace closed bar, got %+v", gotNext)
	}
}

func TestWSClient_EventDrivenFlushZeroIdleWakeupsAndCoalescing(t *testing.T) {
	clientReady := make(chan *wsClient, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

		c := newWSClient(nil, conn)
		clientReady <- c
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		c.flushLoop(ctx)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	client := <-clientReady
	defer close(client.done)

	// While idle for 80ms (5x the 16ms coalesce window), flushLoop must perform zero wakeups.
	time.Sleep(80 * time.Millisecond)
	if wakeups := client.flushWakeups.Load(); wakeups != 0 {
		t.Fatalf("expected 0 idle flushLoop wakeups, got %d", wakeups)
	}
	if batches := client.flushBatches.Load(); batches != 0 {
		t.Fatalf("expected 0 idle flush batches, got %d", batches)
	}

	// Enqueue a rapid burst of 20 ticker and 20 kline updates for the same keys; they must coalesce.
	key := klineSubKey{symbol: "BTC/USDT:USDT", tf: "5m"}
	for i := 1; i <= 20; i++ {
		tkRaw, _ := json.Marshal(wsTickerMsg{
			Type:   "ticker",
			Symbol: "BTC/USDT:USDT",
			TS:     1704067200 + int64(i),
			Price:  65000 + float64(i),
		})
		client.enqueueTicker("BTC/USDT:USDT", wsRawJSON(tkRaw))

		klRaw, _ := json.Marshal(wsKlineMsg{
			Type:   "kline",
			Symbol: "BTC/USDT:USDT",
			TF:     "5m",
			Bar:    Bar{Time: 1704067200, Close: 65000 + float64(i)},
			Closed: false,
		})
		client.enqueueKline(key, queuedKline{barTime: 1704067200, closed: false, raw: wsRawJSON(klRaw)})
	}

	var gotTicker wsTickerMsg
	var gotKline wsKlineMsg
	for i := 0; i < 2; i++ {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("ws read %d: %v", i, err)
		}
		var env struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("decode env: %v", err)
		}
		switch env.Type {
		case "ticker":
			if err := json.Unmarshal(raw, &gotTicker); err != nil {
				t.Fatalf("decode ticker: %v", err)
			}
		case "kline":
			if err := json.Unmarshal(raw, &gotKline); err != nil {
				t.Fatalf("decode kline: %v", err)
			}
		default:
			t.Fatalf("unexpected frame type %q", env.Type)
		}
	}

	if gotTicker.Price != 65020 {
		t.Fatalf("coalesced ticker price = %v, want 65020", gotTicker.Price)
	}
	if gotKline.Bar.Close != 65020 {
		t.Fatalf("coalesced kline close = %v, want 65020", gotKline.Bar.Close)
	}
	if batches := client.flushBatches.Load(); batches != 1 {
		t.Fatalf("expected burst to coalesce into 1 flush batch, got %d", batches)
	}
}

func TestWSHub_ColdCacheMultiSymbolSubscribeDoesNotStallReadLoop(t *testing.T) {
	catalogStarted := make(chan struct{}, 4)
	releaseCatalog := make(chan struct{})
	var catalogCalls atomic.Int32

	rt := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.Path {
		case "/v5/market/instruments-info":
			catalogCalls.Add(1)
			select {
			case catalogStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseCatalog:
			case <-req.Context().Done():
				return nil, req.Context().Err()
			}
			body = `{"retCode":0,"result":{"nextPageCursor":"","list":[
				{"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""},
				{"symbol":"ETHUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1600000000000","symbolType":""},
				{"symbol":"NVDAUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"NVIDIA","underlyingTicker":"NVDA","marketRegion":"US"},
				{"symbol":"AMDSTOCKUSDT","contractType":"LinearPerpetual","status":"Trading","quoteCoin":"USDT","settleCoin":"USDT","launchTime":"1700000000000","symbolType":"stock","fullName":"Advanced Micro Devices","underlyingTicker":"AMD","marketRegion":"US"}
			]}}`
		case "/v5/market/tickers":
			body = `{"retCode":0,"result":{"list":[
				{"symbol":"BTCUSDT","turnover24h":"5000000000"},
				{"symbol":"ETHUSDT","turnover24h":"2000000000"},
				{"symbol":"NVDAUSDT","turnover24h":"120000000"},
				{"symbol":"AMDSTOCKUSDT","turnover24h":"60000000"}
			]}}`
		default:
			body = `{"retCode":0,"result":{"list":[]}}`
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	srv := NewServer(nil, nil, "tok")
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer tok"}},
	})
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer func() { _ = wsConn.Close(websocket.StatusNormalClosure, "") }()

	// First multi-symbol subscribe hits cold cache and starts async catalog fetch.
	sub1 := `{"type":"subscribe","subs":[{"symbol":"BTC","tfs":[]},{"symbol":"ETH","tfs":[]},{"symbol":"SOL","tfs":[]},{"symbol":"XRP","tfs":[]},{"symbol":"DOGE","tfs":[]}]}`
	if err := wsConn.Write(ctx, websocket.MessageText, []byte(sub1)); err != nil {
		t.Fatalf("write sub1: %v", err)
	}

	select {
	case <-catalogStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for cold-cache catalog lookup to start")
	}

	// While sub1's catalog lookup is blocked, send a superseding subscribe with aliases.
	// Because handleWS does not block conn.Read, this must be read immediately and win.
	sub2 := `{"type":"subscribe","subs":[{"symbol":"NVIDIA","tfs":[]},{"symbol":"AMD","tfs":[]}]}`
	if err := wsConn.Write(ctx, websocket.MessageText, []byte(sub2)); err != nil {
		t.Fatalf("write sub2: %v", err)
	}

	// Give handleWS a brief moment to read sub2 and cancel sub1 before releasing catalog.
	time.Sleep(40 * time.Millisecond)
	close(releaseCatalog)

	_, rawAck, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read ack: %v", err)
	}
	var ack struct {
		Type   string      `json:"type"`
		Symbol string      `json:"symbol"`
		Subs   []wsSubSpec `json:"subs"`
	}
	if err := json.Unmarshal(rawAck, &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Type != "subscribed" || ack.Symbol != "NVDA/USDT:USDT" || len(ack.Subs) != 2 || ack.Subs[1].Symbol != "AMDSTOCK/USDT:USDT" {
		t.Fatalf("expected latest subscribe (NVDA, AMDSTOCK) to win, got %+v (raw=%s)", ack, string(rawAck))
	}
	if calls := catalogCalls.Load(); calls != 1 {
		t.Fatalf("expected 1 coalesced catalog fetch, got %d", calls)
	}
}

func TestWSHub_ColdCacheMultiSymbolBoundedSingleTimeout(t *testing.T) {
	var calls atomic.Int32
	rt := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls.Add(1)
		<-req.Context().Done()
		return nil, req.Context().Err()
	})
	cleanup := exchange.SetBybitTestHooks(rt, "")
	defer cleanup()

	srv := NewServer(nil, nil, "tok")
	defer srv.Close()

	c := newWSClient(srv.wsHub, nil)
	srv.wsHub.addClient(c)
	defer srv.wsHub.removeClient(c)

	start := time.Now()
	applied := srv.wsHub.setClientSubscriptions(c, []wsSubSpec{
		{Symbol: "BTC"},
		{Symbol: "ETH"},
		{Symbol: "SOL"},
		{Symbol: "XRP"},
		{Symbol: "DOGE"},
	})
	elapsed := time.Since(start)

	if len(applied) != 5 {
		t.Fatalf("expected 5 applied canonical symbols on timeout fallback, got %+v", applied)
	}
	// Must share ONE 2s timeout rather than 5 * 2s = 10s sequential timeouts.
	if elapsed > 4*time.Second {
		t.Fatalf("cold-cache 5-symbol subscribe took %v, expected single ~2s bounded timeout", elapsed)
	}
	if got := calls.Load(); got > 2 {
		t.Fatalf("expected coalesced catalog attempt, got %d HTTP calls", got)
	}
}

func TestWSHub_PreMarshaledTickerAndKlineFanout(t *testing.T) {
	srv := NewServer(nil, nil, "tok")
	defer srv.Close()

	c1 := newWSClient(srv.wsHub, nil)
	c2 := newWSClient(srv.wsHub, nil)
	srv.wsHub.addClient(c1)
	srv.wsHub.addClient(c2)
	defer srv.wsHub.removeClient(c1)
	defer srv.wsHub.removeClient(c2)

	c1.subMu.Lock()
	c1.subSymbols = map[string]bool{"BTC/USDT:USDT": true}
	c1.subKlines = map[klineSubKey]bool{{symbol: "BTC/USDT:USDT", tf: "5m"}: true}
	c1.subMu.Unlock()
	c2.subMu.Lock()
	c2.subSymbols = map[string]bool{"BTC/USDT:USDT": true}
	c2.subKlines = map[klineSubKey]bool{{symbol: "BTC/USDT:USDT", tf: "5m"}: true}
	c2.subMu.Unlock()

	price := 65432.5
	obs := srv.wsHub.observer()
	obs.OnTicker("bybit", types.Ticker{Symbol: "BTC/USDT:USDT", LastPrice: &price})
	srv.wsHub.onUpstreamKline("bybit", "BTC/USDT:USDT", "5m", types.Candle{
		Timestamp: 1704067200,
		Open:      65000,
		High:      65500,
		Low:       64900,
		Close:     65432.5,
		Volume:    12.5,
		QuoteVol:  817906.25,
	}, true)

	c1.bufMu.Lock()
	t1 := c1.tickers["BTC/USDT:USDT"]
	k1 := c1.klines[klineSubKey{symbol: "BTC/USDT:USDT", tf: "5m"}]
	c1.bufMu.Unlock()

	c2.bufMu.Lock()
	t2 := c2.tickers["BTC/USDT:USDT"]
	k2 := c2.klines[klineSubKey{symbol: "BTC/USDT:USDT", tf: "5m"}]
	c2.bufMu.Unlock()

	if len(t1) == 0 || string(t1) != string(t2) {
		t.Fatalf("expected identical pre-marshaled ticker raw bytes, got %q vs %q", t1, t2)
	}
	if len(k1.raw) == 0 || string(k1.raw) != string(k2.raw) || !k1.closed || !k2.closed {
		t.Fatalf("expected identical pre-marshaled closed kline raw bytes, got %+v vs %+v", k1, k2)
	}
}
