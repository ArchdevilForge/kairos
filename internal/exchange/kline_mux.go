package exchange

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

const (
	klineMuxIdleGrace       = 30 * time.Second
	klineMuxReadIdleTimeout = 75 * time.Second
)

// wsTextConn serializes text/JSON writes on a single WebSocket connection.
type wsTextConn struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
}

func (c *wsTextConn) writeText(ctx context.Context, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.conn.Write(ctx, websocket.MessageText, payload)
}

func (c *wsTextConn) writeJSON(ctx context.Context, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeText(ctx, raw)
}

type klineSub struct {
	id uint64
	cb func(types.Candle, bool)
}

// klineMuxHooks parameterizes protocol-specific WebSocket operations for a klineMux.
type klineMuxHooks[K comparable] struct {
	name            string
	pingInterval    time.Duration
	idleGrace       time.Duration
	readIdleTimeout time.Duration
	initialBackoff  time.Duration
	subscribeOne    func(ctx context.Context, wconn *wsTextConn, key K) error
	unsubscribeOne  func(ctx context.Context, wconn *wsTextConn, key K) error
	subscribeAll    func(ctx context.Context, wconn *wsTextConn, keys []K) error
	startPing       func(ctx context.Context, wconn *wsTextConn) func()
	handleMessage   func(ctx context.Context, wconn *wsTextConn, msg []byte) (key K, candles []types.Candle, confirms []bool, ok bool, err error)
}

// klineMux multiplexes live kline subscriptions for a single exchange WebSocket endpoint,
// owning subscriber registration, idle-grace shutdown, reconnect backoff, and read loops.
type klineMux[K comparable] struct {
	endpoint    string
	hooks       klineMuxHooks[K]
	onIdleClose func(*klineMux[K])

	mu         sync.Mutex
	subs       map[K][]klineSub
	nextID     uint64
	running    bool
	closed     bool
	closedCh   chan struct{}
	idleTimer  *time.Timer
	activeConn *wsTextConn
	loopCancel context.CancelFunc
	wg         sync.WaitGroup
}

func newKlineMux[K comparable](endpoint string, hooks klineMuxHooks[K], onIdleClose func(*klineMux[K])) *klineMux[K] {
	return &klineMux[K]{
		endpoint:    endpoint,
		hooks:       hooks,
		onIdleClose: onIdleClose,
		subs:        make(map[K][]klineSub),
		closedCh:    make(chan struct{}),
	}
}

type klineMuxPool[K comparable] struct {
	mu    sync.Mutex
	muxes map[string]*klineMux[K]
}

func newKlineMuxPool[K comparable]() *klineMuxPool[K] {
	return &klineMuxPool[K]{
		muxes: make(map[string]*klineMux[K]),
	}
}

func (p *klineMuxPool[K]) get(ep string, hooks klineMuxHooks[K]) *klineMux[K] {
	p.mu.Lock()
	defer p.mu.Unlock()
	if m, ok := p.muxes[ep]; ok && !m.isClosed() {
		return m
	}
	m := newKlineMux(ep, hooks, func(closed *klineMux[K]) {
		p.remove(ep, closed)
	})
	p.muxes[ep] = m
	return m
}

func (p *klineMuxPool[K]) remove(ep string, m *klineMux[K]) {
	p.mu.Lock()
	if p.muxes[ep] == m {
		delete(p.muxes, ep)
	}
	p.mu.Unlock()
}

func (p *klineMuxPool[K]) reset() {
	p.mu.Lock()
	list := make([]*klineMux[K], 0, len(p.muxes))
	for _, m := range p.muxes {
		list = append(list, m)
	}
	clear(p.muxes)
	p.mu.Unlock()

	for _, m := range list {
		m.shutdown()
	}
}

func resetKlineMuxes() {
	bybitKlineMuxPool.reset()
	okxKlineMuxPool.reset()
}

func (m *klineMux[K]) effectiveIdleGrace() time.Duration {
	if m.hooks.idleGrace > 0 {
		return m.hooks.idleGrace
	}
	return klineMuxIdleGrace
}

func (m *klineMux[K]) effectiveReadIdleTimeout() time.Duration {
	idleTimeout := m.hooks.readIdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = klineMuxReadIdleTimeout
	}
	if pi := m.hooks.pingInterval; pi > 0 && pi*3 > idleTimeout {
		idleTimeout = pi * 3
	}
	return idleTimeout
}

func (m *klineMux[K]) effectiveInitialBackoff() time.Duration {
	if m.hooks.initialBackoff > 0 {
		return m.hooks.initialBackoff
	}
	return wsInitialBackoff
}

