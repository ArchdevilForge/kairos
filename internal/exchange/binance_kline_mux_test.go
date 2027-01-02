package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

func setTestBinanceKlineMuxIdleGrace(t *testing.T, d time.Duration) {
	t.Helper()
	binanceKlineMuxMu.Lock()
	prev := binanceKlineMuxIdleGrace
	binanceKlineMuxIdleGrace = d
	binanceKlineMuxMu.Unlock()
	t.Cleanup(func() {
		binanceKlineMuxMu.Lock()
		binanceKlineMuxIdleGrace = prev
		binanceKlineMuxMu.Unlock()
	})
}

func TestBinanceKlineMux_FiveConcurrentStreamsShareOneConnection(t *testing.T) {
	type cmdMsg struct {
		Method string   `json:"method"`
		Params []string `json:"params"`
		ID     uint64   `json:"id"`
	}

	var (
		dialCount atomic.Int32
		mu        sync.Mutex
		subbed    = make(map[string]bool)
		unsubbed  = make(map[string]bool)
		srvConn   *websocket.Conn
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

		dialCount.Add(1)
		mu.Lock()
		srvConn = conn
		mu.Unlock()

		for {
			_, raw, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var cmd cmdMsg
			if json.Unmarshal(raw, &cmd) != nil {
				continue
			}
			mu.Lock()
			switch cmd.Method {
			case "SUBSCRIBE":
				for _, p := range cmd.Params {
					subbed[p] = true
				}
			case "UNSUBSCRIBE":
				for _, p := range cmd.Params {
					unsubbed[p] = true
				}
			}
			mu.Unlock()
			_ = conn.Write(r.Context(), websocket.MessageText, []byte(fmt.Sprintf(`{"result":null,"id":%d}`, cmd.ID)))
		}
	}))
	defer srv.Close()

	cleanup := SetBinanceTestHooks(nil, "ws"+strings.TrimPrefix(srv.URL, "http"))
	defer cleanup()

	specs := []struct {
		sym    string
		tf     string
		stream string
	}{
		{"BTC/USDT:USDT", "1m", "btcusdt@kline_1m"},
		{"BTC/USDT:USDT", "5m", "btcusdt@kline_5m"},
		{"ETH/USDT:USDT", "5m", "ethusdt@kline_5m"},
		{"SOL/USDT:USDT", "15m", "solusdt@kline_15m"},
		{"DOGE/USDT:USDT", "1h", "dogeusdt@kline_1h"},
	}

	cancels := make([]context.CancelFunc, len(specs))
	dones := make([]chan error, len(specs))
	gotChs := make([]chan types.Candle, len(specs))

	for i, sp := range specs {
		ctx, cancel := context.WithCancel(context.Background())
		cancels[i] = cancel
		dones[i] = make(chan error, 1)
		gotChs[i] = make(chan types.Candle, 4)
		idx := i
		sym, tf := sp.sym, sp.tf
		go func() {
			dones[idx] <- SubscribeKline(ctx, sym, tf, func(c types.Candle, _ bool) {
				gotChs[idx] <- c
			})
		}()
	}
	defer func() {
		for _, c := range cancels {
			c()
		}
		for _, d := range dones {
			if d != nil {
				<-d
			}
		}
	}()

	// Wait until all 5 streams have been subscribed on the mock server.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(subbed)
		c := srvConn
		mu.Unlock()
		if n == 5 && c != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	mu.Lock()
	if len(subbed) != 5 {
		mu.Unlock()
		t.Fatalf("expected 5 subscribed streams, got %v", subbed)
	}
	c := srvConn
	mu.Unlock()

	if got := dialCount.Load(); got != 1 {
		t.Fatalf("expected 1 upstream WS connection for 5 streams, got %d", got)
	}

	// Push combined-stream payload for btcusdt@kline_1m and direct payload for ethusdt@kline_5m.
	ctx := context.Background()
	_ = c.Write(ctx, websocket.MessageText, []byte(`{"stream":"btcusdt@kline_1m","data":{"e":"kline","s":"BTCUSDT","k":{"t":1704067200000,"s":"BTCUSDT","i":"1m","o":"65000","h":"65100","l":"64900","c":"65055","v":"10","q":"650550","x":false}}}`))
	_ = c.Write(ctx, websocket.MessageText, []byte(`{"e":"kline","s":"ETHUSDT","k":{"t":1704067200000,"s":"ETHUSDT","i":"5m","o":"3200","h":"3220","l":"3190","c":"3215","v":"25","q":"80375","x":true}}`))

	select {
	case candle := <-gotChs[0]:
		if candle.Close != 65055 {
			t.Fatalf("btc 1m close = %v, want 65055", candle.Close)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for combined-stream BTC 1m kline")
	}

	select {
	case candle := <-gotChs[2]:
		if candle.Close != 3215 {
			t.Fatalf("eth 5m close = %v, want 3215", candle.Close)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for direct ETH 5m kline")
	}

	// Cancel 2 streams and verify UNSUBSCRIBE frames are sent.
	cancels[0]()
	cancels[3]()
	<-dones[0]
	<-dones[3]
	dones[0] = nil
	dones[3] = nil

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		ok := unsubbed["btcusdt@kline_1m"] && unsubbed["solusdt@kline_15m"]
		mu.Unlock()
		if ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if !unsubbed["btcusdt@kline_1m"] || !unsubbed["solusdt@kline_15m"] {
		mu.Unlock()
		t.Fatalf("expected UNSUBSCRIBE for btcusdt@kline_1m and solusdt@kline_15m, got %v", unsubbed)
	}
	mu.Unlock()

	if got := dialCount.Load(); got != 1 {
		t.Fatalf("expected connection count to remain 1 after topic changes, got %d", got)
	}
}

func TestBinanceKlineMux_IdleGraceReuseAndClose(t *testing.T) {
	setTestBinanceKlineMuxIdleGrace(t, 120*time.Millisecond)

	var (
		dialCount   atomic.Int32
		closedCount atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			closedCount.Add(1)
			_ = conn.Close(websocket.StatusNormalClosure, "")
		}()

		dialCount.Add(1)
		for {
			_, raw, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var cmd struct {
				Method string   `json:"method"`
				Params []string `json:"params"`
			}
			if json.Unmarshal(raw, &cmd) == nil && cmd.Method == "SUBSCRIBE" && len(cmd.Params) > 0 {
				_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"stream":"btcusdt@kline_5m","data":{"e":"kline","s":"BTCUSDT","k":{"t":1704067200000,"s":"BTCUSDT","i":"5m","o":"65000","h":"65100","l":"64900","c":"65090","v":"5","q":"325450","x":false}}}`))
			}
		}
	}))
	defer srv.Close()

	cleanup := SetBinanceTestHooks(nil, "ws"+strings.TrimPrefix(srv.URL, "http"))
	defer cleanup()

	runOnce := func() {
		ctx, cancel := context.WithCancel(context.Background())
		got := make(chan struct{}, 1)
		done := make(chan error, 1)
		go func() {
			done <- SubscribeKline(ctx, "BTC/USDT:USDT", "5m", func(_ types.Candle, _ bool) {
				select {
				case got <- struct{}{}:
				default:
				}
			})
		}()
		select {
		case <-got:
		case <-time.After(2 * time.Second):
			cancel()
			<-done
			t.Fatal("timed out waiting for kline frame")
		}
		cancel()
		<-done
	}

	// 1. Initial subscribe + unsubscribe.
	runOnce()
	if got := dialCount.Load(); got != 1 {
		t.Fatalf("after first subscribe dialCount = %d, want 1", got)
	}

	// 2. Re-subscribe before idle grace expires -> must reuse the open socket.
	time.Sleep(30 * time.Millisecond)
	runOnce()
	if got := dialCount.Load(); got != 1 {
		t.Fatalf("expected socket reuse within idle grace, got dialCount = %d", got)
	}
	if got := closedCount.Load(); got != 0 {
		t.Fatalf("expected socket still open within idle grace, got closedCount = %d", got)
	}

	// 3. Wait past idle grace -> upstream socket must close.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if closedCount.Load() >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := closedCount.Load(); got < 1 {
		t.Fatalf("expected upstream socket to close after idle grace, closedCount = %d", got)
	}

	// 4. Re-subscribing after idle close opens a fresh connection.
	runOnce()
	if got := dialCount.Load(); got != 2 {
		t.Fatalf("expected new dial after idle close, got dialCount = %d", got)
	}
}

func TestChunkStrings(t *testing.T) {
	items := make([]string, 120)
	for i := range items {
		items[i] = fmt.Sprintf("sym%03d@kline_5m", i)
	}
	chunks := chunkStrings(items, binanceMaxSubscribeParamsPerMsg)
	if len(chunks) != 3 || len(chunks[0]) != 50 || len(chunks[1]) != 50 || len(chunks[2]) != 20 {
		t.Fatalf("unexpected chunk sizes: %d, %d, %d", len(chunks[0]), len(chunks[1]), len(chunks[2]))
	}
}
