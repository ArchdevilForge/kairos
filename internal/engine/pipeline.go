// Pipeline orchestrates the data flow:
// exchanges → tickers → detectors → resonance scorer → Telegram
//
// Key goroutines:
//  1. WS reader (1 per exchange): reads from exchange WS, sends tickers to detector input
//  2. Ticker fan-out (1 per exchange): reads ticker channel, routes to per-exchange detectors
//  3. Futures metrics poller: periodic REST polling → FuturesMetricsDetector
//  4. CoinGlass poller (L/S): periodic polling → LongShortRatioDetector
//  5. CoinGlass poller (liq): periodic polling → LiquidationDetector
//  6. Event aggregator: reads all detector event channels, feeds resonance scorer + delivery
//  7. Resonance deliverer: reads ResonanceEvent channel, sends alerts to Telegram
//  8. Telegram deliverer: reads delivery channel, applies dedup + alert policy, sends
//
// Graceful shutdown with context cancellation.
// Uses errgroup for goroutine management.
package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/cycle"
	"github.com/ArchdevilForge/kairos/internal/data"
	"github.com/ArchdevilForge/kairos/internal/detector"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/notice"
	"github.com/ArchdevilForge/kairos/internal/notify"
	"github.com/ArchdevilForge/kairos/internal/opportunity"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/ArchdevilForge/kairos/internal/utils"
	"golang.org/x/sync/errgroup"
)

// exchangeNew creates exchange adapters with configured WS endpoints; overridden in tests.
var exchangeNew = exchange.NewWithEndpoints

// enrichPulse spawns async OHLCV enrichment for a pulse event; a var so tests
// can count spawns (duplicate events must not enrich twice).
var enrichPulse = func(p *Pipeline, evt types.AnomalyEvent) {
	p.enrichOpportunityAsync(evt)
}

// ────────────────────────────────────────────────────────────────
// Pipeline
// ────────────────────────────────────────────────────────────────

// telegramChannel abstracts Telegram delivery for Pipeline (test seam).
type telegramChannel interface {
	IsConfigured() bool
	SendEvent(ctx context.Context, event types.AlertEvent) error
	SendText(ctx context.Context, text string) error
}

// alertChannel abstracts optional mirror delivery channels such as DingTalk.
type alertChannel interface {
	IsConfigured() bool
	SendEvent(ctx context.Context, event types.AlertEvent) error
}

const (
	defaultDeliveryWorkers    = 4
	defaultDeliveryQueueSize  = 256
	defaultPriorityQueueSize  = 32
	defaultChannelSendTimeout = 10 * time.Second
)

// deliveryQueue decouples eventAggregator from bounded delivery workers with a
// dedicated high-priority lane for operational and market_stress alerts.
type deliveryQueue struct {
	high    chan types.AnomalyEvent
	normal  chan types.AnomalyEvent
	dropped atomic.Int64
}

func newDeliveryQueue(normalSize int) *deliveryQueue {
	if normalSize <= 0 {
		normalSize = defaultDeliveryQueueSize
	}
	return &deliveryQueue{
		high:   make(chan types.AnomalyEvent, defaultPriorityQueueSize),
		normal: make(chan types.AnomalyEvent, normalSize),
	}
}

func isHighPriorityDeliveryEvent(eventType string) bool {
	return isOperationalEvent(eventType) || eventType == "market_stress"
}

// Pipeline orchestrates exchange WebSocket feeds → detectors → Delivery Channels.
type Pipeline struct {
	cfgMu sync.RWMutex
	cfg   *types.Config
	log   *slog.Logger

	// Exchanges keyed by name
	exMu      sync.RWMutex
	exchanges map[string]exchange.Exchange

	// Symbols per exchange (discovered at start)
	symbolsByExchange map[string][]string

	// Per-exchange states (holds detectors and ticker channels)
	exchangeStates map[string]*exchangeState

	// Cross-exchange detectors (CoinGlass-polled)
	longShortDet *detector.LongShortRatioDetector
	liqDet       *detector.LiquidationDetector

	// Resonance scorer (aggregates all detectors)
	resonanceScorer *detector.ResonanceScorer

	// Market-level cross-sectional detector (primary exchange only).
	detMu          sync.RWMutex
	marketPulseDet *detector.MarketPulseDetector

	// Independent closed-bar altcoin scanner (Scheme B; desktop-only).
	inPlayScanner *detector.InPlayScanner

	watchlistMu sync.RWMutex
	watchlistFn func(symbol string) bool

	// Delivery channels (optional, independent).
	tg                 telegramChannel
	dingTalk           alertChannel
	channelSendTimeout time.Duration

	// Blacklist
	blacklist *utils.Blacklist

	// Market pulse event log (JSONL; works in shadow mode).
	mpStore *storage.MarketPulseStore

	// Opportunity desk: one session per market pulse event (tickets need enrichment).
	journal     *storage.Journal
	opportunity *opportunity.Service
	// oppCtx cancelled when pipeline stops — watch/enrich goroutines should honor it.
	oppCtx context.Context

	// Independent Phase 3c opportunity notice layer (notice-journal.jsonl + Telegram).
	noticeJournal     *storage.NoticeJournal
	notice            *notice.Service
	noticeCandleCache *candleCache

	// Derived desktop SQLite cache (optional; attached when --desk-listen is enabled).
	cacheStore *cache.Store

	// Desktop observer hooks (optional, thread-safe).
	obsMu    sync.RWMutex
	observer *DesktopObserver

	anomMu           sync.RWMutex
	recentAnomalies  []types.AnomalyEvent
	desktopAnomDedup map[string]float64

	seenNoticeMu          sync.Mutex
	seenNoticeIDs         map[string]struct{}
	lastNoticeFileSize    int64
	lastNoticeModTimeNano int64

	// Cross-sectional closed 5m QuoteVol feed for causal SeasonRegime tagging (Phase 2d).
	seasonFeed *seasonFeed
	// seasonPollInterval overrides defaultSeasonPollInterval when non-zero (test seam).
	seasonPollInterval time.Duration

	// Delivery gating state. dedupLast is attempt-level per event key
	// ("symbol__event_type[__direction]") and commits on every attempt so a
	// failing channel cannot be hammered. cooldownLast is per symbol and
	// commits only after at least one channel delivered successfully, so a
	// transient outage does not burn the long cooldown. symbolInFlight and
	// marketInFlight reserve capacity while concurrent workers run network I/O.
	dedupMu        sync.Mutex
	dedupLast      map[string]float64
	cooldownLast   map[string]float64
	symbolInFlight map[string]bool
	// marketAlertTimes is the rolling 24h record of delivered market-wide
	// alerts, used to enforce the attention budget.
	marketAlertTimes []float64
	marketInFlight   int

	// Config-derived thresholds (cached from alertPolicy)
	allowedEventTypes     map[string]bool // nil means all allowed
	minSeverityRank       int
	minPriceChangePct     float64
	minVolumeRatio        float64
	minOIChangePct        float64
	minFundingRateAbs     float64
	minFundingRateChange  float64
	dedupWindowSeconds    float64
	symbolCooldownSeconds float64

	// Cached CoinGlass/CoinGecko market caps (BTC-denominated weight reference + rank).
	liqMu                sync.RWMutex
	marketCapByCoin      map[string]float64
	marketCapEntries     map[string]data.MarketCapEntry
	marketCapRefUSD      float64
	marketCapSyncTimeout time.Duration
	marketCapBgTimeout   time.Duration
	marketCapBgRunning   atomic.Bool

	// CoinGlass poller concurrency & timeout seams (zero means default).
	coinglassPollWorkers      int
	coinglassSweepTimeout     time.Duration
	coinglassPerSymbolTimeout time.Duration

	// symMu guards symbolsByExchange: refreshLoop writes while WS
	// subscription, metrics and CoinGlass pollers read snapshots.
	symMu sync.RWMutex

	// refreshInterval overrides cfg.DataManager.RefreshIntervalHours when
	// non-zero (test seam for fast refresh ticks).
	refreshInterval time.Duration

	// Lifecycle
	cancel context.CancelFunc
}

// exchangeState holds per-exchange state: the exchange handle and the
// real-time + periodic detectors registered for it. The live symbol universe
// is read from Pipeline.symbolsSnapshot so refreshes reach every consumer.
type exchangeState struct {
	name string
	ex   exchange.Exchange

	// Ticker channel from WS reader, consumed by fan-out goroutine
	tickerCh chan types.Ticker

	// resubCh signals the subscription loop that the universe changed and the
	// WS feed must be restarted with the new symbol list (buffered, len 1).
	resubCh chan struct{}

	// lastTickNano is the UnixNano of the last ticker read off tickerCh; the
	// silent-feed watchdog uses it to tell a quiet market from a dead feed.
	lastTickNano atomic.Int64

	// Real-time detectors
	velocity *detector.PriceVelocityDetector
	spike    *detector.VolumeSpikeDetector

	// Periodic futures metrics detector
	metrics *detector.FuturesMetricsDetector
}

// NewPipeline creates a Pipeline from config and optional Telegram client.
// When no Delivery Channel is configured, gated events are not sent.
// Call SetDingTalk to attach a DingTalk mirror client.
func NewPipeline(cfg *types.Config, tg *notify.TelegramClient) *Pipeline {
	log := slog.Default().With("component", "pipeline")

	p := &Pipeline{
		cfg:                   cfg,
		log:                   log,
		exchanges:             make(map[string]exchange.Exchange),
		symbolsByExchange:     make(map[string][]string),
		exchangeStates:        make(map[string]*exchangeState),
		dedupLast:             make(map[string]float64),
		cooldownLast:          make(map[string]float64),
		symbolInFlight:        make(map[string]bool),
		desktopAnomDedup:      make(map[string]float64),
		marketCapByCoin:       make(map[string]float64),
		marketCapEntries:      make(map[string]data.MarketCapEntry),
		blacklist:             utils.NewBlacklist(),
		seasonFeed:            newSeasonFeed(log),
		noticeCandleCache:     newCandleCache(defaultNoticeCandleCacheTTL),
		dedupWindowSeconds:    5,
		symbolCooldownSeconds: 1800,
	}
	if tg != nil {
		p.tg = tg
	}

	dm := cfg.DataManager
	p.dedupWindowSeconds = float64(dm.DedupWindowSeconds)
	if p.dedupWindowSeconds <= 0 {
		p.dedupWindowSeconds = 5
	}
	p.symbolCooldownSeconds = float64(dm.SymbolCooldownMinutes) * 60
	if p.symbolCooldownSeconds <= 0 {
		p.symbolCooldownSeconds = 1800
	}

	// Alert policy
	policy := cfg.AlertPolicy
	if policy.Enabled && len(policy.AllowedEventTypes) > 0 {
		p.allowedEventTypes = make(map[string]bool, len(policy.AllowedEventTypes))
		for _, et := range policy.AllowedEventTypes {
			p.allowedEventTypes[et] = true
		}
	}
	p.minSeverityRank = severityRank(policy.MinSeverity)
	p.minPriceChangePct = policy.MinPriceChangePct
	if p.minPriceChangePct <= 0 {
		p.minPriceChangePct = 0.9
	}
	p.minVolumeRatio = policy.MinVolumeRatio
	if p.minVolumeRatio <= 0 {
		p.minVolumeRatio = 6.0
	}
	p.minOIChangePct = policy.MinOpenInterestChangePct
	if p.minOIChangePct <= 0 {
		p.minOIChangePct = 5.0
	}
	p.minFundingRateAbs = policy.MinFundingRateAbs
	if p.minFundingRateAbs <= 0 {
		p.minFundingRateAbs = 0.0005
	}
	p.minFundingRateChange = policy.MinFundingRateChangeAbs
	if p.minFundingRateChange <= 0 {
		p.minFundingRateChange = 0.0003
	}

	if cfg.MarketPulse.Enabled {
		mpStore, err := storage.NewMarketPulseStore(cfg.Storage)
		if err != nil {
			log.Warn("market pulse store disabled", "error", err)
		} else {
			p.mpStore = mpStore
			log.Info("market pulse store ready",
				"events", mpStore.Path(),
				"outcomes", mpStore.OutcomePath(),
				"snapshots", mpStore.SnapshotPath())
		}
	}

	// Decision desk journal — only when opportunity.enabled (default false in config).
	if cfg.Opportunity.Enabled {
		if journal, err := storage.NewJournal(cfg.Storage); err != nil {
			log.Warn("trading journal disabled", "error", err)
		} else {
			// Reproducibility metadata on every journal line (P1).
			journal.SetMetadata(storage.ResearchMeta{
				GitSHA:          storage.DetectGitSHA(),
				ConfigHash:      storage.ConfigHashOf(cfg),
				StrategyVersion: "canonical-freeze-pr1",
				Mode:            "live",
			})
			// Ticket sizing (riskBudgets/maxLeverage) comes from config
			// (Canonical §9), never code constants.
			ocfg := opportunity.ConfigFromTypes(cfg.Opportunity)
			p.journal = journal
			p.opportunity = opportunity.NewService(journal, ocfg)
			log.Info("trading journal ready",
				"path", journal.Path(),
				"shadow", cfg.Opportunity.ShadowMode,
				"assume_spread_ok", cfg.Opportunity.AssumeSpreadOK)
		}
	}

	p.initNoticeService()

	return p
}

