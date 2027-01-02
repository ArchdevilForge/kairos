package deskapi

import (
	"container/list"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/cycle"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/trainer"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	defaultAutoSyncInterval     = 2 * time.Minute
	defaultAutoSyncInitialDelay = 500 * time.Millisecond
	defaultBootstrapCatalogWait = 6 * time.Second
)

type accountSyncCall struct {
	done chan struct{}
	resp AccountSyncResponse
	err  error
}

// Server exposes the local loopback HTTP & WebSocket API for Kairos Desk.
type Server struct {
	pipeline        *engine.Pipeline
	cache           *cache.Store
	exchangeMu      sync.RWMutex
	marketExchange  string
	accountExchange string
	marketClients   map[string]exchange.Exchange
	acctClientsMu   sync.RWMutex
	acctClients     map[string]exchange.AccountClient
	restFallback    exchange.Exchange
	token           string

	securityMu     sync.RWMutex
	boundPort      int
	allowedOrigins map[string]struct{}

	wsTicketsMu sync.Mutex
	wsTickets   map[string]time.Time

	wsHub *wsHub

	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgWG     sync.WaitGroup

	bgLoopsMu            sync.Mutex
	bgLoopsStarted       bool
	autoSyncInterval     time.Duration
	autoSyncInitialDelay time.Duration

	catalogWarmMu  sync.Mutex
	catalogWarming bool

	syncMu       sync.Mutex
	syncInFlight map[string]*accountSyncCall
	lastSyncAt   map[string]time.Time

	cycleCacheMu sync.Mutex
	cycleCache   map[string]cachedCycle

	klineMem     *klineMemCache
	histMem      *histMemCache
	barsFetchMu  sync.Mutex
	barsFetchAt  map[string]time.Time
	barsWarming  map[string]bool
	barsInFlight map[string]*barsFetchCall

	tradersMu          sync.Mutex
	traderListMem      map[string]traderListMemEntry
	traderRecMem       map[string]traderRecMemEntry
	traderRecSeq       uint64
	traderListInFlight map[string]bool
	traderRecInFlight  map[string]bool

	trainer *trainer.Service

	screener       *detector.ScreenerEngine
	watchlistMu    sync.RWMutex
	watchlistSet   map[string]bool
	watchlistAt    time.Time
	optionsWarmMu  sync.Mutex
	optionsWarming bool
}

type cachedCycle struct {
	cm types.CycleMap
	ok bool
	at time.Time
}

type barsFetchCall struct {
	done    chan struct{}
	candles []types.Candle
	err     error
}

const (
	klineMemCacheMaxKeys  = 128
	klineMemCacheMaxBars  = 1500
	histMemCacheMaxKeys   = 128
	histMemCacheTTL       = 5 * time.Minute
	cyclePositiveCacheTTL = 3 * time.Minute
	cycleNegativeCacheTTL = 30 * time.Second
)

type histMemEntry struct {
	key     string
	candles []types.Candle
	at      time.Time
	elem    *list.Element
}

type histMemCache struct {
	mu      sync.Mutex
	maxKeys int
	ttl     time.Duration
	items   map[string]*histMemEntry
	order   *list.List
}

func newHistMemCache(maxKeys int, ttl time.Duration) *histMemCache {
	return &histMemCache{
		maxKeys: maxKeys,
		ttl:     ttl,
		items:   make(map[string]*histMemEntry, maxKeys),
		order:   list.New(),
	}
}

func histMemKey(source, sym, tf string, limit int, beforeTS int64) string {
	return source + "|" + sym + "|" + tf + "|" + strconv.Itoa(limit) + "|" + strconv.FormatInt(beforeTS, 10)
}

func copyCandlesBefore(candles []types.Candle, beforeTS int64) []types.Candle {
	if len(candles) == 0 {
		return nil
	}
	if beforeTS <= 0 {
		out := make([]types.Candle, len(candles))
		copy(out, candles)
		return out
	}
	out := make([]types.Candle, 0, len(candles))
	for _, c := range candles {
		if c.Timestamp < beforeTS {
			out = append(out, c)
		}
	}
	return out
}

func (c *histMemCache) get(source, sym, tf string, limit int, beforeTS int64) ([]types.Candle, bool) {
	if c == nil || beforeTS <= 0 {
		return nil, false
	}
	key := histMemKey(source, sym, tf, limit, beforeTS)
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.items[key]
	if !ok || len(ent.candles) == 0 {
		return nil, false
	}
	if time.Since(ent.at) >= c.ttl {
		delete(c.items, key)
		c.order.Remove(ent.elem)
		return nil, false
	}
	c.order.MoveToFront(ent.elem)
	return copyCandlesBefore(ent.candles, beforeTS), true
}

func (c *histMemCache) put(source, sym, tf string, limit int, beforeTS int64, candles []types.Candle) {
	if c == nil || beforeTS <= 0 || len(candles) == 0 {
		return
	}
	filtered := copyCandlesBefore(candles, beforeTS)
	if len(filtered) == 0 {
		return
	}
	if limit > 0 && len(filtered) > limit {
		filtered = filtered[len(filtered)-limit:]
	}
	key := histMemKey(source, sym, tf, limit, beforeTS)
	c.mu.Lock()
	defer c.mu.Unlock()
	if ent, ok := c.items[key]; ok {
		ent.candles = filtered
		ent.at = time.Now()
		c.order.MoveToFront(ent.elem)
		return
	}
	if len(c.items) >= c.maxKeys {
		if back := c.order.Back(); back != nil {
			old := back.Value.(*histMemEntry)
			delete(c.items, old.key)
			c.order.Remove(back)
		}
	}
	ent := &histMemEntry{key: key, candles: filtered, at: time.Now()}
	ent.elem = c.order.PushFront(ent)
	c.items[key] = ent
}

func (c *histMemCache) clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	clear(c.items)
	c.order.Init()
	c.mu.Unlock()
}

type klineMemEntry struct {
	key     string
	candles []types.Candle
	elem    *list.Element
}

type klineMemCache struct {
	mu      sync.Mutex
	maxKeys int
	maxBars int
	items   map[string]*klineMemEntry
	order   *list.List
}

func newKlineMemCache(maxKeys, maxBars int) *klineMemCache {
	return &klineMemCache{
		maxKeys: maxKeys,
		maxBars: maxBars,
		items:   make(map[string]*klineMemEntry, maxKeys),
		order:   list.New(),
	}
}

func klineMemKey(source, sym, tf string) string {
	return source + "|" + sym + "|" + tf
}

func (c *klineMemCache) get(source, sym, tf string, limit int) ([]types.Candle, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.items[klineMemKey(source, sym, tf)]
	if !ok || len(ent.candles) == 0 {
		return nil, false
	}
	c.order.MoveToFront(ent.elem)
	src := ent.candles
	if limit > 0 && len(src) > limit {
		src = src[len(src)-limit:]
	}
	out := make([]types.Candle, len(src))
	copy(out, src)
	return out, true
}

func (c *klineMemCache) getUpTo(source, sym, tf string, maxOpenSec int64, limit int) ([]types.Candle, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.items[klineMemKey(source, sym, tf)]
	if !ok || len(ent.candles) == 0 {
		return nil, false
	}
	// Binary search first candle strictly > maxOpenSec.
	idx := sort.Search(len(ent.candles), func(i int) bool {
		return ent.candles[i].Timestamp > maxOpenSec
	})
	if idx == 0 {
		return nil, false
	}
	start := 0
	if limit > 0 && idx > limit {
		start = idx - limit
	}
	out := make([]types.Candle, idx-start)
	copy(out, ent.candles[start:idx])
	return out, true
}

func (c *klineMemCache) put(source, sym, tf string, candles []types.Candle) []types.Candle {
	if c == nil || len(candles) == 0 {
		return nil
	}
	key := klineMemKey(source, sym, tf)
	c.mu.Lock()
	defer c.mu.Unlock()

	if ent, ok := c.items[key]; ok {
		ent.candles = mergeCandlesAscending(ent.candles, candles, c.maxBars)
		c.order.MoveToFront(ent.elem)
		cp := make([]types.Candle, len(ent.candles))
		copy(cp, ent.candles)
		return cp
	}

	merged := mergeCandlesAscending(nil, candles, c.maxBars)
	if len(merged) == 0 {
		return nil
	}
	if len(c.items) >= c.maxKeys {
		if back := c.order.Back(); back != nil {
			old := back.Value.(*klineMemEntry)
			delete(c.items, old.key)
			c.order.Remove(back)
		}
	}
	ent := &klineMemEntry{key: key, candles: merged}
	ent.elem = c.order.PushFront(ent)
	c.items[key] = ent
	cp := make([]types.Candle, len(merged))
	copy(cp, merged)
	return cp
}

