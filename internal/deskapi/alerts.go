package deskapi

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

// CreatePriceAlertRequest is accepted by POST /api/v1/alerts.
type CreatePriceAlertRequest struct {
	Symbol      string  `json:"symbol"`
	Condition   string  `json:"condition"` // cross_above | cross_below
	TargetPrice float64 `json:"target_price"`
	Mode        string  `json:"mode,omitempty"`         // one_shot | cooldown
	CooldownSec int64   `json:"cooldown_sec,omitempty"` // default 300
	Note        string  `json:"note,omitempty"`
}

// UpdatePriceAlertRequest is accepted by PUT /api/v1/alerts/{id}.
type UpdatePriceAlertRequest struct {
	Condition   *string  `json:"condition,omitempty"`
	TargetPrice *float64 `json:"target_price,omitempty"`
	Mode        *string  `json:"mode,omitempty"`
	CooldownSec *int64   `json:"cooldown_sec,omitempty"`
	Active      *bool    `json:"active,omitempty"`
	Note        *string  `json:"note,omitempty"`
}

// PriceAlertTriggeredEvent is broadcast over /api/v1/ws when a price alert fires.
type PriceAlertTriggeredEvent struct {
	AlertID      int64   `json:"alert_id"`
	Symbol       string  `json:"symbol"`
	Condition    string  `json:"condition"`
	TargetPrice  float64 `json:"target_price"`
	TriggerPrice float64 `json:"trigger_price"`
	Mode         string  `json:"mode"`
	Active       bool    `json:"active"`
	Note         string  `json:"note,omitempty"`
	TriggeredAt  int64   `json:"triggered_at"`
	TriggerCount int64   `json:"trigger_count"`
}

type triggeredAlertPersist struct {
	id          int64
	triggeredAt int64
	deactivate  bool
}

// priceAlertEngine evaluates active price alerts strictly in memory on live ticker updates.
type priceAlertEngine struct {
	mu                sync.Mutex
	alertsBySymbol    map[string][]*cache.PriceAlert
	symbolByAlertID   map[int64]string
	lastPriceBySymbol map[string]float64
}

func newPriceAlertEngine() *priceAlertEngine {
	return &priceAlertEngine{
		alertsBySymbol:    make(map[string][]*cache.PriceAlert),
		symbolByAlertID:   make(map[int64]string),
		lastPriceBySymbol: make(map[string]float64),
	}
}

func (e *priceAlertEngine) load(alerts []cache.PriceAlert) {
	if e == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.alertsBySymbol = make(map[string][]*cache.PriceAlert)
	e.symbolByAlertID = make(map[int64]string)
	for i := range alerts {
		a := alerts[i]
		sym := canonicalSymbol(a.Symbol)
		if sym == "" {
			continue
		}
		a.Symbol = sym
		cp := a
		e.alertsBySymbol[sym] = append(e.alertsBySymbol[sym], &cp)
		e.symbolByAlertID[cp.ID] = sym
	}
}

func (e *priceAlertEngine) upsert(a cache.PriceAlert) {
	if e == nil {
		return
	}
	sym := canonicalSymbol(a.Symbol)
	if sym == "" {
		return
	}
	a.Symbol = sym
	e.mu.Lock()
	defer e.mu.Unlock()

	if prevSym, ok := e.symbolByAlertID[a.ID]; ok && prevSym != sym {
		e.removeLocked(prevSym, a.ID)
	}
	list := e.alertsBySymbol[sym]
	for i, existing := range list {
		if existing.ID == a.ID {
			cp := a
			list[i] = &cp
			e.symbolByAlertID[a.ID] = sym
			return
		}
	}
	cp := a
	e.alertsBySymbol[sym] = append(list, &cp)
	e.symbolByAlertID[a.ID] = sym
}

func (e *priceAlertEngine) remove(id int64) {
	if e == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	sym, ok := e.symbolByAlertID[id]
	if !ok {
		return
	}
	e.removeLocked(sym, id)
}

