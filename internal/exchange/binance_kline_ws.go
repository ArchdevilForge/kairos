package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

const binanceMaxSubscribeParamsPerMsg = 50

// MetricsPoint represents historical futures metrics aligned to a bar timestamp (Unix seconds).
type MetricsPoint struct {
	Time         int64    `json:"time"`
	OpenInterest *float64 `json:"open_interest,omitempty"`
	OIChangePct  *float64 `json:"oi_change_pct,omitempty"`
	FundingRate  *float64 `json:"funding_rate,omitempty"`
}

type binanceKlineSub struct {
	id uint64
	cb func(types.Candle, bool)
}

type binanceKlineMux struct {
	endpoint  string
	idleGrace time.Duration

	mu         sync.Mutex
	subs       map[string][]binanceKlineSub
	nextID     uint64
	running    bool
	closed     bool
	closedCh   chan struct{}
	idleTimer  *time.Timer
	activeConn *websocket.Conn
	writeMu    sync.Mutex
	reqID      atomic.Uint64
	loopCancel context.CancelFunc
	wg         sync.WaitGroup
}

var (
	binanceKlineMuxMu        sync.Mutex
	binanceKlineMuxes        = make(map[string]*binanceKlineMux)
	binanceKlineMuxIdleGrace = klineMuxIdleGrace
)

func getBinanceKlineMux(ep string) *binanceKlineMux {
	ep = strings.TrimRight(strings.TrimSpace(ep), "/")
	binanceKlineMuxMu.Lock()
	defer binanceKlineMuxMu.Unlock()
	if m, ok := binanceKlineMuxes[ep]; ok && !m.isClosed() {
		return m
	}
	grace := binanceKlineMuxIdleGrace
	if grace <= 0 {
		grace = klineMuxIdleGrace
	}
	m := &binanceKlineMux{
		endpoint:  ep,
		idleGrace: grace,
		subs:      make(map[string][]binanceKlineSub),
		closedCh:  make(chan struct{}),
	}
	binanceKlineMuxes[ep] = m
	return m
}

func (m *binanceKlineMux) isClosed() bool {
	m.mu.Lock()
	c := m.closed
	m.mu.Unlock()
	return c
}

func (m *binanceKlineMux) writeFrame(ctx context.Context, conn *websocket.Conn, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return conn.Write(ctx, websocket.MessageText, raw)
}

func (m *binanceKlineMux) sendCommand(ctx context.Context, conn *websocket.Conn, method string, params []string) error {
	return m.writeFrame(ctx, conn, map[string]any{
		"method": method,
		"params": params,
		"id":     m.reqID.Add(1),
	})
}

func (m *binanceKlineMux) shutdown() {
	m.mu.Lock()
	if !m.closed {
		m.closed = true
		close(m.closedCh)
	}
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	cancel := m.loopCancel
	conn := m.activeConn
	m.activeConn = nil
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.CloseNow()
	}
	m.wg.Wait()
}

func (m *binanceKlineMux) closeIfIdle() {
	m.mu.Lock()
	if len(m.subs) > 0 || m.closed {
		m.idleTimer = nil
		m.mu.Unlock()
		return
	}
	m.closed = true
	close(m.closedCh)
	m.idleTimer = nil
	cancel := m.loopCancel
	conn := m.activeConn
	m.activeConn = nil
	m.mu.Unlock()

	binanceKlineMuxMu.Lock()
	if binanceKlineMuxes[m.endpoint] == m {
		delete(binanceKlineMuxes, m.endpoint)
	}
	binanceKlineMuxMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.CloseNow()
	}
}