func (c *klineMemCache) upsertOne(source, sym, tf string, candle types.Candle) bool {
	if c == nil || candle.Timestamp <= 0 {
		return false
	}
	key := klineMemKey(source, sym, tf)
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.items[key]
	if !ok || len(ent.candles) == 0 {
		return false
	}
	lastIdx := len(ent.candles) - 1
	lastTS := ent.candles[lastIdx].Timestamp
	if candle.Timestamp == lastTS {
		ent.candles[lastIdx] = candle
		c.order.MoveToFront(ent.elem)
		return true
	}
	if candle.Timestamp > lastTS {
		tfSec := maxInt64(60, tfDurationSec(tf))
		if candle.Timestamp-lastTS > tfSec+tfSec/2 {
			return false
		}
		ent.candles = append(ent.candles, candle)
		if len(ent.candles) > c.maxBars {
			ent.candles = ent.candles[len(ent.candles)-c.maxBars:]
		}
		c.order.MoveToFront(ent.elem)
		return true
	}
	ent.candles = mergeCandlesAscending(ent.candles, []types.Candle{candle}, c.maxBars)
	c.order.MoveToFront(ent.elem)
	return false
}

func (c *klineMemCache) clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	clear(c.items)
	c.order.Init()
	c.mu.Unlock()
}

func mergeCandlesAscending(existing, incoming []types.Candle, maxBars int) []types.Candle {
	if len(existing) == 0 && len(incoming) == 0 {
		return nil
	}
	if len(existing) > 0 && len(incoming) > 0 && incoming[0].Timestamp > existing[len(existing)-1].Timestamp {
		sorted := true
		for i := 1; i < len(incoming); i++ {
			if incoming[i].Timestamp < incoming[i-1].Timestamp {
				sorted = false
				break
			}
		}
		if sorted {
			combined := make([]types.Candle, 0, len(existing)+len(incoming))
			combined = append(combined, existing...)
			combined = append(combined, incoming...)
			if maxBars > 0 && len(combined) > maxBars {
				combined = combined[len(combined)-maxBars:]
			}
			return combined
		}
	}
	byTS := make(map[int64]types.Candle, len(existing)+len(incoming))
	for _, b := range existing {
		if b.Timestamp > 0 {
			byTS[b.Timestamp] = b
		}
	}
	for _, b := range incoming {
		if b.Timestamp > 0 {
			byTS[b.Timestamp] = b
		}
	}
	if len(byTS) == 0 {
		return nil
	}
	out := make([]types.Candle, 0, len(byTS))
	for _, b := range byTS {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp < out[j].Timestamp })
	if maxBars > 0 && len(out) > maxBars {
		out = out[len(out)-maxBars:]
	}
	return out
}

// NewServer builds a deskapi Server wired to pipeline, derived cache, and bearer auth token.
func NewServer(pipeline *engine.Pipeline, cacheStore *cache.Store, token string) *Server {
	var initMarketEx, initAccountEx string
	if cacheStore != nil {
		initMarketEx, initAccountEx = restoreNonSecretSettings(context.Background(), cacheStore, pipeline)
	}

	bgCtx, bgCancel := context.WithCancel(context.Background())
	exName := "bybit"
	if initMarketEx != "" {
		exName = initMarketEx
	} else if pipeline != nil {
		if p := strings.ToLower(strings.TrimSpace(pipeline.PrimaryExchange())); p != "" {
			exName = p
		}
	}
	fb, err := exchange.New(exName)
	if err != nil || fb == nil {
		fb, _ = exchange.New("bybit")
	}
	s := &Server{
		pipeline:        pipeline,
		cache:           cacheStore,
		marketExchange:  initMarketEx,
		accountExchange: initAccountEx,
		marketClients:   make(map[string]exchange.Exchange),
		acctClients: map[string]exchange.AccountClient{
			"bybit":   exchange.NewAccountClient("bybit"),
			"binance": exchange.NewAccountClient("binance"),
			"okx":     exchange.NewAccountClient("okx"),
		},
		restFallback:         fb,
		token:                strings.TrimSpace(token),
		allowedOrigins:       map[string]struct{}{DefaultAppOrigin: {}},
		wsTickets:            make(map[string]time.Time),
		bgCtx:                bgCtx,
		bgCancel:             bgCancel,
		autoSyncInterval:     defaultAutoSyncInterval,
		autoSyncInitialDelay: defaultAutoSyncInitialDelay,
		syncInFlight:         make(map[string]*accountSyncCall),
		lastSyncAt:           make(map[string]time.Time),
		cycleCache:           make(map[string]cachedCycle),
		klineMem:             newKlineMemCache(klineMemCacheMaxKeys, klineMemCacheMaxBars),
		histMem:              newHistMemCache(histMemCacheMaxKeys, histMemCacheTTL),
		barsFetchAt:          make(map[string]time.Time),
		barsWarming:          make(map[string]bool),
		barsInFlight:         make(map[string]*barsFetchCall),
		traderListMem:        make(map[string]traderListMemEntry),
		traderRecMem:         make(map[string]traderRecMemEntry),
		traderListInFlight:   make(map[string]bool),
		traderRecInFlight:    make(map[string]bool),
		trainer:              trainer.NewService(trainer.NewPackStore(""), cacheStore),
	}
	s.screener = s.newScreenerEngine()
	if pipeline != nil {
		pipeline.SetWatchlistFunc(s.isWatchlisted)
	}
	s.wsHub = newWSHub(s)
	return s
}

// SetAccountClient overrides the read-only AccountClient for an exchange (used in tests).
func (s *Server) SetAccountClient(exchangeName string, cli exchange.AccountClient) {
	if s == nil || cli == nil {
		return
	}
	ex := strings.ToLower(strings.TrimSpace(exchangeName))
	if ex == "" {
		ex = "bybit"
	}
	s.acctClientsMu.Lock()
	if s.acctClients == nil {
		s.acctClients = make(map[string]exchange.AccountClient)
	}
	s.acctClients[ex] = cli
	s.acctClientsMu.Unlock()
}

// SetAutoSyncInterval configures the periodic account auto-sync interval and initial startup delay.
func (s *Server) SetAutoSyncInterval(interval, initialDelay time.Duration) {
	if s == nil {
		return
	}
	s.bgLoopsMu.Lock()
	if interval > 0 {
		s.autoSyncInterval = interval
	}
	if initialDelay >= 0 {
		s.autoSyncInitialDelay = initialDelay
	}
	s.bgLoopsMu.Unlock()
}

// StartBackgroundLoops launches background catalog warming and periodic read-only
// account auto-sync loops for production daemon mode. Safe to call multiple times.
func (s *Server) StartBackgroundLoops() {
	if s == nil || s.bgCtx.Err() != nil {
		return
	}
	s.bgLoopsMu.Lock()
	if s.bgLoopsStarted {
		s.bgLoopsMu.Unlock()
		return
	}
	s.bgLoopsStarted = true
	interval := s.autoSyncInterval
	if interval <= 0 {
		interval = defaultAutoSyncInterval
	}
	initialDelay := s.autoSyncInitialDelay
	s.bgLoopsMu.Unlock()

	s.warmCatalogAsync()

	if s.cache == nil {
		return
	}
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		if initialDelay > 0 {
			timer := time.NewTimer(initialDelay)
			select {
			case <-s.bgCtx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		if s.bgCtx.Err() != nil {
			return
		}
		initialStale := 15 * time.Second
		if interval < initialStale {
			initialStale = interval / 2
		}
		_, _, _, _ = s.runAccountSync(s.bgCtx, false, initialStale)

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-s.bgCtx.Done():
				return
			case <-ticker.C:
				_, _, _, _ = s.runAccountSync(s.bgCtx, false, interval/2)
			}
		}
	}()
}

func (s *Server) isBackgroundLoopsRunning() bool {
	if s == nil {
		return false
	}
	s.bgLoopsMu.Lock()
	running := s.bgLoopsStarted
	s.bgLoopsMu.Unlock()
	return running && s.bgCtx.Err() == nil
}

func (s *Server) triggerBackgroundAccountSync(minStale time.Duration) {
	if !s.isBackgroundLoopsRunning() || s.cache == nil {
		return
	}
	if !s.activeAccountClient().HasKeys() {
		return
	}
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		_, _, _, _ = s.runAccountSync(s.bgCtx, false, minStale)
	}()
}

func (s *Server) warmCatalogAsync() {
	if s == nil || s.bgCtx.Err() != nil {
		return
	}
	s.catalogWarmMu.Lock()
	if s.catalogWarming || s.bgCtx.Err() != nil {
		s.catalogWarmMu.Unlock()
		return
	}
	s.catalogWarming = true
	s.bgWG.Add(1)
	s.catalogWarmMu.Unlock()

	exName := s.activeExchange()
	go func() {
		defer func() {
			s.catalogWarmMu.Lock()
			s.catalogWarming = false
			s.catalogWarmMu.Unlock()
			s.bgWG.Done()
		}()

		backoffs := []time.Duration{0, 2 * time.Second, 5 * time.Second}
		for _, wait := range backoffs {
			if wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-s.bgCtx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			}
			if s.bgCtx.Err() != nil {
				return
			}
			reqCtx, cancel := context.WithTimeout(s.bgCtx, 15*time.Second)
			catalog, allow, err := exchange.FetchTradablePerpCatalog(reqCtx, exName)
			cancel()
			if err != nil || len(allow) == 0 {
				continue
			}

			avail := make([]string, 0, len(catalog))
			for _, item := range catalog {
				avail = append(avail, item.Symbol)
			}
			avail, catalog = s.appendAccountSymbols(s.bgCtx, exName, avail, catalog)
			if s.wsHub != nil && s.bgCtx.Err() == nil {
				s.wsHub.broadcastCatalogUpdated(avail, catalog)
			}
			return
		}
	}()
}

