package deskapi

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func (s *Server) handleMarketBars(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	if sym == "" || sym == "MARKET" {
		sym = "BTC/USDT:USDT"
	}
	tf := normalizeTF(r.URL.Query().Get("tf"))
	limit := parseLimit(r.URL.Query().Get("limit"), 800, 1500)
	beforeTS, _ := strconv.ParseInt(r.URL.Query().Get("before_ts"), 10, 64)
	var cursorTS int64
	if rawCursor := strings.TrimSpace(r.URL.Query().Get("cursor_ts")); rawCursor != "" {
		parsedCursor, parseErr := strconv.ParseInt(rawCursor, 10, 64)
		if parseErr != nil || parsedCursor <= 0 {
			writeError(w, http.StatusBadRequest, "invalid cursor_ts: must be a positive integer", "INVALID_CURSOR_TS")
			return
		}
		cursorTS = parsedCursor
	}

	activeEx := s.activeExchange()
	exName := activeEx
	hasExplicitEx := false
	if norm, ok := normalizeDeskExchange(r.URL.Query().Get("exchange")); ok {
		exName = norm
		hasExplicitEx = true
	}
	origEx := exName

	resolvedSym, ok := s.resolveMarketSymbol(ctx, exName, sym)
	if !ok {
		// Historical pagination (before_ts > 0) may inspect delisted/rebranded contracts (e.g. 2022 FTM/USDT).
		if beforeTS > 0 && strings.Contains(sym, "/") {
			resolvedSym = sym
		} else {
			writeError(w, http.StatusBadRequest, "不支持的永续合约: "+sym, "UNSUPPORTED_SYMBOL")
			return
		}
	}
	sym = resolvedSym

	tfSec := tfDurationSec(tf)
	if cursorTS > 0 && cursorTS < tfSec {
		writeJSON(w, http.StatusOK, MarketBarsResponse{
			Symbol:   sym,
			TF:       tf,
			Exchange: exName,
			Source:   exName,
			Bars:     []Bar{},
			Metrics:  []exchange.MetricsPoint{},
		})
		return
	}

	queryBeforeTS := beforeTS
	if cursorTS > 0 {
		// Strictly closed bars only: open + tfSec <= cursorTS <=> open < cursorTS - tfSec + 1.
		closedCutoff := cursorTS - tfSec + 1
		if queryBeforeTS <= 0 || closedCutoff < queryBeforeTS {
			queryBeforeTS = closedCutoff
		}
	}

	allowCrossExFallback := beforeTS > 0 || hasExplicitEx
	candles, usedSource, stale := s.loadBarsWithFallbackFor(ctx, exName, sym, tf, limit, queryBeforeTS, allowCrossExFallback)
	fallbackFrom := ""
	if usedSource != "" && origEx != "" && usedSource != origEx {
		fallbackFrom = origEx
	}
	if cursorTS > 0 {
		filtered := make([]types.Candle, 0, len(candles))
		for _, c := range candles {
			if c.Timestamp+tfSec <= cursorTS && (beforeTS <= 0 || c.Timestamp < beforeTS) {
				filtered = append(filtered, c)
			}
		}
		candles = filtered
	}
	bars := candlesToBars(candles)

	// Historical pagination scroll-back or replay cursor: return bars quickly without live cycles/metrics.
	if beforeTS > 0 || cursorTS > 0 {
		writeJSON(w, http.StatusOK, MarketBarsResponse{
			Symbol:       sym,
			TF:           tf,
			Exchange:     usedSource,
			Source:       usedSource,
			FallbackFrom: fallbackFrom,
			Bars:         bars,
			Stale:        stale,
			Metrics:      []exchange.MetricsPoint{},
		})
		return
	}

	var mktCycle, symCycle *types.CycleMap
	if r.URL.Query().Get("include_cycle") != "0" {
		nowUnix := time.Now().Unix()
		if cm, ok := s.getNonBlockingCycle(ctx, "BTC/USDT:USDT", nowUnix); ok {
			mktCycle = &cm
		}
		if sym == "BTC/USDT:USDT" && mktCycle != nil {
			cp := *mktCycle
			symCycle = &cp
		} else if cm, ok := s.getNonBlockingCycle(ctx, sym, nowUnix); ok {
			symCycle = &cm
		}
	}

	writeJSON(w, http.StatusOK, MarketBarsResponse{
		Symbol:       sym,
		TF:           tf,
		Exchange:     usedSource,
		Source:       usedSource,
		FallbackFrom: fallbackFrom,
		Bars:         bars,
		Stale:        stale,
		MarketCycle:  mktCycle,
		SymbolCycle:  symCycle,
		Metrics:      []exchange.MetricsPoint{},
	})
}

