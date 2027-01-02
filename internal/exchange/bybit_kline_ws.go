package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

var (
	_ KlineSubscriber = (*binanceExchange)(nil)
	_ KlineSubscriber = (*bybitExchange)(nil)
)

const (
	klineMuxIdleGrace       = 30 * time.Second
	klineMuxReadIdleTimeout = 75 * time.Second
)

type bybitKlineSub struct {
	id uint64
	cb func(types.Candle, bool)
}

type bybitKlineMux struct {
	endpoint     string
	pingInterval time.Duration

	mu         sync.Mutex
	subs       map[string][]bybitKlineSub
	nextID     uint64
	running    bool
	closed     bool
	closedCh   chan struct{}
	idleTimer  *time.Timer
	activeConn *bybitWSConn
	loopCancel context.CancelFunc
	wg         sync.WaitGroup
}

var (
	bybitKlineMuxMu sync.Mutex
	bybitKlineMuxes = make(map[string]*bybitKlineMux)
)

func getBybitKlineMux(ep string, pingInterval time.Duration) *bybitKlineMux {
	bybitKlineMuxMu.Lock()
	defer bybitKlineMuxMu.Unlock()
	if m, ok := bybitKlineMuxes[ep]; ok && !m.isClosed() {
		return m
	}
	m := &bybitKlineMux{
		endpoint:     ep,
		pingInterval: pingInterval,
		subs:         make(map[string][]bybitKlineSub),
		closedCh:     make(chan struct{}),
	}
	bybitKlineMuxes[ep] = m
	return m
}

func resetKlineMuxes() {
	bybitKlineMuxMu.Lock()
	bybitList := make([]*bybitKlineMux, 0, len(bybitKlineMuxes))
	for _, m := range bybitKlineMuxes {
		bybitList = append(bybitList, m)
	}
	clear(bybitKlineMuxes)
	bybitKlineMuxMu.Unlock()

	for _, m := range bybitList {
		m.shutdown()
	}

	okxKlineMuxMu.Lock()
	okxList := make([]*okxKlineMux, 0, len(okxKlineMuxes))
	for _, m := range okxKlineMuxes {
		okxList = append(okxList, m)
	}
	clear(okxKlineMuxes)
	okxKlineMuxMu.Unlock()

	for _, m := range okxList {
		m.shutdown()
	}

	binanceKlineMuxMu.Lock()
	binanceList := make([]*binanceKlineMux, 0, len(binanceKlineMuxes))
	for _, m := range binanceKlineMuxes {
		binanceList = append(binanceList, m)
	}
	clear(binanceKlineMuxes)
	binanceKlineMuxMu.Unlock()

	for _, m := range binanceList {
		m.shutdown()
	}
}

func (m *bybitKlineMux) isClosed() bool {
	m.mu.Lock()
	c := m.closed
	m.mu.Unlock()
	return c
}

func (m *bybitKlineMux) shutdown() {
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
	wconn := m.activeConn
	m.activeConn = nil
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if wconn != nil {
		_ = wconn.conn.CloseNow()
	}
	m.wg.Wait()
}

func (m *bybitKlineMux) closeIfIdle() {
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
	wconn := m.activeConn
	m.activeConn = nil
	m.mu.Unlock()

	bybitKlineMuxMu.Lock()
	if bybitKlineMuxes[m.endpoint] == m {
		delete(bybitKlineMuxes, m.endpoint)
	}
	bybitKlineMuxMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if wconn != nil {
		_ = wconn.conn.CloseNow()
	}
}