// ── Start ──────────────────────────────────────────────────────

// Start initialises exchanges, discovers symbols, registers detectors,
// starts WebSocket feeds, and launches all goroutines.  Blocks until all
// goroutines finish (or the context is cancelled).
func (p *Pipeline) Start(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	p.cancel = cancel

	exchangeNames := p.cfg.DataManager.Exchanges
	if len(exchangeNames) == 0 {
		exchangeNames = []string{"bybit", "okx", "binance"}
	}

	// 1. Create exchange instances.
	for _, name := range exchangeNames {
		ex, err := exchangeNew(name, p.exchangeEndpoints())
		if err != nil {
			p.log.Warn("exchange creation skipped", "exchange", name, "error", err)
			continue
		}
		p.exMu.Lock()
		p.exchanges[name] = ex
		p.exMu.Unlock()
		p.log.Info("exchange created", "exchange", name)
	}

	// 2. Load market-cap ranks before universe discovery so Binance Top-100
	// filtering has rank data on initial startup, bounded to a short startup
	// budget with a non-blocking background refresh on timeout.
	p.loadMarketCapsBounded(ctx)

	// 2b. Discover top symbols per exchange.
	for name, ex := range p.exchanges {
		symbols, err := p.discoverSymbols(ctx, ex, p.cfg.DataManager.TopSymbols)
		if err != nil {
			p.log.Warn("symbol discovery failed, skipping WS", "exchange", name, "error", err)
			symbols = nil
		}
		p.setSymbols(name, symbols)
		p.log.Info("symbols discovered", "exchange", name, "count", len(symbols), "symbols", strings.Join(symbols, ","))
	}

	// 3. Create exchange states with detectors.
	for name, ex := range p.exchanges {
		es := &exchangeState{
			name:     name,
			ex:       ex,
			tickerCh: make(chan types.Ticker, 512),
			resubCh:  make(chan struct{}, 1),
		}
		p.registerDetectors(es)
		p.exchangeStates[name] = es
	}

	// 3b. Register CoinGlass-based detectors (cross-exchange).
	p.longShortDet = p.newLongShortDetector()
	p.liqDet = p.newLiquidationDetector()

	// 3c. Register resonance scorer.
	if p.cfg.ResonanceScorer.Enabled {
		p.resonanceScorer = detector.NewResonanceScorer(p.cfg.ResonanceScorer)
		p.log.Info("resonance scorer registered",
			"min_score", p.cfg.ResonanceScorer.MinScore,
		)
	}

	// 3d. Market pulse (primary exchange only; after symbol discovery).
	if p.cfg.MarketPulse.Enabled {
		det := detector.NewMarketPulseDetector(p.cfg.MarketPulse)
		primary := p.primaryExchange()
		syms := p.symbolsSnapshot(primary)
		if len(syms) > 0 {
			det.UpdateUniverse(syms)
		}
		p.detMu.Lock()
		p.marketPulseDet = det
		p.detMu.Unlock()
		p.log.Info("market pulse detector registered",
			"shadow", p.cfg.MarketPulse.ShadowMode,
			"primary", primary,
			"universe", len(syms),
		)
	}

	// 4. Build tagged event sources for the aggregator so every event enters
	// with its originating exchange (CoinGlass detectors are cross-exchange).
	var eventChs []eventSource
	for _, es := range p.exchangeStates {
		if es.velocity != nil {
			eventChs = append(eventChs, eventSource{ch: es.velocity.Events(), origin: es.name})
		}
		if es.spike != nil {
			eventChs = append(eventChs, eventSource{ch: es.spike.Events(), origin: es.name})
		}
		if es.metrics != nil {
			eventChs = append(eventChs, eventSource{ch: es.metrics.Events(), origin: es.name})
		}
	}
	if p.longShortDet != nil {
		eventChs = append(eventChs, eventSource{ch: p.longShortDet.Events(), origin: "coinglass"})
	}
	if p.liqDet != nil {
		eventChs = append(eventChs, eventSource{ch: p.liqDet.Events(), origin: "coinglass"})
	}
	if p.marketPulseDet != nil {
		eventChs = append(eventChs, eventSource{ch: p.marketPulseDet.Events(), origin: p.primaryExchange()})
	}

	// 5. Launch goroutines via errgroup.
	g, gCtx := errgroup.WithContext(ctx)
	p.oppCtx = gCtx

	// 5a. WS subscription loop per exchange (restartable on universe refresh).
	for _, es := range p.exchangeStates {
		es := es
		g.Go(func() error {
			return p.runSubscription(gCtx, es)
		})
	}

	// 5b. Ticker fan-out goroutine per exchange: reads tickerCh,
	// routes tickers to per-exchange velocity + spike detectors.
	for _, es := range p.exchangeStates {
		es := es
		g.Go(func() error {
			p.consumeTickers(gCtx, es)
			return nil
		})
	}

	// 5b2. Silent-feed watchdog per exchange. Observability only: it logs a
	// WARN when a subscribed feed stops delivering and an INFO when data returns.
	// It never reconnects and never notifies.
	if silent := time.Duration(p.cfg.DataManager.FeedSilentWarnSeconds) * time.Second; silent > 0 {
		for _, es := range p.exchangeStates {
			es := es
			g.Go(func() error {
				p.feedWatchdog(gCtx, es, silent, silent)
				return nil
			})
		}
	}

	// 5c. Futures metrics polling per exchange.
	for _, es := range p.exchangeStates {
		if es.metrics == nil {
			continue
		}
		es := es
		g.Go(func() error {
			p.metricsPollLoop(gCtx, es)
			return nil
		})
	}

	// 5d. CoinGlass L/S ratio polling.
	if p.longShortDet != nil {
		g.Go(func() error {
			p.coinglassLSLoop(gCtx)
			return nil
		})
	}

	// 5e. CoinGlass liquidation polling.
	if p.liqDet != nil {
		g.Go(func() error {
			p.coinglassLiqLoop(gCtx)
			return nil
		})
	}

	// 5f. Event aggregator: merges all detector event channels into one,
	// feeds resonance scorer, and non-blockingly enqueues events into the
	// prioritized delivery queue.
	deliveryQ := newDeliveryQueue(p.deliveryQueueSize())
	g.Go(func() error {
		p.eventAggregatorQueue(gCtx, eventChs, deliveryQ)
		return nil
	})

	// 5g. Resonance deliverer: reads resonance events and sends to Telegram.
	if p.resonanceScorer != nil {
		g.Go(func() error {
			p.resonanceDeliverer(gCtx)
			return nil
		})
	}

	// 5h. Bounded delivery worker pool: consumes deliveryQ concurrently,
	// applying dedup + alert policy + parallel channel fan-out.
	g.Go(func() error {
		p.runDeliveryPool(gCtx, deliveryQ)
		return nil
	})

	// 5i. Symbol refresh loop.
	g.Go(func() error {
		p.refreshLoop(gCtx)
		return nil
	})

	// 5i2. Decision-desk counterfactual outcome refresh (5m path MFE/MAE).
	if p.opportunity != nil {
		g.Go(func() error {
			name := p.primaryExchange()
			ex := p.exchanges[name]
			if ex == nil {
				for _, e := range p.exchanges {
					ex = e
					break
				}
			}
			if ex == nil {
				return nil
			}
			ocfg := opportunity.DefaultOutcomeTrackConfig()
			if p.cfg.Opportunity.OutcomeMaxAgeHours > 0 {
				ocfg.MaxAge = time.Duration(p.cfg.Opportunity.OutcomeMaxAgeHours * float64(time.Hour))
			}
			p.opportunity.RunOutcomeLoop(gCtx, ex, ocfg)
			return nil
		})
	}
	// 5i3. Cross-sectional 5m season feed for causal SeasonRegime tagging (opportunity or notice).
	if (p.opportunity != nil || p.notice != nil) && p.seasonFeed != nil {
		g.Go(func() error {
			p.seasonFeedLoop(gCtx)
			return nil
		})
	}

	// 5j. Market pulse evaluation loop + 60s calibration snapshot writer.
	if p.marketPulseDet != nil {
		g.Go(func() error {
			p.marketPulseDet.Start(gCtx)
			return nil
		})
		if p.mpStore != nil {
			g.Go(func() error {
				p.marketPulseSnapshotLoop(gCtx)
				return nil
			})
		}
		g.Go(func() error {
			p.desktopPulseLoop(gCtx)
			return nil
		})
	}

	// 5k. Desktop catch-up (kline gap backfill + <6h TrackOutcomes) & notice journal observer.
	if p.cfg.InPlay.Enabled {
		var blocked func(string) bool
		if p.blacklist != nil {
			blocked = p.blacklist.IsBlocked
		}
		scanner := detector.NewInPlayScanner(p.cfg.InPlay, blocked)
		scanner.SetWatchlistFunc(p.isWatchlisted)
		scanner.SetPulseActiveFunc(p.isMarketPulseActive)
		p.watchlistMu.Lock()
		p.inPlayScanner = scanner
		p.watchlistMu.Unlock()
		g.Go(func() error {
			p.inPlayLoop(gCtx, deliveryQ)
			return nil
		})
		p.log.Info("in_play scanner started",
			"universe_top_n", p.cfg.InPlay.UniverseTopN,
			"scan_interval_min", p.cfg.InPlay.ScanIntervalMinutes,
			"prefilter_limit", p.cfg.InPlay.PrefilterLimit,
		)
	}
	if p.cacheStore != nil || p.opportunity != nil {
		g.Go(func() error {
			select {
			case <-gCtx.Done():
				return nil
			case <-time.After(15 * time.Second):
			}
			catchCtx, cancel := context.WithTimeout(gCtx, 45*time.Second)
			defer cancel()
			if err := p.CatchUpAndBackfill(catchCtx); err != nil && gCtx.Err() == nil {
				p.log.Warn("startup catchup failed", "error", err)
			}
			return nil
		})
	}
	if p.noticeJournal != nil {
		p.seedSeenNotices()
	}

	p.log.Info("pipeline started",
		"exchanges", len(p.exchangeStates),
		"symbols_total", p.totalSymbols(),
		"telegram", p.tg != nil && p.tg.IsConfigured(),
		"dingtalk", p.dingTalk != nil && p.dingTalk.IsConfigured(),
	)

	// Wait for all goroutines.
	err := g.Wait()
	if err != nil && err != context.Canceled {
		return err
	}
	return nil
}

// exchangeEndpoints maps config endpoint overrides onto adapter options.
func (p *Pipeline) exchangeEndpoints() exchange.Endpoints {
	if p == nil || p.cfg == nil {
		return exchange.Endpoints{}
	}
	return exchange.Endpoints{
		OKX:   p.cfg.Exchanges.WSEndpoints.OKX,
		Bybit: p.cfg.Exchanges.WSEndpoints.Bybit,
	}
}

// ── Symbol universe (locked) ───────────────────────────────────

// symbolsSnapshot returns a copy of the current universe for one exchange.
func (p *Pipeline) symbolsSnapshot(name string) []string {
	p.symMu.RLock()
	defer p.symMu.RUnlock()
	syms := p.symbolsByExchange[name]
	out := make([]string, len(syms))
	copy(out, syms)
	return out
}

// allSymbolsSnapshot returns a copy of the whole universe map.
func (p *Pipeline) allSymbolsSnapshot() map[string][]string {
	p.symMu.RLock()
	defer p.symMu.RUnlock()
	out := make(map[string][]string, len(p.symbolsByExchange))
	for name, syms := range p.symbolsByExchange {
		cp := make([]string, len(syms))
		copy(cp, syms)
		out[name] = cp
	}
	return out
}

// setSymbols replaces the universe for one exchange.
func (p *Pipeline) setSymbols(name string, symbols []string) {
	p.symMu.Lock()
	p.symbolsByExchange[name] = symbols
	p.symMu.Unlock()
}

// primaryExchange resolves the primary authority (Normalize guarantees it is
// set for loaded configs; the legacy field covers hand-built test configs).
func (p *Pipeline) primaryExchange() string {
	p.cfgMu.RLock()
	defer p.cfgMu.RUnlock()
	if p.cfg.Exchanges.Primary != "" {
		return p.cfg.Exchanges.Primary
	}
	return p.cfg.Exchange
}

