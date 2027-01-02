package deskapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/coder/websocket"
)

const (
	tickerThrottleIntervalMs  = 500
	coldCatalogResolveTimeout = 2 * time.Second
	flushCoalesceWindow       = 16 * time.Millisecond
	defaultKlineFlushInterval = 250 * time.Millisecond
	defaultKlineBatchCap      = 64
)

type wsRawJSON []byte

type queuedKline struct {
	barTime int64
	closed  bool
	raw     wsRawJSON
}

type klineSubKey struct {
	symbol string
	tf     string
}

type klineBatchKey struct {
	sym    string
	tf     string
	source string
}

type upstreamKlineSub struct {
	refs   int
	cancel context.CancelFunc
}

type closedKlineWrite struct {
	source string
	sym    string
	tf     string
	candle types.Candle
}

type wsHub struct {
	server             *Server
	ctx                context.Context
	cancel             context.CancelFunc
	clientCount        atomic.Int32
	mu                 sync.Mutex
	closed             bool
	clients            map[*wsClient]struct{}
	klineSubs          map[klineSubKey]*upstreamKlineSub
	lastTickerAt       map[string]int64
	closedKlineCh      chan closedKlineWrite
	klineFlushInterval time.Duration
	klineBatchCap      int
	upsertKlinesFn     func(ctx context.Context, symbol, tf, source string, candles []types.Candle) error
	wg                 sync.WaitGroup
}

func newWSHub(srv *Server) *wsHub {
	ctx, cancel := context.WithCancel(context.Background())
	h := &wsHub{
		server:             srv,
		ctx:                ctx,
		cancel:             cancel,
		clients:            make(map[*wsClient]struct{}),
		klineSubs:          make(map[klineSubKey]*upstreamKlineSub),
		lastTickerAt:       make(map[string]int64),
		closedKlineCh:      make(chan closedKlineWrite, 256),
		klineFlushInterval: defaultKlineFlushInterval,
		klineBatchCap:      defaultKlineBatchCap,
	}
	if srv != nil && srv.cache != nil {
		h.wg.Add(1)
		go h.klineWriteLoop()
	}
	return h
}

func (h *wsHub) klineWriteLoop() {
	defer h.wg.Done()
	flushInterval := h.klineFlushInterval
	if flushInterval <= 0 {
		flushInterval = defaultKlineFlushInterval
	}
	batchCap := h.klineBatchCap
	if batchCap <= 0 {
		batchCap = defaultKlineBatchCap
	}

	batch := make([]closedKlineWrite, 0, batchCap)
	var timer *time.Timer
	var timerC <-chan time.Time
	stopTimer := func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer = nil
			timerC = nil
		}
	}

	for {
		select {
		case <-h.ctx.Done():
			stopTimer()
			h.drainAndFlushKlines(batch)
			return
		case w, ok := <-h.closedKlineCh:
			if !ok {
				stopTimer()
				h.flushClosedKlines(batch)
				return
			}
			batch = append(batch, w)
			if len(batch) >= batchCap {
				stopTimer()
				h.flushClosedKlines(batch)
				batch = batch[:0]
				continue
			}
			if timer == nil {
				timer = time.NewTimer(flushInterval)
				timerC = timer.C
			}
		case <-timerC:
			timer = nil
			timerC = nil
			h.flushClosedKlines(batch)
			batch = batch[:0]
		}
	}
}

func (h *wsHub) drainAndFlushKlines(batch []closedKlineWrite) {
	for {
		select {
		case w, ok := <-h.closedKlineCh:
			if !ok {
				h.flushClosedKlines(batch)
				return
			}
			batch = append(batch, w)
		default:
			h.flushClosedKlines(batch)
			return
		}
	}
}