func (m *bybitKlineMux) subscribe(ctx context.Context, topic string, onKline func(types.Candle, bool)) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return fmt.Errorf("bybit kline mux closed")
	}
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	m.nextID++
	subID := m.nextID
	wasEmpty := len(m.subs[topic]) == 0
	m.subs[topic] = append(m.subs[topic], bybitKlineSub{id: subID, cb: onKline})
	wconn := m.activeConn
	if !m.running {
		m.running = true
		loopCtx, loopCancel := context.WithCancel(context.Background())
		m.loopCancel = loopCancel
		m.wg.Add(1)
		go m.runLoop(loopCtx)
	}
	m.mu.Unlock()

	if wasEmpty && wconn != nil {
		wCtx, wCancel := context.WithTimeout(ctx, 3*time.Second)
		err := wconn.writeJSON(wCtx, map[string]any{"op": "subscribe", "args": []string{topic}})
		wCancel()
		if err != nil && ctx.Err() == nil {
			_ = wconn.conn.CloseNow()
		}
	}

	muxClosed := false
	select {
	case <-ctx.Done():
	case <-m.closedCh:
		muxClosed = true
	}

	m.mu.Lock()
	list := m.subs[topic]
	for i := range list {
		if list[i].id == subID {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	lastForTopic := len(list) == 0
	if lastForTopic {
		delete(m.subs, topic)
	} else {
		m.subs[topic] = list
	}
	emptyAll := len(m.subs) == 0
	closed := m.closed
	wconn = m.activeConn
	if emptyAll && m.idleTimer == nil && !m.closed && m.running {
		m.idleTimer = time.AfterFunc(klineMuxIdleGrace, m.closeIfIdle)
	}
	m.mu.Unlock()

	if lastForTopic && wconn != nil && !closed {
		uCtx, uCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = wconn.writeJSON(uCtx, map[string]any{"op": "unsubscribe", "args": []string{topic}})
		uCancel()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if muxClosed {
		return fmt.Errorf("bybit kline mux closed")
	}
	return nil
}

func (m *bybitKlineMux) runLoop(loopCtx context.Context) {
	defer m.wg.Done()
	backoff := wsInitialBackoff
	flog := newFeedLog("bybit-kline")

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

		wconn := &bybitWSConn{conn: conn}
		m.mu.Lock()
		if m.closed || loopCtx.Err() != nil || len(m.subs) == 0 {
			m.running = false
			m.activeConn = nil
			m.mu.Unlock()
			_ = conn.CloseNow()
			return
		}
		topics := make([]string, 0, len(m.subs))
		for topic := range m.subs {
			topics = append(topics, topic)
		}
		m.activeConn = wconn
		m.mu.Unlock()

		subFailed := false
		for _, chunk := range chunkBybitSubscribeArgs(topics, bybitMaxSubscribeArgsPerMsg, bybitMaxSubscribeArgsChars) {
			sCtx, sCancel := context.WithTimeout(loopCtx, 5*time.Second)
			err := wconn.writeJSON(sCtx, map[string]any{"op": "subscribe", "args": chunk})
			sCancel()
			if err != nil {
				if loopCtx.Err() == nil {
					flog.Warn("subscribe", "kline ws subscribe failed, retrying",
						"endpoint", m.endpoint, "topics", len(topics), "error", err, "backoff", backoff)
				}
				subFailed = true
				break
			}
		}
		if subFailed {
			m.mu.Lock()
			if m.activeConn == wconn {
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

		stopPing := startBybitPingLoop(loopCtx, wconn, m.pingInterval)
		gotData, err := m.readLoop(loopCtx, wconn)
		stopPing()
		_ = conn.CloseNow()

		m.mu.Lock()
		if m.activeConn == wconn {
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

func (m *bybitKlineMux) readLoop(ctx context.Context, wconn *bybitWSConn) (bool, error) {
	idleTimeout := klineMuxReadIdleTimeout
	if pi := m.pingInterval; pi > 0 && pi*3 > idleTimeout {
		idleTimeout = pi * 3
	}
	gotData := false
	for {
		readCtx, readCancel := context.WithTimeout(ctx, idleTimeout)
		_, msg, err := wconn.conn.Read(readCtx)
		readCancel()
		if err != nil {
			return gotData, err
		}
		handled, ctrlErr := handleBybitControlFrame(ctx, wconn, msg)
		if ctrlErr != nil {
			return gotData, ctrlErr
		}
		if handled {
			continue
		}
		topic, candles, confirms, ok := parseBybitKlineWSTopicMessage(msg)
		if !ok {
			continue
		}
		gotData = true
		m.mu.Lock()
		subs := m.subs[topic]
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
			for i, c := range candles {
				cb(c, confirms[i])
			}
		}
	}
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
