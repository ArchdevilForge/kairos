package deskapi

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/exchange"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	defaultStatsTradesLimit = 500
	maxStatsTradesLimit     = 5000
)

type statsFilters struct {
	source    string // live | paper | imported | all
	fromMs    int64
	hasFrom   bool
	toMs      int64
	hasTo     bool
	symbol    string
	direction string // long | short | ""
	tag       string
}

func (f statsFilters) hasSubsetFilter() bool {
	return f.hasFrom || f.hasTo || f.symbol != "" || f.direction != "" || f.tag != ""
}

func (f statsFilters) isLiveUnfiltered() bool {
	return f.source == "live" && !f.hasSubsetFilter()
}

type tradeTagSet struct {
	setup    []string
	errors   []string
	grades   []string
	emotions []string
}

func (ts tradeTagSet) matches(needle string) bool {
	if needle == "" {
		return true
	}
	want := strings.ToLower(strings.TrimSpace(needle))
	for _, list := range [][]string{ts.setup, ts.errors, ts.grades, ts.emotions} {
		for _, v := range list {
			if strings.ToLower(strings.TrimSpace(v)) == want {
				return true
			}
		}
	}
	return false
}

func (ts tradeTagSet) all() []string {
	out := make([]string, 0, len(ts.setup)+len(ts.errors)+len(ts.grades)+len(ts.emotions))
	out = append(out, ts.setup...)
	out = append(out, ts.errors...)
	out = append(out, ts.grades...)
	out = append(out, ts.emotions...)
	return out
}

func parseStatsFilters(r *http.Request, loc *time.Location) statsFilters {
	q := r.URL.Query()
	f := statsFilters{
		source:    normalizeStatsSource(q.Get("source")),
		symbol:    strings.TrimSpace(q.Get("symbol")),
		direction: normalizeStatsDirection(q.Get("direction")),
		tag:       strings.TrimSpace(q.Get("tag")),
	}
	if rawFrom := strings.TrimSpace(q.Get("from")); rawFrom != "" {
		if ms, ok := parseStatsTimeMs(rawFrom, loc, false); ok {
			f.fromMs = ms
			f.hasFrom = true
		}
	}
	if rawTo := strings.TrimSpace(q.Get("to")); rawTo != "" {
		if ms, ok := parseStatsTimeMs(rawTo, loc, true); ok {
			f.toMs = ms
			f.hasTo = true
		}
	}
	return f
}

func normalizeStatsSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "paper":
		return "paper"
	case "imported":
		return "imported"
	case "all":
		return "all"
	default:
		return "live"
	}
}

func normalizeStatsDirection(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "long", "up", "buy":
		return "long"
	case "short", "down", "sell":
		return "short"
	default:
		return ""
	}
}

func parseStatsTimeMs(raw string, loc *time.Location, endOfDay bool) (int64, bool) {
	if loc == nil {
		loc = time.UTC
	}
	if len(raw) == 10 {
		if t, err := time.ParseInLocation("2006-01-02", raw, loc); err == nil {
			if endOfDay {
				return t.Add(24*time.Hour).UnixMilli() - 1, true
			}
			return t.UnixMilli(), true
		}
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UnixMilli(), true
	}
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
		if n < 1_000_000_000_000 {
			return n * 1000, true
		}
		return n, true
	}
	return 0, false
}

func normalizeStatsSymbolKey(sym string) string {
	s := strings.TrimSpace(sym)
	if s == "" {
		return ""
	}
	if norm := exchange.NormalizeSwapSymbol(s); norm != "" {
		return strings.ToUpper(norm)
	}
	u := strings.ToUpper(s)
	u = strings.TrimSuffix(u, ":USDT")
	u = strings.ReplaceAll(u, "/", "")
	u = strings.ReplaceAll(u, "-", "")
	return u
}

func statsSymbolMatches(candidate, filter string) bool {
	if filter == "" {
		return true
	}
	cNorm := normalizeStatsSymbolKey(candidate)
	fNorm := normalizeStatsSymbolKey(filter)
	if cNorm == fNorm {
		return true
	}
	cBase := strings.TrimSuffix(strings.TrimSuffix(strings.ToUpper(strings.TrimSpace(candidate)), ":USDT"), "/USDT")
	cBase = strings.TrimSuffix(cBase, "USDT")
	fBase := strings.TrimSuffix(strings.TrimSuffix(strings.ToUpper(strings.TrimSpace(filter)), ":USDT"), "/USDT")
	fBase = strings.TrimSuffix(fBase, "USDT")
	return cBase != "" && cBase == fBase
}

func statsTimeInRange(tsMs int64, f statsFilters) bool {
	if !f.hasFrom && !f.hasTo {
		return true
	}
	if tsMs <= 0 {
		return false
	}
	if f.hasFrom && tsMs < f.fromMs {
		return false
	}
	if f.hasTo && tsMs > f.toMs {
		return false
	}
	return true
}

func appendUniqueStr(dst []string, val string) []string {
	v := strings.TrimSpace(val)
	if v == "" {
		return dst
	}
	for _, existing := range dst {
		if strings.EqualFold(existing, v) {
			return dst
		}
	}
	return append(dst, v)
}

func isEmotionReasonCode(code string) bool {
	lc := strings.ToLower(strings.TrimSpace(code))
	switch lc {
	case types.ReasonEmotionalSkip, types.ReasonFearOfLoss,
		"fomo", "revenge", "tilt", "greedy", "fear", "calm", "confident", "anxious", "hesitation":
		return true
	}
	return strings.HasPrefix(lc, "emotion:") || strings.HasPrefix(lc, "mood:")
}