func (s *Server) appendAccountSymbols(
	ctx context.Context,
	exName string,
	availableSymbols []string,
	catalog []exchange.TradableInstrument,
) ([]string, []exchange.TradableInstrument) {
	if s.cache == nil {
		return availableSymbols, catalog
	}
	availSet := make(map[string]bool, len(availableSymbols))
	for _, sym := range availableSymbols {
		availSet[sym] = true
	}
	appendSym := func(sym string) {
		if sym == "" || availSet[sym] {
			return
		}
		availSet[sym] = true
		availableSymbols = append(availableSymbols, sym)
		if len(catalog) > 0 {
			catalog = append(catalog, exchange.TradableInstrument{Symbol: sym})
		}
	}
	if openPositions, err := s.cache.ListOpenPositionsForExchange(ctx, exName); err == nil {
		for _, pos := range openPositions {
			appendSym(pos.Symbol)
		}
	}
	if tradeSyms, err := s.cache.ListSyncedTradeSymbolsForExchange(ctx, exName); err == nil {
		for _, sym := range tradeSyms {
			appendSym(sym)
		}
	}
	return availableSymbols, catalog
}

func restoreNonSecretSettings(ctx context.Context, cs *cache.Store, p *engine.Pipeline) (string, string) {
	var marketEx, accountEx string
	if meta, err := cs.GetAllAccountMeta(ctx); err == nil && len(meta) > 0 {
		var bankrollPtr, maxLossPtr *float64
		var tzPtr *string
		if v, ok := meta["setting_bankroll_usd"]; ok {
			if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 {
				bankrollPtr = &f
			}
		}
		if v, ok := meta["setting_max_loss_usd"]; ok {
			if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 {
				maxLossPtr = &f
			}
		}
		if v, ok := meta["setting_timezone"]; ok && strings.TrimSpace(v) != "" {
			tz := strings.TrimSpace(v)
			tzPtr = &tz
		}
		if p != nil && (bankrollPtr != nil || maxLossPtr != nil || tzPtr != nil) {
			p.UpdateRiskGateConfig(bankrollPtr, maxLossPtr, tzPtr)
		}
		if v, ok := meta["setting_proxy_url"]; ok {
			migrated := true
			trimmed := strings.TrimSpace(v)
			if trimmed != "" && exchange.LoadSavedProxyURL() == "" {
				if err := exchange.SaveProxyURL(trimmed); err != nil {
					slog.Error("deskapi: migrate setting_proxy_url to secrets.env failed", "err", err)
					migrated = false
				}
			}
			if migrated {
				if err := cs.DeleteAccountMeta(ctx, "setting_proxy_url"); err != nil {
					slog.Error("deskapi: clear migrated setting_proxy_url from cache failed", "err", err)
				}
			}
		}
		marketEx, _ = normalizeDeskExchange(meta["setting_market_exchange"])
		accountEx, _ = normalizeDeskExchange(meta["setting_account_exchange"])
	}
	if savedProxy := exchange.LoadSavedProxyURL(); savedProxy != "" {
		if err := exchange.SetProxyURL(savedProxy); err != nil {
			slog.Warn("deskapi: restore saved proxy URL failed", "err", err)
		}
	}
	return marketEx, accountEx
}

// Observer returns the DesktopObserver callbacks to register on engine.Pipeline.
func (s *Server) Observer() engine.DesktopObserver {
	return s.wsHub.observer()
}

// Close shuts down background WebSocket upstream subscriptions.
func (s *Server) Close() {
	if s.bgCancel != nil {
		s.bgCancel()
	}
	if s.wsHub != nil {
		s.wsHub.close()
	}
	s.bgWG.Wait()
	if s.restFallback != nil {
		_ = s.restFallback.Close()
	}
	s.exchangeMu.Lock()
	for _, ex := range s.marketClients {
		if ex != nil {
			_ = ex.Close()
		}
	}
	clear(s.marketClients)
	s.exchangeMu.Unlock()
}

// Handler returns the HTTP handler with Host validation, strict Origin allowlisting,
// and fail-closed Bearer / WebSocket ticket authentication.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	mux.HandleFunc("GET /api/v1/bootstrap", s.handleBootstrap)
	mux.HandleFunc("GET /api/v1/market/bars", s.handleMarketBars)
	mux.HandleFunc("GET /api/v1/traders", s.handleListTraders)
	mux.HandleFunc("GET /api/v1/traders/records", s.handleTraderRecords)
	mux.HandleFunc("POST /api/v1/traders/import", s.handleImportTrader)
	mux.HandleFunc("DELETE /api/v1/traders/import/{id}", s.handleDeleteImportedTrader)
	mux.HandleFunc("GET /api/v1/replay/state", s.handleReplayState)
	mux.HandleFunc("GET /api/v1/drawings", s.handleListDrawings)
	mux.HandleFunc("POST /api/v1/drawings", s.handleCreateDrawing)
	mux.HandleFunc("PUT /api/v1/drawings/{id}", s.handleUpdateDrawing)
	mux.HandleFunc("DELETE /api/v1/drawings/{id}", s.handleDeleteDrawing)
	mux.HandleFunc("DELETE /api/v1/drawings", s.handleDeleteDrawingsForSymbol)
	mux.HandleFunc("GET /api/v1/screener", s.handleScreener)
	mux.HandleFunc("GET /api/v1/watchlist", s.handleListWatchlist)
	mux.HandleFunc("PUT /api/v1/watchlist", s.handleUpsertWatchlist)
	mux.HandleFunc("DELETE /api/v1/watchlist", s.handleDeleteWatchlist)
	mux.HandleFunc("POST /api/v1/account/sync", s.handleAccountSync)
	mux.HandleFunc("GET /api/v1/stats", s.handleStats)
	mux.HandleFunc("PUT /api/v1/settings", s.handleUpdateSettings)
	mux.HandleFunc("POST /api/v1/settings/test-connection", s.handleTestConnection)
	mux.HandleFunc("POST /api/v1/system/wake", s.handleSystemWake)
	mux.HandleFunc("POST /api/v1/ws/ticket", s.handleWSTicket)
	mux.HandleFunc("GET /api/v1/ws", s.handleWS)
	s.registerTrainRoutes(mux)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.isAllowedHost(r) {
			writeError(w, http.StatusForbidden, "forbidden host", "FORBIDDEN_HOST")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			allowedOrigin, ok := s.isAllowedOrigin(origin)
			if !ok {
				writeError(w, http.StatusForbidden, "forbidden origin", "FORBIDDEN_ORIGIN")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", allowedOrigin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			if r.URL.Query().Has("token") {
				writeError(w, http.StatusUnauthorized, "unauthorized", "UNAUTHORIZED")
				return
			}
			if r.URL.Path == "/api/v1/ws" && r.Method == http.MethodGet {
				if !s.isAuthorizedWS(r) {
					writeError(w, http.StatusUnauthorized, "unauthorized", "UNAUTHORIZED")
					return
				}
			} else if !s.isAuthorizedBearer(r) {
				writeError(w, http.StatusUnauthorized, "unauthorized", "UNAUTHORIZED")
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// -----------------------------------------------------------------------------
// Health & Bootstrap
// -----------------------------------------------------------------------------

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"ts": time.Now().Unix(),
	})
}

const (
	defaultBootstrapTradesLimit = 200
	maxBootstrapTradesLimit     = 2000
	defaultBootstrapFillsLimit  = 500
	maxBootstrapFillsLimit      = 5000
)

func parseHistoryCursor(raw string) (int64, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, ""
	}
	left, right, _ := strings.Cut(raw, ":")
	ts, err := strconv.ParseInt(strings.TrimSpace(left), 10, 64)
	if err != nil || ts <= 0 {
		return 0, ""
	}
	return ts, strings.TrimSpace(right)
}

func formatHistoryCursor(timeMs int64, id string) string {
	if timeMs <= 0 {
		return ""
	}
	if id == "" {
		return strconv.FormatInt(timeMs, 10)
	}
	return strconv.FormatInt(timeMs, 10) + ":" + id
}