func (h *wsHub) flushClosedKlines(batch []closedKlineWrite) {
	if len(batch) == 0 {
		return
	}
	upsert := h.upsertKlinesFn
	if upsert == nil {
		if h.server == nil || h.server.cache == nil {
			return
		}
		upsert = h.server.cache.UpsertKlines
	}

	groups := make(map[klineBatchKey][]types.Candle)
	order := make([]klineBatchKey, 0, 8)
	for _, w := range batch {
		key := klineBatchKey{sym: w.sym, tf: w.tf, source: w.source}
		if _, exists := groups[key]; !exists {
			order = append(order, key)
		}
		groups[key] = append(groups[key], w.candle)
	}

	for _, key := range order {
		// Use Background so shutdown drains still complete after h.ctx is cancelled.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = upsert(ctx, key.sym, key.tf, key.source, groups[key])
		cancel()
	}
}

func (h *wsHub) hasNoClients() bool {
	return h == nil || h.clientCount.Load() == 0
}

func (h *wsHub) close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.closed = true
	h.cancel()
	for _, sub := range h.klineSubs {
		sub.cancel()
	}
	h.klineSubs = make(map[klineSubKey]*upstreamKlineSub)
	for c := range h.clients {
		_ = c.conn.Close(websocket.StatusGoingAway, "server shutdown")
	}
	h.mu.Unlock()
	h.wg.Wait()
}

func (h *wsHub) observer() engine.DesktopObserver {
	return engine.DesktopObserver{
		OnTicker: func(_ string, t types.Ticker) {
			if h.hasNoClients() || t.LastPrice == nil {
				return
			}
			nowMs := time.Now().UnixMilli()
			h.mu.Lock()
			if lastMs, ok := h.lastTickerAt[t.Symbol]; ok && nowMs-lastMs < tickerThrottleIntervalMs {
				h.mu.Unlock()
				return
			}
			var raw wsRawJSON
			sent := false
			for c := range h.clients {
				if !c.wantsSymbol(t.Symbol) {
					continue
				}
				if !sent {
					msg := wsTickerMsg{
						Type:           "ticker",
						Symbol:         t.Symbol,
						TS:             nowMs / 1000,
						Price:          *t.LastPrice,
						Change24hPct:   t.ChangePct,
						QuoteVolume24h: t.QuoteVolume,
						OpenInterest:   t.OpenInterest,
						FundingRate:    t.FundingRate,
					}
					b, err := json.Marshal(msg)
					if err != nil {
						h.mu.Unlock()
						return
					}
					raw = wsRawJSON(b)
					sent = true
					h.lastTickerAt[t.Symbol] = nowMs
				}
				c.enqueueTicker(t.Symbol, raw)
			}
			h.mu.Unlock()
		},
		OnPulse: func(view engine.MarketPulseView) {
			if h.hasNoClients() {
				return
			}
			dir := ""
			switch view.State {
			case types.MarketStateImpulseUp, types.MarketStateTrendingUp, types.MarketStateStressUp:
				dir = "up"
			case types.MarketStateImpulseDown, types.MarketStateTrendingDown, types.MarketStateStressDown:
				dir = "down"
			}
			snap := view.Snapshot
			msg := wsPulseMsg{
				Type: "pulse",
				Pulse: PulseStatus{
					State:           view.State,
					Direction:       dir,
					UpdatedAt:       view.UpdatedAt,
					DataOK:          view.Snapshot.DataOK,
					MedianReturn60s: view.Snapshot.MedianReturn60s,
					MedianReturn300: view.Snapshot.MedianReturn300s,
					MedianZ60s:      view.Snapshot.MedianZ60s,
					UpBreadth60s:    view.Snapshot.UpBreadth60s,
					DownBreadth60s:  view.Snapshot.DownBreadth60s,
					Snapshot:        &snap,
				},
				SeasonRegime: view.SeasonRegime,
			}
			b, err := json.Marshal(msg)
			if err != nil {
				return
			}
			raw := wsRawJSON(b)
			h.mu.Lock()
			for c := range h.clients {
				c.enqueuePulse(raw)
			}
			h.mu.Unlock()
		},
		OnAnomaly: func(evt types.AnomalyEvent) {
			h.broadcastDiscrete(map[string]any{
				"type":    "anomaly",
				"anomaly": evt,
			})
		},
		OnNotice: func(n types.Notice) {
			h.broadcastDiscrete(map[string]any{
				"type":   "notice",
				"notice": n,
			})
		},
		OnKlineBatch: func(exName, sym, tf string, candles []types.Candle) {
			if h.server == nil || len(candles) == 0 {
				return
			}
			if h.server.klineMem != nil {
				h.server.klineMem.put(exName, sym, tf, candles)
			}
		},
	}
}