func extractRowTags(row *evaluation.TicketRow, anns []storage.GateAnnotation) tradeTagSet {
	var ts tradeTagSet
	if row == nil {
		return ts
	}
	ts.setup = appendUniqueStr(ts.setup, row.Ticket.PlaybookID)
	ts.setup = appendUniqueStr(ts.setup, string(row.Ticket.SetupPoint))
	ts.grades = appendUniqueStr(ts.grades, string(row.Ticket.Grade))

	if row.DecisionRecord != nil {
		for _, code := range row.DecisionRecord.ReasonCodes {
			c := strings.TrimSpace(code)
			if c == "" {
				continue
			}
			switch {
			case c == types.ReasonStructureGood:
				ts.setup = appendUniqueStr(ts.setup, c)
			case isEmotionReasonCode(c):
				ts.emotions = appendUniqueStr(ts.emotions, c)
			default:
				ts.errors = appendUniqueStr(ts.errors, c)
			}
		}
	}

	for _, a := range anns {
		for _, c := range a.Codes {
			ts.errors = appendUniqueStr(ts.errors, c)
		}
		if a.Override {
			ts.errors = appendUniqueStr(ts.errors, types.ReasonManualOverride)
		}
	}

	if row.Decision == types.DecisionAccepted && row.HasOut {
		openTS, endTS := row.Ticket.EntryTriggeredAt, row.Outcome.PathEndUnix
		if openTS > 0 && endTS > 0 {
			exitReason := row.Outcome.ExitReason
			if exitReason == "" {
				exitReason = row.Ticket.ExitReason
			}
			touchedStop := row.Outcome.TouchedPresetStop || row.Outcome.StopHitFirst
			res := decision.AuditExit(decision.ExitAuditInput{
				TicketID:           row.Ticket.ID,
				HasValidTicket:     row.Ticket.ID != "",
				Symbol:             row.Ticket.Symbol,
				Direction:          row.Ticket.Direction,
				OpenedAt:           time.Unix(openTS, 0),
				ClosedAt:           time.Unix(endTS, 0),
				ExitReason:         exitReason,
				RealizedR:          row.Outcome.NetR,
				PresetStopPrice:    row.Ticket.RiskPlan.StopPrice,
				ExitPrice:          row.Outcome.ExitPrice,
				TouchedPresetStop:  touchedStop,
				FakeoutConfirmed:   row.Outcome.FakeoutConfirmed,
				MarketStressActive: row.Outcome.MarketStressActive,
				StructureIntact:    row.Outcome.StructureIntact,
			})
			if res.IsViolation {
				code := strings.TrimSpace(res.Code)
				if code == "" {
					code = "SCALP_VIOLATION"
				}
				ts.errors = appendUniqueStr(ts.errors, code)
			}
		}
	}

	return ts
}

func extractTradeTags(tr cache.SyncedTrade, row *evaluation.TicketRow, anns []storage.GateAnnotation) tradeTagSet {
	ts := extractRowTags(row, anns)
	if tr.GateCode != "" {
		ts.errors = appendUniqueStr(ts.errors, tr.GateCode)
	} else if tr.LinkedTicketID == "" && tr.Exchange != "imported" {
		ts.errors = appendUniqueStr(ts.errors, decision.GateNoValidTicket)
	}
	return ts
}

func buildPaperTradesFromRows(
	rows []evaluation.TicketRow,
	ticketModes map[string]string,
	bankroll float64,
	gcfg decision.BehaviorGateConfig,
) []cache.SyncedTrade {
	out := make([]cache.SyncedTrade, 0)
	for _, row := range rows {
		if ticketModes[row.Ticket.ID] != "paper" {
			continue
		}
		if row.Decision != types.DecisionAccepted && !row.HasOut {
			continue
		}
		dir := normalizeStatsDirection(string(row.Ticket.Direction))
		if dir == "" {
			dir = "long"
		}
		entryPx := row.Ticket.RiskPlan.EntryPrice
		if row.DecisionRecord != nil && row.DecisionRecord.PlannedEntry != nil && *row.DecisionRecord.PlannedEntry > 0 {
			entryPx = *row.DecisionRecord.PlannedEntry
		}
		exitPx := row.Ticket.ExitPrice
		if row.HasOut && row.Outcome.ExitPrice > 0 {
			exitPx = row.Outcome.ExitPrice
		}
		entrySec := row.Ticket.EntryTriggeredAt
		if entrySec <= 0 {
			entrySec = row.Ticket.SignalAt
		}
		if entrySec <= 0 {
			entrySec = row.Ticket.CreatedAt
		}
		exitSec := row.Ticket.ClosedAt
		if row.HasOut && row.Outcome.PathEndUnix > 0 {
			exitSec = row.Outcome.PathEndUnix
		}
		status := "open"
		if row.HasOut || exitSec > 0 {
			status = "closed"
			if exitSec <= 0 {
				exitSec = entrySec
			}
		}

		oneR := 0.0
		if row.DecisionRecord != nil && row.DecisionRecord.PlannedMaxLossUSD != nil && *row.DecisionRecord.PlannedMaxLossUSD > 0 {
			oneR = *row.DecisionRecord.PlannedMaxLossUSD
		} else if row.Ticket.RiskPlan.RiskBudgetPct > 0 {
			oneR = bankroll * (row.Ticket.RiskPlan.RiskBudgetPct / 100.0)
		} else if gcfg.MaxLossUSD > 0 {
			oneR = gcfg.MaxLossUSD
		} else {
			oneR = bankroll * 0.02
		}

		var netPnL, feeUSD, fundingUSD, realizedPnL float64
		if row.HasOut {
			netPnL = round4(row.Outcome.NetR * oneR)
			feeUSD = round4(row.Outcome.RealizedFeeUSD)
			fundingUSD = round4(row.Outcome.RealizedFundingUSD)
			realizedPnL = round4(netPnL + feeUSD - fundingUSD)
		}
		lev := row.Ticket.RiskPlan.MaxLeverage
		if lev <= 0 {
			lev = 1
		}
		notional := row.Ticket.RiskPlan.SuggestedNotional
		qty := 0.0
		if entryPx > 0 && notional > 0 {
			qty = notional / entryPx
		}
		margin := 0.0
		if notional > 0 && lev > 0 {
			margin = notional / lev
		}

		out = append(out, cache.SyncedTrade{
			Exchange:       "paper",
			ID:             "paper:" + row.Ticket.ID,
			Symbol:         row.Ticket.Symbol,
			Direction:      dir,
			PositionSide:   "BOTH",
			MarginMode:     "isolated",
			Leverage:       lev,
			EntryPrice:     entryPx,
			ExitPrice:      exitPx,
			Qty:            qty,
			EntryTimeMs:    entrySec * 1000,
			ExitTimeMs:     exitSec * 1000,
			RealizedPnL:    realizedPnL,
			FeeUSD:         feeUSD,
			FundingUSD:     fundingUSD,
			NetPnL:         netPnL,
			Margin:         margin,
			Status:         status,
			LinkedTicketID: row.Ticket.ID,
		})
	}
	return out
}