func parsePositiveInt64(raw string) int64 {
	v, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || v <= 0 {
		return 0
	}
	return v
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now()
	cfg := s.activeConfig()
	gcfg := decision.BehaviorGateConfigFrom(cfg.RiskGate)
	loc := decision.ResolveLocation(gcfg.Timezone)

	q := r.URL.Query()
	tradesLimitRaw := q.Get("trades_limit")
	if tradesLimitRaw == "" {
		tradesLimitRaw = q.Get("limit")
	}
	tradesLimit := parseLimit(tradesLimitRaw, defaultBootstrapTradesLimit, maxBootstrapTradesLimit)
	fillsLimit := parseLimit(q.Get("fills_limit"), defaultBootstrapFillsLimit, maxBootstrapFillsLimit)

	tradesCursorRaw := q.Get("trades_cursor")
	if tradesCursorRaw == "" {
		tradesCursorRaw = q.Get("cursor")
	}
	tradeBeforeMs, tradeBeforeID := parseHistoryCursor(tradesCursorRaw)
	fillBeforeMs, fillBeforeID := parseHistoryCursor(q.Get("fills_cursor"))
	sinceMs := parsePositiveInt64(q.Get("since_ms"))
	untilMs := parsePositiveInt64(q.Get("until_ms"))

	symbols := s.trackedSymbols(ctx)
	exName := s.activeExchange()
	var pulseView engine.MarketPulseView
	var anomalies []types.AnomalyEvent
	if s.pipeline != nil {
		pulseView = s.pipeline.MarketPulseView()
		anomalies = s.pipeline.RecentAnomalies(200)
	} else {
		pulseView.State = types.MarketStateQuiet
	}
	var (
		symbolCatalog []exchange.TradableInstrument
		tradableAllow map[string]bool
		availErr      error
	)
	if s.isBackgroundLoopsRunning() {
		var catalogHit bool
		symbolCatalog, tradableAllow, catalogHit = exchange.TryGetTradablePerpCatalog(exName)
		if !catalogHit || len(tradableAllow) == 0 {
			availErr = context.DeadlineExceeded
		}
	} else {
		availCtx, availCancel := context.WithTimeout(ctx, defaultBootstrapCatalogWait)
		symbolCatalog, tradableAllow, availErr = exchange.FetchTradablePerpCatalog(availCtx, exName)
		availCancel()
	}
	var availableSymbols []string
	if availErr == nil && len(tradableAllow) > 0 {
		availableSymbols = make([]string, 0, len(symbolCatalog))
		for _, item := range symbolCatalog {
			availableSymbols = append(availableSymbols, item.Symbol)
		}
		filtered := make([]string, 0, len(symbols))
		for _, sym := range symbols {
			if tradableAllow[sym] {
				filtered = append(filtered, sym)
			}
		}
		if len(filtered) > 0 {
			symbols = filtered
		}
	} else {
		availableSymbols = append([]string(nil), symbols...)
		symbolCatalog = nil
		if s.isBackgroundLoopsRunning() {
			s.warmCatalogAsync()
		}
	}
	if anomalies == nil {
		anomalies = []types.AnomalyEvent{}
	}

	var notices []types.Notice
	if nj := s.noticeJournal(); nj != nil {
		if list, err := nj.ListNotices(); err == nil {
			notices = reverseNoticesLimit(list, 200, s.pipeline)
		}
	}
	if notices == nil {
		notices = []types.Notice{}
	}

	syncedTrades := []cache.SyncedTrade{}
	openPositions := []cache.OpenPosition{}
	allFills := []cache.TradeFill{}
	var tradesPage, fillsPage *HistoryPageMeta
	acctEx := s.activeAccountExchange()
	if s.cache != nil {
		if st, err := s.cache.ListSyncedTradesForExchange(ctx, acctEx, "", cache.SyncedTradeQuery{
			MinEntryTimeMs: sinceMs,
			MaxEntryTimeMs: untilMs,
			BeforeTimeMs:   tradeBeforeMs,
			BeforeID:       tradeBeforeID,
			Limit:          tradesLimit + 1,
		}); err == nil {
			hasMore := len(st) > tradesLimit
			if hasMore {
				st = st[:tradesLimit]
			}
			syncedTrades = st
			nextCur := ""
			if hasMore && len(syncedTrades) > 0 {
				last := syncedTrades[len(syncedTrades)-1]
				nextCur = formatHistoryCursor(last.EntryTimeMs, last.ID)
			}
			tradesPage = &HistoryPageMeta{
				Limit:      tradesLimit,
				Returned:   len(syncedTrades),
				HasMore:    hasMore,
				NextCursor: nextCur,
			}
		}
		if op, err := s.cache.ListOpenPositionsForExchange(ctx, acctEx); err == nil {
			openPositions = op
		}
		if fl, err := s.cache.ListTradeFillsForExchange(ctx, acctEx, "", untilMs, cache.TradeFillQuery{
			MinTimeMs:    sinceMs,
			MaxTimeMs:    untilMs,
			BeforeTimeMs: fillBeforeMs,
			BeforeFillID: fillBeforeID,
			Limit:        fillsLimit + 1,
			NewestFirst:  true,
		}); err == nil {
			hasMore := len(fl) > fillsLimit
			if hasMore {
				fl = fl[len(fl)-fillsLimit:]
			}
			allFills = fl
			nextCur := ""
			if hasMore && len(allFills) > 0 {
				oldest := allFills[0]
				nextCur = formatHistoryCursor(oldest.TimeMs, oldest.FillID)
			}
			fillsPage = &HistoryPageMeta{
				Limit:      fillsLimit,
				Returned:   len(allFills),
				HasMore:    hasMore,
				NextCursor: nextCur,
			}
		}
	}

	// Ensure open positions and linked journal tickets remain enriched even when
	// closed trade/fill history is paginated.
	enrichTrades := syncedTrades
	enrichFills := allFills
	if s.cache != nil {
		seenTradeID := make(map[string]struct{}, len(syncedTrades))
		seenLinkedTicket := make(map[string]struct{}, len(syncedTrades))
		for _, st := range syncedTrades {
			seenTradeID[st.ID] = struct{}{}
			if st.LinkedTicketID != "" {
				seenLinkedTicket[st.LinkedTicketID] = struct{}{}
			}
		}
		var extraTrades []cache.SyncedTrade
		if len(openPositions) > 0 {
			if openTrades, err := s.cache.ListOpenSyncedTradesForExchange(ctx, acctEx); err == nil {
				for _, st := range openTrades {
					if _, ok := seenTradeID[st.ID]; !ok {
						seenTradeID[st.ID] = struct{}{}
						if st.LinkedTicketID != "" {
							seenLinkedTicket[st.LinkedTicketID] = struct{}{}
						}
						extraTrades = append(extraTrades, st)
					}
				}
			}
		}
		if j := s.journal(); j != nil {
			if tickets, err := j.ListTickets(""); err == nil && len(tickets) > 0 {
				missingTicketIDs := make([]string, 0)
				for _, t := range tickets {
					if _, ok := seenLinkedTicket[t.ID]; !ok {
						missingTicketIDs = append(missingTicketIDs, t.ID)
					}
				}
				if len(missingTicketIDs) > 0 {
					if linked, err := s.cache.ListSyncedTradesByLinkedTicketsForExchange(ctx, acctEx, missingTicketIDs); err == nil {
						for _, st := range linked {
							if _, ok := seenTradeID[st.ID]; !ok {
								seenTradeID[st.ID] = struct{}{}
								extraTrades = append(extraTrades, st)
							}
						}
					}
				}
			}
		}
		if len(extraTrades) > 0 {
			enrichTrades = make([]cache.SyncedTrade, 0, len(syncedTrades)+len(extraTrades))
			enrichTrades = append(enrichTrades, syncedTrades...)
			enrichTrades = append(enrichTrades, extraTrades...)

			extraTradeIDs := make([]string, 0, len(extraTrades))
			for _, st := range extraTrades {
				extraTradeIDs = append(extraTradeIDs, st.ID)
			}
			if extraFills, err := s.cache.ListTradeFillsByTradeIDsForExchange(ctx, acctEx, extraTradeIDs); err == nil && len(extraFills) > 0 {
				seenFillID := make(map[string]struct{}, len(allFills))
				for _, f := range allFills {
					seenFillID[f.FillID] = struct{}{}
				}
				enrichFills = append([]cache.TradeFill(nil), allFills...)
				for _, f := range extraFills {
					if _, ok := seenFillID[f.FillID]; !ok {
						seenFillID[f.FillID] = struct{}{}
						enrichFills = append(enrichFills, f)
					}
				}
			}
		}
	}

	bundles, gateHealth := s.buildTicketBundlesAndGateHealth(now, gcfg, enrichTrades, enrichFills)

	// Unplanned trades = bounded synced trades page with no linked_ticket_id.
	unplanned := make([]cache.SyncedTrade, 0)
	fillsByTrade := groupFillsByTrade(enrichFills)
	for _, st := range syncedTrades {
		if st.LinkedTicketID != "" {
			continue
		}
		stCopy := st
		stCopy.Fills = fillsByTrade[st.ID]
		unplanned = append(unplanned, stCopy)
	}

	// Enrich open positions with linked ticket (from recent + open synced trades).
	openTradeTicketByKey := make(map[string]string)
	for _, st := range enrichTrades {
		if st.Status == "open" && st.LinkedTicketID != "" {
			openTradeTicketByKey[st.Symbol+"|"+st.PositionSide] = st.LinkedTicketID
		}
	}
	for i := range openPositions {
		pos := &openPositions[i]
		pos.LinkedTicketID = openTradeTicketByKey[pos.Symbol+"|"+pos.PositionSide]
	}

	// Ensure all symbols from open positions and synced trades are selectable in UI search/review.
	availSet := make(map[string]bool, len(availableSymbols))
	for _, sym := range availableSymbols {
		availSet[sym] = true
	}
	appendAccountSym := func(sym string) {
		if sym == "" || availSet[sym] {
			return
		}
		availSet[sym] = true
		availableSymbols = append(availableSymbols, sym)
		if len(symbolCatalog) > 0 {
			symbolCatalog = append(symbolCatalog, exchange.TradableInstrument{Symbol: sym})
		}
	}
	for _, pos := range openPositions {
		appendAccountSym(pos.Symbol)
	}
	if s.cache != nil {
		if tradeSyms, err := s.cache.ListSyncedTradeSymbolsForExchange(ctx, acctEx); err == nil {
			for _, sym := range tradeSyms {
				appendAccountSym(sym)
			}
		}
	}
	for _, st := range enrichTrades {
		appendAccountSym(st.Symbol)
	}

	var mktCycle *types.CycleMap
	if cm, ok := s.getNonBlockingCycle(ctx, "BTC/USDT:USDT", now.Unix()); ok {
		mktCycle = &cm
	}

	pulseDir := ""
	switch pulseView.State {
	case types.MarketStateImpulseUp, types.MarketStateTrendingUp, types.MarketStateStressUp:
		pulseDir = "up"
	case types.MarketStateImpulseDown, types.MarketStateTrendingDown, types.MarketStateStressDown:
		pulseDir = "down"
	}

	snapCopy := pulseView.Snapshot
	payload := BootstrapPayload{
		Status: DeskStatus{
			Exchange:         exName,
			Symbols:          symbols,
			AvailableSymbols: availableSymbols,
			SymbolCatalog:    symbolCatalog,
			Timezone:         loc.String(),
			InLiveWindow:     gcfg.InLiveWindow(now),
			WindowStartHour:  gcfg.WindowStartHour,
			WindowEndHour:    gcfg.WindowEndHour,
			Pulse: PulseStatus{
				State:           pulseView.State,
				Direction:       pulseDir,
				UpdatedAt:       pulseView.UpdatedAt,
				DataOK:          pulseView.Snapshot.DataOK,
				MedianReturn60s: pulseView.Snapshot.MedianReturn60s,
				MedianReturn300: pulseView.Snapshot.MedianReturn300s,
				MedianZ60s:      pulseView.Snapshot.MedianZ60s,
				UpBreadth60s:    pulseView.Snapshot.UpBreadth60s,
				DownBreadth60s:  pulseView.Snapshot.DownBreadth60s,
				Snapshot:        &snapCopy,
			},
			SeasonRegime:      pulseView.SeasonRegime,
			WinterDefenseHint: types.WinterDefenseHintFor(pulseView.SeasonRegime),
			MarketCycle:       mktCycle,
			GateHealth:        gateHealth,
			RiskConfig: RiskConfigView{
				TradingBankrollUSD: gcfg.TradingBankrollUSD,
				MaxLossUSD:         gcfg.MaxLossUSD,
				MaxMajorLeverage:   gcfg.MaxMajorLeverage,
				MaxAltLeverage:     gcfg.MaxAltLeverage,
				CooldownMinutes:    gcfg.CooldownMinutes,
			},
			AccountExchange: acctEx,
			Account:         s.accountStatusFor(ctx, acctEx),
			Accounts: map[string]AccountStatusView{
				"bybit":   s.accountStatusFor(ctx, "bybit"),
				"binance": s.accountStatusFor(ctx, "binance"),
				"okx":     s.accountStatusFor(ctx, "okx"),
			},
			ProxyURL: exchange.GetRedactedProxyURL(),
		},
		Tickets:         bundles,
		UnplannedTrades: unplanned,
		OpenPositions:   openPositions,
		Notices:         notices,
		Anomalies:       anomalies,
		TradesPage:      tradesPage,
		FillsPage:       fillsPage,
	}
	writeJSON(w, http.StatusOK, payload)
}

