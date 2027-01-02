package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

var (
	_ KlineSubscriber = (*binanceExchange)(nil)
	_ KlineSubscriber = (*bybitExchange)(nil)
)

var bybitKlineMuxPool = newKlineMuxPool[string]()

func getBybitKlineMux(ep string, pingInterval time.Duration) *klineMux[string] {
	return bybitKlineMuxPool.get(ep, klineMuxHooks[string]{
		name:         "bybit",
		pingInterval: pingInterval,
		subscribeOne: func(ctx context.Context, wconn *wsTextConn, topic string) error {
			return wconn.writeJSON(ctx, map[string]any{"op": "subscribe", "args": []string{topic}})
		},
		unsubscribeOne: func(ctx context.Context, wconn *wsTextConn, topic string) error {
			return wconn.writeJSON(ctx, map[string]any{"op": "unsubscribe", "args": []string{topic}})
		},
		subscribeAll: func(ctx context.Context, wconn *wsTextConn, topics []string) error {
			for _, chunk := range chunkBybitSubscribeArgs(topics, bybitMaxSubscribeArgsPerMsg, bybitMaxSubscribeArgsChars) {
				sCtx, sCancel := context.WithTimeout(ctx, 5*time.Second)
				err := wconn.writeJSON(sCtx, map[string]any{"op": "subscribe", "args": chunk})
				sCancel()
				if err != nil {
					return err
				}
			}
			return nil
		},
		startPing: func(ctx context.Context, wconn *wsTextConn) func() {
			return startBybitPingLoop(ctx, wconn, pingInterval)
		},
		handleMessage: func(ctx context.Context, wconn *wsTextConn, msg []byte) (string, []types.Candle, []bool, bool, error) {
			handled, ctrlErr := handleBybitControlFrame(ctx, wconn, msg)
			if ctrlErr != nil {
				return "", nil, nil, false, ctrlErr
			}
			if handled {
				return "", nil, nil, false, nil
			}
			topic, candles, confirms, ok := parseBybitKlineWSTopicMessage(msg)
			return topic, candles, confirms, ok, nil
		},
	})
}

// SubscribeKline subscribes to Bybit V5 public linear kline stream
// (wss://stream.bybit.com/v5/public/linear, topic kline.<interval>.<SYM>)
// over a shared multiplexed connection until ctx is cancelled or the adapter closes.
func (b *bybitExchange) SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	if b.ws.isClosed() {
		return fmt.Errorf("bybit: exchange closed")
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}

	rawSym := strings.ToUpper(bybitSymbol(symbol))
	if rawSym == "" {
		return fmt.Errorf("bybit kline ws: empty symbol")
	}

	topic := "kline." + mapBybitTimeframe(tf) + "." + rawSym
	ep := b.effectiveWSEndpoint()
	pingInterval := b.effectivePingInterval()
	for {
		mux := getBybitKlineMux(ep, pingInterval)
		err := mux.subscribe(ctx, topic, onKline)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if b.ws.isClosed() {
			return fmt.Errorf("bybit: exchange closed")
		}
		if err == nil {
			return nil
		}
	}
}

// SubscribeKlineForExchange subscribes to live kline updates on the named exchange
// ("binance", "okx", or "bybit", defaulting to "bybit" when empty/unknown).
func SubscribeKlineForExchange(ctx context.Context, exchangeName, symbol, tf string, onKline func(types.Candle, bool)) error {
	switch strings.ToLower(strings.TrimSpace(exchangeName)) {
	case "binance":
		return SubscribeKline(ctx, symbol, tf, onKline)
	case "okx":
		return newOKX().SubscribeKline(ctx, symbol, tf, onKline)
	default:
		return newBybit().SubscribeKline(ctx, symbol, tf, onKline)
	}
}

func parseBybitKlineWSTopicMessage(msg []byte) (string, []types.Candle, []bool, bool) {
	var payload struct {
		Topic string `json:"topic"`
		Data  []struct {
			Start    int64  `json:"start"`
			Open     string `json:"open"`
			High     string `json:"high"`
			Low      string `json:"low"`
			Close    string `json:"close"`
			Volume   string `json:"volume"`
			Turnover string `json:"turnover"`
			Confirm  bool   `json:"confirm"`
		} `json:"data"`
	}
	if err := json.Unmarshal(msg, &payload); err != nil {
		return "", nil, nil, false
	}
	if !strings.HasPrefix(payload.Topic, "kline.") {
		return "", nil, nil, false
	}
	if len(payload.Data) == 0 {
		return "", nil, nil, false
	}

	candles := make([]types.Candle, 0, len(payload.Data))
	confirms := make([]bool, 0, len(payload.Data))
	for _, item := range payload.Data {
		if item.Start <= 0 {
			continue
		}
		candles = append(candles, types.Candle{
			Timestamp: item.Start / 1000,
			Open:      parseFloat(item.Open),
			High:      parseFloat(item.High),
			Low:       parseFloat(item.Low),
			Close:     parseFloat(item.Close),
			Volume:    parseFloat(item.Volume),
			QuoteVol:  parseFloat(item.Turnover),
		})
		confirms = append(confirms, item.Confirm)
	}
	if len(candles) == 0 {
		return "", nil, nil, false
	}
	return payload.Topic, candles, confirms, true
}