// enrichOpportunityAsync fetches multi-TF OHLCV and attaches up to 3 tickets.
// Runs in a goroutine so the aggregator never blocks on REST.
func (p *Pipeline) enrichOpportunityAsync(evt types.AnomalyEvent) {
	if p.opportunity == nil {
		return
	}
	name := p.primaryExchange()
	ex := p.exchanges[name]
	if ex == nil {
		// fall back to any live exchange
		for _, e := range p.exchanges {
			ex = e
			break
		}
	}
	if ex == nil {
		return
	}
	// Use pipeline oppCtx when set (Start); else Background for tests.
	base := p.oppCtx
	if base == nil {
		base = context.Background()
	}
	go func(evt types.AnomalyEvent, fetch opportunity.OHLCVFetcher, base context.Context) {
		ecfg := opportunity.DefaultEnrichConfig()
		ecfg.AssumeSpreadOK = p.cfg.Opportunity.AssumeSpreadOK
		ocfg := opportunity.DefaultOutcomeTrackConfig()
		if p.cfg.Opportunity.OutcomeMaxAgeHours > 0 {
			ocfg.MaxAge = time.Duration(p.cfg.Opportunity.OutcomeMaxAgeHours * float64(time.Hour))
		}
		// Watch loop respects pipeline cancel + session TTL inside WatchAndEnrich.
		p.opportunity.WatchAndEnrich(base, opportunity.EnrichRequest{
			Event:                  evt,
			Fetcher:                fetch,
			Config:                 ecfg,
			UniverseBars5m:         p.seasonBarsSnapshot(),
			UniverseBars5mSnapshot: p.seasonBarsSnapshot,
		})
		// seed/refresh outcomes after watch returns (tickets or expiry)
		ctx, cancel := context.WithTimeout(base, 25*time.Second)
		defer cancel()
		if n, err := p.opportunity.TrackOutcomes(ctx, fetch, ocfg); err != nil {
			p.log.Warn("outcome seed failed", "error", err)
		} else if n > 0 {
			p.log.Info("outcomes seeded", "count", n)
		}
	}(evt, ex, base)
}

// coinglassSymbols picks the universe used for CoinGlass per-symbol polling:
// the primary exchange when it has symbols, otherwise the first enabled
// exchange with a non-empty universe.
func (p *Pipeline) coinglassSymbols() []string {
	if syms := p.symbolsSnapshot(p.primaryExchange()); len(syms) > 0 {
		return syms
	}
	p.symMu.RLock()
	names := make([]string, 0, len(p.symbolsByExchange))
	for name := range p.symbolsByExchange {
		names = append(names, name)
	}
	p.symMu.RUnlock()
	sort.Strings(names)
	for _, name := range names {
		if syms := p.symbolsSnapshot(name); len(syms) > 0 {
			return syms
		}
	}
	return nil
}

// ── WS subscription loop ───────────────────────────────────────

// runSubscription owns the WS feed for one exchange. It subscribes with the
// current universe snapshot and restarts the subscription whenever the
// refresh loop signals a universe change, so realtime data always follows
// the advertised symbol list.
func (p *Pipeline) runSubscription(ctx context.Context, es *exchangeState) error {
	for {
		symbols := p.symbolsSnapshot(es.name)
		if len(symbols) == 0 {
			// No universe yet — wait for a refresh to provide one.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-es.resubCh:
				continue
			}
		}

		subCtx, cancel := context.WithCancel(ctx)
		done := make(chan error, 1)
		p.log.Info("connecting WS feed", "exchange", es.name, "symbols", len(symbols))
		go func() {
			done <- es.ex.SubscribeTickers(subCtx, symbols, es.tickerCh)
		}()

		select {
		case <-ctx.Done():
			cancel()
			<-done
			return ctx.Err()
		case <-es.resubCh:
			p.log.Info("universe changed; resubscribing WS feed", "exchange", es.name)
			cancel()
			<-done // wait for the old subscription to fully exit
			continue
		case err := <-done:
			cancel()
			return err
		}
	}
}

// Stop gracefully cancels the pipeline and waits for shutdown.
func (p *Pipeline) Stop() {
	if p.cancel != nil {
		p.cancel()
	}
}

// Close releases exchange connections after shutdown.
func (p *Pipeline) Close() {
	// Flush coalesced notices first: a pending bucket must never be dropped silently.
	if p.notice != nil {
		if err := p.notice.Close(); err != nil {
			p.log.Warn("notice flush on shutdown", "error", err)
		}
	}
	for name, ex := range p.exchanges {
		if err := ex.Close(); err != nil {
			p.log.Warn("exchange close", "exchange", name, "error", err)
		}
	}
}

// ── Symbol Discovery ───────────────────────────────────────────

func (p *Pipeline) discoverSymbols(ctx context.Context, ex exchange.Exchange, topN int) ([]string, error) {
	tickers, err := ex.FetchTickers(ctx)
	if err != nil {
		return nil, fmt.Errorf("fetch tickers: %w", err)
	}

	if (ex.Name() == "bybit" || ex.Name() == "binance") && p.cfg != nil && p.cfg.AlertPolicy.LiquidityWeight.Enabled {
		p.liqMu.RLock()
		entriesSnapshot := make(map[string]data.MarketCapEntry, len(p.marketCapEntries))
		for k, v := range p.marketCapEntries {
			entriesSnapshot[k] = v
		}
		p.liqMu.RUnlock()

		filteredTickers := make(map[string]*types.Ticker, len(tickers))
		for sym, t := range tickers {
			if t == nil {
				continue
			}
			if p.blacklist != nil && p.blacklist.IsBlocked(sym) {
				continue
			}
			filteredTickers[sym] = t
		}

		incumbents := p.symbolsSnapshot(ex.Name())
		filterCfg := exchange.UniverseFilterConfig{
			MaxMarketCapRank: 100,
			MinListingDays:   30,
			MinOIUSD:         15_000_000,
			MaxOIToMCapRatio: 0.50,
			MinQuoteVol24h:   15_000_000,
			MaxVolToOIRatio:  20.0,
			RequireSpotPair:  true,
		}
		var symbols []string
		var applied bool
		if ex.Name() == "bybit" {
			symbols, applied = exchange.FilterBybitTop100Universe(
				ctx, filteredTickers, entriesSnapshot, incumbents, topN, filterCfg,
			)
		} else {
			symbols, applied = exchange.FilterBinanceTop100Universe(
				ctx, filteredTickers, entriesSnapshot, incumbents, topN, filterCfg,
			)
		}
		if applied {
			return symbols, nil
		}
	}

	type kv struct {
		symbol string
		vol    float64
	}
	var candidates []kv
	for sym, t := range tickers {
		if t == nil {
			continue
		}
		// ponytail: exchange.FetchTickers already returns SWAP/perpetual tickers;
		// filter by symbol suffix as a safety check.
		if !strings.HasSuffix(sym, ":USDT") || !strings.Contains(sym, "/USDT:") {
			continue
		}
		vol := 0.0
		if t.QuoteVolume != nil {
			vol = *t.QuoteVolume
		}
		if vol <= 0 {
			// Fall back to the raw ticker info if available.
			if len(t.Info) > 0 {
				vol = utils.ExtractQuoteVolume(t.Info)
			}
		}
		if vol <= 0 {
			continue
		}
		if p.blacklist.IsBlocked(sym) {
			continue
		}
		candidates = append(candidates, kv{symbol: sym, vol: vol})
	}

	// Sort descending by volume.
	for i := 0; i < len(candidates); i++ {
		for j := i + 1; j < len(candidates); j++ {
			if candidates[j].vol > candidates[i].vol {
				candidates[i], candidates[j] = candidates[j], candidates[i]
			}
		}
	}

	if len(candidates) > topN {
		candidates = candidates[:topN]
	}

	symbols := make([]string, len(candidates))
	for i, kv := range candidates {
		symbols[i] = kv.symbol
	}
	return symbols, nil
}

// ── Detector Registration ─────────────────────────────────────

func (p *Pipeline) registerDetectors(es *exchangeState) {
	cfg := p.cfg

	if cfg.PriceVelocity.Enabled {
		d := detector.NewPriceVelocityDetector(cfg.PriceVelocity)
		es.velocity = d
		p.log.Info("velocity detector registered", "exchange", es.name)
	}

	if cfg.VolumeSpike.Enabled {
		d := detector.NewVolumeSpikeDetector(cfg.VolumeSpike)
		es.spike = d
		p.log.Info("spike detector registered", "exchange", es.name)
	}

	if cfg.FuturesMetrics.Enabled {
		d := detector.NewFuturesMetricsDetector(cfg.FuturesMetrics)
		es.metrics = d
		p.log.Info("futures metrics detector registered", "exchange", es.name)
	}
}

func (p *Pipeline) newLongShortDetector() *detector.LongShortRatioDetector {
	if !p.cfg.LongShortRatio.Enabled {
		return nil
	}
	d := detector.NewLongShortRatioDetector(p.cfg.LongShortRatio)
	p.log.Info("long/short ratio detector registered")
	return d
}

func (p *Pipeline) newLiquidationDetector() *detector.LiquidationDetector {
	if !p.cfg.Liquidation.Enabled {
		return nil
	}
	d := detector.NewLiquidationDetector(p.cfg.Liquidation)
	p.log.Info("liquidation detector registered")
	return d
}

// ── Ticker Consumer ────────────────────────────────────────────

// consumeTickers reads from the exchange's ticker channel and feeds
// the per-exchange real-time detectors (velocity, spike).
func (p *Pipeline) consumeTickers(ctx context.Context, es *exchangeState) {
	for {
		select {
		case <-ctx.Done():
			return
		case t, ok := <-es.tickerCh:
			if !ok {
				return
			}
			es.lastTickNano.Store(time.Now().UnixNano())
			p.emitDesktopTicker(es.name, t)
			if es.velocity != nil {
				es.velocity.OnTicker(ctx, t)
			}
			if es.spike != nil {
				es.spike.OnTicker(ctx, t)
			}
			// Market pulse: primary exchange only.
			if p.marketPulseDet != nil && es.name == p.primaryExchange() {
				p.marketPulseDet.OnTicker(ctx, t)
			}
		}
	}
}

// ── Silent-feed watchdog ───────────────────────────────────────

// feedWatchdog logs WARN "feed silent" when a subscribed feed has delivered no
// ticker for silent, repeating at most every repeat while it stays silent, and
// INFO "feed resumed" once data returns. Silence is a production-visible
// failure (29 minutes with zero bytes looked like a calm market), so it is
// reported without changing reconnect behaviour.
func (p *Pipeline) feedWatchdog(ctx context.Context, es *exchangeState, silent, repeat time.Duration) {
	if p == nil || es == nil || silent <= 0 {
		return
	}
	if repeat <= 0 {
		repeat = silent
	}
	interval := silent / 5
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	if interval > 15*time.Second {
		interval = 15 * time.Second
	}

	var lastWarn time.Time
	// lastWarnMsg is the newest message timestamp observed when the silence was
	// reported; recovery requires a message newer than that, so a reconnect that
	// only resubscribed cannot be mistaken for data returning.
	var lastWarnMsg time.Time
	warned := false

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			act := feedActivitySnapshot(es)
			if !act.subscribed {
				// Not connected/subscribed: the dial and subscribe WARNs own this
				// state, so the watchdog stays quiet instead of double-reporting.
				// The warning state is kept so a later message still reports
				// "feed resumed" rather than resetting silently.
				continue
			}
			silentFor := now.Sub(act.since)

			if silentFor < silent {
				// Recovery means data actually arrived again. A reconnect that only
				// resubscribed must not be reported as recovery.
				if warned && act.lastMessage.After(lastWarnMsg) {
					p.log.Info("feed resumed",
						"exchange", es.name,
						"silent_for", silentFor.Round(time.Second),
						"last_message", act.lastMessage.UTC().Format(time.RFC3339),
					)
					warned = false
				}
				continue
			}
			if warned && now.Sub(lastWarn) < repeat {
				continue
			}
			p.log.Warn("feed silent",
				"exchange", es.name,
				"silent_for", silentFor.Round(time.Second),
				"threshold", silent,
				"last_message", act.lastMessage.Format(time.RFC3339),
			)
			warned = true
			lastWarn = now
			lastWarnMsg = act.lastMessage
		}
	}
}

// feedActivity is one liveness snapshot for the silent-feed watchdog.
type feedActivity struct {
	subscribed  bool
	since       time.Time // silence is measured from here
	lastMessage time.Time // zero until the feed has delivered something
}

// feedActivitySnapshot reads adapter-reported liveness. It is authoritative (it
// counts every received message, not only the tickers the consumer drained);
// adapters without FeedStatus fall back to the last consumed ticker.
func feedActivitySnapshot(es *exchangeState) feedActivity {
	if fs, ok := es.ex.(exchange.FeedStatus); ok {
		st := fs.FeedStats()
		if !st.Subscribed {
			return feedActivity{}
		}
		since := st.SubscribedAt
		if st.LastMessageAt.After(since) {
			since = st.LastMessageAt
		}
		return feedActivity{subscribed: true, since: since, lastMessage: st.LastMessageAt}
	}
	if t := es.lastTick(); !t.IsZero() {
		return feedActivity{subscribed: true, since: t, lastMessage: t}
	}
	return feedActivity{}
}

