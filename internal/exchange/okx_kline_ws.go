package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

// DefaultOKXBusinessWSEndpoint is OKX V5 business WebSocket URL (candle channels).
const DefaultOKXBusinessWSEndpoint = "wss://ws.okx.com:443/ws/v5/business"

var _ KlineSubscriber = (*okxExchange)(nil)

// SubscribeKline subscribes to OKX V5 USDT-SWAP public candlestick channel on
// wss://ws.okx.com:443/ws/v5/business until ctx is cancelled.
func (o *okxExchange) SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	if o.ws.isClosed() {
		return fmt.Errorf("okx: exchange closed")
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}

	instID := normalizeSymbol(symbol)
	if instID == "" {
		return fmt.Errorf("okx kline ws: empty symbol")
	}

	channel := "candle" + mapTimeframe(tf)
	ep := DefaultOKXBusinessWSEndpoint
	backoff := wsInitialBackoff
	flog := newFeedLog("okx-kline")

	for {
		if o.ws.isClosed() {
			return fmt.Errorf("okx: exchange closed")
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}

		conn, _, err := websocket.Dial(ctx, ep, newWSDialOptions())
		if err != nil {
			flog.Warn("dial", "kline ws dial failed, retrying",
				"endpoint", ep, "symbol", symbol, "tf", tf, "error", err, "backoff", backoff)
			if sleepErr := ctxSleep(ctx, backoff); sleepErr != nil {
				return sleepErr
			}
			backoff = nextWSBackoff(backoff)
			continue
		}

		sub := map[string]any{
			"op": "subscribe",
			"args": []map[string]string{
				{"channel": channel, "instId": instID},
			},
		}
		raw, _ := json.Marshal(sub)
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			_ = conn.CloseNow()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			flog.Warn("subscribe", "kline ws subscribe failed, retrying",
				"endpoint", ep, "symbol", symbol, "tf", tf, "error", err, "backoff", backoff)
			if sleepErr := ctxSleep(ctx, backoff); sleepErr != nil {
				return sleepErr
			}
			backoff = nextWSBackoff(backoff)
			continue
		}

		pingStop := make(chan struct{})
		go func(c *websocket.Conn) {
			ticker := time.NewTicker(20 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-pingStop:
					return
				case <-ticker.C:
					_ = c.Write(ctx, websocket.MessageText, []byte("ping"))
				}
			}
		}(conn)

		gotData, err := readOKXKlineLoop(ctx, conn, onKline)
		close(pingStop)
		_ = conn.CloseNow()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if gotData {
			backoff = wsInitialBackoff
		}
		if err != nil {
			flog.Warn("read", "kline ws read ended, reconnecting",
				"endpoint", ep, "symbol", symbol, "tf", tf, "error", err, "backoff", backoff)
		}
		if sleepErr := ctxSleep(ctx, backoff); sleepErr != nil {
			return sleepErr
		}
		backoff = nextWSBackoff(backoff)
	}
}

func readOKXKlineLoop(ctx context.Context, conn *websocket.Conn, onKline func(types.Candle, bool)) (bool, error) {
	gotData := false
	for {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			return gotData, err
		}
		trimmed := strings.TrimSpace(string(msg))
		if trimmed == "pong" || trimmed == "" {
			continue
		}
		var payload struct {
			Event string     `json:"event"`
			Data  [][]string `json:"data"`
		}
		if json.Unmarshal(msg, &payload) != nil || payload.Event != "" || len(payload.Data) == 0 {
			continue
		}
		for _, row := range payload.Data {
			parsed := parseOKXCandleRows([][]string{row})
			if len(parsed) == 0 || parsed[0].Timestamp <= 0 {
				continue
			}
			gotData = true
			closed := len(row) >= 9 && row[8] == "1"
			if onKline != nil {
				onKline(parsed[0], closed)
			}
		}
	}
}