func (h *wsHub) broadcastAccountUpdated(acct AccountStatusView, positions []cache.OpenPosition, syncedTrades, syncedFills int) {
	if h.hasNoClients() {
		return
	}
	payload := map[string]any{
		"type":           "account_updated",
		"account":        acct,
		"open_positions": positions,
		"synced_at_ms":   time.Now().UnixMilli(),
	}
	if syncedTrades > 0 {
		payload["synced_trades"] = syncedTrades
	}
	if syncedFills > 0 {
		payload["synced_fills"] = syncedFills
	}
	h.broadcastDiscrete(payload)
}

func (h *wsHub) broadcastCatalogUpdated(availableSymbols []string, catalog []exchange.TradableInstrument) {
	if h.hasNoClients() || len(availableSymbols) == 0 {
		return
	}
	h.broadcastDiscrete(map[string]any{
		"type":              "catalog_updated",
		"available_symbols": availableSymbols,
		"symbol_catalog":    catalog,
	})
}

func (h *wsHub) broadcastDiscrete(payload any) {
	if h.hasNoClients() {
		return
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	raw := wsRawJSON(b)
	h.mu.Lock()
	for c := range h.clients {
		c.enqueueDiscreteRaw(raw)
	}
	h.mu.Unlock()
}

func (h *wsHub) broadcastBarsUpdated(sym, tf string, bars []Bar) {
	if h.hasNoClients() || len(bars) == 0 {
		return
	}
	payload := struct {
		Type   string `json:"type"`
		Symbol string `json:"symbol"`
		TF     string `json:"tf"`
		Bars   []Bar  `json:"bars"`
	}{
		Type:   "bars_updated",
		Symbol: sym,
		TF:     tf,
		Bars:   bars,
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	raw := wsRawJSON(b)
	h.mu.Lock()
	for c := range h.clients {
		if c.wantsKline(sym, tf) {
			c.enqueueDiscreteRaw(raw)
		}
	}
	h.mu.Unlock()
}

func (h *wsHub) onUpstreamKline(subEx, sym, tf string, candle types.Candle, closed bool) {
	if h.server != nil {
		activeEx := h.server.activeExchange()
		if subEx == "" {
			subEx = activeEx
		} else if !strings.EqualFold(subEx, activeEx) {
			return
		}
		updated := false
		if h.server.klineMem != nil {
			updated = h.server.klineMem.upsertOne(subEx, sym, tf, candle)
		}
		if updated {
			h.server.markBarsCacheFetched(subEx, sym, tf)
		}
		if closed && h.server.cache != nil {
			select {
			case h.closedKlineCh <- closedKlineWrite{source: subEx, sym: sym, tf: tf, candle: candle}:
			default:
			}
		}
	}
	if h.hasNoClients() {
		return
	}
	key := klineSubKey{symbol: sym, tf: tf}
	var entry queuedKline
	marshaled := false
	h.mu.Lock()
	for c := range h.clients {
		if !c.wantsKline(sym, tf) {
			continue
		}
		if !marshaled {
			msg := wsKlineMsg{
				Type:   "kline",
				Symbol: sym,
				TF:     tf,
				Bar: Bar{
					Time:     candle.Timestamp,
					Open:     candle.Open,
					High:     candle.High,
					Low:      candle.Low,
					Close:    candle.Close,
					Volume:   candle.Volume,
					QuoteVol: candle.QuoteVol,
				},
				Closed: closed,
			}
			b, err := json.Marshal(msg)
			if err != nil {
				h.mu.Unlock()
				return
			}
			entry = queuedKline{
				barTime: candle.Timestamp,
				closed:  closed,
				raw:     wsRawJSON(b),
			}
			marshaled = true
		}
		c.enqueueKline(key, entry)
	}
	h.mu.Unlock()
}

func (h *wsHub) addClient(c *wsClient) {
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.clientCount.Store(int32(len(h.clients)))
	h.mu.Unlock()
}

func (h *wsHub) removeClient(c *wsClient) {
	h.mu.Lock()
	delete(h.clients, c)
	h.clientCount.Store(int32(len(h.clients)))
	c.subMu.Lock()
	oldKlines := c.subKlines
	c.subSeq++
	c.subSymbols = nil
	c.subKlines = nil
	c.subMu.Unlock()
	for key := range oldKlines {
		h.releaseKlineLocked(key)
	}
	h.mu.Unlock()
}

type wsSubSpec struct {
	Symbol string   `json:"symbol"`
	TFs    []string `json:"tfs"`
}

func normalizeSubSpecs(subs []wsSubSpec) []wsSubSpec {
	out := make([]wsSubSpec, 0, len(subs))
	for _, item := range subs {
		sym := canonicalSymbol(item.Symbol)
		if sym == "MARKET" {
			sym = "BTC/USDT:USDT"
		}
		if sym == "" {
			continue
		}
		seenTF := make(map[string]bool, len(item.TFs))
		normTFs := make([]string, 0, len(item.TFs))
		for _, rawTF := range item.TFs {
			tf := normalizeTF(rawTF)
			if !seenTF[tf] {
				seenTF[tf] = true
				normTFs = append(normTFs, tf)
			}
		}
		out = append(out, wsSubSpec{Symbol: sym, TFs: normTFs})
	}
	return out
}

func (h *wsHub) resolveSubSpecsFast(subs []wsSubSpec) ([]wsSubSpec, bool) {
	norm := normalizeSubSpecs(subs)
	if h.server == nil || len(norm) == 0 {
		return norm, false
	}
	exName := h.server.activeExchange()
	for i := range norm {
		resolved, allowKnown, allowed := exchange.ResolveTradableSymbolNonBlocking(exName, norm[i].Symbol)
		if !allowKnown {
			return nil, true
		}
		if allowed && resolved != "" {
			norm[i].Symbol = resolved
		}
	}
	return norm, false
}

func (h *wsHub) resolveSubSpecsCold(ctx context.Context, subs []wsSubSpec) []wsSubSpec {
	norm := normalizeSubSpecs(subs)
	if h.server == nil || len(norm) == 0 {
		return norm
	}
	exName := h.server.activeExchange()
	attemptedFetch := false
	for i := range norm {
		sym := norm[i].Symbol
		if resolved, allowKnown, allowed := exchange.ResolveTradableSymbolNonBlocking(exName, sym); allowKnown {
			if allowed && resolved != "" {
				norm[i].Symbol = resolved
			}
			continue
		}
		if attemptedFetch {
			continue
		}
		attemptedFetch = true
		rCtx, cancel := context.WithTimeout(ctx, coldCatalogResolveTimeout)
		resolved, allowKnown, allowed := exchange.ResolveTradableSymbolCached(rCtx, exName, sym)
		cancel()
		if allowKnown && allowed && resolved != "" {
			norm[i].Symbol = resolved
		}
	}
	return norm
}

func (h *wsHub) applyResolvedSubscriptions(c *wsClient, resolved []wsSubSpec, seq uint64, checkSeq bool) ([]wsSubSpec, bool) {
	newSyms := make(map[string]bool, len(resolved))
	newKlines := make(map[klineSubKey]bool, len(resolved)*2)
	applied := make([]wsSubSpec, 0, len(resolved))

	for _, item := range resolved {
		sym := item.Symbol
		if sym == "" {
			continue
		}
		newSyms[sym] = true
		normTFs := make([]string, 0, len(item.TFs))
		for _, tf := range item.TFs {
			key := klineSubKey{symbol: sym, tf: tf}
			if !newKlines[key] {
				newKlines[key] = true
				normTFs = append(normTFs, tf)
			}
		}
		applied = append(applied, wsSubSpec{Symbol: sym, TFs: normTFs})
	}

	h.mu.Lock()
	if checkSeq {
		if _, ok := h.clients[c]; !ok {
			h.mu.Unlock()
			return nil, false
		}
	}
	c.subMu.Lock()
	if checkSeq && c.subSeq != seq {
		c.subMu.Unlock()
		h.mu.Unlock()
		return nil, false
	}
	if !checkSeq {
		c.subSeq++
	}
	oldKlines := c.subKlines
	c.subSymbols = newSyms
	c.subKlines = newKlines
	c.subMu.Unlock()

	for key := range newKlines {
		if !oldKlines[key] {
			h.acquireKlineLocked(key)
		}
	}
	for key := range oldKlines {
		if !newKlines[key] {
			h.releaseKlineLocked(key)
		}
	}
	h.mu.Unlock()
	return applied, true
}

func (h *wsHub) setClientSubscriptions(c *wsClient, subs []wsSubSpec) []wsSubSpec {
	resolved, needsCold := h.resolveSubSpecsFast(subs)
	if needsCold {
		resolved = h.resolveSubSpecsCold(h.ctx, subs)
	}
	applied, _ := h.applyResolvedSubscriptions(c, resolved, 0, false)
	return applied
}

func enqueueSubscribedAck(client *wsClient, applied []wsSubSpec) {
	firstSym := ""
	var firstTFs []string
	if len(applied) > 0 {
		firstSym = applied[0].Symbol
		firstTFs = applied[0].TFs
	}
	client.enqueueDiscrete(map[string]any{
		"type":   "subscribed",
		"symbol": firstSym,
		"tfs":    firstTFs,
		"subs":   applied,
	})
}

func (h *wsHub) acquireKlineLocked(key klineSubKey) {
	if h.closed {
		return
	}
	if sub, ok := h.klineSubs[key]; ok {
		sub.refs++
		return
	}
	h.spawnKlineSubLocked(key, 1)
}

func (h *wsHub) spawnKlineSubLocked(key klineSubKey, refs int) {
	subCtx, cancel := context.WithCancel(h.ctx)
	h.klineSubs[key] = &upstreamKlineSub{refs: refs, cancel: cancel}

	sym, tf := key.symbol, key.tf
	activeEx := "bybit"
	if h.server != nil {
		activeEx = h.server.activeExchange()
	}
	subEx := activeEx
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		cb := func(candle types.Candle, closed bool) {
			if subCtx.Err() != nil {
				return
			}
			h.onUpstreamKline(subEx, sym, tf, candle, closed)
		}
		if h.server != nil && h.server.pipeline != nil &&
			strings.EqualFold(h.server.pipeline.PrimaryExchange(), subEx) {
			if ex := h.server.pipeline.PrimaryExchangeClient(); ex != nil {
				if ks, ok := ex.(exchange.KlineSubscriber); ok {
					_ = ks.SubscribeKline(subCtx, sym, tf, cb)
					return
				}
			}
		}
		_ = exchange.SubscribeKlineForExchange(subCtx, subEx, sym, tf, cb)
	}()
}

// restartKlines tears down and re-establishes active kline streams when the market data source changes.
func (h *wsHub) restartKlines() {
	if h == nil || h.closed {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || len(h.klineSubs) == 0 {
		return
	}
	prev := make(map[klineSubKey]int, len(h.klineSubs))
	for k, sub := range h.klineSubs {
		prev[k] = sub.refs
		sub.cancel()
		delete(h.klineSubs, k)
	}
	for k, refs := range prev {
		h.spawnKlineSubLocked(k, refs)
	}
}

func (h *wsHub) releaseKlineLocked(key klineSubKey) {
	sub, ok := h.klineSubs[key]
	if !ok {
		return
	}
	sub.refs--
	if sub.refs <= 0 {
		sub.cancel()
		delete(h.klineSubs, key)
	}
}

// -----------------------------------------------------------------------------
// WebSocket handler & 16ms coalescing client
// -----------------------------------------------------------------------------

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: s.wsOriginPatterns(),
		Subprotocols:   []string{wsSubprotocolV1},
	})
	if err != nil {
		return
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	client := newWSClient(s.wsHub, conn)
	s.wsHub.addClient(client)
	defer s.wsHub.removeClient(client)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var subWG sync.WaitGroup
	var subCancel context.CancelFunc
	defer func() {
		if subCancel != nil {
			subCancel()
		}
		subWG.Wait()
	}()

	go client.flushLoop(ctx)

	for {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			close(client.done)
			return
		}
		var req struct {
			Type   string      `json:"type"`
			Symbol string      `json:"symbol"`
			TFs    []string    `json:"tfs"`
			Subs   []wsSubSpec `json:"subs"`
		}
		if err := json.Unmarshal(msg, &req); err != nil {
			client.enqueueDiscrete(map[string]any{
				"type":    "error",
				"message": "invalid JSON subscribe payload",
			})
			continue
		}
		if req.Type == "subscribe" {
			specs := req.Subs
			if len(specs) == 0 && strings.TrimSpace(req.Symbol) != "" {
				specs = []wsSubSpec{{Symbol: req.Symbol, TFs: req.TFs}}
			}
			if subCancel != nil {
				subCancel()
				subCancel = nil
			}
			seq := client.nextSubSeq()
			resolved, needsCold := s.wsHub.resolveSubSpecsFast(specs)
			if !needsCold {
				if applied, ok := s.wsHub.applyResolvedSubscriptions(client, resolved, seq, true); ok {
					enqueueSubscribedAck(client, applied)
				}
				continue
			}

			subCtx, cancelSub := context.WithCancel(ctx)
			subCancel = cancelSub
			specsCopy := append([]wsSubSpec(nil), specs...)
			subWG.Add(1)
			go func(resolveCtx context.Context, stop context.CancelFunc, reqSeq uint64, reqSpecs []wsSubSpec) {
				defer subWG.Done()
				defer stop()
				resolved := s.wsHub.resolveSubSpecsCold(resolveCtx, reqSpecs)
				if resolveCtx.Err() != nil {
					return
				}
				if applied, ok := s.wsHub.applyResolvedSubscriptions(client, resolved, reqSeq, true); ok {
					enqueueSubscribedAck(client, applied)
				}
			}(subCtx, cancelSub, seq, specsCopy)
		}
	}
}

