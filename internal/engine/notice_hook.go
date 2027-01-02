package engine

import (
	"context"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/notice"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	defaultNoticeCandleCacheTTL = 60 * time.Second
	noticeBTCSymbol             = "BTC/USDT:USDT"
	noticeCandleLimit           = 32
)

type candleCacheEntry struct {
	candles   []types.Candle
	fetchedAt time.Time
}

type candleFetchCall struct {
	done    chan struct{}
	candles []types.Candle
}

// candleCache is a short-TTL in-memory cache with in-flight deduplication for
// closed 4h candles used by deliverNotice.
type candleCache struct {
	mu       sync.Mutex
	ttl      time.Duration
	nowFn    func() time.Time
	entries  map[string]candleCacheEntry
	inFlight map[string]*candleFetchCall
}

func newCandleCache(ttl time.Duration) *candleCache {
	if ttl <= 0 {
		ttl = defaultNoticeCandleCacheTTL
	}
	return &candleCache{
		ttl:      ttl,
		nowFn:    time.Now,
		entries:  make(map[string]candleCacheEntry),
		inFlight: make(map[string]*candleFetchCall),
	}
}

func cloneCandles(candles []types.Candle) []types.Candle {
	if len(candles) == 0 {
		return nil
	}
	out := make([]types.Candle, len(candles))
	copy(out, candles)
	return out
}

func (c *candleCache) getOrFetch(ctx context.Context, ex exchange.Exchange, symbol, tf string, limit int) []types.Candle {
	if c == nil {
		return fetchClosedCandles(ctx, ex, symbol, tf, limit)
	}
	key := ex.Name() + "|" + symbol + "|" + tf

	c.mu.Lock()
	now := c.nowFn()
	if entry, ok := c.entries[key]; ok && now.Sub(entry.fetchedAt) < c.ttl {
		res := cloneCandles(entry.candles)
		c.mu.Unlock()
		return res
	}
	if call, ok := c.inFlight[key]; ok {
		c.mu.Unlock()
		select {
		case <-call.done:
			return cloneCandles(call.candles)
		case <-ctx.Done():
			return nil
		}
	}
	call := &candleFetchCall{done: make(chan struct{})}
	c.inFlight[key] = call
	c.mu.Unlock()

	candles := fetchClosedCandles(ctx, ex, symbol, tf, limit)

	c.mu.Lock()
	call.candles = candles
	if len(candles) > 0 {
		c.entries[key] = candleCacheEntry{
			candles:   candles,
			fetchedAt: c.nowFn(),
		}
	}
	delete(c.inFlight, key)
	close(call.done)
	c.mu.Unlock()

	return cloneCandles(candles)
}

func (p *Pipeline) initNoticeService() {
	if p == nil || p.cfg == nil || !p.cfg.Notice.Enabled {
		return
	}
	nj, err := storage.NewNoticeJournal(p.cfg.Storage)
	if err != nil {
		p.log.Warn("notice journal disabled", "error", err)
		return
	}
	nj.SetMetadata(storage.ResearchMeta{
		GitSHA:          storage.DetectGitSHA(),
		ConfigHash:      storage.ConfigHashOf(p.cfg),
		StrategyVersion: "phase3c-notice-v1",
		Mode:            "live",
	})
	p.noticeJournal = nj
	var sender notice.TextSender
	if p.tg != nil && p.tg.IsConfigured() {
		sender = p.tg
	}
	p.notice = notice.NewService(p.cfg.Notice, nj, sender)
	p.notice.SetOnSaved(p.emitNotice)
	p.log.Info("notice layer ready",
		"path", nj.Path(),
		"symbol_cooldown_min", p.cfg.Notice.SymbolCooldownMinutes,
		"max_per_day", p.cfg.Notice.MaxNoticesPerDay,
		"suppress_inside_box", p.cfg.Notice.ShouldSuppressInsideBox(),
	)
}

// deliverNotice feeds qualifying detector anomalies into the independent Phase 3c
// Notice layer without modifying AlertEvent or DecisionTicket behavior.
func (p *Pipeline) deliverNotice(ctx context.Context, evt types.AnomalyEvent) {
	if p == nil || p.notice == nil {
		return
	}
	if !notice.IsSupportedTriggerEvent(evt.EventType) {
		return
	}
	if p.blacklist != nil && p.blacklist.IsBlocked(evt.Symbol) {
		return
	}

	var c4h, btc4h []types.Candle
	if ex := p.resolveNoticeExchange(evt.Exchange); ex != nil {
		fetchCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		if evt.Symbol == noticeBTCSymbol {
			c4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, noticeBTCSymbol, "4h", noticeCandleLimit)
			btc4h = c4h
		} else {
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				c4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, evt.Symbol, "4h", noticeCandleLimit)
			}()
			go func() {
				defer wg.Done()
				btc4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, noticeBTCSymbol, "4h", noticeCandleLimit)
			}()
			wg.Wait()
		}
		cancel()
	}

	_, err := p.notice.ProcessAnomaly(ctx, notice.ProcessRequest{
		Event:          evt,
		Candles4h:      c4h,
		BTCCandles4h:   btc4h,
		UniverseBars5m: p.seasonBarsSnapshot(),
	})
	if err != nil {
		p.log.Warn("notice delivery failed", "symbol", evt.Symbol, "event", evt.EventType, "error", err)
	}
}

func (p *Pipeline) resolveNoticeExchange(origin string) exchange.Exchange {
	p.exMu.RLock()
	defer p.exMu.RUnlock()
	if origin != "" {
		if ex := p.exchanges[origin]; ex != nil {
			return ex
		}
	}
	if primary := p.primaryExchange(); primary != "" {
		if ex := p.exchanges[primary]; ex != nil {
			return ex
		}
	}
	for _, ex := range p.exchanges {
		if ex != nil {
			return ex
		}
	}
	return nil
}

func fetchClosedCandles(ctx context.Context, ex exchange.Exchange, symbol, tf string, limit int) []types.Candle {
	candles, err := ex.FetchOHLCV(ctx, symbol, tf, limit, 0)
	if err != nil || len(candles) <= 1 {
		return nil
	}
	// Drop potentially still-forming last bar (strictly causal, same rule as opportunity/enrich.go).
	return candles[:len(candles)-1]
}
