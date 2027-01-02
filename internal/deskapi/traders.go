package deskapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
)

const (
	traderListFreshTTL       = 10 * time.Minute
	traderRecordsFreshTTL    = 3 * time.Minute
	traderRefreshTimeout     = 12 * time.Second
	maxTraderImportBodyBytes = 8 * 1024 * 1024
	maxImportedDeliveries    = 10000
	maxImportWarnings        = 50
	maxTraderRecMemEntries   = 64
)

type traderListMemEntry struct {
	res       exchange.TraderListResult
	fetchedAt int64
}

type traderRecMemEntry struct {
	res       exchange.TraderRecordsResult
	fetchedAt int64
	lastUsed  uint64
}

func normalizeTraderListSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "all":
		return "all"
	case "snapshot":
		return "snapshot"
	case "imported":
		return "imported"
	case "binance", "bn":
		return "binance"
	case "okx", "okex":
		return "okx"
	case "hyperliquid", "hl":
		return "hyperliquid"
	default:
		return "all"
	}
}

func normalizePublicSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "binance", "bn":
		return "binance"
	case "okx", "okex":
		return "okx"
	case "hyperliquid", "hl":
		return "hyperliquid"
	default:
		return ""
	}
}

func traderListCacheKey(normSrc string) string {
	return "list:v1:" + normSrc
}

func (s *Server) getTraderListMem(key string) (exchange.TraderListResult, int64, bool) {
	s.tradersMu.Lock()
	defer s.tradersMu.Unlock()
	ent, ok := s.traderListMem[key]
	if !ok {
		return exchange.TraderListResult{}, 0, false
	}
	cp := ent.res
	cp.Traders = append([]exchange.TraderProfile(nil), ent.res.Traders...)
	cp.Warnings = append([]string(nil), ent.res.Warnings...)
	return cp, ent.fetchedAt, true
}

func (s *Server) putTraderListMem(key string, res exchange.TraderListResult) {
	cp := res
	cp.Traders = append([]exchange.TraderProfile(nil), res.Traders...)
	cp.Warnings = append([]string(nil), res.Warnings...)
	cp.Cached = false
	cp.Stale = false
	s.tradersMu.Lock()
	if s.traderListMem == nil {
		s.traderListMem = make(map[string]traderListMemEntry)
	}
	s.traderListMem[key] = traderListMemEntry{res: cp, fetchedAt: res.FetchedAt}
	s.tradersMu.Unlock()
}

func (s *Server) getTraderRecMem(traderID string) (exchange.TraderRecordsResult, int64, bool) {
	s.tradersMu.Lock()
	defer s.tradersMu.Unlock()
	ent, ok := s.traderRecMem[traderID]
	if !ok {
		return exchange.TraderRecordsResult{}, 0, false
	}
	s.traderRecSeq++
	ent.lastUsed = s.traderRecSeq
	s.traderRecMem[traderID] = ent
	cp := ent.res
	cp.Deliveries = append([]exchange.TraderDelivery(nil), ent.res.Deliveries...)
	cp.Positions = append([]exchange.TraderLivePosition(nil), ent.res.Positions...)
	return cp, ent.fetchedAt, true
}

func (s *Server) putTraderRecMem(traderID string, res exchange.TraderRecordsResult) {
	cp := res
	cp.Deliveries = append([]exchange.TraderDelivery(nil), res.Deliveries...)
	cp.Positions = append([]exchange.TraderLivePosition(nil), res.Positions...)
	cp.Cached = false
	cp.Stale = false
	s.tradersMu.Lock()
	if s.traderRecMem == nil {
		s.traderRecMem = make(map[string]traderRecMemEntry, maxTraderRecMemEntries)
	}
	if _, exists := s.traderRecMem[traderID]; !exists && len(s.traderRecMem) >= maxTraderRecMemEntries {
		var oldestKey string
		var oldestSeq uint64
		first := true
		for k, v := range s.traderRecMem {
			if first || v.lastUsed < oldestSeq {
				oldestKey = k
				oldestSeq = v.lastUsed
				first = false
			}
		}
		if !first {
			delete(s.traderRecMem, oldestKey)
		}
	}
	s.traderRecSeq++
	s.traderRecMem[traderID] = traderRecMemEntry{
		res:       cp,
		fetchedAt: res.FetchedAt,
		lastUsed:  s.traderRecSeq,
	}
	s.tradersMu.Unlock()
}

