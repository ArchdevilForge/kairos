package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

// MetricsPoint represents historical futures metrics aligned to a bar timestamp (Unix seconds).
type MetricsPoint struct {
	Time         int64    `json:"time"`
	OpenInterest *float64 `json:"open_interest,omitempty"`
	OIChangePct  *float64 `json:"oi_change_pct,omitempty"`
	FundingRate  *float64 `json:"funding_rate,omitempty"`
}

// SubscribeKline subscribes to Binance USDT-M kline WebSocket stream
// wss://fstream.binance.com/ws/<sym>@kline_<tf> for a single symbol and timeframe.
func (b *binanceExchange) SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	return SubscribeKline(ctx, symbol, tf, onKline)
}

// SubscribeKline connects to wss://fstream.binance.com/ws/<sym>@kline_<tf> and
// invokes onKline for each incoming bar update until ctx is cancelled.
func SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	return subscribeBinanceKlineWithEndpoint(ctx, binanceWSEndpoint, symbol, tf, onKline)
}

func subscribeBinanceKlineWithEndpoint(ctx context.Context, wsBase, symbol, tf string, onKline func(types.Candle, bool)) error {
	rawSym := strings.ToLower(binanceSymbol(symbol))
	if rawSym == "" {
		return fmt.Errorf("binance kline ws: empty symbol")
	}
	interval := mapBinanceTimeframe(tf)
	uri := strings.TrimRight(wsBase, "/") + "/" + rawSym + "@kline_" + interval

	backoff := wsInitialBackoff
	flog := newFeedLog("binance-kline")

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		conn, resp, err := websocket.Dial(ctx, uri, newWSDialOptions())
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			flog.Warn("dial", "kline ws dial failed, retrying",
				"symbol", symbol, "tf", tf, "error", err, "backoff", backoff)
			if err := ctxSleep(ctx, backoff); err != nil {
				return err
			}
			backoff = nextWSBackoff(backoff)
			continue
		}
		backoff = wsInitialBackoff

		err = readBinanceKlineLoop(ctx, conn, onKline)
		_ = conn.Close(websocket.StatusNormalClosure, "")
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			flog.Warn("read", "kline ws read ended, reconnecting",
				"symbol", symbol, "tf", tf, "error", err, "backoff", backoff)
			if sleepErr := ctxSleep(ctx, backoff); sleepErr != nil {
				return sleepErr
			}
			backoff = nextWSBackoff(backoff)
		}
	}
}

func readBinanceKlineLoop(ctx context.Context, conn *websocket.Conn, onKline func(types.Candle, bool)) error {
	for {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		candle, closed, ok := parseBinanceKlineWSMessage(msg)
		if !ok {
			continue
		}
		if onKline != nil {
			onKline(candle, closed)
		}
	}
}

func parseBinanceKlineWSMessage(msg []byte) (types.Candle, bool, bool) {
	// Decode into a case-sensitive map because Binance kline payloads carry both
	// lowercase and uppercase keys (e/E, t/T, l/L, v/V, q/Q) that collide under
	// Go encoding/json's case-insensitive struct tag matching.
	var root map[string]any
	if err := json.Unmarshal(msg, &root); err != nil {
		return types.Candle{}, false, false
	}
	evt, _ := root["e"].(string)
	if evt != "kline" {
		return types.Candle{}, false, false
	}
	k, ok := root["k"].(map[string]any)
	if !ok {
		return types.Candle{}, false, false
	}
	tNum, _ := k["t"].(float64)
	startTimeMs := int64(tNum)
	if startTimeMs <= 0 {
		return types.Candle{}, false, false
	}
	str := func(key string) string {
		s, _ := k[key].(string)
		return s
	}
	closed, _ := k["x"].(bool)
	return types.Candle{
		Timestamp: startTimeMs / 1000,
		Open:      parseFloat(str("o")),
		High:      parseFloat(str("h")),
		Low:       parseFloat(str("l")),
		Close:     parseFloat(str("c")),
		Volume:    parseFloat(str("v")),
		QuoteVol:  parseFloat(str("q")),
	}, closed, true
}