func (s *Server) resolveMarketSymbol(ctx context.Context, exName, sym string) (string, bool) {
	if resolved, allowKnown, allowed := exchange.ResolveTradableSymbolNonBlocking(exName, sym); allowKnown {
		if allowed {
			return resolved, true
		}
		return sym, s.isAccountSymbol(ctx, s.activeAccountExchange(), sym) || s.isCachedSymbol(ctx, exName, sym)
	}
	if s.isBackgroundLoopsRunning() {
		s.warmCatalogAsync()
		if strings.Contains(sym, "/") {
			return sym, true
		}
	}
	if resolved, allowKnown, allowed := exchange.ResolveTradableSymbolCached(ctx, exName, sym); allowKnown {
		if allowed {
			return resolved, true
		}
		return sym, s.isAccountSymbol(ctx, s.activeAccountExchange(), sym) || s.isCachedSymbol(ctx, exName, sym)
	}
	return sym, true
}

func (s *Server) isCachedSymbol(ctx context.Context, exName, sym string) bool {
	if s.cache == nil || sym == "" {
		return false
	}
	for _, tf := range []string{"1m", "5m", "15m", "1h", "4h", "1d"} {
		if ts, err := s.cache.LatestKlineTimeForSource(ctx, sym, tf, exName); err == nil && ts > 0 {
			return true
		}
	}
	return false
}

// isAccountSymbol reports whether sym exists in the user's synced trade history or
// open positions for exName, ensuring historical/held contracts can always be reviewed.
func (s *Server) isAccountSymbol(ctx context.Context, exName, sym string) bool {
	if s.cache == nil || sym == "" {
		return false
	}
	if trades, err := s.cache.ListSyncedTradesForExchange(ctx, exName, sym, cache.SyncedTradeQuery{Limit: 1}); err == nil && len(trades) > 0 {
		return true
	}
	if positions, err := s.cache.ListOpenPositionsForExchange(ctx, exName); err == nil {
		for _, pos := range positions {
			if pos.Symbol == sym {
				return true
			}
		}
	}
	return false
}

func (s *Server) isKeyFresh(key string, maxAge time.Duration) bool {
	s.barsFetchMu.Lock()
	at, ok := s.barsFetchAt[key]
	s.barsFetchMu.Unlock()
	return ok && time.Since(at) < maxAge
}

func (s *Server) markKeyFetched(key string) {
	s.barsFetchMu.Lock()
	if len(s.barsFetchAt) > 1024 {
		clear(s.barsFetchAt)
	}
	s.barsFetchAt[key] = time.Now()
	s.barsFetchMu.Unlock()
}

func (s *Server) isBarsCacheFresh(source, sym, tf string, maxAge time.Duration) bool {
	return s.isKeyFresh(source+"|"+sym+"|"+tf, maxAge)
}

func (s *Server) markBarsCacheFetched(source, sym, tf string) {
	s.markKeyFetched(source + "|" + sym + "|" + tf)
}

func (s *Server) clearBarsFetchCache() {
	s.barsFetchMu.Lock()
	clear(s.barsFetchAt)
	s.barsFetchMu.Unlock()
	if s.klineMem != nil {
		s.klineMem.clear()
	}
	if s.histMem != nil {
		s.histMem.clear()
	}
}