func (s *Server) loadImportedProfiles(ctx context.Context) []exchange.TraderProfile {
	if s.cache == nil {
		return nil
	}
	rows, err := s.cache.ListImportedTraders(ctx)
	if err != nil || len(rows) == 0 {
		return nil
	}
	out := make([]exchange.TraderProfile, 0, len(rows))
	for _, r := range rows {
		var p exchange.TraderProfile
		if err := json.Unmarshal([]byte(r.ProfileJSON), &p); err != nil {
			continue
		}
		if p.ID == "" {
			p.ID = r.ID
		}
		if p.Source == "" {
			p.Source = "imported"
		}
		if p.Nickname == "" {
			p.Nickname = r.Nickname
		}
		out = append(out, p)
	}
	return out
}

func (s *Server) persistTraderList(ctx context.Context, cacheKey, source string, res exchange.TraderListResult) {
	if len(res.Traders) == 0 {
		return
	}
	s.putTraderListMem(cacheKey, res)
	if s.cache == nil {
		return
	}
	raw, err := json.Marshal(res)
	if err != nil {
		return
	}
	_ = s.cache.UpsertTraderListCache(ctx, cache.TraderListCacheRow{
		CacheKey:    cacheKey,
		Source:      source,
		PayloadJSON: string(raw),
		FetchedAt:   res.FetchedAt,
	})
}

func (s *Server) persistTraderRecords(ctx context.Context, traderID, source, externalID string, res exchange.TraderRecordsResult) {
	s.putTraderRecMem(traderID, res)
	if s.cache == nil {
		return
	}
	raw, err := json.Marshal(res)
	if err != nil {
		return
	}
	_ = s.cache.UpsertTraderRecordsCache(ctx, cache.TraderRecordsCacheRow{
		TraderID:    traderID,
		Source:      source,
		ExternalID:  externalID,
		PayloadJSON: string(raw),
		FetchedAt:   res.FetchedAt,
	})
}

func (s *Server) refreshTraderListAsync(normSrc, cacheKey string) {
	if s.bgCtx == nil || s.bgCtx.Err() != nil {
		return
	}
	s.tradersMu.Lock()
	if s.traderListInFlight == nil {
		s.traderListInFlight = make(map[string]bool)
	}
	if s.traderListInFlight[cacheKey] {
		s.tradersMu.Unlock()
		return
	}
	s.traderListInFlight[cacheKey] = true
	s.bgWG.Add(1)
	s.tradersMu.Unlock()

	go func() {
		defer func() {
			s.tradersMu.Lock()
			delete(s.traderListInFlight, cacheKey)
			s.tradersMu.Unlock()
			s.bgWG.Done()
		}()
		ctx, cancel := context.WithTimeout(s.bgCtx, traderRefreshTimeout)
		defer cancel()
		res, err := exchange.FetchPublicTradersFresh(ctx, normSrc, "roi", "", 1, 200)
		if err != nil && len(res.Traders) == 0 {
			return
		}
		if len(res.Traders) > 0 {
			s.persistTraderList(s.bgCtx, cacheKey, normSrc, res)
		}
	}()
}

