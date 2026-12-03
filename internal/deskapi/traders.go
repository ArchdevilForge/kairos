package deskapi

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/exchange"
)

func (s *Server) handleListTraders(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	source := strings.TrimSpace(q.Get("source"))
	sortBy := strings.TrimSpace(q.Get("sort"))
	search := strings.TrimSpace(q.Get("q"))
	page, _ := strconv.Atoi(q.Get("page"))
	limit, _ := strconv.Atoi(q.Get("limit"))

	res, err := exchange.FetchPublicTraders(r.Context(), source, sortBy, search, page, limit)
	if err != nil && len(res.Traders) == 0 {
		writeError(w, http.StatusBadGateway, err.Error(), "TRADER_LIST_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleTraderRecords(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	source := strings.TrimSpace(q.Get("source"))
	id := strings.TrimSpace(q.Get("id"))
	name := strings.TrimSpace(q.Get("name"))
	symbol := strings.TrimSpace(q.Get("symbol"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	force := q.Get("force") == "1" || strings.EqualFold(q.Get("force"), "true")

	if source == "" || id == "" {
		writeError(w, http.StatusBadRequest, "source and id are required", "INVALID_PARAMS")
		return
	}

	res, err := exchange.FetchPublicTraderRecords(r.Context(), source, id, name, symbol, limit, force)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error(), "TRADER_RECORDS_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, res)
}
