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

// DefaultOKXBusinessWSEndpoint is OKX V5 business WebSocket URL (candle channels).
const DefaultOKXBusinessWSEndpoint = "wss://ws.okx.com:443/ws/v5/business"

var _ KlineSubscriber = (*okxExchange)(nil)

type okxTopicKey struct {
	channel string
	instID  string
}

type okxKlineSub struct {
	id uint64
	cb func(types.Candle, bool)
}

type okxKlineMux struct {
	endpoint string

	mu         sync.Mutex
	subs       map[okxTopicKey][]okxKlineSub
	nextID     uint64
	running    bool
	closed     bool
	closedCh   chan struct{}
	idleTimer  *time.Timer
	activeConn *websocket.Conn
	writeMu    sync.Mutex
	loopCancel context.CancelFunc
	wg         sync.WaitGroup
}

var (
	okxKlineMuxMu sync.Mutex
	okxKlineMuxes = make(map[string]*okxKlineMux)
)

func getOKXKlineMux(ep string) *okxKlineMux {
	okxKlineMuxMu.Lock()
	defer okxKlineMuxMu.Unlock()
	if m, ok := okxKlineMuxes[ep]; ok && !m.isClosed() {
		return m
	}
	m := &okxKlineMux{
		endpoint: ep,
		subs:     make(map[okxTopicKey][]okxKlineSub),
		closedCh: make(chan struct{}),
	}
	okxKlineMuxes[ep] = m
	return m
}

func (m *okxKlineMux) isClosed() bool {
	m.mu.Lock()
	c := m.closed
	m.mu.Unlock()
	return c
}

func (m *okxKlineMux) writeFrame(ctx context.Context, conn *websocket.Conn, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return conn.Write(ctx, websocket.MessageText, raw)
}

func (m *okxKlineMux) shutdown() {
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

func (m *okxKlineMux) closeIfIdle() {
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

	okxKlineMuxMu.Lock()
	if okxKlineMuxes[m.endpoint] == m {
		delete(okxKlineMuxes, m.endpoint)
	}
	okxKlineMuxMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if conn != nil {
		_ = conn.CloseNow()
	}
}

func (m *okxKlineMux) subscribe(ctx context.Context, key okxTopicKey, onKline func(types.Candle, bool)) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return fmt.Errorf("okx kline mux closed")
	}
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	m.nextID++
	subID := m.nextID
	wasEmpty := len(m.subs[key]) == 0
	m.subs[key] = append(m.subs[key], okxKlineSub{id: subID, cb: onKline})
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
		err := m.writeFrame(wCtx, conn, map[string]any{
			"op":   "subscribe",
			"args": []map[string]string{{"channel": key.channel, "instId": key.instID}},
		})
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
	list := m.subs[key]
	for i := range list {
		if list[i].id == subID {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	lastForTopic := len(list) == 0
	if lastForTopic {
		delete(m.subs, key)
	} else {
		m.subs[key] = list
	}
	emptyAll := len(m.subs) == 0
	closed := m.closed
	conn = m.activeConn
	if emptyAll && m.idleTimer == nil && !m.closed && m.running {
		m.idleTimer = time.AfterFunc(klineMuxIdleGrace, m.closeIfIdle)
	}
	m.mu.Unlock()

	if lastForTopic && conn != nil && !closed {
		uCtx, uCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = m.writeFrame(uCtx, conn, map[string]any{
			"op":   "unsubscribe",
			"args": []map[string]string{{"channel": key.channel, "instId": key.instID}},
		})
		uCancel()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if muxClosed {
		return fmt.Errorf("okx kline mux closed")
	}
	return nil
}

func (m *okxKlineMux) runLoop(loopCtx context.Context) {
	defer m.wg.Done()
	backoff := wsInitialBackoff
	flog := newFeedLog("okx-kline")

	for {
		m.mu.Lock()
		if m.closed || loopCtx.Err() != nil || len(m.subs) == 0 {
			m.running = false
			m.activeConn = nil
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()

		conn, resp, err := websocket.Dial(loopCtx, m.endpoint, newWSDialOptions())
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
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
		args := make([]map[string]string, 0, len(m.subs))
		for k := range m.subs {
			args = append(args, map[string]string{"channel": k.channel, "instId": k.instID})
		}
		m.activeConn = conn
		m.mu.Unlock()

		sCtx, sCancel := context.WithTimeout(loopCtx, 5*time.Second)
		subErr := m.writeFrame(sCtx, conn, map[string]any{"op": "subscribe", "args": args})
		sCancel()
		if subErr != nil {
			m.mu.Lock()
			if m.activeConn == conn {
				m.activeConn = nil
			}
			m.mu.Unlock()
			_ = conn.CloseNow()
			if loopCtx.Err() == nil {
				flog.Warn("subscribe", "kline ws subscribe failed, retrying",
					"endpoint", m.endpoint, "topics", len(args), "error", subErr, "backoff", backoff)
			}
			if sleepErr := ctxSleep(loopCtx, backoff); sleepErr != nil {
				continue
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
				case <-loopCtx.Done():
					return
				case <-pingStop:
					return
				case <-ticker.C:
					pCtx, pCancel := context.WithTimeout(loopCtx, 4*time.Second)
					m.writeMu.Lock()
					err := c.Write(pCtx, websocket.MessageText, []byte("ping"))
					m.writeMu.Unlock()
					pCancel()
					if err != nil {
						_ = c.CloseNow()
						return
					}
				}
			}
		}(conn)

		gotData, err := m.readLoop(loopCtx, conn)
		close(pingStop)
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

func (m *okxKlineMux) readLoop(ctx context.Context, conn *websocket.Conn) (bool, error) {
	gotData := false
	for {
		readCtx, readCancel := context.WithTimeout(ctx, klineMuxReadIdleTimeout)
		_, msg, err := conn.Read(readCtx)
		readCancel()
		if err != nil {
			return gotData, err
		}
		trimmed := strings.TrimSpace(string(msg))
		if trimmed == "pong" || trimmed == "" {
			continue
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
			continue
		}
		key := okxTopicKey{channel: payload.Arg.Channel, instID: payload.Arg.InstID}
		m.mu.Lock()
		subs := m.subs[key]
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

		for _, row := range payload.Data {
			parsed := parseOKXCandleRows([][]string{row})
			if len(parsed) == 0 || parsed[0].Timestamp <= 0 {
				continue
			}
			gotData = true
			closed := len(row) >= 9 && row[8] == "1"
			for _, cb := range cbs {
				cb(parsed[0], closed)
			}
		}
	}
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