func (s *Server) refreshTraderRecordsAsync(normSrc, externalID, traderName, traderID string) {
	if s.bgCtx == nil || s.bgCtx.Err() != nil {
		return
	}
	s.tradersMu.Lock()
	if s.traderRecInFlight == nil {
		s.traderRecInFlight = make(map[string]bool)
	}
	if s.traderRecInFlight[traderID] {
		s.tradersMu.Unlock()
		return
	}
	s.traderRecInFlight[traderID] = true
	s.bgWG.Add(1)
	s.tradersMu.Unlock()

	go func() {
		defer func() {
			s.tradersMu.Lock()
			delete(s.traderRecInFlight, traderID)
			s.tradersMu.Unlock()
			s.bgWG.Done()
		}()
		ctx, cancel := context.WithTimeout(s.bgCtx, traderRefreshTimeout)
		defer cancel()
		res, err := exchange.FetchPublicTraderRecords(ctx, normSrc, externalID, traderName, "", 120, true)
		if err != nil {
			return
		}
		s.persistTraderRecords(s.bgCtx, traderID, normSrc, externalID, res)
	}()
}

func (s *Server) loadCachedPublicList(ctx context.Context, normSrc, cacheKey string) (res exchange.TraderListResult, fetchedAt int64, cached bool, fromBundle bool) {
	if mem, ts, ok := s.getTraderListMem(cacheKey); ok && len(mem.Traders) > 0 {
		return mem, ts, true, false
	}
	if s.cache != nil {
		if row, ok, err := s.cache.GetTraderListCache(ctx, cacheKey); err == nil && ok && row.PayloadJSON != "" {
			var parsed exchange.TraderListResult
			if json.Unmarshal([]byte(row.PayloadJSON), &parsed) == nil && len(parsed.Traders) > 0 {
				if parsed.FetchedAt <= 0 {
					parsed.FetchedAt = row.FetchedAt
				}
				s.putTraderListMem(cacheKey, parsed)
				return parsed, parsed.FetchedAt, true, false
			}
		}
	}
	bundled := exchange.BundledTraderList(normSrc)
	if len(bundled.Traders) > 0 {
		return bundled, bundled.FetchedAt, true, true
	}
	return exchange.TraderListResult{Source: normSrc}, 0, false, false
}