func (s *Server) fetchOHLCVDedup(
	ctx context.Context,
	ex exchange.Exchange,
	source, sym, tf string,
	fetchLim int,
	beforeMs int64,
	timeout time.Duration,
) ([]types.Candle, error) {
	if ex == nil {
		return nil, nil
	}
	sfKey := fmt.Sprintf("%s|%s|%s|%d|%d", source, sym, tf, fetchLim, beforeMs)
	s.barsFetchMu.Lock()
	if s.barsInFlight == nil {
		s.barsInFlight = make(map[string]*barsFetchCall)
	}
	call := s.barsInFlight[sfKey]
	if call == nil {
		call = &barsFetchCall{done: make(chan struct{})}
		s.barsInFlight[sfKey] = call
		s.bgWG.Add(1)
		go func(c *barsFetchCall) {
			defer s.bgWG.Done()
			reqCtx, cancel := context.WithTimeout(s.bgCtx, timeout)
			candles, err := ex.FetchOHLCV(reqCtx, sym, tf, fetchLim, beforeMs)
			cancel()

			c.candles = candles
			c.err = err
			s.barsFetchMu.Lock()
			if s.barsInFlight[sfKey] == c {
				delete(s.barsInFlight, sfKey)
			}
			s.barsFetchMu.Unlock()
			close(c.done)
		}(call)
	}
	s.barsFetchMu.Unlock()

	select {
	case <-call.done:
		return call.candles, call.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Server) persistKlinesAsync(source, sym, tf string, candles []types.Candle) {
	if s.cache == nil || len(candles) == 0 || s.bgCtx.Err() != nil {
		return
	}
	cp := make([]types.Candle, len(candles))
	copy(cp, candles)
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		bgCtx, cancel := context.WithTimeout(s.bgCtx, 5*time.Second)
		defer cancel()
		_ = s.cache.UpsertKlines(bgCtx, sym, tf, source, cp)
	}()
}

func (s *Server) refreshBarsAsync(source, sym, tf string, fetchLim, limit int, tfSec, gapPrevTS int64, markGapKey, markFillKey string) {
	if s.bgCtx.Err() != nil {
		return
	}
	ex := s.ohlcvFetcherFor(source)
	if ex == nil {
		return
	}
	key := source + "|" + sym + "|" + tf
	s.barsFetchMu.Lock()
	if s.barsWarming[key] || s.bgCtx.Err() != nil {
		s.barsFetchMu.Unlock()
		return
	}
	s.barsWarming[key] = true
	s.bgWG.Add(1)
	s.barsFetchMu.Unlock()

	go func() {
		defer s.bgWG.Done()
		defer func() {
			s.barsFetchMu.Lock()
			delete(s.barsWarming, key)
			s.barsFetchMu.Unlock()
		}()

		bgCtx, cancel := context.WithTimeout(s.bgCtx, 8*time.Second)
		defer cancel()
		fetched, err := s.fetchOHLCVDedup(bgCtx, ex, source, sym, tf, fetchLim, 0, 8*time.Second)
		if err == nil && len(fetched) > 0 && s.bgCtx.Err() == nil {
			s.markBarsCacheFetched(source, sym, tf)
			if s.klineMem != nil {
				s.klineMem.put(source, sym, tf, fetched)
			}
			if markGapKey != "" || markFillKey != "" {
				merged := fetched
				if s.klineMem != nil {
					if mem, ok := s.klineMem.get(source, sym, tf, limit); ok && len(mem) > 0 {
						merged = mem
					}
				}
				_, gapRemains := earliestGapPrevTS(merged, tfSec)
				if gapPrevTS > 0 && fetched[0].Timestamp > gapPrevTS+tfSec+tfSec/2 {
					gapRemains = true
				}
				if markGapKey != "" && !gapRemains {
					s.markKeyFetched(markGapKey)
				}
				if markFillKey != "" && !gapRemains {
					s.markKeyFetched(markFillKey)
				}
			}
			if s.cache != nil {
				writeCtx, writeCancel := context.WithTimeout(s.bgCtx, 5*time.Second)
				_ = s.cache.UpsertKlines(writeCtx, sym, tf, source, fetched)
				writeCancel()
			}
			if s.wsHub != nil {
				s.wsHub.broadcastBarsUpdated(sym, tf, candlesToBars(fetched))
			}
		}
	}()
}

func earliestGapPrevTS(candles []types.Candle, tfSec int64) (int64, bool) {
	if tfSec <= 0 || len(candles) < 2 {
		return 0, false
	}
	maxStep := tfSec + tfSec/2
	for i := 1; i < len(candles); i++ {
		if candles[i].Timestamp-candles[i-1].Timestamp > maxStep {
			return candles[i-1].Timestamp, true
		}
	}
	return 0, false
}

const (
	histPrimaryPageTimeout  = 8 * time.Second
	histFallbackPageTimeout = 6 * time.Second
	histFallbackTotalBudget = 10 * time.Second
)