// -----------------------------------------------------------------------------
// Drawings
// -----------------------------------------------------------------------------

func (s *Server) handleListDrawings(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeJSON(w, http.StatusOK, []cache.ChartDrawing{})
		return
	}
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	list, err := s.cache.ListDrawings(r.Context(), sym, 0)
	if err != nil {
		slog.Error("deskapi: list drawings failed", "symbol", sym, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to load chart drawings", "CACHE_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleCreateDrawing(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	var req CreateDrawingRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	req.Symbol = canonicalSymbol(req.Symbol)
	if req.Symbol == "" {
		writeError(w, http.StatusBadRequest, "symbol is required", "INVALID_SYMBOL")
		return
	}
	switch req.Kind {
	case "hline", "ruler", "trend", "ray", "region", "fib":
	default:
		writeError(w, http.StatusBadRequest, "kind must be hline|ruler|trend|ray|region|fib", "INVALID_KIND")
		return
	}
	item, err := s.cache.CreateDrawing(r.Context(), cache.ChartDrawing{
		Symbol: req.Symbol,
		Kind:   req.Kind,
		Points: req.Points,
		Label:  req.Label,
	})
	if err != nil {
		slog.Error("deskapi: create drawing failed", "symbol", req.Symbol, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to save chart drawing", "CACHE_ERROR")
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) handleUpdateDrawing(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	idStr := r.PathValue("id")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid drawing id", "INVALID_ID")
		return
	}
	var req UpdateDrawingRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	item, err := s.cache.UpdateDrawing(r.Context(), id, req.Points, req.Label)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "drawing not found", "NOT_FOUND")
			return
		}
		slog.Error("deskapi: update drawing failed", "id", id, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to update chart drawing", "CACHE_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleDeleteDrawing(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	idStr := r.PathValue("id")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid drawing id", "INVALID_ID")
		return
	}
	if err := s.cache.DeleteDrawing(r.Context(), id); err != nil {
		slog.Error("deskapi: delete drawing failed", "id", id, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to delete chart drawing", "CACHE_ERROR")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeleteDrawingsForSymbol(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	if sym == "" {
		writeError(w, http.StatusBadRequest, "symbol query param required", "INVALID_SYMBOL")
		return
	}
	if err := s.cache.DeleteDrawingsForSymbol(r.Context(), sym); err != nil {
		slog.Error("deskapi: delete drawings for symbol failed", "symbol", sym, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to delete chart drawings", "CACHE_ERROR")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// -----------------------------------------------------------------------------
// Account sync, Settings & System Wake
// -----------------------------------------------------------------------------

func (s *Server) handleAccountSync(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	var minStale time.Duration
	force := true
	if rawStale := strings.TrimSpace(r.URL.Query().Get("if_stale_sec")); rawStale != "" {
		if sec, err := strconv.Atoi(rawStale); err == nil && sec > 0 {
			if sec > 3600 {
				sec = 3600
			}
			minStale = time.Duration(sec) * time.Second
			force = false
		}
	}

	resp, errStatus, errCode, err := s.runAccountSync(r.Context(), force, minStale)
	if err != nil {
		if errStatus == 0 {
			errStatus = http.StatusBadGateway
		}
		writeError(w, errStatus, err.Error(), errCode)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) runAccountSync(
	ctx context.Context,
	force bool,
	minStale time.Duration,
) (AccountSyncResponse, int, string, error) {
	if s.cache == nil {
		return AccountSyncResponse{}, http.StatusServiceUnavailable, "CACHE_UNAVAILABLE", errors.New("cache store unavailable")
	}
	exName := s.activeAccountExchange()
	acctClient := s.activeAccountClient()
	if !acctClient.HasKeys() {
		if !force {
			return AccountSyncResponse{
				Ok:      true,
				Skipped: true,
				Account: s.accountStatus(ctx),
			}, 0, "", nil
		}
		return AccountSyncResponse{}, http.StatusBadRequest, "NO_API_KEYS", errors.New(exName + " read-only API credentials not configured")
	}

	if !force && minStale > 0 {
		acct := s.accountStatus(ctx)
		if acct.SyncError == "" && s.isAccountRecentlySynced(exName, acct.LastSyncAt, minStale) {
			return AccountSyncResponse{
				Ok:      true,
				Skipped: true,
				Account: acct,
			}, 0, "", nil
		}
	}

	s.syncMu.Lock()
	if s.syncInFlight == nil {
		s.syncInFlight = make(map[string]*accountSyncCall)
	}
	call := s.syncInFlight[exName]
	if call == nil {
		// Re-check staleness inside syncMu so a second caller that raced with a just-finished sync skips cleanly.
		if !force && minStale > 0 {
			if last, ok := s.lastSyncAt[exName]; ok && time.Since(last) < minStale {
				s.syncMu.Unlock()
				return AccountSyncResponse{
					Ok:      true,
					Skipped: true,
					Account: s.accountStatus(ctx),
				}, 0, "", nil
			}
		}
		call = &accountSyncCall{done: make(chan struct{})}
		s.syncInFlight[exName] = call
		s.bgWG.Add(1)
		go func(c *accountSyncCall, exchangeName string, client exchange.AccountClient) {
			defer s.bgWG.Done()
			syncCtx, cancel := context.WithTimeout(s.bgCtx, 45*time.Second)
			defer cancel()

			out, syncErr := client.SyncToCache(syncCtx, s.cache, s.journal(), s.trackedSymbols(syncCtx))
			acct := s.accountStatus(syncCtx)
			if syncErr != nil {
				c.err = errors.New(exchangeName + " account sync failed: " + syncErr.Error())
				if s.wsHub != nil {
					if positions, err := s.cache.ListOpenPositionsForExchange(syncCtx, exchangeName); err == nil {
						s.wsHub.broadcastAccountUpdated(acct, positions, 0, 0)
					} else {
						s.wsHub.broadcastAccountUpdated(acct, nil, 0, 0)
					}
				}
			} else {
				c.resp = AccountSyncResponse{
					Ok:            true,
					SyncedTrades:  out.SyncedTrades,
					SyncedFills:   out.SyncedFills,
					OpenPositions: out.OpenPositions,
					Account:       acct,
				}
				if s.wsHub != nil {
					if positions, err := s.cache.ListOpenPositionsForExchange(syncCtx, exchangeName); err == nil {
						s.wsHub.broadcastAccountUpdated(acct, positions, out.SyncedTrades, out.SyncedFills)
					} else {
						s.wsHub.broadcastAccountUpdated(acct, nil, out.SyncedTrades, out.SyncedFills)
					}
				}
			}

			s.syncMu.Lock()
			if syncErr == nil {
				if s.lastSyncAt == nil {
					s.lastSyncAt = make(map[string]time.Time)
				}
				s.lastSyncAt[exchangeName] = time.Now()
			}
			if s.syncInFlight[exchangeName] == c {
				delete(s.syncInFlight, exchangeName)
			}
			close(c.done)
			s.syncMu.Unlock()
		}(call, exName, acctClient)
	}
	s.syncMu.Unlock()

	select {
	case <-call.done:
		if call.err != nil {
			return AccountSyncResponse{}, http.StatusBadGateway, "ACCOUNT_SYNC_FAILED", call.err
		}
		return call.resp, 0, "", nil
	case <-ctx.Done():
		return AccountSyncResponse{}, http.StatusGatewayTimeout, "REQUEST_CANCELED", ctx.Err()
	}
}

func (s *Server) isAccountRecentlySynced(exName string, persistedLastSyncSec int64, minStale time.Duration) bool {
	if minStale <= 0 {
		return false
	}
	s.syncMu.Lock()
	memAt := s.lastSyncAt[exName]
	s.syncMu.Unlock()
	if !memAt.IsZero() && time.Since(memAt) < minStale {
		return true
	}
	if persistedLastSyncSec > 0 && time.Since(time.Unix(persistedLastSyncSec, 0)) < minStale {
		return true
	}
	return false
}

func (s *Server) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var req UpdateSettingsRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	proxyChanged := false
	if req.ProxyURL != nil {
		submitted := strings.TrimSpace(*req.ProxyURL)
		currentRedacted := exchange.GetRedactedProxyURL()
		if currentRedacted == "" || submitted != currentRedacted {
			prevProxy := exchange.GetProxyURL()
			if err := exchange.SetProxyURL(*req.ProxyURL); err != nil {
				writeError(w, http.StatusBadRequest, err.Error(), "INVALID_PROXY_URL")
				return
			}
			nextProxy := exchange.GetProxyURL()
			if err := exchange.SaveProxyURL(nextProxy); err != nil {
				_ = exchange.SetProxyURL(prevProxy)
				if errors.Is(err, exchange.ErrInvalidCredential) {
					writeError(w, http.StatusBadRequest, "invalid proxy URL", "INVALID_PROXY_URL")
					return
				}
				slog.Error("deskapi: save proxy URL to secrets.env failed", "err", err)
				writeError(w, http.StatusInternalServerError, "failed to save proxy settings", "SECRETS_SAVE_FAILED")
				return
			}
			proxyChanged = nextProxy != prevProxy
			if s.cache != nil {
				if err := s.cache.DeleteAccountMeta(r.Context(), "setting_proxy_url"); err != nil {
					slog.Error("deskapi: delete legacy setting_proxy_url failed", "err", err)
				}
			}
		}
	}

	marketChanged := false
	if req.MarketExchange != nil {
		ex, ok := normalizeDeskExchange(*req.MarketExchange)
		if !ok {
			writeError(w, http.StatusBadRequest, "不支持的合约数据源: "+*req.MarketExchange, "INVALID_EXCHANGE")
			return
		}
		s.exchangeMu.Lock()
		prev := s.marketExchange
		s.marketExchange = ex
		s.exchangeMu.Unlock()
		marketChanged = ex != prev
		if s.cache != nil {
			_ = s.cache.SetAccountMeta(r.Context(), "setting_market_exchange", ex)
		}
	}
	if req.AccountExchange != nil {
		ex, ok := normalizeDeskExchange(*req.AccountExchange)
		if !ok {
			writeError(w, http.StatusBadRequest, "不支持的账户交易所: "+*req.AccountExchange, "INVALID_EXCHANGE")
			return
		}
		s.exchangeMu.Lock()
		s.accountExchange = ex
		s.exchangeMu.Unlock()
		if s.cache != nil {
			_ = s.cache.SetAccountMeta(r.Context(), "setting_account_exchange", ex)
		}
	}

	if s.pipeline != nil {
		s.pipeline.UpdateRiskGateConfig(req.TradingBankrollUSD, req.MaxLossUSD, req.Timezone)
	}
	if s.cache != nil {
		if req.TradingBankrollUSD != nil && *req.TradingBankrollUSD > 0 {
			_ = s.cache.SetAccountMeta(r.Context(), "setting_bankroll_usd", strconv.FormatFloat(*req.TradingBankrollUSD, 'f', 4, 64))
		}
		if req.MaxLossUSD != nil && *req.MaxLossUSD > 0 {
			_ = s.cache.SetAccountMeta(r.Context(), "setting_max_loss_usd", strconv.FormatFloat(*req.MaxLossUSD, 'f', 4, 64))
		}
		if req.Timezone != nil && strings.TrimSpace(*req.Timezone) != "" {
			_ = s.cache.SetAccountMeta(r.Context(), "setting_timezone", strings.TrimSpace(*req.Timezone))
		}
	}
	if marketChanged || proxyChanged {
		s.clearBarsFetchCache()
		s.cycleCacheMu.Lock()
		clear(s.cycleCache)
		s.cycleCacheMu.Unlock()
		if s.wsHub != nil {
			s.wsHub.restartKlines()
		}
		if s.isBackgroundLoopsRunning() {
			s.warmCatalogAsync()
		}
	}
	if proxyChanged {
		if s.isBackgroundLoopsRunning() {
			s.triggerBackgroundAccountSync(0)
		}
		if s.pipeline != nil && s.bgCtx.Err() == nil {
			s.bgWG.Add(1)
			go func() {
				defer s.bgWG.Done()
				bgCtx, cancel := context.WithTimeout(s.bgCtx, 30*time.Second)
				defer cancel()
				s.pipeline.RefreshUniverse(bgCtx)
				_ = s.pipeline.CatchUpAndBackfill(bgCtx)
			}()
		}
	}

	keysUpdated, status, code, msg := s.applyReadonlyKeySettings(r.Context(), req)
	if status != 0 {
		writeError(w, status, msg, code)
		return
	}
	if keysUpdated && s.isBackgroundLoopsRunning() {
		s.triggerBackgroundAccountSync(0)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type readonlyKeySpec struct {
	exName        string
	displayName   string
	rawKey        *string
	rawSecret     *string
	rawPassphrase *string
	needsPass     bool
	key           string
	sec           string
	passphrase    string
	client        exchange.AccountClient
}

func (s *Server) applyReadonlyKeySettings(ctx context.Context, req UpdateSettingsRequest) (bool, int, string, string) {
	if req.ClearAccountExchange != nil && strings.TrimSpace(*req.ClearAccountExchange) != "" {
		clearEx, ok := normalizeDeskExchange(*req.ClearAccountExchange)
		if !ok {
			return false, http.StatusBadRequest, "INVALID_EXCHANGE", "不支持的账户交易所: " + *req.ClearAccountExchange
		}
		var clearErr error
		switch clearEx {
		case "bybit":
			clearErr = exchange.ClearBybitReadonlyKeys()
		case "binance":
			clearErr = exchange.ClearBinanceReadonlyKeys()
		case "okx":
			clearErr = exchange.ClearOKXReadonlyKeys()
		}
		if clearErr != nil {
			slog.Error("deskapi: clear readonly API keys failed", "exchange", clearEx, "err", clearErr)
			return false, http.StatusInternalServerError, "SECRETS_CLEAR_FAILED", "failed to clear API credentials"
		}
		if cli := s.accountClientFor(clearEx); cli != nil {
			if clearable, ok := cli.(exchange.ClearableAccountClient); ok {
				clearable.ClearKeys()
			} else {
				cli.ReloadKeys()
			}
		}
		if s.cache != nil {
			_ = s.cache.SetExchangeMeta(ctx, clearEx, "sync_error", "")
			if clearEx == "binance" {
				_ = s.cache.SetAccountMeta(ctx, "sync_error", "")
			}
		}
	}

	specs := []readonlyKeySpec{
		{
			exName:      "bybit",
			displayName: "Bybit",
			rawKey:      req.BybitReadonlyAPIKey,
			rawSecret:   req.BybitReadonlyAPISecret,
		},
		{
			exName:      "binance",
			displayName: "币安",
			rawKey:      req.BinanceReadonlyAPIKey,
			rawSecret:   req.BinanceReadonlyAPISecret,
		},
		{
			exName:        "okx",
			displayName:   "OKX",
			rawKey:        req.OKXReadonlyAPIKey,
			rawSecret:     req.OKXReadonlyAPISecret,
			rawPassphrase: req.OKXReadonlyPassphrase,
			needsPass:     true,
		},
	}

	for i := range specs {
		sp := &specs[i]
		if sp.rawKey != nil {
			if err := exchange.ValidateCredential(*sp.rawKey); err != nil {
				return false, http.StatusBadRequest, "INVALID_CREDENTIAL", "API credentials must not contain control characters or newlines"
			}
			sp.key = strings.TrimSpace(*sp.rawKey)
		}
		if sp.rawSecret != nil {
			if err := exchange.ValidateCredential(*sp.rawSecret); err != nil {
				return false, http.StatusBadRequest, "INVALID_CREDENTIAL", "API credentials must not contain control characters or newlines"
			}
			sp.sec = strings.TrimSpace(*sp.rawSecret)
		}
		if sp.rawPassphrase != nil {
			if err := exchange.ValidateCredential(*sp.rawPassphrase); err != nil {
				return false, http.StatusBadRequest, "INVALID_CREDENTIAL", "API credentials must not contain control characters or newlines"
			}
			sp.passphrase = strings.TrimSpace(*sp.rawPassphrase)
		}
		if !sp.needsPass && sp.key != "" && sp.sec == "" {
			if fields := strings.Fields(sp.key); len(fields) == 2 {
				sp.key, sp.sec = fields[0], fields[1]
			}
		}
		sp.client = s.accountClientFor(sp.exName)
		if !sp.client.HasKeys() {
			if sp.needsPass {
				anySet := sp.key != "" || sp.sec != "" || sp.passphrase != ""
				allSet := sp.key != "" && sp.sec != "" && sp.passphrase != ""
				if anySet && !allSet {
					return false, http.StatusBadRequest, "INCOMPLETE_API_KEYS", "请同时填写完整的 OKX 只读 API Key、Secret 和 Passphrase"
				}
			} else if (sp.key == "") != (sp.sec == "") {
				return false, http.StatusBadRequest, "INCOMPLETE_API_KEYS", "请同时填写完整的 " + sp.displayName + " 只读 API Key 和 API Secret"
			}
		}
	}

	updated := false
	for _, sp := range specs {
		if sp.key == "" && sp.sec == "" && sp.passphrase == "" {
			continue
		}
		var err error
		switch sp.exName {
		case "bybit":
			err = exchange.SaveBybitReadonlyKeys(sp.key, sp.sec)
		case "binance":
			err = exchange.SaveBinanceReadonlyKeys(sp.key, sp.sec)
		case "okx":
			err = exchange.SaveOKXReadonlyKeys(sp.key, sp.sec, sp.passphrase)
		}
		if err != nil {
			if errors.Is(err, exchange.ErrInvalidCredential) {
				return false, http.StatusBadRequest, "INVALID_CREDENTIAL", "API credentials must not contain control characters or newlines"
			}
			slog.Error("deskapi: save readonly API keys failed", "exchange", sp.exName, "err", err)
			return false, http.StatusInternalServerError, "SECRETS_SAVE_FAILED", "failed to save API credentials"
		}
		if pc, ok := sp.client.(exchange.PassphraseAccountClient); ok && sp.needsPass {
			pc.SetKeysWithPassphrase(sp.key, sp.sec, sp.passphrase)
		} else {
			sp.client.SetKeys(sp.key, sp.sec)
		}
		updated = true
		if s.cache != nil {
			_ = s.cache.SetExchangeMeta(ctx, sp.exName, "sync_error", "")
			if sp.exName == "binance" {
				_ = s.cache.SetAccountMeta(ctx, "sync_error", "")
			}
		}
	}
	return updated, 0, "", ""
}

const testConnectionTimeout = 10 * time.Second

func (s *Server) handleTestConnection(w http.ResponseWriter, r *http.Request) {
	var req TestConnectionRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}

	exName := s.activeAccountExchange()
	if strings.TrimSpace(req.Exchange) != "" {
		normalized, ok := normalizeDeskExchange(req.Exchange)
		if !ok {
			writeError(w, http.StatusBadRequest, "不支持的账户交易所: "+req.Exchange, "INVALID_EXCHANGE")
			return
		}
		exName = normalized
	}

	httpCli, cleanup, err := exchange.NewEphemeralHTTPClient(testConnectionTimeout, req.ProxyURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_PROXY_URL")
		return
	}
	defer cleanup()

	apiKey := strings.TrimSpace(req.APIKey)
	apiSecret := strings.TrimSpace(req.APISecret)
	passphrase := strings.TrimSpace(req.Passphrase)
	if exName != "okx" && apiKey != "" && apiSecret == "" {
		if fields := strings.Fields(apiKey); len(fields) == 2 {
			apiKey, apiSecret = fields[0], fields[1]
		}
	}

	cli := s.accountClientFor(exName)
	testable, ok := cli.(exchange.ConnectionTestableAccountClient)
	if !ok {
		writeError(w, http.StatusNotImplemented, "exchange client does not support connection test", "TEST_UNSUPPORTED")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), testConnectionTimeout)
	defer cancel()

	start := time.Now()
	balance, testErr := testable.TestConnection(ctx, httpCli, apiKey, apiSecret, passphrase)
	latencyMs := time.Since(start).Milliseconds()

	if testErr != nil {
		if errors.Is(testErr, exchange.ErrIncompleteCredentials) {
			writeError(w, http.StatusBadRequest, testErr.Error(), "INCOMPLETE_API_KEYS")
			return
		}
		writeJSON(w, http.StatusOK, TestConnectionResponse{
			Ok:        false,
			Exchange:  exName,
			LatencyMs: latencyMs,
			Error:     testErr.Error(),
		})
		return
	}

	writeJSON(w, http.StatusOK, TestConnectionResponse{
		Ok:               true,
		Exchange:         exName,
		WalletBalanceUSD: balance,
		LatencyMs:        latencyMs,
	})
}

func (s *Server) handleSystemWake(w http.ResponseWriter, r *http.Request) {
	s.clearBarsFetchCache()
	if s.wsHub != nil {
		s.wsHub.restartKlines()
	}
	if s.pipeline != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		_ = s.pipeline.CatchUpAndBackfill(ctx)
	}
	if s.isBackgroundLoopsRunning() {
		s.warmCatalogAsync()
		s.triggerBackgroundAccountSync(30 * time.Second)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// -----------------------------------------------------------------------------
// Shared Helpers
// -----------------------------------------------------------------------------

func (s *Server) activeConfig() types.Config {
	if s.pipeline != nil {
		return s.pipeline.Config()
	}
	var cfg types.Config
	cfg.RiskGate.Enabled = true
	cfg.RiskGate.CooldownMinutes = 45
	cfg.RiskGate.WindowStartHour = 18
	cfg.RiskGate.WindowEndHour = 1
	cfg.RiskGate.Timezone = "Asia/Shanghai"
	cfg.RiskGate.TradingBankrollUSD = 40
	cfg.RiskGate.MaxLossUSD = 4
	cfg.RiskGate.MaxMajorLeverage = 10
	cfg.RiskGate.MaxAltLeverage = 5
	cfg.RiskGate.TrancheBaseUSD = 10000
	return cfg
}

func (s *Server) journal() *storage.Journal {
	if s.pipeline != nil {
		return s.pipeline.Journal()
	}
	return nil
}

func (s *Server) noticeJournal() *storage.NoticeJournal {
	if s.pipeline != nil {
		return s.pipeline.NoticeJournal()
	}
	return nil
}

func normalizeDeskExchange(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "bybit":
		return "bybit", true
	case "binance":
		return "binance", true
	case "okx":
		return "okx", true
	default:
		return "", false
	}
}

func (s *Server) activeExchange() string {
	if s != nil {
		s.exchangeMu.RLock()
		mx := s.marketExchange
		s.exchangeMu.RUnlock()
		if mx != "" {
			return mx
		}
		if s.pipeline != nil {
			if p := strings.ToLower(strings.TrimSpace(s.pipeline.PrimaryExchange())); p != "" {
				return p
			}
		}
	}
	return "bybit"
}

func (s *Server) activeAccountExchange() string {
	if s != nil {
		s.exchangeMu.RLock()
		ax := s.accountExchange
		s.exchangeMu.RUnlock()
		if ax != "" {
			return ax
		}
	}
	return s.activeExchange()
}

func (s *Server) accountClientFor(exName string) exchange.AccountClient {
	ex := strings.ToLower(strings.TrimSpace(exName))
	if s != nil {
		s.acctClientsMu.RLock()
		defer s.acctClientsMu.RUnlock()
		if s.acctClients != nil {
			if cli, ok := s.acctClients[ex]; ok && cli != nil {
				return cli
			}
			if ex != "binance" && ex != "okx" {
				if cli, ok := s.acctClients["bybit"]; ok && cli != nil {
					return cli
				}
			}
		}
	}
	return exchange.NewAccountClient(ex)
}

func (s *Server) activeAccountClient() exchange.AccountClient {
	return s.accountClientFor(s.activeAccountExchange())
}

func (s *Server) ohlcvFetcher() exchange.Exchange {
	return s.ohlcvFetcherFor(s.activeExchange())
}

func (s *Server) ohlcvFetcherFor(exName string) exchange.Exchange {
	exName = strings.ToLower(strings.TrimSpace(exName))
	if exName == "" {
		exName = s.activeExchange()
	}
	if s.pipeline != nil && strings.EqualFold(s.pipeline.PrimaryExchange(), exName) {
		if ex := s.pipeline.PrimaryExchangeClient(); ex != nil {
			return ex
		}
	}
	if s.restFallback != nil && strings.EqualFold(s.restFallback.Name(), exName) {
		return s.restFallback
	}
	s.exchangeMu.Lock()
	defer s.exchangeMu.Unlock()
	if s.marketClients == nil {
		s.marketClients = make(map[string]exchange.Exchange)
	}
	if cli, ok := s.marketClients[exName]; ok && cli != nil {
		return cli
	}
	cli, err := exchange.New(exName)
	if err == nil && cli != nil {
		s.marketClients[exName] = cli
		return cli
	}
	if strings.EqualFold(exName, s.activeExchange()) {
		return s.restFallback
	}
	return nil
}

func (s *Server) trackedSymbols(ctx context.Context) []string {
	var syms []string
	exName := s.activeExchange()
	if s.pipeline != nil && strings.EqualFold(s.pipeline.PrimaryExchange(), exName) {
		syms = s.pipeline.TrackedSymbols()
	}
	if len(syms) == 0 && s.cache != nil {
		syms, _ = s.cache.ListCachedSymbolsForSource(ctx, exName)
	}
	if len(syms) == 0 {
		syms = []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT"}
	}
	return syms
}

func (s *Server) accountStatus(ctx context.Context) AccountStatusView {
	return s.accountStatusFor(ctx, s.activeAccountExchange())
}

func (s *Server) accountStatusFor(ctx context.Context, exName string) AccountStatusView {
	acctClient := s.accountClientFor(exName)
	view := AccountStatusView{
		Exchange:     exName,
		Configured:   acctClient.HasKeys(),
		APIKeyMasked: acctClient.APIKeyMasked(),
	}
	if s.cache == nil {
		return view
	}
	meta, err := s.cache.GetAllExchangeMeta(ctx, exName)
	if err != nil {
		return view
	}
	if v, ok := meta["account_type"]; ok {
		view.AccountType = v
	}
	if v, ok := meta["margin_mode"]; ok {
		view.MarginMode = v
	}
	if v, ok := meta["wallet_balance_usd"]; ok {
		view.WalletBalanceUSD, _ = strconv.ParseFloat(v, 64)
	}
	if v, ok := meta["total_equity_usd"]; ok {
		view.TotalEquityUSD, _ = strconv.ParseFloat(v, 64)
	}
	if v, ok := meta["available_balance_usd"]; ok {
		view.AvailableBalanceUSD, _ = strconv.ParseFloat(v, 64)
	}
	if v, ok := meta["initial_margin_usd"]; ok {
		view.InitialMarginUSD, _ = strconv.ParseFloat(v, 64)
	}
	if v, ok := meta["unrealized_pnl_usd"]; ok {
		view.UnrealizedPnLUSD, _ = strconv.ParseFloat(v, 64)
	}
	if v, ok := meta["last_sync_at"]; ok {
		view.LastSyncAt, _ = strconv.ParseInt(v, 10, 64)
	}
	view.SyncError = meta["sync_error"]
	return view
}

func (s *Server) getNonBlockingCycle(ctx context.Context, symbol string, nowUnix int64) (types.CycleMap, bool) {
	s.cycleCacheMu.Lock()
	cc, hasCached := s.cycleCache[symbol]
	if hasCached {
		ttl := cycleNegativeCacheTTL
		if cc.ok {
			ttl = cyclePositiveCacheTTL
		}
		if time.Since(cc.at) < ttl {
			s.cycleCacheMu.Unlock()
			return cc.cm, cc.ok
		}
	}
	s.cycleCacheMu.Unlock()

	if s.cache != nil || s.klineMem != nil {
		cm, ok := s.computeCycleMap(ctx, symbol, nowUnix, true)
		s.cycleCacheMu.Lock()
		s.cycleCache[symbol] = cachedCycle{cm: cm, ok: ok, at: time.Now()}
		s.cycleCacheMu.Unlock()
		return cm, ok
	}

	if hasCached && cc.ok {
		return cc.cm, true
	}
	return types.CycleMap{}, false
}

func (s *Server) computeCycleMap(ctx context.Context, symbol string, asOfUnix int64, strictCacheOnly bool) (types.CycleMap, bool) {
	tfs := []string{"1d", "4h", "1h", "15m", "5m"}
	var series []cycle.Series
	var maxClose int64
	for _, tf := range tfs {
		candles, err := s.loadClosedCandles(ctx, symbol, tf, 90, asOfUnix, strictCacheOnly)
		if err != nil || len(candles) < 40 {
			continue
		}
		closes := make([]float64, len(candles))
		highs := make([]float64, len(candles))
		lows := make([]float64, len(candles))
		vols := make([]float64, len(candles))
		for i, c := range candles {
			closes[i], highs[i], lows[i], vols[i] = c.Close, c.High, c.Low, c.Volume
		}
		openTS := candles[len(candles)-1].Timestamp
		closeTS := openTS + tfDurationSec(tf)
		if closeTS > maxClose {
			maxClose = closeTS
		}
		series = append(series, cycle.Series{
			Timeframe:        tf,
			Role:             roleForTimeframe(tf),
			LastBarUnix:      openTS,
			LastBarCloseUnix: closeTS,
			Closes:           closes,
			Highs:            highs,
			Lows:             lows,
			Volumes:          vols,
		})
	}
	if len(series) == 0 {
		return types.CycleMap{}, false
	}
	if maxClose == 0 {
		maxClose = asOfUnix
	}
	return cycle.MapStateless(symbol, maxClose, "", series), true
}

func roleForTimeframe(tf string) types.TimeframeRole {
	switch tf {
	case "1d", "4h":
		return types.TimeframeRoleContext
	case "1h", "15m":
		return types.TimeframeRoleSetup
	case "5m", "1m":
		return types.TimeframeRoleTrigger
	default:
		return types.TimeframeRoleSetup
	}
}

func reverseNoticesLimit(list []types.Notice, limit int, p *engine.Pipeline) []types.Notice {
	n := len(list)
	if n == 0 {
		return []types.Notice{}
	}
	if limit <= 0 || limit > n {
		limit = n
	}
	out := make([]types.Notice, 0, limit)
	for i := n - 1; i >= 0 && len(out) < limit; i-- {
		nt := list[i]
		if nt.DeliveryStatus == types.NoticeStatusSuppressed {
			continue
		}
		if p != nil && !p.IsVettedSymbol(nt.Symbol) {
			continue
		}
		out = append(out, nt)
	}
	return out
}

func canonicalSymbol(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	if strings.Contains(s, "/USDT:USDT") {
		return s
	}
	if strings.HasSuffix(s, "-USDT-SWAP") {
		return strings.TrimSuffix(s, "-USDT-SWAP") + "/USDT:USDT"
	}
	if strings.HasSuffix(s, "-USDT") {
		return strings.TrimSuffix(s, "-USDT") + "/USDT:USDT"
	}
	if strings.HasSuffix(s, "/USDT") {
		return s + ":USDT"
	}
	if !strings.ContainsAny(s, "/-:") && strings.HasSuffix(s, "USDT") && len(s) > 4 {
		return strings.TrimSuffix(s, "USDT") + "/USDT:USDT"
	}
	return s
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, context.Canceled) {
			return err
		}
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg, code string) {
	body := map[string]string{"error": msg}
	if code != "" {
		body["code"] = code
	}
	writeJSON(w, status, body)
}