func (s *Server) handleListTraders(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	normSrc := normalizeTraderListSource(q.Get("source"))
	sortBy := strings.ToLower(strings.TrimSpace(q.Get("sort")))
	if sortBy == "" {
		sortBy = "roi"
	}
	search := strings.TrimSpace(q.Get("q"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 200 {
		limit = 60
	}
	force := q.Get("force") == "1" || strings.EqualFold(q.Get("force"), "true")

	var merged []exchange.TraderProfile
	var warnings []string
	var fetchedAt int64
	usedCache := false
	isStale := false

	// Always include immutable bundled historical snapshots first (never overwritten by SWR).
	if staticProfiles := exchange.BundledStaticTraderProfiles(normSrc); len(staticProfiles) > 0 {
		merged = append(merged, staticProfiles...)
		usedCache = true
		if fetchedAt == 0 {
			fetchedAt = time.Now().Unix()
		}
	}

	if normSrc == "all" || normSrc == "imported" {
		merged = append(merged, s.loadImportedProfiles(ctx)...)
		fetchedAt = time.Now().Unix()
	}

	if normSrc != "imported" && normSrc != "snapshot" {
		cacheKey := traderListCacheKey(normSrc)
		if force {
			fetchCtx, cancel := context.WithTimeout(ctx, traderRefreshTimeout)
			live, err := exchange.FetchPublicTradersFresh(fetchCtx, normSrc, "roi", "", 1, 200)
			cancel()
			if err == nil && len(live.Traders) > 0 {
				s.persistTraderList(ctx, cacheKey, normSrc, live)
				merged = append(merged, live.Traders...)
				warnings = append(warnings, live.Warnings...)
				fetchedAt = live.FetchedAt
			} else {
				if err != nil {
					warnings = append(warnings, err.Error())
				} else {
					warnings = append(warnings, live.Warnings...)
				}
				cachedRes, ts, hasCached, _ := s.loadCachedPublicList(ctx, normSrc, cacheKey)
				if hasCached && len(cachedRes.Traders) > 0 {
					merged = append(merged, cachedRes.Traders...)
					fetchedAt = ts
					usedCache = true
					isStale = true
				} else if len(merged) == 0 {
					msg := "failed to fetch traders"
					if len(warnings) > 0 {
						msg = strings.Join(warnings, "; ")
					}
					writeError(w, http.StatusBadGateway, msg, "TRADER_LIST_FAILED")
					return
				}
			}
		} else {
			cachedRes, ts, hasCached, fromBundle := s.loadCachedPublicList(ctx, normSrc, cacheKey)
			if hasCached && len(cachedRes.Traders) > 0 {
				merged = append(merged, cachedRes.Traders...)
				warnings = append(warnings, cachedRes.Warnings...)
				fetchedAt = ts
				usedCache = true
				isStale = fromBundle || ts <= 0 || time.Since(time.Unix(ts, 0)) > traderListFreshTTL
				if isStale {
					s.refreshTraderListAsync(normSrc, cacheKey)
				}
			} else {
				// True cold miss (no memory, SQLite, or bundled snapshot for this source).
				fetchCtx, cancel := context.WithTimeout(ctx, traderRefreshTimeout)
				live, err := exchange.FetchPublicTradersFresh(fetchCtx, normSrc, "roi", "", 1, 200)
				cancel()
				if err != nil && len(live.Traders) == 0 && len(merged) == 0 {
					writeError(w, http.StatusBadGateway, err.Error(), "TRADER_LIST_FAILED")
					return
				}
				if len(live.Traders) > 0 {
					s.persistTraderList(ctx, cacheKey, normSrc, live)
					merged = append(merged, live.Traders...)
					fetchedAt = live.FetchedAt
				}
				warnings = append(warnings, live.Warnings...)
			}
		}
	}

	// Deduplicate by trader ID (preserving imported rows first).
	seen := make(map[string]struct{}, len(merged))
	deduped := make([]exchange.TraderProfile, 0, len(merged))
	lq := strings.ToLower(search)
	for _, t := range merged {
		if t.ID == "" {
			continue
		}
		if _, dup := seen[t.ID]; dup {
			continue
		}
		seen[t.ID] = struct{}{}
		if lq != "" {
			if !strings.Contains(strings.ToLower(t.Nickname), lq) &&
				!strings.Contains(strings.ToLower(t.ExternalID), lq) &&
				!strings.Contains(strings.ToLower(t.ID), lq) {
				continue
			}
		}
		deduped = append(deduped, t)
	}

	exchange.SortTraderProfiles(deduped, sortBy)
	if sortBy == "roi" {
		// Keep default pinned historical snapshots first in default leaderboard order.
		pinned := make([]exchange.TraderProfile, 0, 2)
		rest := make([]exchange.TraderProfile, 0, len(deduped))
		for _, t := range deduped {
			if t.Pinned {
				pinned = append(pinned, t)
			} else {
				rest = append(rest, t)
			}
		}
		if len(pinned) > 0 {
			combined := make([]exchange.TraderProfile, 0, len(pinned)+len(rest))
			combined = append(combined, pinned...)
			combined = append(combined, rest...)
			deduped = combined
		}
	}
	total := len(deduped)
	if len(deduped) > limit {
		deduped = deduped[:limit]
	}

	writeJSON(w, http.StatusOK, exchange.TraderListResult{
		Traders:   deduped,
		Total:     total,
		Source:    normSrc,
		Warnings:  warnings,
		FetchedAt: fetchedAt,
		Cached:    usedCache,
		Stale:     isStale,
	})
}

func filterTraderRecords(base exchange.TraderRecordsResult, symbolFilter string, limit int) exchange.TraderRecordsResult {
	normSym := exchange.NormalizeSwapSymbol(symbolFilter)
	out := exchange.TraderRecordsResult{
		TraderID:   base.TraderID,
		Source:     base.Source,
		ExternalID: base.ExternalID,
		Deliveries: make([]exchange.TraderDelivery, 0, min(len(base.Deliveries), max(limit, 1))),
		Positions:  make([]exchange.TraderLivePosition, 0, len(base.Positions)),
		Hidden:     base.Hidden,
		FetchedAt:  base.FetchedAt,
		Cached:     base.Cached,
		Stale:      base.Stale,
	}
	for _, d := range base.Deliveries {
		if normSym != "" && d.Symbol != normSym {
			continue
		}
		out.Deliveries = append(out.Deliveries, d)
		if limit > 0 && len(out.Deliveries) >= limit {
			break
		}
	}
	for _, p := range base.Positions {
		if normSym != "" && p.Symbol != normSym {
			continue
		}
		out.Positions = append(out.Positions, p)
	}
	return out
}

func (s *Server) loadCachedPublicRecords(ctx context.Context, traderID string) (res exchange.TraderRecordsResult, fetchedAt int64, ok bool, fromBundle bool) {
	if mem, ts, hit := s.getTraderRecMem(traderID); hit {
		return mem, ts, true, false
	}
	if s.cache != nil {
		if row, hit, err := s.cache.GetTraderRecordsCache(ctx, traderID); err == nil && hit && row.PayloadJSON != "" {
			var parsed exchange.TraderRecordsResult
			if json.Unmarshal([]byte(row.PayloadJSON), &parsed) == nil {
				if parsed.FetchedAt <= 0 {
					parsed.FetchedAt = row.FetchedAt
				}
				s.putTraderRecMem(traderID, parsed)
				return parsed, parsed.FetchedAt, true, false
			}
		}
	}
	if bundled, hit := exchange.BundledTraderRecords(traderID); hit {
		return bundled, bundled.FetchedAt, true, true
	}
	return exchange.TraderRecordsResult{}, 0, false, false
}

func (s *Server) handleTraderRecords(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	rawSource := strings.TrimSpace(q.Get("source"))
	rawID := strings.TrimSpace(q.Get("id"))
	name := strings.TrimSpace(q.Get("name"))
	symbol := strings.TrimSpace(q.Get("symbol"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	force := q.Get("force") == "1" || strings.EqualFold(q.Get("force"), "true")

	if rawID == "" {
		writeError(w, http.StatusBadRequest, "id is required", "INVALID_PARAMS")
		return
	}

	// Immutable embedded historical snapshots are always served directly and never refreshed by live SWR.
	if strings.EqualFold(rawSource, "snapshot") || exchange.IsBundledStaticTrader(rawID) {
		base, ok := exchange.BundledStaticTraderRecords(rawID)
		if !ok {
			writeError(w, http.StatusNotFound, "snapshot trader not found", "NOT_FOUND")
			return
		}
		if limit <= 0 || limit > maxImportedDeliveries {
			limit = len(base.Deliveries)
		}
		writeJSON(w, http.StatusOK, filterTraderRecords(base, symbol, limit))
		return
	}

	if strings.EqualFold(rawSource, "imported") || strings.HasPrefix(rawID, "imp-") {
		if s.cache == nil {
			writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
			return
		}
		impID := strings.TrimPrefix(rawID, "imported:")
		row, ok, err := s.cache.GetImportedTrader(ctx, impID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error(), "IMPORT_READ_FAILED")
			return
		}
		if !ok {
			writeError(w, http.StatusNotFound, "imported trader not found", "NOT_FOUND")
			return
		}
		var profile exchange.TraderProfile
		_ = json.Unmarshal([]byte(row.ProfileJSON), &profile)
		var deliveries []exchange.TraderDelivery
		if err := json.Unmarshal([]byte(row.DeliveriesJSON), &deliveries); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error(), "IMPORT_DECODE_FAILED")
			return
		}
		if limit <= 0 || limit > maxImportedDeliveries {
			limit = maxImportedDeliveries
		}
		base := exchange.TraderRecordsResult{
			TraderID:   row.ID,
			Source:     "imported",
			ExternalID: profile.ExternalID,
			Deliveries: deliveries,
			Positions:  []exchange.TraderLivePosition{},
			Hidden:     len(deliveries) == 0,
			FetchedAt:  row.UpdatedAt,
		}
		writeJSON(w, http.StatusOK, filterTraderRecords(base, symbol, limit))
		return
	}

	normSrc := normalizePublicSource(rawSource)
	if normSrc == "" {
		writeError(w, http.StatusBadRequest, "source and id are required", "INVALID_PARAMS")
		return
	}
	externalID := strings.TrimPrefix(rawID, normSrc+":")
	if externalID == "" {
		writeError(w, http.StatusBadRequest, "id is required", "INVALID_PARAMS")
		return
	}
	traderID := normSrc + ":" + externalID
	if normSrc == "hyperliquid" {
		traderID = normSrc + ":" + strings.ToLower(externalID)
		externalID = strings.ToLower(externalID)
	}
	if limit <= 0 || limit > 120 {
		limit = 80
	}

	if !force {
		if base, ts, ok, fromBundle := s.loadCachedPublicRecords(ctx, traderID); ok {
			isStale := fromBundle || ts <= 0 || time.Since(time.Unix(ts, 0)) > traderRecordsFreshTTL
			if isStale {
				s.refreshTraderRecordsAsync(normSrc, externalID, name, traderID)
			}
			base.Cached = true
			base.Stale = isStale
			writeJSON(w, http.StatusOK, filterTraderRecords(base, symbol, limit))
			return
		}
	}

	fetchCtx, cancel := context.WithTimeout(ctx, traderRefreshTimeout)
	res, err := exchange.FetchPublicTraderRecords(fetchCtx, normSrc, externalID, name, "", 120, force)
	cancel()
	if err != nil {
		if force {
			if base, _, ok, _ := s.loadCachedPublicRecords(ctx, traderID); ok {
				base.Cached = true
				base.Stale = true
				writeJSON(w, http.StatusOK, filterTraderRecords(base, symbol, limit))
				return
			}
		}
		writeError(w, http.StatusBadGateway, err.Error(), "TRADER_RECORDS_FAILED")
		return
	}
	s.persistTraderRecords(ctx, traderID, normSrc, externalID, res)
	writeJSON(w, http.StatusOK, filterTraderRecords(res, symbol, limit))
}

// --- Local Import / Delete ---

type importTraderRequest struct {
	Nickname   string               `json:"nickname"`
	ExternalID string               `json:"external_id"`
	Deliveries []importDeliveryItem `json:"deliveries"`
}

type importDeliveryItem struct {
	Symbol      string `json:"symbol"`
	Side        string `json:"side"`
	OpenTime    any    `json:"open_time"`
	CloseTime   any    `json:"close_time"`
	EntryPrice  any    `json:"entry_price"`
	ExitPrice   any    `json:"exit_price"`
	Leverage    any    `json:"leverage"`
	Size        any    `json:"size"`
	Margin      any    `json:"margin"`
	RealizedPnL any    `json:"realized_pnl"`
	ROIPct      any    `json:"roi_pct"`
}

func (s *Server) handleImportTrader(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTraderImportBodyBytes)
	var req importTraderRequest
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(&req); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "import payload exceeds 8MB limit", "PAYLOAD_TOO_LARGE")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error(), "INVALID_JSON")
		return
	}

	nickname := strings.TrimSpace(req.Nickname)
	if nickname == "" {
		writeError(w, http.StatusBadRequest, "nickname is required", "INVALID_NICKNAME")
		return
	}
	if len(req.Deliveries) == 0 {
		writeError(w, http.StatusBadRequest, "deliveries must not be empty", "NO_VALID_DELIVERIES")
		return
	}

	randBytes := make([]byte, 8)
	_, _ = rand.Read(randBytes)
	traderID := "imp-" + hex.EncodeToString(randBytes)
	extID := strings.TrimSpace(req.ExternalID)
	if extID == "" {
		extID = traderID
	}

	warnings := make([]string, 0)
	addWarn := func(msg string) {
		if len(warnings) < maxImportWarnings {
			warnings = append(warnings, msg)
		}
	}

	rows := req.Deliveries
	skipped := 0
	if len(rows) > maxImportedDeliveries {
		extra := len(rows) - maxImportedDeliveries
		skipped += extra
		addWarn(fmt.Sprintf("truncated %d rows beyond %d limit", extra, maxImportedDeliveries))
		rows = rows[:maxImportedDeliveries]
	}

	valid := make([]exchange.TraderDelivery, 0, len(rows))
	var (
		totalPnL    float64
		totalMargin float64
		roiSum      float64
		wins        int
		minOpen     int64
		maxEnd      int64
	)

	for i, item := range rows {
		lineNo := i + 1
		sym := exchange.NormalizeSwapSymbol(item.Symbol)
		if sym == "" {
			skipped++
			addWarn(fmt.Sprintf("row %d: invalid symbol %q", lineNo, item.Symbol))
			continue
		}
		side := normalizeImportSide(item.Side)
		if side == "" {
			skipped++
			addWarn(fmt.Sprintf("row %d: invalid side %q", lineNo, item.Side))
			continue
		}
		openSec := parseImportEpochSec(item.OpenTime)
		if openSec <= 0 {
			skipped++
			addWarn(fmt.Sprintf("row %d: invalid open_time", lineNo))
			continue
		}
		closeSec := parseImportEpochSec(item.CloseTime)
		entryPx := parseImportFloat(item.EntryPrice)
		exitPx := parseImportFloat(item.ExitPrice)
		if entryPx <= 0 || exitPx <= 0 {
			skipped++
			addWarn(fmt.Sprintf("row %d: entry_price and exit_price must be > 0", lineNo))
			continue
		}

		lev := parseImportFloat(item.Leverage)
		if lev <= 0 {
			lev = 1
		}
		size := math.Abs(parseImportFloat(item.Size))
		margin := parseImportFloat(item.Margin)
		if margin <= 0 && size > 0 {
			margin = (size * entryPx) / lev
		}
		pnl := parseImportFloat(item.RealizedPnL)

		roiPct, hasROI := parseImportFloatOptional(item.ROIPct)
		if !hasROI {
			switch {
			case margin > 0:
				roiPct = (pnl / margin) * 100.0
			case side == "long":
				roiPct = ((exitPx - entryPx) / entryPx) * 100.0 * lev
			default:
				roiPct = ((entryPx - exitPx) / entryPx) * 100.0 * lev
			}
		}

		status := "closed"
		if closeSec <= 0 {
			status = "open"
		}
		if minOpen == 0 || openSec < minOpen {
			minOpen = openSec
		}
		endSec := closeSec
		if endSec <= 0 {
			endSec = openSec
		}
		if endSec > maxEnd {
			maxEnd = endSec
		}

		totalPnL += pnl
		if margin > 0 {
			totalMargin += margin
		}
		roiSum += roiPct
		if pnl > 0 {
			wins++
		}

		valid = append(valid, exchange.TraderDelivery{
			ID:          fmt.Sprintf("%s-%d", traderID, len(valid)+1),
			TraderID:    traderID,
			TraderName:  nickname,
			Source:      "imported",
			Symbol:      sym,
			Side:        side,
			OpenTime:    openSec,
			CloseTime:   closeSec,
			EntryPrice:  entryPx,
			ExitPrice:   exitPx,
			Leverage:    lev,
			Size:        size,
			Margin:      margin,
			RealizedPnL: pnl,
			ROIPct:      roiPct,
			Status:      status,
		})
	}

	if len(valid) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":    "no valid deliveries after normalization",
			"code":     "NO_VALID_DELIVERIES",
			"skipped":  skipped,
			"warnings": warnings,
		})
		return
	}

	sort.SliceStable(valid, func(i, j int) bool {
		ti, tj := valid[i].CloseTime, valid[j].CloseTime
		if ti <= 0 {
			ti = valid[i].OpenTime
		}
		if tj <= 0 {
			tj = valid[j].OpenTime
		}
		if ti != tj {
			return ti > tj
		}
		return valid[i].OpenTime > valid[j].OpenTime
	})

	totalROI := roiSum
	if totalMargin > 0 {
		totalROI = (totalPnL / totalMargin) * 100.0
	}
	winRate := (float64(wins) / float64(len(valid))) * 100.0
	leadDays := 0
	if maxEnd > minOpen && minOpen > 0 {
		leadDays = int((maxEnd - minOpen) / 86400)
	}

	profile := exchange.TraderProfile{
		ID:         traderID,
		Source:     "imported",
		ExternalID: extID,
		Nickname:   nickname,
		ROI30d:     totalROI,
		PnL30d:     totalPnL,
		WinRate:    winRate,
		LeadDays:   leadDays,
	}

	profRaw, err := json.Marshal(profile)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "IMPORT_ENCODE_FAILED")
		return
	}
	delRaw, err := json.Marshal(valid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "IMPORT_ENCODE_FAILED")
		return
	}

	now := time.Now().Unix()
	if err := s.cache.UpsertImportedTrader(r.Context(), cache.ImportedTraderRow{
		ID:             traderID,
		Nickname:       nickname,
		ProfileJSON:    string(profRaw),
		DeliveriesJSON: string(delRaw),
		CreatedAt:      now,
		UpdatedAt:      now,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "IMPORT_SAVE_FAILED")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"trader":   profile,
		"count":    len(valid),
		"skipped":  skipped,
		"warnings": warnings,
	})
}

