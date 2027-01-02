package deskapi

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

func isValidJournalSubjectKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "trade", "position", "ticket", "delivery":
		return true
	default:
		return false
	}
}

type upsertJournalRequest struct {
	SubjectKind string          `json:"subject_kind"`
	SubjectID   string          `json:"subject_id"`
	Symbol      string          `json:"symbol,omitempty"`
	Notes       string          `json:"notes"`
	Checklist   map[string]bool `json:"checklist"`
	SetupTags   []string        `json:"setup_tags"`
	MistakeTags []string        `json:"mistake_tags"`
}

func (s *Server) handleListJournal(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	q := r.URL.Query()
	subjectKind := strings.ToLower(strings.TrimSpace(q.Get("subject_kind")))
	subjectID := strings.TrimSpace(q.Get("subject_id"))
	if subjectKind != "" && !isValidJournalSubjectKind(subjectKind) {
		writeError(w, http.StatusBadRequest, "invalid subject_kind", "INVALID_SUBJECT_KIND")
		return
	}
	entries, err := s.cache.ListTradeJournalEntries(r.Context(), subjectKind, subjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "JOURNAL_LIST_FAILED")
		return
	}
	if entries == nil {
		entries = []cache.TradeJournalEntry{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entries": entries,
	})
}

func (s *Server) handleUpsertJournal(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2*1024*1024)
	var req upsertJournalRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error(), "INVALID_JSON")
		return
	}
	kind := strings.ToLower(strings.TrimSpace(req.SubjectKind))
	if !isValidJournalSubjectKind(kind) {
		writeError(w, http.StatusBadRequest, "subject_kind must be trade, position, ticket, or delivery", "INVALID_SUBJECT_KIND")
		return
	}
	subjectID := strings.TrimSpace(req.SubjectID)
	if subjectID == "" {
		writeError(w, http.StatusBadRequest, "subject_id is required", "INVALID_SUBJECT_ID")
		return
	}

	saved, err := s.cache.UpsertTradeJournalEntry(r.Context(), cache.TradeJournalEntry{
		SubjectKind: kind,
		SubjectID:   subjectID,
		Symbol:      strings.TrimSpace(req.Symbol),
		Notes:       req.Notes,
		Checklist:   req.Checklist,
		SetupTags:   req.SetupTags,
		MistakeTags: req.MistakeTags,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "JOURNAL_SAVE_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entry": saved,
	})
}

func (s *Server) handleDeleteJournal(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	q := r.URL.Query()
	kind := strings.ToLower(strings.TrimSpace(q.Get("subject_kind")))
	subjectID := strings.TrimSpace(q.Get("subject_id"))
	if !isValidJournalSubjectKind(kind) {
		writeError(w, http.StatusBadRequest, "invalid subject_kind", "INVALID_SUBJECT_KIND")
		return
	}
	if subjectID == "" {
		writeError(w, http.StatusBadRequest, "subject_id is required", "INVALID_SUBJECT_ID")
		return
	}
	deleted, err := s.cache.DeleteTradeJournalEntry(r.Context(), kind, subjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "JOURNAL_DELETE_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"deleted": deleted,
	})
}

func (s *Server) handleExportJournal(w http.ResponseWriter, r *http.Request) {
	if s.cache == nil {
		writeError(w, http.StatusServiceUnavailable, "cache store unavailable", "CACHE_UNAVAILABLE")
		return
	}
	q := r.URL.Query()
	format := strings.ToLower(strings.TrimSpace(q.Get("format")))
	if format == "" {
		format = "json"
	}
	if format != "json" && format != "csv" {
		writeError(w, http.StatusBadRequest, "format must be json or csv", "INVALID_FORMAT")
		return
	}
	subjectKind := strings.ToLower(strings.TrimSpace(q.Get("subject_kind")))
	if subjectKind != "" && !isValidJournalSubjectKind(subjectKind) {
		writeError(w, http.StatusBadRequest, "invalid subject_kind", "INVALID_SUBJECT_KIND")
		return
	}

	entries, err := s.cache.ListTradeJournalEntries(r.Context(), subjectKind, "")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "JOURNAL_EXPORT_FAILED")
		return
	}
	if entries == nil {
		entries = []cache.TradeJournalEntry{}
	}

	if format == "csv" {
		var buf bytes.Buffer
		cw := csv.NewWriter(&buf)
		_ = cw.Write([]string{
			"subject_kind",
			"subject_id",
			"symbol",
			"notes",
			"checklist",
			"setup_tags",
			"mistake_tags",
			"created_at",
			"updated_at",
		})
		for _, e := range entries {
			checkedKeys := make([]string, 0, len(e.Checklist))
			for k, v := range e.Checklist {
				if v {
					checkedKeys = append(checkedKeys, k)
				}
			}
			sort.Strings(checkedKeys)
			_ = cw.Write([]string{
				e.SubjectKind,
				e.SubjectID,
				e.Symbol,
				e.Notes,
				strings.Join(checkedKeys, ";"),
				strings.Join(e.SetupTags, ";"),
				strings.Join(e.MistakeTags, ";"),
				strconv.FormatInt(e.CreatedAt, 10),
				strconv.FormatInt(e.UpdatedAt, 10),
			})
		}
		cw.Flush()
		if err := cw.Error(); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error(), "JOURNAL_CSV_FAILED")
			return
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="kairos-trade-journal.csv"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(buf.Bytes())
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="kairos-trade-journal.json"`)
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"exported_at": time.Now().Unix(),
		"count":       len(entries),
		"entries":     entries,
	})
}
