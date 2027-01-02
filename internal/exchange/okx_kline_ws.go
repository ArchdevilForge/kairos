package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// DefaultOKXBusinessWSEndpoint is OKX V5 business WebSocket URL (candle channels).
const DefaultOKXBusinessWSEndpoint = "wss://ws.okx.com:443/ws/v5/business"

var _ KlineSubscriber = (*okxExchange)(nil)

type okxTopicKey struct {
	channel string
	instID  string
}

var okxKlineMuxPool = newKlineMuxPool[okxTopicKey]()

func getOKXKlineMux(ep string) *klineMux[okxTopicKey] {
	return okxKlineMuxPool.get(ep, klineMuxHooks[okxTopicKey]{
		name: "okx",
		subscribeOne: func(ctx context.Context, wconn *wsTextConn, key okxTopicKey) error {
			return wconn.writeJSON(ctx, map[string]any{
				"op":   "subscribe",
				"args": []map[string]string{{"channel": key.channel, "instId": key.instID}},
			})
		},
		unsubscribeOne: func(ctx context.Context, wconn *wsTextConn, key okxTopicKey) error {
			return wconn.writeJSON(ctx, map[string]any{
				"op":   "unsubscribe",
				"args": []map[string]string{{"channel": key.channel, "instId": key.instID}},
			})
		},
		subscribeAll: func(ctx context.Context, wconn *wsTextConn, keys []okxTopicKey) error {
			args := make([]map[string]string, 0, len(keys))
			for _, k := range keys {
				args = append(args, map[string]string{"channel": k.channel, "instId": k.instID})
			}
			sCtx, sCancel := context.WithTimeout(ctx, 5*time.Second)
			defer sCancel()
			return wconn.writeJSON(sCtx, map[string]any{"op": "subscribe", "args": args})
		},
		startPing: func(ctx context.Context, wconn *wsTextConn) func() {
			pingStop := make(chan struct{})
			go func() {
				ticker := time.NewTicker(20 * time.Second)
				defer ticker.Stop()
				for {
					select {
					case <-ctx.Done():
						return
					case <-pingStop:
						return
					case <-ticker.C:
						pCtx, pCancel := context.WithTimeout(ctx, 4*time.Second)
						err := wconn.writeText(pCtx, []byte("ping"))
						pCancel()
						if err != nil {
							_ = wconn.conn.CloseNow()
							return
						}
					}
				}
			}()
			return func() { close(pingStop) }
		},
		handleMessage: func(_ context.Context, _ *wsTextConn, msg []byte) (okxTopicKey, []types.Candle, []bool, bool, error) {
			key, candles, confirms, ok := parseOKXKlineWSTopicMessage(msg)
			return key, candles, confirms, ok, nil
		},
	})
}

func parseOKXKlineWSTopicMessage(msg []byte) (okxTopicKey, []types.Candle, []bool, bool) {
	trimmed := strings.TrimSpace(string(msg))
	if trimmed == "pong" || trimmed == "" {
		return okxTopicKey{}, nil, nil, false
	}
	var payload struct {
		Event string `json:"event"`
		Arg   struct {
			Channel string `json:"channel"`
			InstID  string `json:"instId"`
		} `json:"arg"`
		Data [][]string `json:"data"`
	}
	if json.Unmarshal(msg, &payload) != nil || payload.Event != "" || len(payload.Data) == 0 {
		return okxTopicKey{}, nil, nil, false
	}
	candles := make([]types.Candle, 0, len(payload.Data))
	confirms := make([]bool, 0, len(payload.Data))
	for _, row := range payload.Data {
		parsed := parseOKXCandleRows([][]string{row})
		if len(parsed) == 0 || parsed[0].Timestamp <= 0 {
			continue
		}
		candles = append(candles, parsed[0])
		confirms = append(confirms, len(row) >= 9 && row[8] == "1")
	}
	if len(candles) == 0 {
		return okxTopicKey{}, nil, nil, false
	}
	return okxTopicKey{channel: payload.Arg.Channel, instID: payload.Arg.InstID}, candles, confirms, true
}

// SubscribeKline subscribes to OKX V5 USDT-SWAP public candlestick channel on
// wss://ws.okx.com:443/ws/v5/business over a shared multiplexed connection until ctx is cancelled.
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

	key := okxTopicKey{
		channel: "candle" + mapTimeframe(tf),
		instID:  instID,
	}
	for {
		mux := getOKXKlineMux(DefaultOKXBusinessWSEndpoint)
		err := mux.subscribe(ctx, key, onKline)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if o.ws.isClosed() {
			return fmt.Errorf("okx: exchange closed")
		}
		if err == nil {
			return nil
		}
	}
}