func (s *Server) handleDeleteImportedTrader(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !isSafeImportedID(id) {
		writeError(w, http.StatusBadRequest, "invalid imported trader id", "INVALID_ID")
		return
	}
	deleted, err := s.cache.DeleteImportedTrader(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "DELETE_FAILED")
		return
	}
	if !deleted {
		writeError(w, http.StatusNotFound, "imported trader not found", "NOT_FOUND")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

func isSafeImportedID(id string) bool {
	if !strings.HasPrefix(id, "imp-") || len(id) <= 4 || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func normalizeImportSide(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch s {
	case "long", "buy", "做多", "多", "open_long", "close_long", "b":
		return "long"
	case "short", "sell", "做空", "空", "open_short", "close_short", "s":
		return "short"
	default:
		return ""
	}
}

func parseImportFloat(raw any) float64 {
	v, _ := parseImportFloatOptional(raw)
	return v
}

func parseImportFloatOptional(raw any) (float64, bool) {
	if raw == nil {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return 0, false
		}
		return v, true
	case int64:
		return float64(v), true
	case int:
		return float64(v), true
	case json.Number:
		f, err := v.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	case string:
		s := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(v), "%"))
		s = strings.ReplaceAll(s, ",", "")
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func parseImportEpochSec(raw any) int64 {
	if raw == nil {
		return 0
	}
	var ts int64
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
			return 0
		}
		ts = int64(v)
	case int64:
		ts = v
	case json.Number:
		if i, err := v.Int64(); err == nil {
			ts = i
		} else if f, err := v.Float64(); err == nil && f > 0 {
			ts = int64(f)
		}
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil && f > 0 {
			ts = int64(f)
		} else {
			for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05", "2006-01-02T15:04:05", "2006-01-02"} {
				if t, err := time.Parse(layout, s); err == nil {
					ts = t.Unix()
					break
				}
			}
		}
	}
	if ts <= 0 {
		return 0
	}
	if ts > 1e12 {
		ts /= 1000
	}
	return ts
}