// lastTick returns the time of the last ticker received from this feed (zero if none yet).
func (es *exchangeState) lastTick() time.Time {
	n := es.lastTickNano.Load()
	if n <= 0 {
		return time.Time{}
	}
	return time.Unix(0, n)
}

// ── Futures Metrics Polling ────────────────────────────────────

// metricsPollLoop periodically fetches open-interest and funding-rate
// snapshots for the exchange's symbols and feeds them to the
// FuturesMetricsDetector.
func (p *Pipeline) metricsPollLoop(ctx context.Context, es *exchangeState) {
	interval := time.Duration(p.cfg.FuturesMetrics.PollIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = 300 * time.Second
	}

	// Initial poll.
	if err := p.pollMetrics(ctx, es); err != nil {
		p.log.Warn("initial metrics poll failed", "exchange", es.name, "error", err)
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := p.pollMetrics(ctx, es); err != nil {
				p.log.Warn("metrics poll failed", "exchange", es.name, "error", err)
			}
		}
	}
}

func (p *Pipeline) pollMetrics(ctx context.Context, es *exchangeState) error {
	symbols := p.symbolsSnapshot(es.name)
	if es.metrics == nil || len(symbols) == 0 {
		return nil
	}

	tickers, err := es.ex.FetchTickers(ctx)
	if err != nil {
		return fmt.Errorf("fetch tickers for metrics: %w", err)
	}

	for _, sym := range symbols {
		t, ok := tickers[sym]
		if !ok || t == nil {
			continue
		}
		price := 0.0
		if t.LastPrice != nil {
			price = *t.LastPrice
		}
		// Pass optional metrics through as pointers: absent stays absent,
		// a real zero stays a real zero.
		es.metrics.OnMetricsUpdate(ctx, sym, price, t.OpenInterest, t.FundingRate)
	}
	return nil
}

// ── CoinGlass L/S Ratio Polling ────────────────────────────────

func (p *Pipeline) coinglassLSLoop(ctx context.Context) {
	interval := time.Duration(p.cfg.LongShortRatio.PollIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = 300 * time.Second
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	// Initial poll.
	p.pollLongShort(ctx)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.pollLongShort(ctx)
		}
	}
}

const (
	defaultCoinGlassPollWorkers      = 5
	defaultCoinGlassPerSymbolTimeout = 10 * time.Second
)

func (p *Pipeline) coinGlassWorkers(symbolCount int) int {
	n := p.coinglassPollWorkers
	if n <= 0 {
		n = defaultCoinGlassPollWorkers
	}
	if symbolCount < n {
		n = symbolCount
	}
	if n < 1 {
		n = 1
	}
	return n
}

func (p *Pipeline) coinGlassSweepBudget(pollIntervalSeconds int) time.Duration {
	if p.coinglassSweepTimeout > 0 {
		return p.coinglassSweepTimeout
	}
	interval := time.Duration(pollIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = 300 * time.Second
	}
	budget := interval * 4 / 5
	if budget <= 0 {
		budget = interval
	}
	return budget
}

func (p *Pipeline) coinGlassSymbolTimeout() time.Duration {
	if p.coinglassPerSymbolTimeout > 0 {
		return p.coinglassPerSymbolTimeout
	}
	return defaultCoinGlassPerSymbolTimeout
}

func (p *Pipeline) pollLongShort(ctx context.Context) {
	if p.longShortDet == nil {
		return
	}

	symbols := p.coinglassSymbols()
	if len(symbols) == 0 {
		return
	}

	sweepCtx, cancel := context.WithTimeout(ctx, p.coinGlassSweepBudget(p.cfg.LongShortRatio.PollIntervalSeconds))
	defer cancel()

	type lsResult struct {
		rawSym   string
		longRate float64
		ok       bool
	}
	results := make([]lsResult, len(symbols))
	jobs := make(chan int, len(symbols))
	for i := range symbols {
		jobs <- i
	}
	close(jobs)

	workers := p.coinGlassWorkers(len(symbols))
	symTimeout := p.coinGlassSymbolTimeout()

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				if sweepCtx.Err() != nil {
					return
				}
				rawSym := symbols[idx]
				base, err := data.NormalizeCoinSymbol(rawSym)
				if err != nil || base == "" {
					continue
				}

				payload, err := data.FetchCoinGlassEndpoint(sweepCtx,
					"/api/futures/longShortRate",
					map[string]string{"symbol": base, "timeType": "2"},
					symTimeout,
				)
				if err != nil {
					p.log.Debug("L/S poll failed", "symbol", rawSym, "error", err)
					continue
				}

				if longRate := extractAvgLongRate(payload); longRate != nil {
					results[idx] = lsResult{rawSym: rawSym, longRate: *longRate, ok: true}
				}
			}
		}()
	}
	wg.Wait()

	if ctx.Err() != nil {
		return
	}
	for _, res := range results {
		if !res.ok {
			continue
		}
		shortRate := 100.0 - res.longRate
		p.longShortDet.OnLSSnapshot(res.rawSym, res.longRate, shortRate)
	}
}

// extractAvgLongRate extracts the volume-weighted average long rate from
// a CoinGlass longShortRate response (a list of exchange-level entries).
func extractAvgLongRate(payload any) *float64 {
	list, ok := payload.([]any)
	if !ok {
		return nil
	}

	var totalLongVol, totalShortVol float64
	for _, item := range list {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		exchanges, _ := m["list"].([]any)
		if len(exchanges) == 0 {
			exchanges = []any{m}
		}
		for _, ex := range exchanges {
			exM, ok := ex.(map[string]any)
			if !ok {
				continue
			}
			longVol, _ := floatFromMap(exM, "longVolUsd")
			shortVol, _ := floatFromMap(exM, "shortVolUsd")
			totalLongVol += longVol
			totalShortVol += shortVol
		}
	}

	totalVol := totalLongVol + totalShortVol
	if totalVol <= 0 {
		return nil
	}
	rate := math.Round(totalLongVol/totalVol*10000) / 100
	return &rate
}

// ── CoinGlass Liquidation Polling ──────────────────────────────

func (p *Pipeline) coinglassLiqLoop(ctx context.Context) {
	interval := time.Duration(p.cfg.Liquidation.PollIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = 300 * time.Second
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	p.pollLiquidations(ctx)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.pollLiquidations(ctx)
		}
	}
}

func (p *Pipeline) pollLiquidations(ctx context.Context) {
	if p.liqDet == nil {
		return
	}

	symbols := p.coinglassSymbols()
	if len(symbols) == 0 {
		return
	}

	sweepCtx, cancel := context.WithTimeout(ctx, p.coinGlassSweepBudget(p.cfg.Liquidation.PollIntervalSeconds))
	defer cancel()

	type liqResult struct {
		rawSym   string
		total    float64
		longLiq  float64
		shortLiq float64
		ok       bool
	}
	results := make([]liqResult, len(symbols))
	jobs := make(chan int, len(symbols))
	for i := range symbols {
		jobs <- i
	}
	close(jobs)

	workers := p.coinGlassWorkers(len(symbols))
	symTimeout := p.coinGlassSymbolTimeout()

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				if sweepCtx.Err() != nil {
					return
				}
				rawSym := symbols[idx]
				base, err := data.NormalizeCoinSymbol(rawSym)
				if err != nil || base == "" {
					continue
				}

				payload, err := data.FetchCoinGlassEndpoint(sweepCtx,
					"/api/futures/liquidation/today",
					map[string]string{"symbol": base},
					symTimeout,
				)
				if err != nil {
					p.log.Debug("liquidation poll failed", "symbol", rawSym, "error", err)
					continue
				}

				m, ok := payload.(map[string]any)
				if !ok {
					continue
				}
				total := floatFromMapDefault(m, "liquidationUsd", 0)
				longLiq := floatFromMapDefault(m, "longLiquidationUsd", 0)
				shortLiq := floatFromMapDefault(m, "shortLiquidationUsd", 0)
				if total > 0 {
					results[idx] = liqResult{
						rawSym:   rawSym,
						total:    total,
						longLiq:  longLiq,
						shortLiq: shortLiq,
						ok:       true,
					}
				}
			}
		}()
	}
	wg.Wait()

	if ctx.Err() != nil {
		return
	}
	for _, res := range results {
		if !res.ok {
			continue
		}
		p.liqDet.OnLiquidationSnapshot(res.rawSym, res.total, res.longLiq, res.shortLiq)
	}
}

// ── Event Aggregator ───────────────────────────────────────────

func (p *Pipeline) deliveryWorkerCount() int {
	if p != nil && p.cfg != nil && p.cfg.DataManager.DeliveryWorkers > 0 {
		return p.cfg.DataManager.DeliveryWorkers
	}
	return defaultDeliveryWorkers
}

func (p *Pipeline) deliveryQueueSize() int {
	if p != nil && p.cfg != nil && p.cfg.DataManager.DeliveryQueueSize > 0 {
		return p.cfg.DataManager.DeliveryQueueSize
	}
	return defaultDeliveryQueueSize
}

func (p *Pipeline) deliveryChannelTimeout() time.Duration {
	if p != nil && p.channelSendTimeout > 0 {
		return p.channelSendTimeout
	}
	if p != nil && p.cfg != nil && p.cfg.DataManager.DeliveryTimeoutSeconds > 0 {
		return time.Duration(p.cfg.DataManager.DeliveryTimeoutSeconds) * time.Second
	}
	return defaultChannelSendTimeout
}

func (p *Pipeline) enqueueDelivery(q *deliveryQueue, evt types.AnomalyEvent) bool {
	if q == nil {
		return false
	}
	if isHighPriorityDeliveryEvent(evt.EventType) {
		select {
		case q.high <- evt:
			return true
		default:
		}
		select {
		case q.normal <- evt:
			p.log.Warn("high-priority delivery queue full, fell back to normal queue",
				"event", evt.EventType, "symbol", evt.Symbol)
			return true
		default:
		}
		// Evict one normal-priority item so operational/stress alerts are protected.
		select {
		case evicted := <-q.normal:
			q.dropped.Add(1)
			p.log.Warn("delivery queue full, evicted low-priority event for high-priority alert",
				"evicted_event", evicted.EventType, "evicted_symbol", evicted.Symbol,
				"priority_event", evt.EventType, "priority_symbol", evt.Symbol)
		default:
		}
		select {
		case q.high <- evt:
			return true
		case q.normal <- evt:
			return true
		default:
			q.dropped.Add(1)
			p.log.Warn("delivery queues saturated, dropping high-priority alert",
				"event", evt.EventType, "symbol", evt.Symbol)
			return false
		}
	}
	select {
	case q.normal <- evt:
		return true
	default:
		q.dropped.Add(1)
		p.log.Warn("delivery queue full, dropping event",
			"event", evt.EventType, "symbol", evt.Symbol, "dropped_total", q.dropped.Load())
		return false
	}
}

// eventAggregator merges all detector event channels, feeds the resonance
// scorer, and non-blockingly sends alertable events to deliveryCh.
func (p *Pipeline) eventAggregator(
	ctx context.Context,
	eventChs []eventSource,
	deliveryCh chan<- types.AnomalyEvent,
) {
	p.eventAggregatorWithEnqueue(ctx, eventChs, func(evt types.AnomalyEvent) {
		select {
		case deliveryCh <- evt:
		default:
			p.log.Warn("delivery channel full, dropping event",
				"event", evt.EventType, "symbol", evt.Symbol)
		}
	})
}

func (p *Pipeline) eventAggregatorQueue(
	ctx context.Context,
	eventChs []eventSource,
	q *deliveryQueue,
) {
	p.eventAggregatorWithEnqueue(ctx, eventChs, func(evt types.AnomalyEvent) {
		p.enqueueDelivery(q, evt)
	})
}

func (p *Pipeline) eventAggregatorWithEnqueue(
	ctx context.Context,
	eventChs []eventSource,
	enqueue func(types.AnomalyEvent),
) {
	// Merge all event channels using goroutines.
	merged := p.mergeChannels(ctx, eventChs)
	if merged == nil {
		return
	}

	for {
		select {
		case <-ctx.Done():
			return
		case evt, ok := <-merged:
			if !ok {
				return
			}

			// Feed resonance scorer with single-symbol anomaly dimensions
			// only: MARKET-level events and calibration outcomes are not
			// resonance inputs.
			if p.resonanceScorer != nil && isResonanceInput(evt.EventType) {
				// Non-blocking send to avoid back-pressure.
				p.resonanceScorer.OnEvent(evt)
			}

			// Persist market events / outcomes even in shadow mode (for calibration).
			if (isMarketPulseEvent(evt.EventType) || evt.EventType == "market_outcome") && p.mpStore != nil {
				var err error
				if evt.EventType == "market_outcome" {
					err = p.mpStore.RecordOutcome(evt)
				} else {
					err = p.mpStore.Record(evt)
				}
				if err != nil {
					p.log.Warn("market pulse store failed", "error", err, "event", evt.EventType)
				}
			}

			// One OpportunitySession per pulse event; async OHLCV enrichment may attach tickets.
			// HandlePulseEvent returns (nil, nil) for duplicate events — only enrich
			// when a session was actually created, or the same session would get a
			// second watch goroutine.
			if isMarketPulseEvent(evt.EventType) && p.opportunity != nil {
				sess, err := p.opportunity.HandlePulseEvent(evt)
				if err != nil {
					p.log.Warn("opportunity session failed", "error", err, "event", evt.EventType)
				} else if sess != nil {
					enrichPulse(p, evt)
				}
			}

			// Outcomes are calibration-only — never Telegram.
			if evt.EventType == "market_outcome" {
				continue
			}

			if isMarketPulseEvent(evt.EventType) {
				p.emitDesktopPulse()
			}

			// Non-blocking enqueue to delivery pool (dedup + policy applied downstream).
			enqueue(evt)
		}
	}
}