func (e *priceAlertEngine) removeLocked(sym string, id int64) {
	list := e.alertsBySymbol[sym]
	for i, existing := range list {
		if existing.ID == id {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	if len(list) == 0 {
		delete(e.alertsBySymbol, sym)
	} else {
		e.alertsBySymbol[sym] = list
	}
	delete(e.symbolByAlertID, id)
}

// evaluateTick checks all active alerts for symbol against [prevPrice -> price] in memory.
func (e *priceAlertEngine) evaluateTick(
	symbol string,
	price float64,
	nowSec int64,
) ([]PriceAlertTriggeredEvent, []triggeredAlertPersist) {
	if e == nil || math.IsNaN(price) || math.IsInf(price, 0) || price <= 0 {
		return nil, nil
	}
	sym := canonicalSymbol(symbol)
	if sym == "" {
		return nil, nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	prevPrice, hasPrev := e.lastPriceBySymbol[sym]
	e.lastPriceBySymbol[sym] = price
	if !hasPrev || prevPrice <= 0 {
		return nil, nil
	}

	alerts := e.alertsBySymbol[sym]
	if len(alerts) == 0 {
		return nil, nil
	}

	var events []PriceAlertTriggeredEvent
	var persists []triggeredAlertPersist
	for _, a := range alerts {
		if !a.Active || a.TargetPrice <= 0 {
			continue
		}
		crossed := false
		switch a.Condition {
		case "cross_above":
			crossed = prevPrice < a.TargetPrice && price >= a.TargetPrice
		case "cross_below":
			crossed = prevPrice > a.TargetPrice && price <= a.TargetPrice
		}
		if !crossed {
			continue
		}
		if a.Mode == "cooldown" {
			cd := a.CooldownSec
			if cd <= 0 {
				cd = 300
			}
			if a.LastTriggeredAt > 0 && nowSec-a.LastTriggeredAt < cd {
				continue
			}
		}

		deactivate := a.Mode != "cooldown"
		if deactivate {
			a.Active = false
		}
		a.LastTriggeredAt = nowSec
		a.TriggerCount++
		a.UpdatedAt = nowSec

		events = append(events, PriceAlertTriggeredEvent{
			AlertID:      a.ID,
			Symbol:       a.Symbol,
			Condition:    a.Condition,
			TargetPrice:  a.TargetPrice,
			TriggerPrice: price,
			Mode:         a.Mode,
			Active:       a.Active,
			Note:         a.Note,
			TriggeredAt:  nowSec,
			TriggerCount: a.TriggerCount,
		})
		persists = append(persists, triggeredAlertPersist{
			id:          a.ID,
			triggeredAt: nowSec,
			deactivate:  deactivate,
		})
	}
	return events, persists
}

func (s *Server) initPriceAlerts() {
	s.alertEngine = newPriceAlertEngine()
	if s.cache == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if alerts, err := s.cache.ListPriceAlerts(ctx, ""); err == nil {
		s.alertEngine.load(alerts)
	}
}

func (s *Server) evaluatePriceAlerts(symbol string, price float64, nowSec int64) {
	if s == nil || s.alertEngine == nil {
		return
	}
	events, persists := s.alertEngine.evaluateTick(symbol, price, nowSec)
	if len(events) == 0 {
		return
	}
	if s.cache != nil && len(persists) > 0 {
		go func(items []triggeredAlertPersist) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			for _, p := range items {
				_ = s.cache.RecordPriceAlertTriggered(ctx, p.id, p.triggeredAt, p.deactivate)
			}
		}(persists)
	}
	if s.wsHub != nil {
		for _, evt := range events {
			s.wsHub.broadcastDiscrete(map[string]any{
				"type":  "price_alert_triggered",
				"alert": evt,
			})
		}
	}
}

func validateAlertCondition(c string) (string, bool) {
	c = strings.ToLower(strings.TrimSpace(c))
	switch c {
	case "cross_above", "cross_below":
		return c, true
	default:
		return "", false
	}
}

func validateAlertMode(m string) (string, bool) {
	m = strings.ToLower(strings.TrimSpace(m))
	if m == "" {
		return "one_shot", true
	}
	switch m {
	case "one_shot", "cooldown":
		return m, true
	default:
		return "", false
	}
}

func (s *Server) handleListAlerts(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeJSON(w, http.StatusOK, []cache.PriceAlert{})
		return
	}
	sym := canonicalSymbol(r.URL.Query().Get("symbol"))
	list, err := s.cache.ListPriceAlerts(r.Context(), sym)
	if err != nil {
		slog.Error("deskapi: list price alerts failed", "symbol", sym, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to load price alerts", "CACHE_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleCreateAlert(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	var req CreatePriceAlertRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	req.Symbol = canonicalSymbol(req.Symbol)
	if req.Symbol == "" {
		writeError(w, http.StatusBadRequest, "symbol is required", "INVALID_SYMBOL")
		return
	}
	cond, ok := validateAlertCondition(req.Condition)
	if !ok {
		writeError(w, http.StatusBadRequest, "condition must be cross_above|cross_below", "INVALID_CONDITION")
		return
	}
	if math.IsNaN(req.TargetPrice) || math.IsInf(req.TargetPrice, 0) || req.TargetPrice <= 0 {
		writeError(w, http.StatusBadRequest, "target_price must be > 0", "INVALID_TARGET_PRICE")
		return
	}
	mode, ok := validateAlertMode(req.Mode)
	if !ok {
		writeError(w, http.StatusBadRequest, "mode must be one_shot|cooldown", "INVALID_MODE")
		return
	}
	cd := req.CooldownSec
	if cd <= 0 {
		cd = 300
	}
	item, err := s.cache.CreatePriceAlert(r.Context(), cache.PriceAlert{
		Symbol:      req.Symbol,
		Condition:   cond,
		TargetPrice: req.TargetPrice,
		Mode:        mode,
		CooldownSec: cd,
		Active:      true,
		Note:        strings.TrimSpace(req.Note),
	})
	if err != nil {
		slog.Error("deskapi: create price alert failed", "symbol", req.Symbol, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to save price alert", "CACHE_ERROR")
		return
	}
	if s.alertEngine != nil {
		s.alertEngine.upsert(item)
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) handleUpdateAlert(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid alert id", "INVALID_ID")
		return
	}
	var req UpdatePriceAlertRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	var patch cache.PriceAlertUpdate
	if req.Condition != nil {
		cond, ok := validateAlertCondition(*req.Condition)
		if !ok {
			writeError(w, http.StatusBadRequest, "condition must be cross_above|cross_below", "INVALID_CONDITION")
			return
		}
		patch.Condition = &cond
	}
	if req.TargetPrice != nil {
		if math.IsNaN(*req.TargetPrice) || math.IsInf(*req.TargetPrice, 0) || *req.TargetPrice <= 0 {
			writeError(w, http.StatusBadRequest, "target_price must be > 0", "INVALID_TARGET_PRICE")
			return
		}
		patch.TargetPrice = req.TargetPrice
	}
	if req.Mode != nil {
		mode, ok := validateAlertMode(*req.Mode)
		if !ok {
			writeError(w, http.StatusBadRequest, "mode must be one_shot|cooldown", "INVALID_MODE")
			return
		}
		patch.Mode = &mode
	}
	if req.CooldownSec != nil {
		cd := *req.CooldownSec
		if cd <= 0 {
			cd = 300
		}
		patch.CooldownSec = &cd
	}
	if req.Active != nil {
		patch.Active = req.Active
	}
	if req.Note != nil {
		trimmed := strings.TrimSpace(*req.Note)
		patch.Note = &trimmed
	}

	item, err := s.cache.UpdatePriceAlert(r.Context(), id, patch)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "alert not found", "NOT_FOUND")
			return
		}
		slog.Error("deskapi: update price alert failed", "id", id, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to update price alert", "CACHE_ERROR")
		return
	}
	if s.alertEngine != nil {
		s.alertEngine.upsert(item)
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleDeleteAlert(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid alert id", "INVALID_ID")
		return
	}
	if err := s.cache.DeletePriceAlert(r.Context(), id); err != nil {
		slog.Error("deskapi: delete price alert failed", "id", id, "err", err)
		writeError(w, http.StatusInternalServerError, "failed to delete price alert", "CACHE_ERROR")
		return
	}
	if s.alertEngine != nil {
		s.alertEngine.remove(id)
	}
	w.WriteHeader(http.StatusNoContent)
}
