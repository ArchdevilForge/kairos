package exchange

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

func TestOKXKlineMux_SubscribeReceiveUnsubscribeAndIdle(t *testing.T) {
	t.Parallel()

	subCh := make(chan string, 4)
	unsubCh := make(chan string, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.CloseNow() }()

		ctx := r.Context()
		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var req struct {
				Op   string              `json:"op"`
				Args []map[string]string `json:"args"`
			}
			if json.Unmarshal(raw, &req) != nil {
				continue
			}
			switch req.Op {
			case "subscribe":
				for _, a := range req.Args {
					subCh <- a["channel"] + ":" + a["instId"]
				}
				// Send pong + event ack + open bar + closed bar.
				_ = conn.Write(ctx, websocket.MessageText, []byte("pong"))
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{"event":"subscribe","arg":{"channel":"candle5m","instId":"BTC-USDT-SWAP"}}`))
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{
					"arg":{"channel":"candle5m","instId":"BTC-USDT-SWAP"},
					"data":[
						["1700000000000","65000","65500","64900","65200","12.5","815000","815000","0"],
						["1700000300000","65200","65800","65100","65700","20.0","1314000","1314000","1"]
					]
				}`))
			case "unsubscribe":
				for _, a := range req.Args {
					unsubCh <- a["channel"] + ":" + a["instId"]
				}
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	mux := getOKXKlineMux(wsURL)
	defer mux.shutdown()

	// Calling getOKXKlineMux again returns the same active mux.
	if same := getOKXKlineMux(wsURL); same != mux {
		t.Fatal("expected getOKXKlineMux to reuse active mux")
	}

	type klineMsg struct {
		c      types.Candle
		closed bool
	}
	gotCh := make(chan klineMsg, 8)
	ctx1, cancel1 := context.WithCancel(context.Background())
	errCh1 := make(chan error, 1)
	go func() {
		errCh1 <- mux.subscribe(ctx1, okxTopicKey{channel: "candle5m", instID: "BTC-USDT-SWAP"}, func(c types.Candle, closed bool) {
			gotCh <- klineMsg{c: c, closed: closed}
		})
	}()

	select {
	case topic := <-subCh:
		if topic != "candle5m:BTC-USDT-SWAP" {
			t.Fatalf("unexpected subscribe topic %q", topic)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for subscribe frame")
	}

	var received []klineMsg
	for len(received) < 2 {
		select {
		case msg := <-gotCh:
			received = append(received, msg)
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for candles, got %d", len(received))
		}
	}
	if received[0].closed || !received[1].closed {
		t.Fatalf("unexpected closed flags: first=%v second=%v", received[0].closed, received[1].closed)
	}
	if received[1].c.Close != 65700 {
		t.Fatalf("unexpected close price: %+v", received[1].c)
	}

	// Second subscriber on a different topic uses the live activeConn.
	ctx2, cancel2 := context.WithCancel(context.Background())
	errCh2 := make(chan error, 1)
	go func() {
		errCh2 <- mux.subscribe(ctx2, okxTopicKey{channel: "candle15m", instID: "ETH-USDT-SWAP"}, func(types.Candle, bool) {})
	}()
	select {
	case topic := <-subCh:
		if topic != "candle15m:ETH-USDT-SWAP" {
			t.Fatalf("unexpected second subscribe topic %q", topic)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second subscribe frame")
	}

	// Cancel both subscribers and verify unsubscribe frames + clean exit.
	cancel2()
	select {
	case topic := <-unsubCh:
		if topic != "candle15m:ETH-USDT-SWAP" {
			t.Fatalf("unexpected unsub topic %q", topic)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second unsub")
	}
	if err := <-errCh2; err == nil {
		t.Fatal("expected context.Canceled from second subscriber")
	}

	cancel1()
	select {
	case topic := <-unsubCh:
		if topic != "candle5m:BTC-USDT-SWAP" {
			t.Fatalf("unexpected first unsub topic %q", topic)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first unsub")
	}
	if err := <-errCh1; err == nil {
		t.Fatal("expected context.Canceled from first subscriber")
	}

	// closeIfIdle closes the mux cleanly when no subscribers remain.
	mux.closeIfIdle()
	if !mux.isClosed() {
		t.Fatal("expected mux to be closed after closeIfIdle")
	}
	// Subscribing on a closed mux returns an error immediately.
	if err := mux.subscribe(context.Background(), okxTopicKey{channel: "candle5m", instID: "BTC-USDT-SWAP"}, nil); err == nil {
		t.Fatal("expected error subscribing on closed mux")
	}
}

func TestOKXExchange_SubscribeKlineValidation(t *testing.T) {
	t.Parallel()
	ex := newOKX()

	// Cancelled context returns immediately.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := ex.SubscribeKline(ctx, "BTC/USDT:USDT", "5m", nil); err == nil {
		t.Fatal("expected error on cancelled context")
	}

	// Empty symbol returns error.
	if err := ex.SubscribeKline(context.Background(), "", "5m", nil); err == nil {
		t.Fatal("expected error on empty symbol")
	}

	// Closed exchange returns error.
	_ = ex.Close()
	if err := ex.SubscribeKline(context.Background(), "BTC/USDT:USDT", "5m", nil); err == nil {
		t.Fatal("expected error on closed exchange")
	}
}