// eventSource pairs a detector event channel with its originating exchange.
type eventSource struct {
	ch     <-chan types.AnomalyEvent
	origin string
}

// annotateEvent backfills provenance on an event entering the aggregator:
// originating exchange, a timestamp when the detector left it zero, and a
// deterministic event id for tracing/dedup audit.
func annotateEvent(evt types.AnomalyEvent, origin string) types.AnomalyEvent {
	if evt.Exchange == "" {
		evt.Exchange = origin
	}
	if evt.Timestamp <= 0 {
		evt.Timestamp = float64(time.Now().UnixMilli()) / 1000
	}
	if evt.EventID == "" {
		evt.EventID = deterministicEventID(evt)
	}
	return evt
}

// deterministicEventID derives a stable id from exchange, symbol, type,
// timestamp and payload (json.Marshal sorts map keys).
func deterministicEventID(evt types.AnomalyEvent) string {
	payload, _ := json.Marshal(evt.Data)
	sum := sha256.Sum256(fmt.Appendf(nil, "%s|%s|%s|%.3f|%s",
		evt.Exchange, evt.Symbol, evt.EventType, evt.Timestamp, payload))
	return hex.EncodeToString(sum[:8])
}

// isResonanceInput reports whether an event type is a valid resonance
// dimension (single-symbol anomalies only).
func isResonanceInput(eventType string) bool {
	if eventType == "resonance" || eventType == "market_outcome" {
		return false
	}
	if isOperationalEvent(eventType) || isInPlayEvent(eventType) {
		return false
	}
	return !isMarketPulseEvent(eventType)
}

func isInPlayEvent(eventType string) bool {
	return eventType == detector.EventTypeInPlayBreakout || eventType == detector.EventTypeInPlayWatch
}

func (p *Pipeline) inPlayLoop(ctx context.Context, deliveryQ *deliveryQueue) {
	if p == nil || p.inPlayScanner == nil {
		return
	}
	// Short initial delay so startup discovery/season feed settle before REST bursts.
	select {
	case <-ctx.Done():
		return
	case <-time.After(10 * time.Second):
	}

	runScan := func() {
		ex := p.PrimaryExchangeClient()
		if ex == nil {
			return
		}
		res, err := p.inPlayScanner.ScanOnce(ctx, ex, time.Now().UTC())
		if err != nil {
			if ctx.Err() == nil {
				p.log.Warn("in_play scan failed", "error", err)
			}
			return
		}
		p.log.Info("in_play scan complete",
			"universe", res.UniverseSize,
			"prefiltered", res.Prefiltered,
			"oi_ready", res.OIReadyCount,
			"tier1_all", res.Tier1All,
			"tier2_all", res.Tier2All,
			"emitted", len(res.Emitted),
		)
		for _, evt := range res.Emitted {
			if p.blacklist != nil && p.blacklist.IsBlocked(evt.Symbol) {
				continue
			}
			evt = annotateEvent(evt, ex.Name())
			p.enqueueDelivery(deliveryQ, evt)
		}
	}

	runScan()

	interval := p.inPlayScanner.Interval()
	if interval <= 0 {
		interval = 5 * time.Minute
	}
	intervalSec := int64(interval / time.Second)
	for {
		now := time.Now().UTC()
		nextUnix := ((now.Unix() / intervalSec) + 1) * intervalSec
		// Wait 4s past bar close so exchange REST candles are finalized.
		wait := time.Until(time.Unix(nextUnix, 0).Add(4 * time.Second))
		if wait < time.Second {
			wait = interval
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			runScan()
		}
	}
}

// mergeChannels merges multiple tagged AnomalyEvent channels into one,
// annotating provenance as events enter the aggregator.
// Returns nil if no source channels are provided.
func (p *Pipeline) mergeChannels(ctx context.Context, chs []eventSource) <-chan types.AnomalyEvent {
	if len(chs) == 0 {
		return nil
	}
	out := make(chan types.AnomalyEvent, 256)
	var wg sync.WaitGroup
	for _, src := range chs {
		wg.Add(1)
		src := src
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case evt, ok := <-src.ch:
					if !ok {
						return
					}
					select {
					case out <- annotateEvent(evt, src.origin):
					case <-ctx.Done():
						return
					}
				}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(out)
	}()
	return out
}

// ── Resonance Deliverer ────────────────────────────────────────

// resonanceDeliverer reads ResonanceEvents from the scorer and sends
// formatted alerts to Telegram with cooldown-based dedup.
func (p *Pipeline) resonanceDeliverer(ctx context.Context) {
	rs := p.resonanceScorer
	if rs == nil {
		return
	}

	// We can't range over rs.Events() directly with select, so use a goroutine.
	// Actually we can — the channel is never closed by the scorer. Use select.
	for {
		select {
		case <-ctx.Done():
			return
		case re, ok := <-rs.Events():
			if !ok {
				return
			}
			p.sendResonanceAlert(ctx, re)
		}
	}
}

// SetDingTalk attaches an optional DingTalk Delivery Channel (mirror fan-out).
func (p *Pipeline) SetDingTalk(d *notify.DingTalkClient) {
	if d != nil {
		p.dingTalk = d
	} else {
		p.dingTalk = nil
	}
}

func (p *Pipeline) hasDeliveryChannel() bool {
	return (p.tg != nil && p.tg.IsConfigured()) || (p.dingTalk != nil && p.dingTalk.IsConfigured())
}

// sendToChannels fans out one AlertEvent concurrently to every configured channel
// with bounded per-channel timeouts. Failures are independent; returns true if
// any channel succeeded.
func (p *Pipeline) sendToChannels(ctx context.Context, alert types.AlertEvent) bool {
	var (
		wg      sync.WaitGroup
		anyOK   atomic.Bool
		timeout = p.deliveryChannelTimeout()
	)
	if p.tg != nil && p.tg.IsConfigured() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			chCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if err := p.tg.SendEvent(chCtx, alert); err != nil {
				p.log.Warn("telegram send failed", "symbol", alert.Symbol, "event", alert.Event, "error", err)
			} else {
				anyOK.Store(true)
				p.log.Info("telegram sent", "symbol", alert.Symbol, "event", alert.Event,
					"severity", alert.Severity, "change_pct", alert.ChangePct)
			}
		}()
	}
	if p.dingTalk != nil && p.dingTalk.IsConfigured() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			chCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if err := p.dingTalk.SendEvent(chCtx, alert); err != nil {
				p.log.Warn("dingtalk send failed", "symbol", alert.Symbol, "event", alert.Event, "error", err)
			} else {
				anyOK.Store(true)
				p.log.Info("dingtalk sent", "symbol", alert.Symbol, "event", alert.Event,
					"severity", alert.Severity)
			}
		}()
	}
	wg.Wait()
	return anyOK.Load()
}

// sendResonanceAlert converts a ResonanceEvent into a normal AnomalyEvent and
// routes it through deliverEvent, so resonance obeys the same alert policy,
// dedup/cooldown and delivery bookkeeping as every other event type.
func (p *Pipeline) sendResonanceAlert(ctx context.Context, re detector.ResonanceEvent) {
	if !p.hasDeliveryChannel() && p.notice == nil {
		return
	}

	weight := p.liquidityWeight(re.Symbol)
	requiredScore := float64(p.cfg.ResonanceScorer.MinScore)
	if requiredScore <= 0 {
		requiredScore = 55
	}
	requiredScore = requiredScore / weight
	if re.SignalScore < requiredScore {
		p.log.Debug("resonance liquidity drop",
			"symbol", re.Symbol, "score", re.SignalScore, "required", requiredScore, "weight", weight)
		return
	}

	dimKeys := make([]string, 0, len(re.Dimensions))
	for k := range re.Dimensions {
		dimKeys = append(dimKeys, k)
	}
	sort.Strings(dimKeys)
	data := map[string]any{
		"signal_score":     re.SignalScore,
		"dimension_count":  re.DimensionCount,
		"dimensions":       dimKeys,
		"liquidity_weight": math.Round(weight*1000) / 1000,
	}
	for dim, ev := range re.Dimensions {
		data[dim+"_data"] = ev.Data
	}

	evt := annotateEvent(types.AnomalyEvent{
		Symbol:    re.Symbol,
		EventType: "resonance",
		Severity:  types.SeverityHigh,
		Data:      data,
	}, p.primaryExchange())

	p.deliverEvent(ctx, evt)
}

// ── Alert Deliverer ────────────────────────────────────────────

// runDeliveryPool starts a bounded pool of workers draining deliveryQ with
// priority given to operational and market_stress alerts.
func (p *Pipeline) runDeliveryPool(ctx context.Context, q *deliveryQueue) {
	if q == nil {
		return
	}
	workers := p.deliveryWorkerCount()
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			p.deliveryWorker(ctx, q)
		}()
	}
	wg.Wait()
}

func (p *Pipeline) deliveryWorker(ctx context.Context, q *deliveryQueue) {
	for {
		select {
		case evt, ok := <-q.high:
			if !ok {
				return
			}
			p.deliverEvent(ctx, evt)
			continue
		default:
		}

		select {
		case <-ctx.Done():
			return
		case evt, ok := <-q.high:
			if !ok {
				return
			}
			p.deliverEvent(ctx, evt)
		case evt, ok := <-q.normal:
			if !ok {
				return
			}
			p.deliverEvent(ctx, evt)
		}
	}
}

// telegramDeliverer reads from the delivery channel using a bounded worker pool,
// applies dedup + alert policy, and fans out qualifying events to Delivery Channels.
func (p *Pipeline) telegramDeliverer(ctx context.Context, deliveryCh <-chan types.AnomalyEvent) {
	workers := p.deliveryWorkerCount()
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case evt, ok := <-deliveryCh:
					if !ok {
						return
					}
					p.deliverEvent(ctx, evt)
				}
			}
		}()
	}
	wg.Wait()
}

