package deskapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/exchange"
)

type personalImportDeliveryItem struct {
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
	FeeUSD      any    `json:"fee_usd"`
	FundingUSD  any    `json:"funding_usd"`
	MarginMode  string `json:"margin_mode"`
}

type personalImportRequest struct {
	SourceLabel string                       `json:"source_label,omitempty"`
	Deliveries  []personalImportDeliveryItem `json:"deliveries"`
}

func personalTradeFingerprint(sym, side string, entryMs, exitMs int64, entryPx, exitPx, qty, pnl float64) string {
	raw := fmt.Sprintf("%s|%s|%d|%d|%.8f|%.8f|%.8f|%.8f",
		sym, side, entryMs, exitMs, entryPx, exitPx, qty, pnl,
	)
	sum := sha256.Sum256([]byte(raw))
	return "csvimp-" + hex.EncodeToString(sum[:8])
}

func (s *Server) handlePersonalImportCSV(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTraderImportBodyBytes)
	var req personalImportRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "import payload exceeds 8MB limit", "PAYLOAD_TOO_LARGE")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error(), "INVALID_JSON")
		return
	}
	if len(req.Deliveries) == 0 {
		writeError(w, http.StatusBadRequest, "deliveries must not be empty", "NO_VALID_DELIVERIES")
		return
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

	valid := make([]cache.SyncedTrade, 0, len(rows))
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
		if entryPx <= 0 || (closeSec > 0 && exitPx <= 0) {
			skipped++
			addWarn(fmt.Sprintf("row %d: entry_price and exit_price must be > 0", lineNo))
			continue
		}

		lev := parseImportFloat(item.Leverage)
		if lev <= 0 {
			lev = 1
		}
		qty := math.Abs(parseImportFloat(item.Size))
		margin := parseImportFloat(item.Margin)
		if margin <= 0 && qty > 0 {
			margin = (qty * entryPx) / lev
		}
		realizedPnL := parseImportFloat(item.RealizedPnL)
		feeUSD := math.Abs(parseImportFloat(item.FeeUSD))
		fundingUSD := parseImportFloat(item.FundingUSD)
		netPnL := realizedPnL - feeUSD + fundingUSD

		entryMs := openSec * 1000
		exitMs := closeSec * 1000
		status := "closed"
		if closeSec <= 0 {
			status = "open"
		}
		posSide := "LONG"
		if side == "short" {
			posSide = "SHORT"
		}
		marginMode := strings.ToLower(strings.TrimSpace(item.MarginMode))
		if marginMode != "isolated" && marginMode != "cross" {
			marginMode = "cross"
		}

		id := personalTradeFingerprint(sym, side, entryMs, exitMs, entryPx, exitPx, qty, realizedPnL)
		valid = append(valid, cache.SyncedTrade{
			Exchange:     cache.ImportedExchangeSource,
			ID:           id,
			Symbol:       sym,
			Direction:    side,
			PositionSide: posSide,
			MarginMode:   marginMode,
			Leverage:     lev,
			EntryPrice:   entryPx,
			ExitPrice:    exitPx,
			Qty:          qty,
			EntryTimeMs:  entryMs,
			ExitTimeMs:   exitMs,
			RealizedPnL:  realizedPnL,
			FeeUSD:       feeUSD,
			FundingUSD:   fundingUSD,
			NetPnL:       netPnL,
			Margin:       margin,
			Status:       status,
		})
	}

	if len(valid) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":    "no valid trades after normalization",
			"code":     "NO_VALID_DELIVERIES",
			"skipped":  skipped,
			"warnings": warnings,
		})
		return
	}

	inserted, duplicates, err := s.cache.UpsertImportedSyncedTrades(r.Context(), valid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "PERSONAL_IMPORT_FAILED")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":           true,
		"source":       cache.ImportedExchangeSource,
		"source_label": strings.TrimSpace(req.SourceLabel),
		"inserted":     inserted,
		"duplicates":   duplicates,
		"skipped":      skipped,
		"total":        len(valid),
		"warnings":     warnings,
	})
}
