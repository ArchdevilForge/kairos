package engine

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/notice"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
	"golang.org/x/sync/singleflight"
)

const (
	defaultNoticeCandleCacheTTL = 60 * time.Second
	defaultNoticeFetchTimeout   = 4 * time.Second
)

type candleCacheKey struct {
	exchange string
	symbol   string
	tf       string
	limit    int
}

type candleCacheEntry struct {
	candles   []types.Candle
	fetchedAt time.Time
}

// candleCache caches closed OHLCV slices for a short TTL and coalesces
// concurrent cold fetches for the same (exchange, symbol, tf, limit) key.
type candleCache struct {
	mu      sync.RWMutex
	entries map[candleCacheKey]candleCacheEntry
	ttl     time.Duration
	nowFn   func() time.Time
	sf      singleflight.Group
}

func newCandleCache(ttl time.Duration) *candleCache {
	if ttl <= 0 {
		ttl = defaultNoticeCandleCacheTTL
	}
	return &candleCache{
		entries: make(map[candleCacheKey]candleCacheEntry),
		ttl:     ttl,
		nowFn:   time.Now,
	}
}

func (c *candleCache) now() time.Time {
	c.mu.RLock()
	fn := c.nowFn
	c.mu.RUnlock()
	if fn == nil {
		return time.Now()
	}
	return fn()
}

func (c *candleCache) get(key candleCacheKey) ([]types.Candle, bool) {
	if c == nil {
		return nil, false
	}
	now := c.now()
	c.mu.RLock()
	ent, ok := c.entries[key]
	ttl := c.ttl
	c.mu.RUnlock()
	if !ok || now.Sub(ent.fetchedAt) >= ttl {
		return nil, false
	}
	out := make([]types.Candle, len(ent.candles))
	copy(out, ent.candles)
	return out, true
}

func (c *candleCache) set(key candleCacheKey, candles []types.Candle) {
	if c == nil || len(candles) == 0 {
		return
	}
	cp := make([]types.Candle, len(candles))
	copy(cp, candles)
	now := c.now()
	c.mu.Lock()
	c.entries[key] = candleCacheEntry{candles: cp, fetchedAt: now}
	c.mu.Unlock()
}

func (c *candleCache) getOrFetch(ctx context.Context, ex exchange.Exchange, symbol, tf string, limit int) []types.Candle {
	if ex == nil {
		return nil
	}
	if c == nil {
		return fetchClosedCandles(ctx, ex, symbol, tf, limit)
	}
	key := candleCacheKey{
		exchange: ex.Name(),
		symbol:   symbol,
		tf:       tf,
		limit:    limit,
	}
	if cached, ok := c.get(key); ok {
		return cached
	}

	sfKey := fmt.Sprintf("%s|%s|%s|%d", key.exchange, key.symbol, key.tf, key.limit)
	resCh := c.sf.DoChan(sfKey, func() (any, error) {
		if cached, ok := c.get(key); ok {
			return cached, nil
		}
		fetchCtx, cancel := context.WithTimeout(context.Background(), defaultNoticeFetchTimeout)
		defer cancel()
		candles := fetchClosedCandles(fetchCtx, ex, symbol, tf, limit)
		if len(candles) > 0 {
			c.set(key, candles)
		}
		return candles, nil
	})

	select {
	case <-ctx.Done():
		return nil
	case res := <-resCh:
		candles, _ := res.Val.([]types.Candle)
		if len(candles) == 0 {
			return nil
		}
		out := make([]types.Candle, len(candles))
		copy(out, candles)
		return out
	}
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
	p.notice.SetOnNotice(p.emitDesktopNotice)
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
		fetchCtx, cancel := context.WithTimeout(ctx, defaultNoticeFetchTimeout)
		if evt.Symbol == "BTC/USDT:USDT" {
			c4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, evt.Symbol, "4h", 32)
			btc4h = c4h
		} else {
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				c4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, evt.Symbol, "4h", 32)
			}()
			go func() {
				defer wg.Done()
				btc4h = p.noticeCandleCache.getOrFetch(fetchCtx, ex, "BTC/USDT:USDT", "4h", 25)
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