func (p *Pipeline) deliverEvent(ctx context.Context, evt types.AnomalyEvent) {
	if isInPlayEvent(evt.EventType) {
		// Scheme B in_play signals are strictly desktop-only (never Telegram/DingTalk).
		p.maybeRecordDesktopAnomaly(evt)
		if evt.EventType == detector.EventTypeInPlayBreakout && p.notice != nil && p.shouldDeliverNotice(evt) {
			p.deliverNotice(ctx, evt)
		}
		return
	}
	p.maybeRecordDesktopAnomaly(evt)
	if p.notice != nil && p.shouldDeliverNotice(evt) {
		p.deliverNotice(ctx, evt)
	}
	if !p.hasDeliveryChannel() {
		return
	}

	// Calibration outcomes never notify.
	if evt.EventType == "market_outcome" {
		return
	}

	// Detector-health alerts report on the pipeline itself, not the market, and
	// take a dedicated path that no market-signal gate can silence.
	if isOperationalEvent(evt.EventType) {
		p.deliverOperationalEvent(ctx, evt)
		return
	}

	// Shadow: market events are computed/logged only.
	if det := p.marketPulseDetector(); isMarketPulseEvent(evt.EventType) && det != nil && det.ShadowMode() {
		p.log.Info("alert gated", "reason", "market_pulse_shadow", "event", evt.EventType)
		return
	}

	// Blacklist check.
	if p.blacklist.IsBlocked(evt.Symbol) {
		p.log.Debug("blacklist drop", "symbol", evt.Symbol)
		return
	}

	// Quiet-market gate for ordinary single-symbol velocity (Phase 3).
	if evt.EventType == "price_velocity" && p.shouldGateIndividualAlert(evt) {
		p.log.Info("alert gated", "reason", "market_quiet", "symbol", evt.Symbol, "event", evt.EventType)
		return
	}

	// Alert policy.
	if !p.passesAlertPolicy(evt) {
		return
	}

	// Delivery gating. Dedup is attempt-level per event key and commits
	// immediately (rate-limits retries against a failing channel). The long
	// symbol cooldown commits only after a successful send, so a transient
	// notifier outage does not suppress the next attempt for 45 minutes.
	// Market-level events skip the symbol cooldown entirely: MarketPulse has
	// its own direction/state-aware cooldowns, and an up-impulse must not
	// silence a legitimate down-impulse minutes later.
	// In-flight reservations prevent concurrent workers from overshooting
	// per-symbol cooldown or the market attention budget during network I/O.
	market := isMarketPulseEvent(evt.EventType)
	dedupKey := fmt.Sprintf("%s__%s", evt.Symbol, evt.EventType)
	if market {
		if dir, ok := evt.Data["direction"].(string); ok && dir != "" {
			dedupKey += "__" + dir
		}
	}
	now := float64(time.Now().Unix())
	quota := p.cfg.MarketPulse.MaxAlertsPerDay
	trackMarketBudget := market && quota > 0 && evt.EventType != "market_stress"

	var reservedMarket, reservedSymbol bool
	p.dedupMu.Lock()
	if trackMarketBudget && !p.marketBudgetAllowsLocked(now, quota) {
		p.dedupMu.Unlock()
		p.log.Info("alert gated", "reason", "attention_budget",
			"event", evt.EventType, "quota", quota)
		return
	}
	if now-p.dedupLast[dedupKey] < p.dedupWindowSeconds {
		p.dedupMu.Unlock()
		p.log.Info("alert gated", "reason", "dedup", "symbol", evt.Symbol, "event", evt.EventType)
		return
	}
	if !market && (p.symbolInFlight[evt.Symbol] || now-p.cooldownLast[evt.Symbol] < p.symbolCooldownSeconds) {
		p.dedupMu.Unlock()
		p.log.Info("alert gated", "reason", "cooldown", "symbol", evt.Symbol, "event", evt.EventType)
		return
	}
	p.dedupLast[dedupKey] = now
	if trackMarketBudget {
		p.marketInFlight++
		reservedMarket = true
	} else if !market {
		if p.symbolInFlight == nil {
			p.symbolInFlight = make(map[string]bool)
		}
		p.symbolInFlight[evt.Symbol] = true
		reservedSymbol = true
	}
	p.dedupMu.Unlock()

	alert := p.buildAlert(evt)

	sent := false
	select {
	case <-ctx.Done():
	default:
		sent = p.sendToChannels(ctx, alert)
	}

	p.dedupMu.Lock()
	if sent {
		if market {
			p.marketAlertTimes = append(p.marketAlertTimes, now)
		} else {
			p.cooldownLast[evt.Symbol] = now
		}
	}
	if reservedMarket {
		p.marketInFlight--
	}
	if reservedSymbol {
		delete(p.symbolInFlight, evt.Symbol)
	}
	p.dedupMu.Unlock()
}

func isMarketPulseEvent(eventType string) bool {
	switch eventType {
	case "market_impulse", "market_trend", "market_stress", "market_decay":
		return true
	default:
		return false
	}
}

// isOperationalEvent reports whether an event describes the health of the
// detector itself rather than the market.
func isOperationalEvent(eventType string) bool {
	switch eventType {
	case "market_data_stale", "market_data_recovered":
		return true
	default:
		return false
	}
}

// deliverOperationalEvent sends a detector-health alert. These deliberately
// bypass the event-type allow-list and the symbol cooldown: an operator who
// forgot to allow-list them would be left with exactly the silent blindness the
// alert exists to reveal. The detector emits at most one stale and one
// recovered alert per outage, so no extra dedup is needed here.
func (p *Pipeline) deliverOperationalEvent(ctx context.Context, evt types.AnomalyEvent) {
	alert := p.buildAlert(evt)
	if p.sendToChannels(ctx, alert) {
		return
	}
	p.log.Warn("operational alert delivery failed", "event", evt.EventType)
}

// marketBudgetAllows enforces the attention budget for market-wide alerts.
// Beyond the daily quota only market_stress — the extreme tail — gets through,
// so routine impulse/trend chatter cannot crowd out the alert that matters.
func (p *Pipeline) marketBudgetAllows(evt types.AnomalyEvent, now float64) bool {
	quota := p.cfg.MarketPulse.MaxAlertsPerDay
	if quota <= 0 {
		return true
	}
	if evt.EventType == "market_stress" {
		return true
	}
	p.dedupMu.Lock()
	defer p.dedupMu.Unlock()
	return p.marketBudgetAllowsLocked(now, quota)
}

func (p *Pipeline) marketBudgetAllowsLocked(now float64, quota int) bool {
	cutoff := now - 86400
	kept := p.marketAlertTimes[:0]
	for _, t := range p.marketAlertTimes {
		if t >= cutoff {
			kept = append(kept, t)
		}
	}
	p.marketAlertTimes = kept
	return len(kept)+p.marketInFlight < quota
}

// passesMarketEventPolicy applies severity allow-list only — no liquidity weight.
func (p *Pipeline) passesMarketEventPolicy(evt types.AnomalyEvent) bool {
	if severityRank(string(evt.Severity)) < p.minSeverityRank {
		p.log.Info("alert gated", "reason", "severity", "symbol", evt.Symbol, "event", evt.EventType,
			"severity", evt.Severity)
		return false
	}
	return true
}

// ── Alert Policy ───────────────────────────────────────────────

func (p *Pipeline) passesAlertPolicy(evt types.AnomalyEvent) bool {
	if !p.cfg.AlertPolicy.Enabled {
		return true
	}

	eventType := evt.EventType
	if p.allowedEventTypes != nil && !p.allowedEventTypes[eventType] {
		p.log.Info("alert gated", "reason", "event_type", "symbol", evt.Symbol, "event", eventType)
		return false
	}

	// Market-level events: no per-symbol liquidity weight (Phase 2 path).
	if isMarketPulseEvent(eventType) {
		return p.passesMarketEventPolicy(evt)
	}

	weight := p.liquidityWeight(evt.Symbol)
	adjRank := severityRank(string(evt.Severity)) - liquiditySeverityPenalty(weight)
	if adjRank < p.minSeverityRank {
		p.log.Info("alert gated", "reason", "severity", "symbol", evt.Symbol, "event", eventType,
			"severity", evt.Severity, "weight", weight)
		return false
	}

	strict := liquidityStrictness(weight)
	data := evt.Data
	switch eventType {
	case "price_velocity":
		changePct := math.Abs(floatFromMapDefault(data, "change_pct", 0.0))
		need := p.minPriceChangePct * strict
		if changePct < need {
			p.log.Info("alert gated", "reason", "price_change", "symbol", evt.Symbol, "event", eventType,
				"change_pct", changePct, "need", need, "weight", weight)
			return false
		}
	case "volume_spike":
		ratio := floatFromMapDefault(data, "ratio", 0.0)
		need := p.minVolumeRatio * strict
		if ratio < need {
			p.log.Info("alert gated", "reason", "volume_ratio", "symbol", evt.Symbol, "event", eventType,
				"ratio", ratio, "need", need, "weight", weight)
			return false
		}
	case "open_interest_change":
		changePct := math.Abs(floatFromMapDefault(data, "change_pct", 0.0))
		need := p.minOIChangePct * strict
		if changePct < need {
			p.log.Info("alert gated", "reason", "oi_change", "symbol", evt.Symbol, "event", eventType,
				"change_pct", changePct, "need", need, "weight", weight)
			return false
		}
	case "funding_rate_anomaly":
		fundingRate := math.Abs(floatFromMapDefault(data, "funding_rate", 0.0))
		changeAbs := math.Abs(floatFromMapDefault(data, "change_abs", 0.0))
		if fundingRate < p.minFundingRateAbs*strict && changeAbs < p.minFundingRateChange*strict {
			p.log.Info("alert gated", "reason", "funding", "symbol", evt.Symbol, "event", eventType,
				"funding_rate", fundingRate, "change_abs", changeAbs, "weight", weight)
			return false
		}
	case "liquidation":
		totalUSD := floatFromMapDefault(data, "total_liquidation_usd", 0.0)
		need := p.cfg.Liquidation.AbsThresholdUsd * strict
		if totalUSD > 0 && totalUSD < need {
			p.log.Info("alert gated", "reason", "liquidation_usd", "symbol", evt.Symbol, "event", eventType,
				"total_usd", totalUSD, "need", need, "weight", weight)
			return false
		}
	}
	return true
}

// ── Alert Building ─────────────────────────────────────────────

func (p *Pipeline) buildAlert(evt types.AnomalyEvent) types.AlertEvent {
	data := evt.Data
	price := 0.0

	// Extract best price from data.
	for _, key := range []string{"price_to", "price", "last_price"} {
		if v, ok := floatFromMap(data, key); ok && v > 0 {
			price = v
			break
		}
	}

	ts := ""
	if evt.Timestamp > 0 {
		sec := int64(evt.Timestamp)
		nsec := int64((evt.Timestamp - float64(sec)) * 1e9)
		ts = time.Unix(sec, nsec).UTC().Format(time.RFC3339)
	}

	return types.AlertEvent{
		Event:     evt.EventType,
		Symbol:    evt.Symbol,
		Price:     price,
		Condition: buildCondition(evt),
		EventID:   evt.EventID,
		Timestamp: ts,
		Exchange:  evt.Exchange,
		ChangePct: floatFromMapDefault(data, "change_pct", 0),
		Severity:  evt.Severity,
		Data:      data,
	}
}

func (p *Pipeline) marketPulseDetector() *detector.MarketPulseDetector {
	p.detMu.RLock()
	defer p.detMu.RUnlock()
	return p.marketPulseDet
}

func (p *Pipeline) isMarketPulseActive() bool {
	det := p.marketPulseDetector()
	if det == nil || !det.LastSnapshot().DataOK {
		return false
	}
	switch det.State() {
	case types.MarketStateImpulseUp, types.MarketStateImpulseDown,
		types.MarketStateTrendingUp, types.MarketStateTrendingDown,
		types.MarketStateStressUp, types.MarketStateStressDown:
		return true
	default:
		return false
	}
}

func (p *Pipeline) shouldDeliverNotice(evt types.AnomalyEvent) bool {
	if p == nil || p.notice == nil {
		return false
	}
	if evt.EventType == detector.EventTypeInPlayWatch {
		return false
	}
	if evt.EventType == detector.EventTypeInPlayBreakout {
		return p.blacklist == nil || !p.blacklist.IsBlocked(evt.Symbol)
	}
	if !notice.IsSupportedTriggerEvent(evt.EventType) {
		return false
	}
	if p.blacklist != nil && p.blacklist.IsBlocked(evt.Symbol) {
		return false
	}
	if !p.IsVettedSymbol(evt.Symbol) {
		return false
	}
	p.cfgMu.RLock()
	gateQuiet := p.cfg != nil && p.cfg.MarketPulse.GateIndividualAlertsWhenQuiet && !p.cfg.MarketPulse.ShadowMode
	p.cfgMu.RUnlock()
	if gateQuiet {
		if p.shouldGateIndividualAlert(evt) || !p.passesAlertPolicy(evt) {
			return false
		}
		// Respect shouldGateIndividualAlert's !DataOK fail-open instead of canceling it.
		det := p.marketPulseDetector()
		snapOK := det != nil && det.LastSnapshot().DataOK
		if snapOK && !p.isMarketPulseActive() && !p.isTop20ExtremeBreakout(evt) {
			return false
		}
	}
	return true
}

func (p *Pipeline) maybeRecordDesktopAnomaly(evt types.AnomalyEvent) {
	if p == nil || p.cfg == nil {
		return
	}
	if evt.EventType == "market_outcome" || isOperationalEvent(evt.EventType) {
		return
	}
	if p.blacklist != nil && p.blacklist.IsBlocked(evt.Symbol) {
		return
	}

	now := float64(time.Now().Unix())
	if isInPlayEvent(evt.EventType) {
		dedupKey := evt.Symbol + "__" + evt.EventType
		if !p.desktopDedupAllow(dedupKey, now, p.dedupWindowSeconds) {
			return
		}
		p.recordAndEmitAnomaly(evt)
		return
	}
	if isMarketPulseEvent(evt.EventType) {
		if det := p.marketPulseDetector(); det != nil && det.ShadowMode() {
			return
		}
		if !p.passesAlertPolicy(evt) {
			return
		}
		if !p.marketBudgetAllows(evt, now) {
			return
		}
		dedupKey := evt.Symbol + "__" + evt.EventType
		if dir, ok := evt.Data["direction"].(string); ok && dir != "" {
			dedupKey += "__" + dir
		}
		if !p.desktopDedupAllow(dedupKey, now, p.dedupWindowSeconds) {
			return
		}
		p.recordAndEmitAnomaly(evt)
		return
	}

	if !p.IsVettedSymbol(evt.Symbol) {
		return
	}
	if p.shouldGateIndividualAlert(evt) {
		return
	}
	if !p.passesAlertPolicy(evt) {
		return
	}
	p.cfgMu.RLock()
	gateQuiet := p.cfg.MarketPulse.GateIndividualAlertsWhenQuiet && !p.cfg.MarketPulse.ShadowMode
	p.cfgMu.RUnlock()
	if gateQuiet && !p.isMarketPulseActive() && !p.isTop20ExtremeBreakout(evt) {
		return
	}
	dedupKey := evt.Symbol + "__" + evt.EventType
	if !p.desktopDedupAllow(dedupKey, now, p.dedupWindowSeconds) {
		return
	}
	p.recordAndEmitAnomaly(evt)
}