type wsTickerMsg struct {
	Type           string   `json:"type"`
	Symbol         string   `json:"symbol"`
	TS             int64    `json:"ts"`
	Price          float64  `json:"price"`
	Change24hPct   *float64 `json:"change_24h_pct,omitempty"`
	QuoteVolume24h *float64 `json:"quote_volume_24h,omitempty"`
	OpenInterest   *float64 `json:"open_interest,omitempty"`
	FundingRate    *float64 `json:"funding_rate,omitempty"`
}

type wsKlineMsg struct {
	Type   string `json:"type"`
	Symbol string `json:"symbol"`
	TF     string `json:"tf"`
	Bar    Bar    `json:"bar"`
	Closed bool   `json:"closed"`
}

type wsPulseMsg struct {
	Type         string             `json:"type"`
	Pulse        PulseStatus        `json:"pulse"`
	SeasonRegime types.SeasonRegime `json:"season_regime,omitempty"`
}

type wsClient struct {
	hub  *wsHub
	conn *websocket.Conn

	subMu      sync.RWMutex
	subSeq     uint64
	subSymbols map[string]bool
	subKlines  map[klineSubKey]bool

	bufMu    sync.Mutex
	tickers  map[string]wsRawJSON
	klines   map[klineSubKey]queuedKline
	pulse    wsRawJSON
	discrete []wsRawJSON

	wake         chan struct{}
	done         chan struct{}
	flushWakeups atomic.Uint64
	flushBatches atomic.Uint64
}