func histFallbackExchanges(primary, activeEx string) []string {
	supported := []string{"binance", "bybit", "okx"}
	tried := map[string]bool{primary: true}
	out := make([]string, 0, len(supported))
	if activeEx != "" && !tried[activeEx] {
		tried[activeEx] = true
		out = append(out, activeEx)
	}
	for _, ex := range supported {
		if !tried[ex] {
			tried[ex] = true
			out = append(out, ex)
		}
	}
	return out
}

func (s *Server) fetchHistoricalPages(
	ctx context.Context,
	ex exchange.Exchange,
	source, sym, tf string,
	limit int,
	beforeTS int64,
	pageTimeout time.Duration,
) ([]types.Candle, error) {
	if ex == nil || limit <= 0 || beforeTS <= 0 {
		return nil, nil
	}
	if pageTimeout <= 0 {
		pageTimeout = histPrimaryPageTimeout
	}
	const maxPages = 5
	cursorSec := beforeTS
	var collected []types.Candle
	var lastErr error

	for page := 0; page < maxPages && len(collected) < limit; page++ {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		remaining := limit - len(collected)
		if remaining < 50 {
			remaining = 50
		}
		batch, err := s.fetchOHLCVDedup(ctx, ex, source, sym, tf, remaining, cursorSec*1000, pageTimeout)
		if err != nil {
			lastErr = err
			break
		}
		older := copyCandlesBefore(batch, cursorSec)
		if len(older) == 0 {
			break
		}
		collected = mergeCandlesAscending(collected, older, limit)
		oldestTS := older[0].Timestamp
		if oldestTS >= cursorSec || len(older) < 2 {
			break
		}
		cursorSec = oldestTS
	}
	if len(collected) == 0 && lastErr != nil {
		return nil, lastErr
	}
	return collected, nil
}

func (s *Server) loadHistWindowForSource(
	ctx context.Context,
	source, sym, tf string,
	limit int,
	beforeTS, tfSec int64,
	pageTimeout time.Duration,
) ([]types.Candle, bool) {
	if s.histMem != nil {
		if mem, ok := s.histMem.get(source, sym, tf, limit, beforeTS); ok && len(mem) > 0 {
			return mem, true
		}
	}

	var cached []types.Candle
	if s.cache != nil {
		cached, _ = s.cache.GetKlinesForSource(ctx, sym, tf, source, limit, beforeTS)
		cached = copyCandlesBefore(cached, beforeTS)
	}

	coveredRight := len(cached) > 0 && beforeTS-cached[len(cached)-1].Timestamp <= tfSec*2
	_, hasGap := earliestGapPrevTS(cached, tfSec)
	complete := len(cached) >= limit && coveredRight && !hasGap

	if complete {
		if s.histMem != nil {
			s.histMem.put(source, sym, tf, limit, beforeTS, cached)
		}
		return cached, true
	}

	histKey := fmt.Sprintf("hist|%s|%s|%s|%d|%d", source, sym, tf, limit, beforeTS)
	if len(cached) > 0 && s.isKeyFresh(histKey, 5*time.Minute) {
		if s.histMem != nil {
			s.histMem.put(source, sym, tf, limit, beforeTS, cached)
		}
		return cached, coveredRight
	}

	// Historical windows never return uncovered stale ranges via async SWR because
	// there is no WS push for historical windows; fetch synchronously so the trade
	// window is covered on the first response.
	ex := s.ohlcvFetcherFor(source)
	if ex != nil {
		fetched, err := s.fetchHistoricalPages(ctx, ex, source, sym, tf, limit, beforeTS, pageTimeout)
		if err == nil && (len(fetched) > 0 || len(cached) > 0) {
			s.markKeyFetched(histKey)
		}
		if err == nil && len(fetched) > 0 {
			if s.cache != nil {
				_ = s.cache.UpsertKlines(ctx, sym, tf, source, fetched)
				if reloaded, rErr := s.cache.GetKlinesForSource(ctx, sym, tf, source, limit, beforeTS); rErr == nil && len(reloaded) > 0 {
					reloaded = copyCandlesBefore(reloaded, beforeTS)
					if s.histMem != nil {
						s.histMem.put(source, sym, tf, limit, beforeTS, reloaded)
					}
					return reloaded, true
				}
			}
			filtered := copyCandlesBefore(fetched, beforeTS)
			if limit > 0 && len(filtered) > limit {
				filtered = filtered[len(filtered)-limit:]
			}
			if s.histMem != nil && len(filtered) > 0 {
				s.histMem.put(source, sym, tf, limit, beforeTS, filtered)
			}
			return filtered, len(filtered) > 0
		}
	}

	return cached, coveredRight && len(cached) > 0
}