func (m *klineMux[K]) isClosed() bool {
	m.mu.Lock()
	c := m.closed
	m.mu.Unlock()
	return c
}

func (m *klineMux[K]) shutdown() {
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

func (m *klineMux[K]) closeIfIdle() {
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

	if m.onIdleClose != nil {
		m.onIdleClose(m)
	}
	if cancel != nil {
		cancel()
	}
	if wconn != nil {
		_ = wconn.conn.CloseNow()
	}
}

func (m *klineMux[K]) subscribe(ctx context.Context, key K, onKline func(types.Candle, bool)) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return fmt.Errorf("%s kline mux closed", m.hooks.name)
	}
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	m.nextID++
	subID := m.nextID
	wasEmpty := len(m.subs[key]) == 0
	m.subs[key] = append(m.subs[key], klineSub{id: subID, cb: onKline})
	wconn := m.activeConn
	if !m.running {
		m.running = true
		loopCtx, loopCancel := context.WithCancel(context.Background())
		m.loopCancel = loopCancel
		m.wg.Add(1)
		go m.runLoop(loopCtx)
	}
	m.mu.Unlock()

	if wasEmpty && wconn != nil && m.hooks.subscribeOne != nil {
		wCtx, wCancel := context.WithTimeout(ctx, 3*time.Second)
		err := m.hooks.subscribeOne(wCtx, wconn, key)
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
	wconn = m.activeConn
	if emptyAll && m.idleTimer == nil && !m.closed && m.running {
		m.idleTimer = time.AfterFunc(m.effectiveIdleGrace(), m.closeIfIdle)
	}
	m.mu.Unlock()

	if lastForTopic && wconn != nil && !closed && m.hooks.unsubscribeOne != nil {
		uCtx, uCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = m.hooks.unsubscribeOne(uCtx, wconn, key)
		uCancel()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if muxClosed {
		return fmt.Errorf("%s kline mux closed", m.hooks.name)
	}
	return nil
}

func (m *klineMux[K]) runLoop(loopCtx context.Context) {
	defer m.wg.Done()
	initBackoff := m.effectiveInitialBackoff()
	backoff := initBackoff
	flog := newFeedLog(m.hooks.name + "-kline")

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

		wconn := &wsTextConn{conn: conn}
		m.mu.Lock()
		if m.closed || loopCtx.Err() != nil || len(m.subs) == 0 {
			m.running = false
			m.activeConn = nil
			m.mu.Unlock()
			_ = conn.CloseNow()
			return
		}
		keys := make([]K, 0, len(m.subs))
		for k := range m.subs {
			keys = append(keys, k)
		}
		m.activeConn = wconn
		m.mu.Unlock()

		var subErr error
		if m.hooks.subscribeAll != nil {
			subErr = m.hooks.subscribeAll(loopCtx, wconn, keys)
		}
		if subErr != nil {
			m.mu.Lock()
			if m.activeConn == wconn {
				m.activeConn = nil
			}
			m.mu.Unlock()
			_ = conn.CloseNow()
			if loopCtx.Err() == nil {
				flog.Warn("subscribe", "kline ws subscribe failed, retrying",
					"endpoint", m.endpoint, "topics", len(keys), "error", subErr, "backoff", backoff)
			}
			if sleepErr := ctxSleep(loopCtx, backoff); sleepErr != nil {
				continue
			}
			backoff = nextWSBackoff(backoff)
			continue
		}

		stopPing := func() {}
		if m.hooks.startPing != nil {
			stopPing = m.hooks.startPing(loopCtx, wconn)
		}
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
			backoff = initBackoff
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

func (m *klineMux[K]) readLoop(ctx context.Context, wconn *wsTextConn) (bool, error) {
	idleTimeout := m.effectiveReadIdleTimeout()
	gotData := false
	for {
		readCtx, readCancel := context.WithTimeout(ctx, idleTimeout)
		_, msg, err := wconn.conn.Read(readCtx)
		readCancel()
		if err != nil {
			return gotData, err
		}
		if m.hooks.handleMessage == nil {
			continue
		}
		key, candles, confirms, ok, handleErr := m.hooks.handleMessage(ctx, wconn, msg)
		if handleErr != nil {
			return gotData, handleErr
		}
		if !ok || len(candles) == 0 {
			continue
		}
		gotData = true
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
		for _, cb := range cbs {
			for i, c := range candles {
				cb(c, confirms[i])
			}
		}
	}
}