func (p *Pipeline) desktopDedupAllow(key string, now, window float64) bool {
	if window <= 0 {
		return true
	}
	p.anomMu.Lock()
	defer p.anomMu.Unlock()
	if p.desktopAnomDedup == nil {
		p.desktopAnomDedup = make(map[string]float64)
	}
	if last, ok := p.desktopAnomDedup[key]; ok && now-last < window {
		return false
	}
	p.desktopAnomDedup[key] = now
	return true
}

// shouldGateIndividualAlert reports whether a single-symbol alert should be
// suppressed because the market is QUIET (Phase 3). Shadow mode never gates:
// it must not change single-symbol delivery behaviour.
func (p *Pipeline) shouldGateIndividualAlert(evt types.AnomalyEvent) bool {
	det := p.marketPulseDetector()
	if det == nil || !p.cfg.MarketPulse.GateIndividualAlertsWhenQuiet {
		return false
	}
	if p.cfg.MarketPulse.ShadowMode {
		return false
	}
	if p.isTop20ExtremeBreakout(evt) {
		return false
	}
	// A detector that cannot see the market has no opinion to enforce. Without
	// this check a MarketPulse data outage silently suppresses the
	// single-symbol channel too, turning one failure into two.
	if snap := det.LastSnapshot(); !snap.DataOK {
		return false
	}
	return det.State() == types.MarketStateQuiet
}

// marketPulseSnapshotLoop persists a lightweight cross-sectional sample about
// once per minute for attention-lift baselines. The store throttles to 60s.
func (p *Pipeline) marketPulseSnapshotLoop(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.recordMarketPulseSnapshot()
		}
	}
}

// recordMarketPulseSnapshot writes one LastSnapshot row when detector+store exist.
func (p *Pipeline) recordMarketPulseSnapshot() {
	if p.marketPulseDet == nil || p.mpStore == nil {
		return
	}
	snap := p.marketPulseDet.LastSnapshot()
	if err := p.mpStore.RecordSnapshot(snap, string(p.marketPulseDet.State())); err != nil {
		p.log.Warn("market pulse snapshot store failed", "error", err)
	}
}

func buildCondition(evt types.AnomalyEvent) string {
	data := evt.Data
	switch evt.EventType {
	case "resonance":
		return fmt.Sprintf("信号质量=%.0f", floatFromMapDefault(data, "signal_score", 0))
	case "market_impulse", "market_trend", "market_stress", "market_decay":
		dir := fmt.Sprintf("%v", data["direction"])
		from := fmt.Sprintf("%v", data["state_from"])
		to := fmt.Sprintf("%v", data["state_to"])
		return dir + "_" + from + "_" + to
	case "price_velocity":
		ws := fmt.Sprintf("%v", data["window_seconds"])
		th := fmt.Sprintf("%v", data["threshold"])
		return ws + "s_" + th + "pct"
	case "volume_spike":
		ratio := fmt.Sprintf("%v", data["ratio"])
		wm := fmt.Sprintf("%v", data["window_minutes"])
		return ratio + "x_" + wm + "min"
	case "open_interest_change":
		change := fmt.Sprintf("%v", data["change_pct"])
		current := fmt.Sprintf("%v", data["open_interest"])
		previous := fmt.Sprintf("%v", data["previous_open_interest"])
		return "oi_change=" + change + "% current=" + current + " previous=" + previous
	case "funding_rate_anomaly":
		rate := fmt.Sprintf("%v", data["funding_rate"])
		change := fmt.Sprintf("%v", data["change_abs"])
		reason := fmt.Sprintf("%v", data["reason"])
		return "funding_rate=" + rate + " change_abs=" + change + " reason=" + reason
	}
	return "unknown"
}

// ── Symbol Refresh Loop ────────────────────────────────────────

func (p *Pipeline) refreshLoop(ctx context.Context) {
	interval := p.refreshInterval
	if interval <= 0 {
		interval = time.Duration(p.cfg.DataManager.RefreshIntervalHours) * time.Hour
	}
	if interval <= 0 {
		interval = 4 * time.Hour
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.log.Info("periodic symbol refresh starting")
			p.refreshOnce(ctx)
		}
	}
}

// RefreshUniverse triggers an immediate universe re-discovery and WS resubscription.
func (p *Pipeline) RefreshUniverse(ctx context.Context) {
	if p == nil {
		return
	}
	p.refreshOnce(ctx)
}

// refreshOnce re-discovers the universe on every exchange, publishes the new
// snapshots, updates MarketPulse (primary only), and asks the affected WS
// subscription loops to resubscribe.
func (p *Pipeline) refreshOnce(ctx context.Context) {
	p.loadMarketCapsBounded(ctx)
	primary := p.primaryExchange()
	for name, ex := range p.exchanges {
		newSymbols, err := p.discoverSymbols(ctx, ex, p.cfg.DataManager.TopSymbols)
		if err != nil {
			p.log.Warn("refresh failed", "exchange", name, "error", err)
			continue
		}
		old := p.symbolsSnapshot(name)
		added := diffSymbols(newSymbols, old)
		removed := diffSymbols(old, newSymbols)
		p.setSymbols(name, newSymbols)
		if len(added) == 0 && len(removed) == 0 {
			continue
		}
		p.log.Warn("symbol universe changed",
			"exchange", name,
			"added", len(added),
			"removed", len(removed),
		)
		if p.marketPulseDet != nil && name == primary {
			p.marketPulseDet.UpdateUniverse(newSymbols)
		}
		if p.seasonFeed != nil && name == primary {
			p.seasonFeed.pruneUniverse(buildSeasonUniverse(newSymbols))
		}
		if es := p.exchangeStates[name]; es != nil {
			select {
			case es.resubCh <- struct{}{}:
			default: // a resubscribe is already pending
			}
		}
	}
}

func diffSymbols(a, b []string) []string {
	set := make(map[string]struct{}, len(b))
	for _, s := range b {
		set[s] = struct{}{}
	}
	var diff []string
	for _, s := range a {
		if _, ok := set[s]; !ok {
			diff = append(diff, s)
		}
	}
	return diff
}

// ── Helpers ────────────────────────────────────────────────────

func (p *Pipeline) totalSymbols() int {
	p.symMu.RLock()
	defer p.symMu.RUnlock()
	n := 0
	for _, symbols := range p.symbolsByExchange {
		n += len(symbols)
	}
	return n
}

// floatFromMap extracts a float64 value from a map.
func floatFromMap(m map[string]any, key string) (float64, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch n := v.(type) {
	case bool:
		if n {
			return 1, true
		}
		return 0, true
	case string:
		return 0, false
	}
	if f := utils.FirstFloat(m, []string{key}); f != nil {
		return *f, true
	}
	return 0, false
}

// floatFromMapDefault extracts a float64 with a fallback default.
func floatFromMapDefault(m map[string]any, key string, defaultVal float64) float64 {
	v, ok := floatFromMap(m, key)
	if !ok {
		return defaultVal
	}
	return v
}

// severityRank maps a severity string to an integer rank (LOW=1, MEDIUM=2, HIGH=3).
func severityRank(s string) int {
	switch s {
	case "LOW":
		return 1
	case "MEDIUM":
		return 2
	case "HIGH":
		return 3
	default:
		return 1
	}
}

// ── Desktop Observer & Catch-up ────────────────────────────────

// DesktopObserver receives live telemetry from Pipeline without blocking it.
type DesktopObserver struct {
	OnTicker     func(exchangeName string, ticker types.Ticker)
	OnPulse      func(view MarketPulseView)
	OnAnomaly    func(evt types.AnomalyEvent)
	OnNotice     func(notice types.Notice)
	OnKlineBatch func(exchangeName, symbol, tf string, candles []types.Candle)
}

// MarketPulseView is a thread-safe snapshot of MarketPulse and causal SeasonRegime.
type MarketPulseView struct {
	Enabled      bool                 `json:"enabled"`
	ShadowMode   bool                 `json:"shadow_mode"`
	State        types.MarketState    `json:"state"`
	UpdatedAt    int64                `json:"updated_at"`
	Snapshot     types.MarketSnapshot `json:"snapshot"`
	SeasonRegime types.SeasonRegime   `json:"season_regime,omitempty"`
}

func (p *Pipeline) wireSeasonCandleSink() {
	if p == nil || p.seasonFeed == nil {
		return
	}
	p.seasonFeed.setCandleSink(func(ctx context.Context, source, sym string, candles []types.Candle) {
		if source == "" || len(candles) == 0 {
			return
		}
		if p.cacheStore != nil {
			wCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			_ = p.cacheStore.UpsertKlines(wCtx, sym, "5m", source, candles)
			cancel()
		}
		if obs := p.getDesktopObserver(); obs != nil && obs.OnKlineBatch != nil {
			obs.OnKlineBatch(source, sym, "5m", candles)
		}
	})
}

// SetCacheStore attaches the derived SQLite cache store for startup/wake kline backfill.
func (p *Pipeline) SetCacheStore(cs *cache.Store) {
	if p == nil {
		return
	}
	p.cacheStore = cs
	p.wireSeasonCandleSink()
}

// SetDesktopObserver registers live callbacks for the local desktop API.
func (p *Pipeline) SetDesktopObserver(obs DesktopObserver) {
	if p == nil {
		return
	}
	p.obsMu.Lock()
	cp := obs
	p.observer = &cp
	p.obsMu.Unlock()
	p.wireSeasonCandleSink()
}

func (p *Pipeline) getDesktopObserver() *DesktopObserver {
	if p == nil {
		return nil
	}
	p.obsMu.RLock()
	obs := p.observer
	p.obsMu.RUnlock()
	return obs
}

// EnsureDeskStorage initializes trading-journal.jsonl and notice-journal.jsonl
// handles even when opportunity/notice background generation is disabled in config.
func (p *Pipeline) EnsureDeskStorage() error {
	if p == nil || p.cfg == nil {
		return nil
	}
	if p.journal == nil {
		j, err := storage.NewJournal(p.cfg.Storage)
		if err != nil {
			return err
		}
		j.SetMetadata(storage.ResearchMeta{
			GitSHA:          storage.DetectGitSHA(),
			ConfigHash:      storage.ConfigHashOf(p.cfg),
			StrategyVersion: "canonical-freeze-pr1",
			Mode:            "live",
		})
		p.journal = j
		if p.opportunity == nil {
			ocfg := opportunity.ConfigFromTypes(p.cfg.Opportunity)
			p.opportunity = opportunity.NewService(j, ocfg)
		}
	}
	if p.noticeJournal == nil {
		nj, err := storage.NewNoticeJournal(p.cfg.Storage)
		if err != nil {
			return err
		}
		nj.SetMetadata(storage.ResearchMeta{
			GitSHA:          storage.DetectGitSHA(),
			ConfigHash:      storage.ConfigHashOf(p.cfg),
			StrategyVersion: "phase3c-notice-v1",
			Mode:            "live",
		})
		p.noticeJournal = nj
	}
	return nil
}

// PrimaryExchange returns the primary exchange identifier (e.g. "bybit").
func (p *Pipeline) PrimaryExchange() string {
	if p == nil {
		return ""
	}
	return p.primaryExchange()
}

// PrimaryExchangeClient returns the live Exchange adapter for PrimaryExchange.
func (p *Pipeline) PrimaryExchangeClient() exchange.Exchange {
	if p == nil {
		return nil
	}
	primary := p.primaryExchange()
	p.exMu.RLock()
	defer p.exMu.RUnlock()
	if ex := p.exchanges[primary]; ex != nil {
		return ex
	}
	for _, ex := range p.exchanges {
		if ex != nil {
			return ex
		}
	}
	return nil
}

// Exchange returns the primary live Exchange adapter.
func (p *Pipeline) Exchange() exchange.Exchange {
	return p.PrimaryExchangeClient()
}

// SetWatchlistFunc registers a thread-safe watchlist membership callback wired into InPlayScanner.
func (p *Pipeline) SetWatchlistFunc(fn func(symbol string) bool) {
	if p == nil {
		return
	}
	p.watchlistMu.Lock()
	p.watchlistFn = fn
	scanner := p.inPlayScanner
	p.watchlistMu.Unlock()
	if scanner != nil {
		scanner.SetWatchlistFunc(fn)
	}
}

func (p *Pipeline) isWatchlisted(symbol string) bool {
	if p == nil {
		return false
	}
	p.watchlistMu.RLock()
	fn := p.watchlistFn
	p.watchlistMu.RUnlock()
	return fn != nil && fn(symbol)
}