func (s *Server) loadBarsWithFallback(ctx context.Context, sym, tf string, limit int, beforeTS int64) ([]types.Candle, bool) {
	candles, _, stale := s.loadBarsWithFallbackFor(ctx, s.activeExchange(), sym, tf, limit, beforeTS, false)
	return candles, stale
}

func (s *Server) loadBarsWithFallbackFor(ctx context.Context, source, sym, tf string, limit int, beforeTS int64, allowCrossExFallback bool) ([]types.Candle, string, bool) {
	if source == "" {
		source = s.activeExchange()
	}
	tfSec := maxInt64(60, tfDurationSec(tf))

	if beforeTS > 0 {
		bars, ok := s.loadHistWindowForSource(ctx, source, sym, tf, limit, beforeTS, tfSec, histPrimaryPageTimeout)
		if ok && len(bars) > 0 {
			return bars, source, false
		}
		if allowCrossExFallback && (len(bars) == 0 || source != s.activeExchange()) {
			activeEx := s.activeExchange()
			fbCtx, fbCancel := context.WithTimeout(ctx, histFallbackTotalBudget)
			defer fbCancel()

			bestBars := bars
			bestSource := source
			for _, fbEx := range histFallbackExchanges(source, activeEx) {
				if fbCtx.Err() != nil {
					break
				}
				attemptCtx, attemptCancel := context.WithTimeout(fbCtx, histFallbackPageTimeout)
				fbBars, fbOK := s.loadHistWindowForSource(attemptCtx, fbEx, sym, tf, limit, beforeTS, tfSec, histFallbackPageTimeout)
				attemptCancel()
				if fbOK && len(fbBars) > 0 {
					return fbBars, fbEx, false
				}
				if len(fbBars) > len(bestBars) {
					bestBars = fbBars
					bestSource = fbEx
				}
			}
			return bestBars, bestSource, false
		}
		return bars, source, false
	}

	// Live view (beforeTS == 0): check memory LRU first, then SQLite, with true SWR.
	var cached []types.Candle
	if mem, ok := s.klineMem.get(source, sym, tf, limit); ok && len(mem) >= limit {
		cached = mem
	} else {
		if s.cache != nil {
			cached, _ = s.cache.GetKlinesForSource(ctx, sym, tf, source, limit, 0)
			if len(cached) > 0 && s.klineMem != nil {
				s.klineMem.put(source, sym, tf, cached)
			}
		}
		if len(cached) == 0 && s.klineMem != nil {
			if mem, ok := s.klineMem.get(source, sym, tf, limit); ok {
				cached = mem
			}
		}
	}

	minUsable := minInt(limit, 20)
	if len(cached) >= minUsable || (len(cached) > 0 && s.isBarsCacheFresh(source, sym, tf, 30*time.Second)) {
		fresh := s.isBarsCacheFresh(source, sym, tf, 30*time.Second)
		gapPrevTS, hasGap := earliestGapPrevTS(cached, tfSec)
		gapKey := "gap|" + source + "|" + sym + "|" + tf
		fillKey := "fill|" + source + "|" + sym + "|" + tf
		nowUnix := time.Now().Unix()
		barAge := nowUnix - cached[len(cached)-1].Timestamp

		bgFetchLim := 0
		markGap := ""
		markFill := ""
		if len(cached) < limit && !s.isKeyFresh(fillKey, 2*time.Minute) {
			bgFetchLim = limit
			markFill = fillKey
		} else if hasGap && !s.isKeyFresh(gapKey, 5*time.Minute) {
			needed := int((nowUnix-gapPrevTS)/tfSec) + 2
			bgFetchLim = minInt(limit, maxInt(4, needed))
			markGap = gapKey
		} else if !fresh && barAge >= tfSec {
			needed := int(barAge/tfSec) + 2
			bgFetchLim = minInt(limit, maxInt(4, needed))
		} else if !fresh && barAge < tfSec {
			bgFetchLim = 2
		}

		if bgFetchLim > 0 {
			if s.isBackgroundLoopsRunning() && source == s.activeExchange() {
				s.refreshBarsAsync(source, sym, tf, bgFetchLim, limit, tfSec, gapPrevTS, markGap, markFill)
				return cached, source, true
			}
			if ex := s.ohlcvFetcherFor(source); ex != nil {
				fetched, err := s.fetchOHLCVDedup(ctx, ex, source, sym, tf, bgFetchLim, 0, 10*time.Second)
				if err == nil && len(fetched) > 0 {
					s.markBarsCacheFetched(source, sym, tf)
					merged := mergeCandlesAscending(cached, fetched, limit)
					_, gapRemains := earliestGapPrevTS(merged, tfSec)
					if gapPrevTS > 0 && fetched[0].Timestamp > gapPrevTS+tfSec+tfSec/2 {
						gapRemains = true
					}
					if markGap != "" && !gapRemains {
						s.markKeyFetched(markGap)
					}
					if markFill != "" && !gapRemains {
						s.markKeyFetched(markFill)
					}
					if s.klineMem != nil {
						s.klineMem.put(source, sym, tf, merged)
					}
					if s.cache != nil {
						_ = s.cache.UpsertKlines(ctx, sym, tf, source, fetched)
					}
					return merged, source, false
				}
			}
			return cached, source, false
		}
		return cached, source, false
	}

	// Cold path: no usable cache yet. Fetch synchronously via singleflight and persist async.
	if ex := s.ohlcvFetcherFor(source); ex != nil {
		fetched, err := s.fetchOHLCVDedup(ctx, ex, source, sym, tf, limit, 0, 10*time.Second)
		if err == nil && len(fetched) > 0 {
			s.markBarsCacheFetched(source, sym, tf)
			merged := mergeCandlesAscending(cached, fetched, limit)
			if s.klineMem != nil {
				s.klineMem.put(source, sym, tf, merged)
			}
			s.persistKlinesAsync(source, sym, tf, fetched)
			return merged, source, false
		}
	}
	return cached, source, false
}