func loadImportedTrades(ctx context.Context, store *cache.Store) []cache.SyncedTrade {
	if store == nil {
		return nil
	}
	packs, err := store.ListImportedTradersWithDeliveries(ctx)
	if err != nil || len(packs) == 0 {
		return nil
	}
	out := make([]cache.SyncedTrade, 0)
	for _, pack := range packs {
		if strings.TrimSpace(pack.DeliveriesJSON) == "" {
			continue
		}
		var deliveries []exchange.TraderDelivery
		if err := json.Unmarshal([]byte(pack.DeliveriesJSON), &deliveries); err != nil {
			continue
		}
		for idx, d := range deliveries {
			sym := strings.TrimSpace(d.Symbol)
			if sym == "" {
				continue
			}
			dir := normalizeStatsDirection(d.Side)
			if dir == "" {
				dir = "long"
			}
			status := strings.ToLower(strings.TrimSpace(d.Status))
			if status == "" {
				if d.CloseTime > 0 {
					status = "closed"
				} else {
					status = "open"
				}
			}
			id := strings.TrimSpace(d.ID)
			if id == "" {
				id = fmt.Sprintf("imp:%s:%d", pack.ID, idx+1)
			}
			lev := d.Leverage
			if lev <= 0 {
				lev = 1
			}
			out = append(out, cache.SyncedTrade{
				Exchange:     "imported",
				ID:           id,
				Symbol:       sym,
				Direction:    dir,
				PositionSide: "BOTH",
				MarginMode:   "cross",
				Leverage:     lev,
				EntryPrice:   d.EntryPrice,
				ExitPrice:    d.ExitPrice,
				Qty:          d.Size,
				EntryTimeMs:  d.OpenTime * 1000,
				ExitTimeMs:   d.CloseTime * 1000,
				RealizedPnL:  d.RealizedPnL,
				NetPnL:       d.RealizedPnL,
				Margin:       d.Margin,
				Status:       status,
			})
		}
	}
	return out
}

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	cfg := s.activeConfig()
	gcfg := decision.BehaviorGateConfigFrom(cfg.RiskGate)
	loc := decision.ResolveLocation(gcfg.Timezone)
	filters := parseStatsFilters(r, loc)

	q := r.URL.Query()
	limitRaw := q.Get("limit")
	if limitRaw == "" {
		limitRaw = q.Get("trades_limit")
	}
	tradesLimit := parseLimit(limitRaw, defaultStatsTradesLimit, maxStatsTradesLimit)
	cursorRaw := q.Get("cursor")
	if cursorRaw == "" {
		cursorRaw = q.Get("trades_cursor")
	}
	beforeMs, beforeID := parseHistoryCursor(cursorRaw)
	sinceMs := parsePositiveInt64(q.Get("since_ms"))
	untilMs := parsePositiveInt64(q.Get("until_ms"))

	bankroll := gcfg.TradingBankrollUSD
	if bankroll <= 0 {
		bankroll = 40.0
	}

	j := s.journal()
	allRows, err := evaluation.BuildRows(j)
	if err != nil {
		allRows = nil
	}
	var ticketModes map[string]string
	var allAnnotations []storage.GateAnnotation
	if j != nil {
		ticketModes, _ = j.TicketModes()
		allAnnotations, _ = j.ListAnnotations()
	}
	annsByTicket := make(map[string][]storage.GateAnnotation)
	for _, a := range allAnnotations {
		if a.TicketID != "" {
			annsByTicket[a.TicketID] = append(annsByTicket[a.TicketID], a)
		}
	}

	rowByTicket := make(map[string]evaluation.TicketRow, len(allRows))
	for _, row := range allRows {
		rowByTicket[row.Ticket.ID] = row
	}

	// Filter journal rows by source mode first.
	sourceRows := make([]evaluation.TicketRow, 0, len(allRows))
	for _, row := range allRows {
		mode := ticketModes[row.Ticket.ID]
		switch filters.source {
		case "paper":
			if mode == "paper" {
				sourceRows = append(sourceRows, row)
			}
		case "imported":
			// Imported CSV packs do not carry local journal rows.
		case "live":
			if mode != "paper" {
				sourceRows = append(sourceRows, row)
			}
		case "all":
			sourceRows = append(sourceRows, row)
		}
	}

	// Load source trades & open positions.
	exName := s.activeAccountExchange()
	var sourceTrades []cache.SyncedTrade
	var sourceOpenPositions []cache.OpenPosition
	var tradesPage *HistoryPageMeta
	seenTradeID := make(map[string]struct{})
	appendTrades := func(list []cache.SyncedTrade) {
		for _, tr := range list {
			key := tr.Exchange + "|" + tr.ID
			if _, exists := seenTradeID[key]; exists {
				continue
			}
			seenTradeID[key] = struct{}{}
			sourceTrades = append(sourceTrades, tr)
		}
	}

	if filters.source == "live" || filters.source == "all" {
		if s.cache != nil {
			if st, err := s.cache.ListSyncedTradesForExchange(ctx, exName, "", cache.SyncedTradeQuery{
				MinEntryTimeMs: sinceMs,
				MaxEntryTimeMs: untilMs,
				BeforeTimeMs:   beforeMs,
				BeforeID:       beforeID,
				Limit:          tradesLimit + 1,
			}); err == nil {
				hasMore := len(st) > tradesLimit
				if hasMore {
					st = st[:tradesLimit]
				}
				nextCur := ""
				if hasMore && len(st) > 0 {
					last := st[len(st)-1]
					nextCur = formatHistoryCursor(last.EntryTimeMs, last.ID)
				}
				tradesPage = &HistoryPageMeta{
					Limit:      tradesLimit,
					Returned:   len(st),
					HasMore:    hasMore,
					NextCursor: nextCur,
				}
				appendTrades(st)
			}
			sourceOpenPositions, _ = s.cache.ListOpenPositionsForExchange(ctx, exName)
		}
	}
	if filters.source == "paper" || filters.source == "all" {
		paperTrades := buildPaperTradesFromRows(allRows, ticketModes, bankroll, gcfg)
		appendTrades(paperTrades)
	}
	if filters.source == "imported" || filters.source == "all" {
		importedTrades := loadImportedTrades(ctx, s.cache)
		appendTrades(importedTrades)
	}

	// Collect available filter options from the active source before applying subset filters.
	symOptionSet := make(map[string]struct{})
	tagOptionSet := make(map[string]struct{})
	for _, tr := range sourceTrades {
		if tr.Symbol != "" {
			symOptionSet[tr.Symbol] = struct{}{}
		}
		var linkedRow *evaluation.TicketRow
		if tr.LinkedTicketID != "" {
			if lr, ok := rowByTicket[tr.LinkedTicketID]; ok {
				linkedRow = &lr
			}
		}
		ts := extractTradeTags(tr, linkedRow, annsByTicket[tr.LinkedTicketID])
		for _, tg := range ts.all() {
			tagOptionSet[tg] = struct{}{}
		}
	}
	for _, pos := range sourceOpenPositions {
		if pos.Symbol != "" {
			symOptionSet[pos.Symbol] = struct{}{}
		}
	}
	for _, row := range sourceRows {
		if row.Ticket.Symbol != "" {
			symOptionSet[row.Ticket.Symbol] = struct{}{}
		}
		ts := extractRowTags(&row, annsByTicket[row.Ticket.ID])
		for _, tg := range ts.all() {
			tagOptionSet[tg] = struct{}{}
		}
	}

	availableSymbols := make([]string, 0, len(symOptionSet))
	for sym := range symOptionSet {
		availableSymbols = append(availableSymbols, sym)
	}
	sort.Strings(availableSymbols)

	availableTags := make([]string, 0, len(tagOptionSet))
	for tg := range tagOptionSet {
		availableTags = append(availableTags, tg)
	}
	sort.Strings(availableTags)

	// Apply active query filters to journal rows.
	filteredRows := make([]evaluation.TicketRow, 0, len(sourceRows))
	filteredRowIDs := make(map[string]struct{}, len(sourceRows))
	for _, row := range sourceRows {
		if !statsSymbolMatches(row.Ticket.Symbol, filters.symbol) {
			continue
		}
		if filters.direction != "" && normalizeStatsDirection(string(row.Ticket.Direction)) != filters.direction {
			continue
		}
		rowSec := row.Ticket.EntryTriggeredAt
		if rowSec <= 0 {
			rowSec = row.Ticket.SignalAt
		}
		if rowSec <= 0 {
			rowSec = row.Ticket.CreatedAt
		}
		if !statsTimeInRange(rowSec*1000, filters) {
			continue
		}
		if filters.tag != "" {
			ts := extractRowTags(&row, annsByTicket[row.Ticket.ID])
			if !ts.matches(filters.tag) {
				continue
			}
		}
		filteredRows = append(filteredRows, row)
		filteredRowIDs[row.Ticket.ID] = struct{}{}
	}

	summary := evaluation.Summarize(filteredRows)
	if summary.ByTradeClass == nil {
		summary.ByTradeClass = map[string]evaluation.GroupStats{}
	}
	if summary.ByGrade == nil {
		summary.ByGrade = map[string]evaluation.GroupStats{}
	}
	if summary.ByPlaybook == nil {
		summary.ByPlaybook = map[string]evaluation.GroupStats{}
	}
	if summary.ByDirection == nil {
		summary.ByDirection = map[string]evaluation.GroupStats{}
	}

	// Apply active query filters to trades.
	trades := make([]cache.SyncedTrade, 0, len(sourceTrades))
	tradeTagsByKey := make(map[string]tradeTagSet, len(sourceTrades))
	for _, tr := range sourceTrades {
		if !statsSymbolMatches(tr.Symbol, filters.symbol) {
			continue
		}
		if filters.direction != "" && normalizeStatsDirection(tr.Direction) != filters.direction {
			continue
		}
		refMs := tr.ExitTimeMs
		if refMs <= 0 {
			refMs = tr.EntryTimeMs
		}
		if !statsTimeInRange(refMs, filters) {
			continue
		}
		var linkedRow *evaluation.TicketRow
		if tr.LinkedTicketID != "" {
			if lr, ok := rowByTicket[tr.LinkedTicketID]; ok {
				linkedRow = &lr
			}
		}
		ts := extractTradeTags(tr, linkedRow, annsByTicket[tr.LinkedTicketID])
		if filters.tag != "" && !ts.matches(filters.tag) {
			continue
		}
		tradeTagsByKey[tr.Exchange+"|"+tr.ID] = ts
		trades = append(trades, tr)
	}

	// Apply active query filters to open positions.
	openPositions := make([]cache.OpenPosition, 0, len(sourceOpenPositions))
	for _, pos := range sourceOpenPositions {
		if !statsSymbolMatches(pos.Symbol, filters.symbol) {
			continue
		}
		if filters.direction != "" {
			posDir := normalizeStatsDirection(pos.PositionSide)
			if posDir == "" {
				if pos.Qty < 0 {
					posDir = "short"
				} else {
					posDir = "long"
				}
			}
			if posDir != filters.direction {
				continue
			}
		}
		if (filters.hasFrom || filters.hasTo) && !statsTimeInRange(pos.UpdatedAt*1000, filters) {
			continue
		}
		if filters.tag != "" {
			var linkedRow *evaluation.TicketRow
			if pos.LinkedTicketID != "" {
				if lr, ok := rowByTicket[pos.LinkedTicketID]; ok {
					linkedRow = &lr
				}
			}
			ts := extractRowTags(linkedRow, annsByTicket[pos.LinkedTicketID])
			if !ts.matches(filters.tag) {
				continue
			}
		}
		openPositions = append(openPositions, pos)
	}

	// Build closed trades sorted chronologically for equity curve and R stats.
	closedTrades := make([]cache.SyncedTrade, 0, len(trades))
	openTrades := make([]cache.SyncedTrade, 0)
	var totalRealized, totalFee, totalFunding, totalNet, closedNet float64
	unplannedCount := 0
	for _, tr := range trades {
		totalRealized += tr.RealizedPnL
		totalFee += tr.FeeUSD
		totalFunding += tr.FundingUSD
		totalNet += tr.NetPnL
		if tr.Exchange != "imported" && (tr.LinkedTicketID == "" || tr.GateCode == decision.GateNoValidTicket) {
			unplannedCount++
		}
		if tr.Status == "closed" {
			closedTrades = append(closedTrades, tr)
			closedNet += tr.NetPnL
		} else {
			openTrades = append(openTrades, tr)
		}
	}
	sort.Slice(closedTrades, func(i, k int) bool {
		ti := closedTrades[i].ExitTimeMs
		if ti == 0 {
			ti = closedTrades[i].EntryTimeMs
		}
		tk := closedTrades[k].ExitTimeMs
		if tk == 0 {
			tk = closedTrades[k].EntryTimeMs
		}
		if ti != tk {
			return ti < tk
		}
		return closedTrades[i].ID < closedTrades[k].ID
	})

	// Helper: resolve real 1R USD risk for a trade (respecting leverage & stop).
	tradeOneRUSD := func(tr cache.SyncedTrade) (float64, bool) {
		var row *evaluation.TicketRow
		if tr.LinkedTicketID != "" {
			if r, ok := rowByTicket[tr.LinkedTicketID]; ok {
				row = &r
			}
		}
		if row != nil && row.DecisionRecord != nil && row.DecisionRecord.PlannedMaxLossUSD != nil && *row.DecisionRecord.PlannedMaxLossUSD > 0 {
			return *row.DecisionRecord.PlannedMaxLossUSD, true
		}
		stopPx := 0.0
		if row != nil {
			if row.DecisionRecord != nil && row.DecisionRecord.PlannedStop != nil && *row.DecisionRecord.PlannedStop > 0 {
				stopPx = *row.DecisionRecord.PlannedStop
			} else if row.Ticket.RiskPlan.StopPrice > 0 {
				stopPx = row.Ticket.RiskPlan.StopPrice
			}
		}
		if stopPx > 0 && tr.EntryPrice > 0 && tr.Qty > 0 {
			// Leveraged dollar risk: |entry - stop| * qty == (margin * leverage) * |entry - stop|/entry.
			r1 := math.Abs(tr.EntryPrice-stopPx) * tr.Qty
			if r1 > 0 {
				return r1, true
			}
		}
		return 0, false
	}

	isLiveUnfiltered := filters.isLiveUnfiltered()
	acct := s.accountStatus(ctx)
	expectedBankroll := round4(bankroll + totalNet)
	discrepancy := 0.0
	if isLiveUnfiltered && acct.LastSyncAt > 0 {
		discrepancy = round4(acct.WalletBalanceUSD - expectedBankroll)
	}

	// Equity curve & R-multiple stats.
	startEq := bankroll
	if isLiveUnfiltered && acct.LastSyncAt > 0 && acct.WalletBalanceUSD > 0 {
		if derived := acct.WalletBalanceUSD - closedNet; derived > 0 {
			startEq = derived
		}
	}
	equityCurve := make([]EquityPoint, 0, len(closedTrades)+2)
	curEq := startEq
	peakEq := startEq
	cumR := 0.0
	var rValues []float64
	withoutStop := 0
	var posPnL, negPnL float64
	winCount := 0
	lossCount := 0
	var levSum float64
	levCount := 0

	if len(closedTrades) > 0 {
		first := closedTrades[0]
		firstTS := first.EntryTimeMs / 1000
		firstExit := first.ExitTimeMs / 1000
		if firstTS <= 0 || (firstExit > 0 && firstTS >= firstExit) {
			if firstExit > 60 {
				firstTS = firstExit - 60
			} else {
				firstTS = time.Now().Unix() - 60
			}
		}
		equityCurve = append(equityCurve, EquityPoint{
			Time:        firstTS,
			BankrollUSD: round4(startEq),
			TradePnLUSD: 0,
			CumulativeR: 0,
			DrawdownPct: 0,
		})
	}

	type symAcc struct {
		closedCount   int
		openCount     int
		wins          int
		realized      float64
		fee           float64
		funding       float64
		net           float64
		unrealized    float64
		notional      float64
		levSum        float64
		levCnt        int
		lastTimeMs    int64
		sampleTradeID string
	}
	bySymMap := make(map[string]*symAcc)
	getSymAcc := func(sym string) *symAcc {
		a, ok := bySymMap[sym]
		if !ok {
			a = &symAcc{}
			bySymMap[sym] = a
		}
		return a
	}

	buckets := []RBucket{
		{Label: "<-2R", MinR: -1e9, MaxR: -2},
		{Label: "-2R..-1R", MinR: -2, MaxR: -1},
		{Label: "-1R..0R", MinR: -1, MaxR: 0},
		{Label: "0R..1R", MinR: 0, MaxR: 1},
		{Label: "1R..2R", MinR: 1, MaxR: 2},
		{Label: "2R..3R", MinR: 2, MaxR: 3},
		{Label: ">3R", MinR: 3, MaxR: 1e9},
	}

	hourlyAcc := make([]struct {
		count          int
		wins           int
		netPnL         float64
		sumR           float64
		rCount         int
		sampleTradeID  string
		sampleSymbol   string
		sampleTicketID string
		sampleTS       int64
	}, 24)

	type tagAcc struct {
		count          int
		wins           int
		netPnL         float64
		sumR           float64
		rCount         int
		sampleTicketID string
		sampleTradeID  string
		sampleSymbol   string
		sampleTS       int64
	}
	setupAcc := make(map[string]*tagAcc)
	errorAcc := make(map[string]*tagAcc)
	gradeAcc := make(map[string]*tagAcc)
	emotionAcc := make(map[string]*tagAcc)
	recordTag := func(m map[string]*tagAcc, tag string, tr cache.SyncedTrade, hasR bool, rVal float64, tsSec int64) {
		a, ok := m[tag]
		if !ok {
			a = &tagAcc{}
			m[tag] = a
		}
		a.count++
		if tr.NetPnL > 0 {
			a.wins++
		}
		a.netPnL += tr.NetPnL
		if hasR {
			a.sumR += rVal
			a.rCount++
		}
		if tsSec >= a.sampleTS {
			a.sampleTS = tsSec
			a.sampleTradeID = tr.ID
			a.sampleSymbol = tr.Symbol
			a.sampleTicketID = tr.LinkedTicketID
		}
	}

	tradeRByID := make(map[string]float64, len(closedTrades))
	tradeHasR := make(map[string]bool, len(closedTrades))

	for idx, tr := range closedTrades {
		curEq += tr.NetPnL
		if curEq > peakEq {
			peakEq = curEq
		}
		ddPct := 0.0
		if peakEq > 0 {
			ddPct = (peakEq - curEq) / peakEq * 100.0
		}
		if tr.NetPnL > 0 {
			winCount++
			posPnL += tr.NetPnL
		} else if tr.NetPnL < 0 {
			lossCount++
			negPnL += math.Abs(tr.NetPnL)
		}
		if tr.Leverage > 0 {
			levSum += tr.Leverage
			levCount++
		}

		sa := getSymAcc(tr.Symbol)
		sa.closedCount++
		if tr.NetPnL > 0 {
			sa.wins++
		}
		sa.realized += tr.RealizedPnL
		sa.fee += tr.FeeUSD
		sa.funding += tr.FundingUSD
		sa.net += tr.NetPnL
		sa.notional += math.Abs(tr.EntryPrice * tr.Qty)
		if tr.Leverage > 0 {
			sa.levSum += tr.Leverage
			sa.levCnt++
		}
		tMs := tr.ExitTimeMs
		if tMs <= 0 {
			tMs = tr.EntryTimeMs
		}
		if tMs >= sa.lastTimeMs {
			sa.lastTimeMs = tMs
			sa.sampleTradeID = tr.ID
		}
		tradeSampleTS := tMs / 1000

		r1, hasStop := tradeOneRUSD(tr)
		hasR := false
		rVal := 0.0
		if hasStop && r1 > 0 {
			rVal = tr.NetPnL / r1
			hasR = true
		} else if tr.Exchange == "paper" && tr.LinkedTicketID != "" {
			if row, ok := rowByTicket[tr.LinkedTicketID]; ok && row.HasOut {
				rVal = row.Outcome.NetR
				hasR = true
			}
		}

		if hasR {
			cumR += rVal
			rValues = append(rValues, rVal)
			tradeRByID[tr.ID] = rVal
			tradeHasR[tr.ID] = true
			for bi := range buckets {
				b := &buckets[bi]
				if (bi == 0 && rVal < b.MaxR) ||
					(bi == len(buckets)-1 && rVal >= b.MinR) ||
					(bi > 0 && bi < len(buckets)-1 && rVal >= b.MinR && rVal < b.MaxR) {
					b.Count++
					b.NetPnLUSD = round4(b.NetPnLUSD + tr.NetPnL)
					if tradeSampleTS >= b.SampleTS {
						b.SampleTS = tradeSampleTS
						b.SampleTradeID = tr.ID
						b.SampleSymbol = tr.Symbol
						b.SampleTicketID = tr.LinkedTicketID
					}
					break
				}
			}
		} else {
			withoutStop++
		}

		tsSec := tr.ExitTimeMs / 1000
		if tsSec <= 0 {
			tsSec = tr.EntryTimeMs / 1000
		}
		if len(equityCurve) > 0 && tsSec <= equityCurve[len(equityCurve)-1].Time {
			tsSec = equityCurve[len(equityCurve)-1].Time + 1
		}
		var walletPtr *float64
		if isLiveUnfiltered && idx == len(closedTrades)-1 && acct.LastSyncAt > 0 {
			wVal := round4(acct.WalletBalanceUSD)
			walletPtr = &wVal
		}
		equityCurve = append(equityCurve, EquityPoint{
			Time:        tsSec,
			BankrollUSD: round4(curEq),
			WalletUSD:   walletPtr,
			TradePnLUSD: round4(tr.NetPnL),
			CumulativeR: round4(cumR),
			DrawdownPct: round4(ddPct),
			TradeID:     tr.ID,
			Symbol:      tr.Symbol,
			TicketID:    tr.LinkedTicketID,
		})

		entrySec := tr.EntryTimeMs / 1000
		if entrySec > 0 {
			h := time.Unix(entrySec, 0).In(loc).Hour()
			hourlyAcc[h].count++
			hourlyAcc[h].netPnL += tr.NetPnL
			if tr.NetPnL > 0 {
				hourlyAcc[h].wins++
			}
			if tradeHasR[tr.ID] {
				hourlyAcc[h].sumR += tradeRByID[tr.ID]
				hourlyAcc[h].rCount++
			}
			if tradeSampleTS >= hourlyAcc[h].sampleTS {
				hourlyAcc[h].sampleTS = tradeSampleTS
				hourlyAcc[h].sampleTradeID = tr.ID
				hourlyAcc[h].sampleSymbol = tr.Symbol
				hourlyAcc[h].sampleTicketID = tr.LinkedTicketID
			}
		}

		// Record tag breakdown metrics for this closed trade.
		tTags := tradeTagsByKey[tr.Exchange+"|"+tr.ID]
		for _, tg := range tTags.setup {
			recordTag(setupAcc, tg, tr, hasR, rVal, tradeSampleTS)
		}
		for _, tg := range tTags.errors {
			recordTag(errorAcc, tg, tr, hasR, rVal, tradeSampleTS)
		}
		for _, tg := range tTags.grades {
			recordTag(gradeAcc, tg, tr, hasR, rVal, tradeSampleTS)
		}
		for _, tg := range tTags.emotions {
			recordTag(emotionAcc, tg, tr, hasR, rVal, tradeSampleTS)
		}
	}

	for _, tr := range openTrades {
		if tr.Symbol == "" {
			continue
		}
		sa := getSymAcc(tr.Symbol)
		sa.fee += tr.FeeUSD
		sa.funding += tr.FundingUSD
	}

	for _, pos := range openPositions {
		if pos.Symbol == "" {
			continue
		}
		sa := getSymAcc(pos.Symbol)
		sa.openCount++
		sa.unrealized += pos.UnrealizedPnL
		posNotional := pos.PositionValue
		if posNotional <= 0 {
			posNotional = math.Abs(pos.Qty * pos.EntryPrice)
		}
		sa.notional += posNotional
		if pos.Leverage > 0 {
			sa.levSum += pos.Leverage
			sa.levCnt++
			levSum += pos.Leverage
			levCount++
		}
		if pos.UpdatedAt*1000 > sa.lastTimeMs {
			sa.lastTimeMs = pos.UpdatedAt * 1000
		}
	}

	avgLeverage := 0.0
	if levCount > 0 {
		avgLeverage = round2(levSum / float64(levCount))
	}

	walletBalance := 0.0
	totalEquity := 0.0
	availableBalance := 0.0
	initialMargin := 0.0
	unrealizedPnL := 0.0
	lastSyncAt := int64(0)
	if isLiveUnfiltered {
		walletBalance = round4(acct.WalletBalanceUSD)
		totalEquity = round4(acct.TotalEquityUSD)
		availableBalance = round4(acct.AvailableBalanceUSD)
		initialMargin = round4(acct.InitialMarginUSD)
		unrealizedPnL = round4(acct.UnrealizedPnLUSD)
		lastSyncAt = acct.LastSyncAt
	} else {
		for _, pos := range openPositions {
			unrealizedPnL += pos.UnrealizedPnL
		}
		unrealizedPnL = round4(unrealizedPnL)
	}

	reconciliation := WalletReconciliation{
		Exchange:            exName,
		AccountType:         acct.AccountType,
		MarginMode:          acct.MarginMode,
		TradingBankrollUSD:  round4(bankroll),
		RealizedPnLUSD:      round4(totalRealized),
		FeeUSD:              round4(totalFee),
		FundingUSD:          round4(totalFunding),
		NetPnLUSD:           round4(totalNet),
		ExpectedBankrollUSD: expectedBankroll,
		WalletBalanceUSD:    walletBalance,
		TotalEquityUSD:      totalEquity,
		AvailableBalanceUSD: availableBalance,
		InitialMarginUSD:    initialMargin,
		UnrealizedPnLUSD:    unrealizedPnL,
		DiscrepancyUSD:      discrepancy,
		ClosedTradesCount:   len(closedTrades),
		OpenPositionsCount:  len(openPositions),
		WinCount:            winCount,
		LossCount:           lossCount,
		GrossProfitUSD:      round4(posPnL),
		GrossLossUSD:        round4(negPnL),
		AvgLeverage:         avgLeverage,
		LastSyncAt:          lastSyncAt,
	}

	bySymbol := make([]SymbolStatsRow, 0, len(bySymMap))
	for sym, sa := range bySymMap {
		wr := 0.0
		if sa.closedCount > 0 {
			wr = round4(float64(sa.wins) / float64(sa.closedCount))
		}
		avgLev := 0.0
		if sa.levCnt > 0 {
			avgLev = round2(sa.levSum / float64(sa.levCnt))
		}
		bySymbol = append(bySymbol, SymbolStatsRow{
			Symbol:         sym,
			ClosedCount:    sa.closedCount,
			OpenCount:      sa.openCount,
			Wins:           sa.wins,
			WinRate:        wr,
			RealizedPnLUSD: round4(sa.realized),
			FeeUSD:         round4(sa.fee),
			FundingUSD:     round4(sa.funding),
			NetPnLUSD:      round4(sa.net),
			UnrealizedPnL:  round4(sa.unrealized),
			TotalNotional:  round4(sa.notional),
			AvgLeverage:    avgLev,
			LastTimeMs:     sa.lastTimeMs,
			SampleTradeID:  sa.sampleTradeID,
		})
	}
	sort.Slice(bySymbol, func(i, j int) bool {
		ai := math.Abs(bySymbol[i].NetPnLUSD + bySymbol[i].UnrealizedPnL)
		aj := math.Abs(bySymbol[j].NetPnLUSD + bySymbol[j].UnrealizedPnL)
		if ai != aj {
			return ai > aj
		}
		if bySymbol[i].LastTimeMs != bySymbol[j].LastTimeMs {
			return bySymbol[i].LastTimeMs > bySymbol[j].LastTimeMs
		}
		return bySymbol[i].Symbol < bySymbol[j].Symbol
	})

	if len(equityCurve) == 0 {
		var walletPtr *float64
		if isLiveUnfiltered && acct.LastSyncAt > 0 {
			wVal := round4(acct.WalletBalanceUSD)
			walletPtr = &wVal
		}
		equityCurve = append(equityCurve, EquityPoint{
			Time:        time.Now().Unix(),
			BankrollUSD: round4(startEq),
			WalletUSD:   walletPtr,
		})
	}

	meanR, medianR := 0.0, 0.0
	if len(rValues) > 0 {
		sumR := 0.0
		for _, v := range rValues {
			sumR += v
		}
		meanR = round4(sumR / float64(len(rValues)))
		cp := append([]float64(nil), rValues...)
		sort.Float64s(cp)
		mid := len(cp) / 2
		if len(cp)%2 == 1 {
			medianR = round4(cp[mid])
		} else {
			medianR = round4((cp[mid-1] + cp[mid]) / 2)
		}
	}
	winRate := 0.0
	if len(closedTrades) > 0 {
		winRate = round4(float64(winCount) / float64(len(closedTrades)))
	}
	pf := 0.0
	if negPnL > 0 {
		pf = round4(posPnL / negPnL)
	} else if posPnL > 0 {
		pf = 99.0
	}

	rDist := RDistribution{
		Buckets:      buckets,
		TotalTrades:  len(closedTrades),
		WithoutStop:  withoutStop,
		MeanR:        meanR,
		MedianR:      medianR,
		WinRate:      winRate,
		ProfitFactor: pf,
	}

	// Filter gate annotations to match active source & filters before computing compliance.
	filteredAnns := make([]storage.GateAnnotation, 0, len(allAnnotations))
	if filters.source != "imported" {
		for _, a := range allAnnotations {
			if !statsTimeInRange(a.At*1000, filters) {
				continue
			}
			if a.TicketID != "" {
				if _, ok := filteredRowIDs[a.TicketID]; !ok {
					continue
				}
			} else if filters.symbol != "" || filters.direction != "" || filters.tag != "" {
				continue
			}
			filteredAnns = append(filteredAnns, a)
		}
	}
	gateCompliance := computeGateComplianceFromAnnotations(filteredAnns, filteredRows, unplannedCount)

	// Hourly UTC+8 breakdown.
	hourly := make([]HourlyBucket, 24)
	for h := 0; h < 24; h++ {
		acc := hourlyAcc[h]
		wr := 0.0
		if acc.count > 0 {
			wr = round4(float64(acc.wins) / float64(acc.count))
		}
		mr := 0.0
		if acc.rCount > 0 {
			mr = round4(acc.sumR / float64(acc.rCount))
		}
		probe := time.Date(2026, 1, 1, h, 0, 0, 0, loc)
		hourly[h] = HourlyBucket{
			Hour:           h,
			Label:          fmt.Sprintf("%02d:00", h),
			Count:          acc.count,
			Wins:           acc.wins,
			WinRate:        wr,
			NetPnLUSD:      round4(acc.netPnL),
			MeanR:          mr,
			InLiveWindow:   gcfg.InLiveWindow(probe),
			SampleTradeID:  acc.sampleTradeID,
			SampleSymbol:   acc.sampleSymbol,
			SampleTicketID: acc.sampleTicketID,
			SampleTS:       acc.sampleTS,
		}
	}

	buildTagRows := func(m map[string]*tagAcc) []TagMetricRow {
		out := make([]TagMetricRow, 0, len(m))
		for tag, acc := range m {
			wr := 0.0
			if acc.count > 0 {
				wr = round4(float64(acc.wins) / float64(acc.count))
			}
			mr := 0.0
			if acc.rCount > 0 {
				mr = round4(acc.sumR / float64(acc.rCount))
			}
			out = append(out, TagMetricRow{
				Tag:            tag,
				Count:          acc.count,
				Wins:           acc.wins,
				WinRate:        wr,
				NetPnLUSD:      round4(acc.netPnL),
				MeanR:          mr,
				SampleTicketID: acc.sampleTicketID,
				SampleTradeID:  acc.sampleTradeID,
				SampleSymbol:   acc.sampleSymbol,
				SampleTS:       acc.sampleTS,
			})
		}
		sort.Slice(out, func(i, j int) bool {
			if out[i].Count != out[j].Count {
				return out[i].Count > out[j].Count
			}
			ai := math.Abs(out[i].NetPnLUSD)
			aj := math.Abs(out[j].NetPnLUSD)
			if ai != aj {
				return ai > aj
			}
			return out[i].Tag < out[j].Tag
		})
		return out
	}

	tagBreakdown := TagBreakdown{
		SetupTags: buildTagRows(setupAcc),
		ErrorTags: buildTagRows(errorAcc),
		Grades:    buildTagRows(gradeAcc),
		Emotions:  buildTagRows(emotionAcc),
	}

	writeJSON(w, http.StatusOK, StatsPayload{
		Source:               filters.source,
		AvailableSymbols:     availableSymbols,
		AvailableTags:        availableTags,
		EquityCurve:          equityCurve,
		WalletReconciliation: reconciliation,
		Summary:              summary,
		RDistribution:        rDist,
		GateCompliance:       gateCompliance,
		HourlyUTC8:           hourly,
		TagBreakdown:         tagBreakdown,
		BySymbol:             bySymbol,
		TradesPage:           tradesPage,
	})
}