// MarketPulseState returns the current MarketPulse state-machine state.
func (p *Pipeline) MarketPulseState() types.MarketState {
	if p == nil {
		return types.MarketStateQuiet
	}
	det := p.marketPulseDetector()
	if det == nil {
		return types.MarketStateQuiet
	}
	return det.State()
}

// TrackedSymbols returns a snapshot of tracked symbols on the primary exchange.
func (p *Pipeline) TrackedSymbols() []string {
	if p == nil {
		return nil
	}
	if syms := p.symbolsSnapshot(p.primaryExchange()); len(syms) > 0 {
		return syms
	}
	return p.coinglassSymbols()
}

// Journal returns the authoritative trading journal.
func (p *Pipeline) Journal() *storage.Journal {
	if p == nil {
		return nil
	}
	return p.journal
}

// NoticeJournal returns the phase 3c notice journal.
func (p *Pipeline) NoticeJournal() *storage.NoticeJournal {
	if p == nil {
		return nil
	}
	return p.noticeJournal
}

// Config returns a copy of the active configuration.
func (p *Pipeline) Config() types.Config {
	if p == nil {
		return types.Config{}
	}
	p.cfgMu.RLock()
	defer p.cfgMu.RUnlock()
	if p.cfg == nil {
		return types.Config{}
	}
	return *p.cfg
}

// UpdateRiskGateConfig updates runtime bankroll, maxLossUSD, and timezone under lock.
func (p *Pipeline) UpdateRiskGateConfig(bankrollUSD, maxLossUSD *float64, timezone *string) {
	if p == nil {
		return
	}
	p.cfgMu.Lock()
	defer p.cfgMu.Unlock()
	if p.cfg == nil {
		return
	}
	if bankrollUSD != nil && *bankrollUSD > 0 {
		p.cfg.RiskGate.TradingBankrollUSD = *bankrollUSD
	}
	if maxLossUSD != nil && *maxLossUSD > 0 {
		p.cfg.RiskGate.MaxLossUSD = *maxLossUSD
	}
	if timezone != nil && strings.TrimSpace(*timezone) != "" {
		p.cfg.RiskGate.Timezone = strings.TrimSpace(*timezone)
	}
}

// SeasonRegime returns the current causal cross-sectional 4-season market regime (or "").
func (p *Pipeline) SeasonRegime() types.SeasonRegime {
	if p == nil || p.seasonFeed == nil {
		return ""
	}
	bars := p.seasonBarsSnapshot()
	if len(bars) < cycle.DefaultSeasonMinValidSymbols {
		return ""
	}
	tl := cycle.BuildCausalSeasonTimeline(bars, nil)
	if obs, ok := cycle.LatestSeasonObservationAtOrBefore(tl, time.Now().Unix()); ok {
		return types.NormalizeSeasonRegime(obs.SeasonRegime)
	}
	return ""
}

// MarketPulseView returns a thread-safe snapshot of the MarketPulse state machine.
func (p *Pipeline) MarketPulseView() MarketPulseView {
	view := MarketPulseView{
		State:        types.MarketStateQuiet,
		SeasonRegime: p.SeasonRegime(),
	}
	if p == nil {
		return view
	}
	p.cfgMu.RLock()
	if p.cfg != nil {
		view.Enabled = p.cfg.MarketPulse.Enabled
		view.ShadowMode = p.cfg.MarketPulse.ShadowMode
	}
	p.cfgMu.RUnlock()

	p.detMu.RLock()
	det := p.marketPulseDet
	p.detMu.RUnlock()
	if det == nil {
		return view
	}
	snap := det.LastSnapshot()
	view.State = det.State()
	view.Snapshot = snap
	view.ShadowMode = det.ShadowMode()
	if snap.Timestamp > 0 {
		view.UpdatedAt = int64(snap.Timestamp)
	}
	return view
}

// RecentAnomalies returns up to limit recent AnomalyEvents, newest first.
func (p *Pipeline) RecentAnomalies(limit int) []types.AnomalyEvent {
	if p == nil {
		return nil
	}
	p.anomMu.RLock()
	defer p.anomMu.RUnlock()
	n := len(p.recentAnomalies)
	if n == 0 {
		return []types.AnomalyEvent{}
	}
	if limit <= 0 || limit > n {
		limit = n
	}
	out := make([]types.AnomalyEvent, 0, limit)
	for i := n - 1; i >= n-limit; i-- {
		out = append(out, p.recentAnomalies[i])
	}
	return out
}

func (p *Pipeline) emitDesktopTicker(exName string, t types.Ticker) {
	obs := p.getDesktopObserver()
	if obs == nil || obs.OnTicker == nil {
		return
	}
	obs.OnTicker(exName, t)
}

func (p *Pipeline) emitDesktopPulse() {
	obs := p.getDesktopObserver()
	if obs == nil || obs.OnPulse == nil {
		return
	}
	obs.OnPulse(p.MarketPulseView())
}

func (p *Pipeline) recordAndEmitAnomaly(evt types.AnomalyEvent) {
	const maxRecentAnomalies = 200
	p.anomMu.Lock()
	p.recentAnomalies = append(p.recentAnomalies, evt)
	if len(p.recentAnomalies) > maxRecentAnomalies {
		p.recentAnomalies = p.recentAnomalies[len(p.recentAnomalies)-maxRecentAnomalies:]
	}
	p.anomMu.Unlock()

	obs := p.getDesktopObserver()
	if obs != nil && obs.OnAnomaly != nil {
		obs.OnAnomaly(evt)
	}
}

func (p *Pipeline) desktopPulseLoop(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.emitDesktopPulse()
		}
	}
}

func (p *Pipeline) seedSeenNotices() {
	if p == nil || p.noticeJournal == nil {
		return
	}
	var fSize, fMod int64
	if fi, err := os.Stat(p.noticeJournal.Path()); err == nil {
		fSize = fi.Size()
		fMod = fi.ModTime().UnixNano()
	}
	notices, err := p.noticeJournal.ListNotices()
	if err != nil {
		return
	}
	p.seenNoticeMu.Lock()
	if p.seenNoticeIDs == nil {
		p.seenNoticeIDs = make(map[string]struct{}, len(notices))
	}
	for _, n := range notices {
		p.seenNoticeIDs[n.NoticeID] = struct{}{}
	}
	p.lastNoticeFileSize = fSize
	p.lastNoticeModTimeNano = fMod
	p.seenNoticeMu.Unlock()
}

func (p *Pipeline) emitNewNotices() {
	if p == nil || p.noticeJournal == nil {
		return
	}
	obs := p.getDesktopObserver()
	if obs == nil || obs.OnNotice == nil {
		return
	}
	var fSize, fMod int64
	if fi, err := os.Stat(p.noticeJournal.Path()); err == nil {
		fSize = fi.Size()
		fMod = fi.ModTime().UnixNano()
		p.seenNoticeMu.Lock()
		unchanged := fSize == p.lastNoticeFileSize && fMod == p.lastNoticeModTimeNano && p.seenNoticeIDs != nil
		p.seenNoticeMu.Unlock()
		if unchanged {
			return
		}
	}
	notices, err := p.noticeJournal.ListNotices()
	if err != nil {
		return
	}
	var toEmit []types.Notice
	p.seenNoticeMu.Lock()
	if p.seenNoticeIDs == nil {
		p.seenNoticeIDs = make(map[string]struct{}, len(notices))
	}
	for _, n := range notices {
		if _, seen := p.seenNoticeIDs[n.NoticeID]; seen {
			continue
		}
		p.seenNoticeIDs[n.NoticeID] = struct{}{}
		if n.DeliveryStatus == types.NoticeStatusSuppressed {
			continue
		}
		toEmit = append(toEmit, n)
	}
	p.lastNoticeFileSize = fSize
	p.lastNoticeModTimeNano = fMod
	p.seenNoticeMu.Unlock()

	for _, n := range toEmit {
		obs.OnNotice(n)
	}
}

func (p *Pipeline) emitNotice(n types.Notice) {
	if p == nil {
		return
	}
	obs := p.getDesktopObserver()
	if obs == nil || obs.OnNotice == nil {
		return
	}
	p.seenNoticeMu.Lock()
	if p.seenNoticeIDs == nil {
		p.seenNoticeIDs = make(map[string]struct{})
	}
	if _, seen := p.seenNoticeIDs[n.NoticeID]; seen {
		p.seenNoticeMu.Unlock()
		return
	}
	p.seenNoticeIDs[n.NoticeID] = struct{}{}
	p.seenNoticeMu.Unlock()
	if n.DeliveryStatus == types.NoticeStatusSuppressed {
		return
	}
	obs.OnNotice(n)
}

// CatchUpAndBackfill backfills REST kline gaps in desktop-cache.db, refreshes the
// cross-sectional season feed, and runs TrackOutcomes catch-up for unresolved <6h tickets.
// Called on startup and on POST /api/v1/system/wake.
func (p *Pipeline) CatchUpAndBackfill(ctx context.Context) error {
	if p == nil {
		return nil
	}
	ex := p.PrimaryExchangeClient()
	if ex == nil {
		return nil
	}

	if p.seasonFeed != nil {
		p.pollSeasonFeed(ctx)
	}

	if p.opportunity != nil {
		ocfg := opportunity.DefaultOutcomeTrackConfig()
		p.cfgMu.RLock()
		if p.cfg != nil && p.cfg.Opportunity.OutcomeMaxAgeHours > 0 {
			ocfg.MaxAge = time.Duration(p.cfg.Opportunity.OutcomeMaxAgeHours * float64(time.Hour))
		}
		p.cfgMu.RUnlock()
		if n, err := p.opportunity.TrackOutcomes(ctx, ex, ocfg); err != nil {
			p.log.Warn("catchup TrackOutcomes failed", "error", err)
		} else if n > 0 {
			p.log.Info("catchup outcomes updated", "count", n)
		}
	}

	if p.cacheStore == nil {
		return nil
	}

	symSet := map[string]struct{}{"BTC/USDT:USDT": {}}
	if positions, err := p.cacheStore.ListOpenPositions(ctx); err == nil {
		for _, pos := range positions {
			if pos.Symbol != "" {
				symSet[pos.Symbol] = struct{}{}
			}
		}
	}
	if p.journal != nil {
		if tickets, err := p.journal.ListTickets(""); err == nil {
			for _, t := range tickets {
				if t.Symbol != "" && (t.Status == types.TicketStatusOpen || t.Status == types.TicketStatusAccepted || t.Status == types.TicketStatusWaiting) {
					symSet[t.Symbol] = struct{}{}
				}
			}
		}
	}

	syms := make([]string, 0, len(symSet))
	for s := range symSet {
		syms = append(syms, s)
	}
	sort.Strings(syms)
	if len(syms) > 4 {
		syms = syms[:4]
	}

	tfs := []string{"1m", "5m", "15m", "1h", "4h"}
	nowSec := time.Now().Unix()

	type job struct {
		sym string
		tf  string
	}
	jobs := make(chan job, len(syms)*len(tfs))
	for _, s := range syms {
		for _, tf := range tfs {
			jobs <- job{sym: s, tf: tf}
		}
	}
	close(jobs)

	var wg sync.WaitGroup
	workers := 2
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobs {
				if ctx.Err() != nil {
					return
				}
				p.backfillSymbolTF(ctx, ex, j.sym, j.tf, nowSec)
			}
		}()
	}
	wg.Wait()
	return nil
}

func (p *Pipeline) backfillSymbolTF(ctx context.Context, ex exchange.Exchange, sym, tf string, nowSec int64) {
	latestTS, err := p.cacheStore.LatestKlineTimeForSource(ctx, sym, tf, ex.Name())
	if err != nil {
		return
	}
	tfSec := tfDurationSec(tf)
	limit := 300
	if latestTS > 0 {
		gap := int((nowSec-latestTS)/tfSec) + 5
		if gap < 10 {
			gap = 10
		}
		if gap > 1000 {
			gap = 1000
		}
		limit = gap
	} else if tf == "1m" {
		limit = 500
	}

	var beforeMs int64
	for page := 0; page < 1; page++ {
		reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		candles, err := ex.FetchOHLCV(reqCtx, sym, tf, limit, beforeMs)
		cancel()
		if err != nil || len(candles) == 0 {
			return
		}
		if err := p.cacheStore.UpsertKlines(ctx, sym, tf, ex.Name(), candles); err != nil {
			return
		}
		if latestTS == 0 || candles[0].Timestamp <= latestTS || len(candles) < limit {
			return
		}
	}
}

func tfDurationSec(tf string) int64 {
	switch tf {
	case "1m":
		return 60
	case "3m":
		return 180
	case "5m":
		return 300
	case "15m":
		return 900
	case "30m":
		return 1800
	case "1h":
		return 3600
	case "2h":
		return 7200
	case "4h":
		return 14400
	case "1d":
		return 86400
	default:
		return 300
	}
}