func (m *binanceKlineMux) subscribe(ctx context.Context, stream string, onKline func(types.Candle, bool)) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return fmt.Errorf("binance kline mux closed")
	}
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	m.nextID++
	subID := m.nextID
	wasEmpty := len(m.subs[stream]) == 0
	m.subs[stream] = append(m.subs[stream], binanceKlineSub{id: subID, cb: onKline})
	conn := m.activeConn
	if !m.running {
		m.running = true
		loopCtx, loopCancel := context.WithCancel(context.Background())
		m.loopCancel = loopCancel
		m.wg.Add(1)
		go m.runLoop(loopCtx)
	}
	m.mu.Unlock()

	if wasEmpty && conn != nil {
		wCtx, wCancel := context.WithTimeout(ctx, 3*time.Second)
		err := m.sendCommand(wCtx, conn, "SUBSCRIBE", []string{stream})
		wCancel()
		if err != nil && ctx.Err() == nil {
			_ = conn.CloseNow()
		}
	}

	muxClosed := false
	select {
	case <-ctx.Done():
	case <-m.closedCh:
		muxClosed = true
	}

	m.mu.Lock()
	list := m.subs[stream]
	for i := range list {
		if list[i].id == subID {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	lastForTopic := len(list) == 0
	if lastForTopic {
		delete(m.subs, stream)
	} else {
		m.subs[stream] = list
	}
	emptyAll := len(m.subs) == 0
	closed := m.closed
	conn = m.activeConn
	if emptyAll && m.idleTimer == nil && !m.closed && m.running {
		grace := m.idleGrace
		if grace <= 0 {
			grace = klineMuxIdleGrace
		}
		m.idleTimer = time.AfterFunc(grace, m.closeIfIdle)
	}
	m.mu.Unlock()

	if lastForTopic && conn != nil && !closed {
		uCtx, uCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = m.sendCommand(uCtx, conn, "UNSUBSCRIBE", []string{stream})
		uCancel()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if muxClosed {
		return fmt.Errorf("binance kline mux closed")
	}
	return nil
}

func (m *binanceKlineMux) runLoop(loopCtx context.Context) {
	defer m.wg.Done()
	backoff := wsInitialBackoff
	flog := newFeedLog("binance-kline")

	for {
		m.mu.Lock()
		if m.closed || loopCtx.Err() != nil || len(m.subs) == 0 {
			m.running = false
			m.activeConn = nil
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()

		conn, _, err := websocket.Dial(loopCtx, m.endpoint, newWSDialOptions())
		if err != nil {
			if loopCtx.Err() != nil {
				continue
			}
			flog.Warn("dial", "kline ws dial failed, retrying",
				"endpoint", m.endpoint, "error", err, "backoff", backoff)
			if sleepErr := ctxSleep(loopCtx, backoff); sleepErr != nil {
				continue
			}
			backoff = nextWSBackoff(backoff)
			continue
		}

		m.mu.Lock()
		if m.closed || loopCtx.Err() != nil || len(m.subs) == 0 {
			m.running = false
			m.activeConn = nil
			m.mu.Unlock()
			_ = conn.CloseNow()
			return
		}
		streams := make([]string, 0, len(m.subs))
		for stream := range m.subs {
			streams = append(streams, stream)
		}
		sort.Strings(streams)
		m.activeConn = conn
		m.mu.Unlock()

		subFailed := false
		for _, chunk := range chunkStrings(streams, binanceMaxSubscribeParamsPerMsg) {
			sCtx, sCancel := context.WithTimeout(loopCtx, 5*time.Second)
			err := m.sendCommand(sCtx, conn, "SUBSCRIBE", chunk)
			sCancel()
			if err != nil {
				if loopCtx.Err() == nil {
					flog.Warn("subscribe", "kline ws subscribe failed, retrying",
						"endpoint", m.endpoint, "topics", len(streams), "error", err, "backoff", backoff)
				}
				subFailed = true
				break
			}
		}
		if subFailed {
			m.mu.Lock()
			if m.activeConn == conn {
				m.activeConn = nil
			}
			m.mu.Unlock()
			_ = conn.CloseNow()
			if sleepErr := ctxSleep(loopCtx, backoff); sleepErr != nil {
				continue
			}
			backoff = nextWSBackoff(backoff)
			continue
		}

		gotData, err := m.readLoop(loopCtx, conn)
		_ = conn.CloseNow()

		m.mu.Lock()
		if m.activeConn == conn {
			m.activeConn = nil
		}
		done := m.closed || loopCtx.Err() != nil || len(m.subs) == 0
		if done {
			m.running = false
		}
		m.mu.Unlock()
		if done {
			return
		}
		if gotData {
			backoff = wsInitialBackoff
		}
		if err != nil {
			flog.Warn("read", "kline ws read ended, reconnecting",
				"endpoint", m.endpoint, "error", err, "backoff", backoff)
		}
		if sleepErr := ctxSleep(loopCtx, backoff); sleepErr != nil {
			continue
		}
		backoff = nextWSBackoff(backoff)
	}
}

func (m *binanceKlineMux) readLoop(ctx context.Context, conn *websocket.Conn) (bool, error) {
	gotData := false
	for {
		readCtx, readCancel := context.WithTimeout(ctx, klineMuxReadIdleTimeout)
		_, msg, err := conn.Read(readCtx)
		readCancel()
		if err != nil {
			return gotData, err
		}
		stream, candle, closed, ok := parseBinanceKlineStreamMessage(msg)
		if !ok {
			continue
		}
		gotData = true
		m.mu.Lock()
		var subs []binanceKlineSub
		if stream != "" {
			subs = m.subs[stream]
		} else if len(m.subs) == 1 {
			for _, only := range m.subs {
				subs = only
			}
		}
		var cbs []func(types.Candle, bool)
		if len(subs) > 0 {
			cbs = make([]func(types.Candle, bool), 0, len(subs))
			for _, s := range subs {
				if s.cb != nil {
					cbs = append(cbs, s.cb)
				}
			}
		}
		m.mu.Unlock()
		for _, cb := range cbs {
			cb(candle, closed)
		}
	}
}

func chunkStrings(items []string, maxPerChunk int) [][]string {
	if len(items) == 0 {
		return nil
	}
	if maxPerChunk <= 0 || len(items) <= maxPerChunk {
		return [][]string{items}
	}
	chunks := make([][]string, 0, (len(items)+maxPerChunk-1)/maxPerChunk)
	for i := 0; i < len(items); i += maxPerChunk {
		end := i + maxPerChunk
		if end > len(items) {
			end = len(items)
		}
		chunks = append(chunks, items[i:end])
	}
	return chunks
}

// SubscribeKline subscribes to Binance USDT-M kline WebSocket stream
// (<sym>@kline_<tf>) over a shared multiplexed connection until ctx is cancelled or the adapter closes.
func (b *binanceExchange) SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	if b.ws.isClosed() {
		return fmt.Errorf("binance: exchange closed")
	}
	return subscribeBinanceKlineWithEndpoint(ctx, effectiveBinanceWSEndpoint(), symbol, tf, onKline, b.ws.isClosed)
}

// SubscribeKline connects to the shared Binance USDT-M kline multiplexer and
// invokes onKline for each incoming bar update until ctx is cancelled.
func SubscribeKline(ctx context.Context, symbol, tf string, onKline func(types.Candle, bool)) error {
	return subscribeBinanceKlineWithEndpoint(ctx, effectiveBinanceWSEndpoint(), symbol, tf, onKline, nil)
}

func subscribeBinanceKlineWithEndpoint(ctx context.Context, wsBase, symbol, tf string, onKline func(types.Candle, bool), isClosed func() bool) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	rawSym := strings.ToLower(binanceSymbol(symbol))
	if rawSym == "" {
		return fmt.Errorf("binance kline ws: empty symbol")
	}
	stream := rawSym + "@kline_" + mapBinanceTimeframe(tf)

	for {
		mux := getBinanceKlineMux(wsBase)
		err := mux.subscribe(ctx, stream, onKline)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if isClosed != nil && isClosed() {
			return fmt.Errorf("binance: exchange closed")
		}
		if err == nil {
			return nil
		}
	}
}

func parseBinanceKlineStreamMessage(msg []byte) (string, types.Candle, bool, bool) {
	// Decode into a case-sensitive map because Binance kline payloads carry both
	// lowercase and uppercase keys (e/E, t/T, l/L, v/V, q/Q) that collide under
	// Go encoding/json's case-insensitive struct tag matching.
	var root map[string]any
	if err := json.Unmarshal(msg, &root); err != nil {
		return "", types.Candle{}, false, false
	}
	var stream string
	if data, hasData := root["data"].(map[string]any); hasData {
		if s, ok := root["stream"].(string); ok {
			stream = strings.ToLower(strings.TrimSpace(s))
		}
		root = data
	}
	evt, _ := root["e"].(string)
	if evt != "kline" {
		return "", types.Candle{}, false, false
	}
	k, ok := root["k"].(map[string]any)
	if !ok {
		return "", types.Candle{}, false, false
	}
	tNum, _ := k["t"].(float64)
	startTimeMs := int64(tNum)
	if startTimeMs <= 0 {
		return "", types.Candle{}, false, false
	}
	str := func(key string) string {
		s, _ := k[key].(string)
		return s
	}
	if stream == "" {
		sym := str("s")
		if sym == "" {
			sym, _ = root["s"].(string)
		}
		interval := str("i")
		if sym != "" && interval != "" {
			stream = strings.ToLower(sym) + "@kline_" + interval
		}
	}
	closed, _ := k["x"].(bool)
	return stream, types.Candle{
		Timestamp: startTimeMs / 1000,
		Open:      parseFloat(str("o")),
		High:      parseFloat(str("h")),
		Low:       parseFloat(str("l")),
		Close:     parseFloat(str("c")),
		Volume:    parseFloat(str("v")),
		QuoteVol:  parseFloat(str("q")),
	}, closed, true
}

// FetchMetricsHistory fetches Binance USDT-M open interest and funding rate history
// aligned for chart sub-panes. Fails gracefully on unsupported timeframes or errors.
func FetchBinanceMetricsHistory(ctx context.Context, symbol, tf string, limit int, beforeMs int64) ([]MetricsPoint, error) {
	cli := newHTTPClient()
	return fetchBinanceMetricsHistory(ctx, cli, binanceRESTEndpoint, symbol, tf, limit, beforeMs)
}

func fetchBinanceMetricsHistory(ctx context.Context, cli *http.Client, restBase, symbol, tf string, limit int, beforeMs int64) ([]MetricsPoint, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	sym := binanceSymbol(symbol)
	if sym == "" {
		return nil, nil
	}
	period := mapBinanceOIPeriod(tf)

	byTime := make(map[int64]*MetricsPoint)
	ensure := func(ts int64) *MetricsPoint {
		if p, ok := byTime[ts]; ok {
			return p
		}
		p := &MetricsPoint{Time: ts}
		byTime[ts] = p
		return p
	}

	if period != "" {
		q := url.Values{
			"symbol": {sym},
			"period": {period},
			"limit":  {fmt.Sprintf("%d", limit)},
		}
		if beforeMs > 0 {
			q.Set("endTime", fmt.Sprintf("%d", beforeMs-1))
		}
		u := strings.TrimRight(restBase, "/") + "/futures/data/openInterestHist?" + q.Encode()
		if body, err := doHTTPGet(ctx, cli, u); err == nil {
			var rows []struct {
				SumOpenInterest      string `json:"sumOpenInterest"`
				SumOpenInterestValue string `json:"sumOpenInterestValue"`
				Timestamp            int64  `json:"timestamp"`
			}
			if json.Unmarshal(body, &rows) == nil {
				var prevOI float64
				for _, r := range rows {
					if r.Timestamp <= 0 {
						continue
					}
					ts := r.Timestamp / 1000
					oi := parseFloat(r.SumOpenInterestValue)
					if oi <= 0 {
						oi = parseFloat(r.SumOpenInterest)
					}
					if oi <= 0 {
						continue
					}
					pt := ensure(ts)
					oiVal := oi
					pt.OpenInterest = &oiVal
					if prevOI > 0 {
						chg := (oiVal - prevOI) / prevOI * 100.0
						pt.OIChangePct = &chg
					}
					prevOI = oiVal
				}
			}
		}
	}

	fq := url.Values{
		"symbol": {sym},
		"limit":  {fmt.Sprintf("%d", minInt(limit, 200))},
	}
	if beforeMs > 0 {
		fq.Set("endTime", fmt.Sprintf("%d", beforeMs-1))
	}
	fu := strings.TrimRight(restBase, "/") + "/fapi/v1/fundingRate?" + fq.Encode()
	if body, err := doHTTPGet(ctx, cli, fu); err == nil {
		var rows []struct {
			FundingTime int64  `json:"fundingTime"`
			FundingRate string `json:"fundingRate"`
		}
		if json.Unmarshal(body, &rows) == nil {
			for _, r := range rows {
				if r.FundingTime <= 0 {
					continue
				}
				ts := r.FundingTime / 1000
				if rate := parseFloatPtr(r.FundingRate); rate != nil {
					ensure(ts).FundingRate = rate
				}
			}
		}
	}

	out := make([]MetricsPoint, 0, len(byTime))
	for _, pt := range byTime {
		out = append(out, *pt)
	}
	sortMetricsPoints(out)
	return out, nil
}

func mapBinanceOIPeriod(tf string) string {
	switch tf {
	case "1m", "3m", "5m":
		return "5m"
	case "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d":
		return tf
	default:
		return "5m"
	}
}

func sortMetricsPoints(pts []MetricsPoint) {
	for i := 1; i < len(pts); i++ {
		x := pts[i]
		j := i - 1
		for j >= 0 && pts[j].Time > x.Time {
			pts[j+1] = pts[j]
			j--
		}
		pts[j+1] = x
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
