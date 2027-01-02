package deskapi

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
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
		Box:          nil,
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

func (s *Server) handleReplayState(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	if sym == "" || sym == "MARKET" {
		sym = "BTC/USDT:USDT"
	}
	exName := s.activeExchange()
	resolvedSym, ok := s.resolveMarketSymbol(ctx, exName, sym)
	if !ok {
		writeError(w, http.StatusBadRequest, "不支持的永续合约: "+sym, "UNSUPPORTED_SYMBOL")
		return
	}
	sym = resolvedSym
	cursorTS, _ := strconv.ParseInt(r.URL.Query().Get("cursor_ts"), 10, 64)
	if cursorTS <= 0 {
		cursorTS = time.Now().Unix()
	}
	limit := parseLimit(r.URL.Query().Get("limit"), 300, 1500)

	rawTFs := strings.TrimSpace(r.URL.Query().Get("tfs"))
	var tfs []string
	if rawTFs == "" {
		tfs = []string{"4h", "15m", "5m"}
	} else {
		seen := make(map[string]bool)
		for _, part := range strings.Split(rawTFs, ",") {
			tf := normalizeTF(part)
			if !seen[tf] {
				seen[tf] = true
				tfs = append(tfs, tf)
			}
		}
	}
	if len(tfs) == 0 {
		tfs = []string{"4h", "15m", "5m"}
	}

	// Determine earliest 1m boundary needed to synthesize in-progress bars (or fallback closed bars).
	var maxTFSec int64 = 60
	for _, tf := range tfs {
		if sec := tfDurationSec(tf); sec > maxTFSec {
			maxTFSec = sec
		}
	}
	var all1m []types.Candle
	maxClosed1mOpen := cursorTS - 60
	if s.cache != nil && maxClosed1mOpen >= 0 {
		// Strictly closed 1m bars only: open_sec + 60 <= cursorTS (zero lookahead).
		minFrom := (cursorTS/maxTFSec)*maxTFSec - maxTFSec*2
		if minFrom < 0 {
			minFrom = 0
		}
		need1m := maxInt(limit*2, int(maxTFSec/60)+16)
		if need1m < 1500 {
			need1m = 1500
		}
		all1m, _ = s.cache.GetKlinesUpToForSource(ctx, sym, "1m", exName, maxClosed1mOpen, need1m)
		if len(all1m) == 0 && minFrom >= 0 && minFrom <= maxClosed1mOpen {
			all1m, _ = s.cache.GetKlinesRangeForSource(ctx, sym, "1m", exName, minFrom, maxClosed1mOpen)
		}
	}

	barsByTF := make(map[string][]Bar, len(tfs))
	for _, tf := range tfs {
		candles := s.replayCandlesForTF(ctx, sym, tf, cursorTS, limit, all1m)
		barsByTF[tf] = candlesToBars(candles)
	}

	const (
		defaultReplayFillsLimit  = 500
		maxReplayFillsLimit      = 5000
		defaultReplayTradesLimit = 200
		maxReplayTradesLimit     = 2000
	)
	q := r.URL.Query()
	fillsLimit := parseLimit(q.Get("fills_limit"), defaultReplayFillsLimit, maxReplayFillsLimit)
	tradesLimit := parseLimit(q.Get("trades_limit"), defaultReplayTradesLimit, maxReplayTradesLimit)
	fillBeforeMs, fillBeforeID := parseHistoryCursor(q.Get("fills_cursor"))
	tradeBeforeMs, tradeBeforeID := parseHistoryCursor(q.Get("trades_cursor"))
	sinceMs := parsePositiveInt64(q.Get("since_ms"))

	drawings := []cache.ChartDrawing{}
	fills := []cache.TradeFill{}
	syncedTrades := []cache.SyncedTrade{}
	var fillsPage, tradesPage *HistoryPageMeta
	acctEx := s.activeAccountExchange()
	if s.cache != nil {
		if d, err := s.cache.ListDrawings(ctx, sym, cursorTS); err == nil && d != nil {
			drawings = d
		}
		if fl, err := s.cache.ListTradeFillsForExchange(ctx, acctEx, sym, cursorTS*1000, cache.TradeFillQuery{
			MinTimeMs:    sinceMs,
			MaxTimeMs:    cursorTS * 1000,
			BeforeTimeMs: fillBeforeMs,
			BeforeFillID: fillBeforeID,
			Limit:        fillsLimit + 1,
			NewestFirst:  true,
		}); err == nil && fl != nil {
			hasMore := len(fl) > fillsLimit
			if hasMore {
				fl = fl[len(fl)-fillsLimit:]
			}
			fills = fl
			nextCur := ""
			if hasMore && len(fills) > 0 {
				oldest := fills[0]
				nextCur = formatHistoryCursor(oldest.TimeMs, oldest.FillID)
			}
			fillsPage = &HistoryPageMeta{
				Limit:      fillsLimit,
				Returned:   len(fills),
				HasMore:    hasMore,
				NextCursor: nextCur,
			}
		}
		if st, err := s.cache.ListSyncedTradesForExchange(ctx, acctEx, sym, cache.SyncedTradeQuery{
			MinEntryTimeMs: sinceMs,
			MaxEntryTimeMs: cursorTS * 1000,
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
	}

	anomalies := []types.AnomalyEvent{}
	if s.pipeline != nil {
		for _, a := range s.pipeline.RecentAnomalies(500) {
			if int64(a.Timestamp) > cursorTS {
				continue
			}
			if a.Symbol != "" && a.Symbol != "MARKET" && a.Symbol != sym {
				continue
			}
			anomalies = append(anomalies, a)
		}
	}

	notices := []types.Notice{}
	if nj := s.noticeJournal(); nj != nil {
		if list, err := nj.ListNotices(); err == nil {
			for _, n := range list {
				if n.Symbol != sym || n.CreatedAt.Unix() > cursorTS {
					continue
				}
				if n.DeliveryStatus == types.NoticeStatusSuppressed {
					continue
				}
				notices = append(notices, n)
			}
		}
	}

	// Strictly filter tickets & decisions/outcomes/fills <= cursorTS.
	allBundles, _ := s.buildTicketBundlesAndGateHealth(time.Unix(cursorTS, 0), decisionConfigFromServer(s), syncedTrades, fills)
	tickets := make([]TicketBundle, 0)
	for _, b := range allBundles {
		if b.Ticket.Symbol != sym || b.Ticket.CreatedAt > cursorTS {
			continue
		}
		if b.Ticket.EntryTriggeredAt > cursorTS {
			b.Ticket.EntryTriggeredAt = 0
		}
		decisionClosedAfterCursor := b.Decision != nil && b.Decision.ClosedAt > cursorTS
		closedAfterCursor := b.Ticket.ClosedAt > cursorTS || decisionClosedAfterCursor
		if b.Ticket.ClosedAt > cursorTS {
			b.Ticket.ClosedAt = 0
			b.Ticket.ExitPrice = 0
			b.Ticket.ExitReason = ""
			b.Ticket.RealizedFundingUSD = 0
			b.Ticket.Status = types.TicketStatusAccepted
		}
		if b.Decision != nil {
			if b.Decision.DecidedAt > cursorTS {
				b.Decision = nil
				b.Ticket.Status = types.TicketStatusOpen
			} else if closedAfterCursor {
				d := *b.Decision
				d.ClosedAt = 0
				d.ExitPrice = 0
				d.ExitReason = ""
				d.RealizedFundingUSD = 0
				d.TouchedPresetStop = false
				d.FakeoutConfirmed = false
				b.Decision = &d
			}
		}
		if b.Outcome != nil {
			if b.Outcome.AsOfUnix > cursorTS || b.Outcome.PathEndUnix > cursorTS {
				b.Outcome = nil
			} else if closedAfterCursor {
				o := *b.Outcome
				o.ExitPrice = 0
				o.ExitReason = ""
				o.RealizedFundingUSD = 0
				o.TouchedPresetStop = false
				o.FakeoutConfirmed = false
				b.Outcome = &o
			}
		}
		if len(b.Annotations) > 0 {
			filteredAnns := make([]storage.GateAnnotation, 0, len(b.Annotations))
			for _, a := range b.Annotations {
				if a.At <= cursorTS {
					filteredAnns = append(filteredAnns, a)
				}
			}
			b.Annotations = filteredAnns
		}
		if b.LinkedTrade != nil {
			b.LinkedTrade = redactLinkedTradeAtCursor(b.LinkedTrade, b.Fills, cursorTS*1000, closedAfterCursor)
		}
		var filteredFills []cache.TradeFill
		for _, f := range b.Fills {
			if f.TimeMs <= cursorTS*1000 {
				filteredFills = append(filteredFills, f)
			}
		}
		b.Fills = filteredFills
		tickets = append(tickets, b)
	}

	var mktCycle, symCycle *types.CycleMap
	if cm, ok := s.computeCycleMap(ctx, "BTC/USDT:USDT", cursorTS, true); ok {
		mktCycle = &cm
	}
	if sym == "BTC/USDT:USDT" && mktCycle != nil {
		cp := *mktCycle
		symCycle = &cp
	} else if cm, ok := s.computeCycleMap(ctx, sym, cursorTS, true); ok {
		symCycle = &cm
	}

	writeJSON(w, http.StatusOK, ReplayStateResponse{
		Symbol:      sym,
		CursorTS:    cursorTS,
		BarsByTF:    barsByTF,
		Drawings:    drawings,
		Anomalies:   anomalies,
		Notices:     notices,
		Tickets:     tickets,
		Fills:       fills,
		FillsPage:   fillsPage,
		TradesPage:  tradesPage,
		MarketCycle: mktCycle,
		SymbolCycle: symCycle,
		Box:         nil,
	})
}

func (s *Server) replayCandlesForTF(ctx context.Context, sym, tf string, cursorTS int64, limit int, all1m []types.Candle) []types.Candle {
	exName := s.activeExchange()
	if tf == "1m" {
		maxClosed1mOpen := cursorTS - 60
		if maxClosed1mOpen < 0 {
			return nil
		}
		if len(all1m) == 0 && s.cache != nil {
			all1m, _ = s.cache.GetKlinesUpToForSource(ctx, sym, "1m", exName, maxClosed1mOpen, limit)
		}
		filtered := make([]types.Candle, 0, len(all1m))
		for _, b := range all1m {
			if b.Timestamp+60 <= cursorTS {
				filtered = append(filtered, b)
			}
		}
		if len(filtered) > limit {
			return filtered[len(filtered)-limit:]
		}
		return filtered
	}

	tfSec := tfDurationSec(tf)
	floorTS := (cursorTS / tfSec) * tfSec
	maxClosedOpen := cursorTS - tfSec

	var closed []types.Candle
	if s.cache != nil && maxClosedOpen >= 0 {
		closed, _ = s.cache.GetKlinesUpToForSource(ctx, sym, tf, exName, maxClosedOpen, limit)
	}
	// If higher-TF klines were not cached (e.g. only 1m bars seeded), synthesize closed bars from closed 1m bars.
	if len(closed) == 0 && len(all1m) > 0 {
		closed = synthesizeBarsFrom1m(all1m, tfSec, maxClosedOpen, cursorTS)
	}

	// Synthesize strictly in-progress bar [floorTS, cursorTS) from strictly closed 1m bars (open + 60 <= cursorTS).
	// When cursorTS == floorTS there are no closed 1m bars in the new bucket yet, so no phantom bar is emitted.
	if forming, ok := synthesizeSingleBar(all1m, floorTS, cursorTS); ok {
		closed = append(closed, forming)
	}

	if len(closed) > limit {
		closed = closed[len(closed)-limit:]
	}
	return closed
}

func synthesizeBarsFrom1m(bars1m []types.Candle, tfSec, maxOpenTS, cursorTS int64) []types.Candle {
	if len(bars1m) == 0 || tfSec <= 0 {
		return nil
	}
	buckets := make(map[int64][]types.Candle)
	var keys []int64
	for _, b := range bars1m {
		if b.Timestamp+60 > cursorTS {
			continue
		}
		fl := (b.Timestamp / tfSec) * tfSec
		if fl > maxOpenTS {
			continue
		}
		if _, ok := buckets[fl]; !ok {
			keys = append(keys, fl)
		}
		buckets[fl] = append(buckets[fl], b)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	out := make([]types.Candle, 0, len(keys))
	for _, k := range keys {
		grp := buckets[k]
		sort.Slice(grp, func(i, j int) bool { return grp[i].Timestamp < grp[j].Timestamp })
		// Require intact left & right bucket boundaries to prevent silent Open/Close distortion.
		if len(grp) == 0 || grp[0].Timestamp != k || grp[len(grp)-1].Timestamp+60 < k+tfSec {
			continue
		}
		if c, ok := aggregateCandles(k, grp); ok {
			out = append(out, c)
		}
	}
	return out
}

func synthesizeSingleBar(bars1m []types.Candle, floorTS, cursorTS int64) (types.Candle, bool) {
	if cursorTS <= floorTS {
		return types.Candle{}, false
	}
	var slice []types.Candle
	for _, b := range bars1m {
		if b.Timestamp >= floorTS && b.Timestamp+60 <= cursorTS {
			slice = append(slice, b)
		}
	}
	if len(slice) == 0 {
		return types.Candle{}, false
	}
	sort.Slice(slice, func(i, j int) bool { return slice[i].Timestamp < slice[j].Timestamp })
	// Reject left-gap buckets so Open is never fabricated from a later minute.
	if slice[0].Timestamp != floorTS {
		return types.Candle{}, false
	}
	return aggregateCandles(floorTS, slice)
}

func aggregateCandles(openTS int64, slice []types.Candle) (types.Candle, bool) {
	if len(slice) == 0 {
		return types.Candle{}, false
	}
	agg := types.Candle{
		Timestamp: openTS,
		Open:      slice[0].Open,
		High:      slice[0].High,
		Low:       slice[0].Low,
		Close:     slice[len(slice)-1].Close,
	}
	for _, b := range slice {
		if b.High > agg.High {
			agg.High = b.High
		}
		if b.Low < agg.Low {
			agg.Low = b.Low
		}
		agg.Volume += b.Volume
		agg.QuoteVol += b.QuoteVol
	}
	return agg, true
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

func redactLinkedTradeAtCursor(lt *cache.SyncedTrade, bundleFills []cache.TradeFill, cursorMs int64, clearGateCode bool) *cache.SyncedTrade {
	if lt == nil || lt.EntryTimeMs > cursorMs {
		return nil
	}
	tr := *lt
	isOpenAtCursor := tr.ExitTimeMs == 0 || tr.ExitTimeMs > cursorMs || strings.EqualFold(tr.Status, "open")
	rawFills := lt.Fills
	if len(rawFills) == 0 && len(bundleFills) > 0 {
		rawFills = bundleFills
	}
	if len(rawFills) > 0 {
		kept := make([]cache.TradeFill, 0, len(rawFills))
		for _, f := range rawFills {
			if f.TimeMs <= cursorMs {
				kept = append(kept, f)
			}
		}
		sort.SliceStable(kept, func(i, j int) bool {
			return kept[i].TimeMs < kept[j].TimeMs
		})
		if len(lt.Fills) > 0 {
			tr.Fills = kept
		}

		if isOpenAtCursor {
			type fifoLot struct {
				qty   float64
				price float64
			}
			var lots []fifoLot
			openSide := "buy"
			if strings.EqualFold(tr.Direction, "short") {
				openSide = "sell"
			}
			for _, f := range kept {
				if strings.EqualFold(f.Side, openSide) {
					if f.Qty > 0 {
						lots = append(lots, fifoLot{qty: f.Qty, price: f.Price})
					}
					continue
				}
				rem := f.Qty
				for rem > 1e-12 && len(lots) > 0 {
					if lots[0].qty <= rem+1e-12 {
						rem -= lots[0].qty
						lots = lots[1:]
					} else {
						lots[0].qty -= rem
						rem = 0
					}
				}
			}
			var remQty, remNotional float64
			for _, lot := range lots {
				remQty += lot.qty
				remNotional += lot.qty * lot.price
			}
			if remQty > 0 {
				tr.Qty = remQty
				tr.EntryPrice = remNotional / remQty
				if tr.Leverage > 0 {
					tr.Margin = (tr.EntryPrice * remQty) / tr.Leverage
				}
			} else {
				tr.Qty = 0
				tr.EntryPrice = 0
				tr.Margin = 0
			}
		}
	} else if isOpenAtCursor {
		tr.Qty = 0
		tr.EntryPrice = 0
		tr.Margin = 0
	}
	if isOpenAtCursor {
		tr.ExitPrice = 0
		tr.ExitTimeMs = 0
		tr.RealizedPnL = 0
		tr.FeeUSD = 0
		tr.FundingUSD = 0
		tr.NetPnL = 0
		tr.LiqPrice = 0
		tr.GateCode = ""
		tr.Status = "open"
	} else if clearGateCode {
		tr.GateCode = ""
	}
	return &tr
}