// loadClosedCandles returns strictly closed bars with close_time <= asOfUnix.
func (s *Server) loadClosedCandles(ctx context.Context, sym, tf string, limit int, asOfUnix int64, strictCacheOnly bool) ([]types.Candle, error) {
	tfSec := tfDurationSec(tf)
	maxOpen := asOfUnix - tfSec
	if maxOpen < 0 {
		return nil, nil
	}
	source := s.activeExchange()
	if s.klineMem != nil {
		if mem, ok := s.klineMem.getUpTo(source, sym, tf, maxOpen, limit); ok && len(mem) >= 40 {
			return mem, nil
		}
	}
	if s.cache != nil {
		bars, err := s.cache.GetKlinesUpToForSource(ctx, sym, tf, source, maxOpen, limit)
		if err == nil && (len(bars) >= 40 || strictCacheOnly) {
			return bars, nil
		}
	}
	if strictCacheOnly {
		return nil, nil
	}
	bars, _ := s.loadBarsWithFallback(ctx, sym, tf, limit+2, 0)
	var closed []types.Candle
	for _, b := range bars {
		if b.Timestamp+tfSec <= asOfUnix {
			closed = append(closed, b)
		}
	}
	if len(closed) > limit {
		closed = closed[len(closed)-limit:]
	}
	return closed, nil
}

func candlesToBars(candles []types.Candle) []Bar {
	out := make([]Bar, 0, len(candles))
	for _, c := range candles {
		out = append(out, Bar{
			Time:     c.Timestamp,
			Open:     c.Open,
			High:     c.High,
			Low:      c.Low,
			Close:    c.Close,
			Volume:   c.Volume,
			QuoteVol: c.QuoteVol,
		})
	}
	return out
}

func normalizeTF(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1m":
		return "1m"
	case "5m":
		return "5m"
	case "15m":
		return "15m"
	case "1h":
		return "1h"
	case "4h":
		return "4h"
	case "1d":
		return "1d"
	default:
		return "5m"
	}
}

func tfDurationSec(tf string) int64 {
	switch tf {
	case "1m":
		return 60
	case "5m":
		return 300
	case "15m":
		return 900
	case "1h":
		return 3600
	case "4h":
		return 14400
	case "1d":
		return 86400
	default:
		return 300
	}
}

func parseLimit(raw string, def, maxVal int) int {
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v <= 0 {
		return def
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