func computeGateComplianceFromAnnotations(anns []storage.GateAnnotation, rows []evaluation.TicketRow, unplannedCount int) GateComplianceReport {
	rep := GateComplianceReport{
		RejectionsByCode:    map[string]int{},
		UnplannedTradeCount: unplannedCount,
		ComplianceScore:     100,
	}
	rep.TotalAnnotations = len(anns)
	for _, a := range anns {
		for _, c := range a.Codes {
			rep.RejectionsByCode[c]++
		}
		if a.Override {
			rep.Overrides++
		}
	}
	for _, r := range rows {
		if r.Decision != types.DecisionAccepted || !r.HasOut {
			continue
		}
		openTS, endTS := r.Ticket.EntryTriggeredAt, r.Outcome.PathEndUnix
		if openTS == 0 || endTS == 0 {
			continue
		}
		exitReason := r.Outcome.ExitReason
		if exitReason == "" {
			exitReason = r.Ticket.ExitReason
		}
		touchedStop := r.Outcome.TouchedPresetStop || r.Outcome.StopHitFirst
		res := decision.AuditExit(decision.ExitAuditInput{
			TicketID:           r.Ticket.ID,
			HasValidTicket:     r.Ticket.ID != "",
			Symbol:             r.Ticket.Symbol,
			Direction:          r.Ticket.Direction,
			OpenedAt:           time.Unix(openTS, 0),
			ClosedAt:           time.Unix(endTS, 0),
			ExitReason:         exitReason,
			RealizedR:          r.Outcome.NetR,
			PresetStopPrice:    r.Ticket.RiskPlan.StopPrice,
			ExitPrice:          r.Outcome.ExitPrice,
			TouchedPresetStop:  touchedStop,
			FakeoutConfirmed:   r.Outcome.FakeoutConfirmed,
			MarketStressActive: r.Outcome.MarketStressActive,
			StructureIntact:    r.Outcome.StructureIntact,
		})
		switch {
		case res.IsViolation:
			rep.ScalpViolations++
		case res.Verdict == decision.VerdictProtectiveStopExempt:
			rep.ProtectiveStopExemptions++
		case res.Verdict == decision.VerdictEarlyProfitNote:
			rep.EarlyProfitNotes++
		}
	}
	penalty := float64(rep.Overrides*10 + rep.ScalpViolations*15 + rep.UnplannedTradeCount*15)
	bonus := float64(rep.ProtectiveStopExemptions * 2)
	score := math.Max(0, math.Min(100, 100-penalty+bonus))
	rep.ComplianceScore = round2(score)
	return rep
}

func round4(v float64) float64 {
	r := math.Round(v*10000) / 10000
	if r == 0 {
		return 0
	}
	return r
}