func newWSClient(hub *wsHub, conn *websocket.Conn) *wsClient {
	return &wsClient{
		hub:     hub,
		conn:    conn,
		tickers: make(map[string]wsRawJSON),
		klines:  make(map[klineSubKey]queuedKline),
		wake:    make(chan struct{}, 1),
		done:    make(chan struct{}),
	}
}

func (c *wsClient) nextSubSeq() uint64 {
	c.subMu.Lock()
	c.subSeq++
	seq := c.subSeq
	c.subMu.Unlock()
	return seq
}

func (c *wsClient) signalWake() {
	if c.wake == nil {
		return
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *wsClient) wantsSymbol(sym string) bool {
	c.subMu.RLock()
	match := c.subSymbols[sym]
	c.subMu.RUnlock()
	return match
}

func (c *wsClient) wantsKline(sym, tf string) bool {
	c.subMu.RLock()
	match := c.subKlines[klineSubKey{symbol: sym, tf: tf}]
	c.subMu.RUnlock()
	return match
}

func (c *wsClient) enqueueTicker(sym string, raw wsRawJSON) {
	c.bufMu.Lock()
	c.tickers[sym] = raw
	c.bufMu.Unlock()
	c.signalWake()
}

func (c *wsClient) enqueueKline(key klineSubKey, entry queuedKline) {
	c.bufMu.Lock()
	if prev, ok := c.klines[key]; ok && prev.closed && !entry.closed && prev.barTime == entry.barTime {
		c.bufMu.Unlock()
		return
	}
	c.klines[key] = entry
	c.bufMu.Unlock()
	c.signalWake()
}

func (c *wsClient) enqueuePulse(raw wsRawJSON) {
	c.bufMu.Lock()
	c.pulse = raw
	c.bufMu.Unlock()
	c.signalWake()
}

func (c *wsClient) enqueueDiscrete(msg any) {
	b, err := json.Marshal(msg)
	if err != nil {
		return
	}
	c.enqueueDiscreteRaw(wsRawJSON(b))
}

func (c *wsClient) enqueueDiscreteRaw(raw wsRawJSON) {
	c.bufMu.Lock()
	const maxDiscreteQueue = 256
	if len(c.discrete) >= maxDiscreteQueue {
		c.discrete = c.discrete[1:]
	}
	c.discrete = append(c.discrete, raw)
	c.bufMu.Unlock()
	c.signalWake()
}

func (c *wsClient) hasPending() bool {
	c.bufMu.Lock()
	pending := len(c.tickers) > 0 || len(c.klines) > 0 || len(c.pulse) > 0 || len(c.discrete) > 0
	c.bufMu.Unlock()
	return pending
}

func (c *wsClient) flushPending(ctx context.Context) bool {
	c.bufMu.Lock()
	if len(c.tickers) == 0 && len(c.klines) == 0 && len(c.pulse) == 0 && len(c.discrete) == 0 {
		c.bufMu.Unlock()
		return true
	}
	var tickers map[string]wsRawJSON
	if len(c.tickers) > 0 {
		tickers = c.tickers
		c.tickers = make(map[string]wsRawJSON)
	}
	var klines map[klineSubKey]queuedKline
	if len(c.klines) > 0 {
		klines = c.klines
		c.klines = make(map[klineSubKey]queuedKline)
	}
	pulse := c.pulse
	discrete := c.discrete
	c.pulse = nil
	c.discrete = nil
	c.bufMu.Unlock()

	c.flushBatches.Add(1)

	for _, item := range discrete {
		if !c.writeRaw(ctx, item) {
			return false
		}
	}
	if len(pulse) > 0 {
		if !c.writeRaw(ctx, pulse) {
			return false
		}
	}
	for _, tk := range tickers {
		if !c.writeRaw(ctx, tk) {
			return false
		}
	}
	for _, kl := range klines {
		if !c.writeRaw(ctx, kl.raw) {
			return false
		}
	}
	return true
}

func (c *wsClient) flushLoop(ctx context.Context) {
	var timer *time.Timer
	var timerCh <-chan time.Time
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-c.done:
			return
		case <-c.wake:
			c.flushWakeups.Add(1)
			if timerCh == nil {
				if timer == nil {
					timer = time.NewTimer(flushCoalesceWindow)
				} else {
					timer.Reset(flushCoalesceWindow)
				}
				timerCh = timer.C
			}
		case <-timerCh:
			timerCh = nil
			c.flushWakeups.Add(1)
			if !c.flushPending(ctx) {
				return
			}
			if c.hasPending() {
				timer.Reset(flushCoalesceWindow)
				timerCh = timer.C
			}
		}
	}
}

func (c *wsClient) writeRaw(ctx context.Context, b []byte) bool {
	wCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	err := c.conn.Write(wCtx, websocket.MessageText, b)
	cancel()
	if err != nil {
		_ = c.conn.Close(websocket.StatusNormalClosure, "write error")
		return false
	}
	return true
}
