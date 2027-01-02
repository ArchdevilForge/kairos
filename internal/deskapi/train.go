package deskapi

import (
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/trainer"
)

func sanitizeTrainerError(err error, fallback string) string {
	switch {
	case errors.Is(err, trainer.ErrInvalidPackID):
		return "invalid pack_id"
	case errors.Is(err, fs.ErrNotExist):
		return "training pack not found"
	default:
		return fallback
	}
}

// SetTrainerService replaces the server's trainer service (primarily for tests with custom pack dirs).
func (s *Server) SetTrainerService(svc *trainer.Service) {
	if s != nil && svc != nil {
		s.trainer = svc
	}
}

func (s *Server) registerTrainRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/train/packs", s.handleTrainListPacks)
	mux.HandleFunc("POST /api/v1/train/packs/bootstrap", s.handleTrainBootstrapPack)
	mux.HandleFunc("POST /api/v1/train/session", s.handleTrainCreateSession)
	mux.HandleFunc("GET /api/v1/train/session/{id}", s.handleTrainGetSession)
	mux.HandleFunc("POST /api/v1/train/next", s.handleTrainNext)
	mux.HandleFunc("POST /api/v1/train/stage", s.handleTrainStage)
	mux.HandleFunc("POST /api/v1/train/risk-preview", s.handleTrainRiskPreview)
	mux.HandleFunc("POST /api/v1/train/commit", s.handleTrainCommit)
	mux.HandleFunc("POST /api/v1/train/reveal", s.handleTrainReveal)
	mux.HandleFunc("POST /api/v1/train/flag", s.handleTrainFlag)
	mux.HandleFunc("GET /api/v1/train/block/summary", s.handleTrainBlockSummary)
}

func (s *Server) handleTrainListPacks(w http.ResponseWriter, _ *http.Request) {
	if s.trainer == nil {
		writeJSON(w, http.StatusOK, []trainer.PackManifest{})
		return
	}
	packs, err := s.trainer.ListPacks()
	if err != nil {
		slog.Error("deskapi: list training packs failed", "err", err)
		writeError(w, http.StatusInternalServerError, sanitizeTrainerError(err, "failed to list training packs"), "TRAIN_PACK_ERROR")
		return
	}
	if packs == nil {
		packs = []trainer.PackManifest{}
	}
	writeJSON(w, http.StatusOK, packs)
}

type trainBootstrapRequest struct {
	PackID string `json:"pack_id"`
	Source string `json:"source"` // optional: binance | bybit | ""
}

func (s *Server) handleTrainBootstrapPack(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainBootstrapRequest
	_ = decodeJSON(w, r, &req)
	src := strings.TrimSpace(req.Source)
	if src == "" {
		src = s.activeExchange()
	}
	m, err := s.trainer.BootstrapLocalPack(r.Context(), req.PackID, src)
	if err != nil {
		if errors.Is(err, trainer.ErrInvalidPackID) {
			writeError(w, http.StatusBadRequest, "invalid pack_id", "TRAIN_BOOTSTRAP_FAILED")
			return
		}
		// Fallback to any source if active exchange cache was empty.
		if src != "" {
			if m2, err2 := s.trainer.BootstrapLocalPack(r.Context(), req.PackID, ""); err2 == nil {
				writeJSON(w, http.StatusCreated, m2)
				return
			}
		}
		slog.Error("deskapi: bootstrap training pack failed", "pack_id", req.PackID, "source", src, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to bootstrap training pack"), "TRAIN_BOOTSTRAP_FAILED")
		return
	}
	writeJSON(w, http.StatusCreated, m)
}

func (s *Server) handleTrainCreateSession(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainer.SessionConfig
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	sess, err := s.trainer.CreateSession(r.Context(), req)
	if err != nil {
		slog.Error("deskapi: create training session failed", "pack_id", req.PackID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to load training pack"), "TRAIN_SESSION_ERROR")
		return
	}
	writeJSON(w, http.StatusCreated, sess)
}

func (s *Server) handleTrainGetSession(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	sess, err := s.trainer.GetSession(r.Context(), id)
	if err != nil {
		slog.Error("deskapi: get training session failed", "session_id", id, "err", err)
		writeError(w, http.StatusNotFound, sanitizeTrainerError(err, "training session not found"), "NOT_FOUND")
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

type trainNextRequest struct {
	SessionID string `json:"session_id"`
}

func (s *Server) handleTrainNext(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainNextRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	payload, err := s.trainer.NextDrill(r.Context(), req.SessionID)
	if err != nil {
		slog.Error("deskapi: next training drill failed", "session_id", req.SessionID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to load next drill"), "TRAIN_NEXT_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

type trainStageRequest struct {
	AttemptID string                    `json:"attempt_id"`
	Stage     string                    `json:"stage"` // "context" | "setup"
	Stage1    *trainer.Stage1Submission `json:"stage1,omitempty"`
	Stage2    *trainer.Stage2Submission `json:"stage2,omitempty"`
}

func (s *Server) handleTrainStage(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainStageRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	var (
		payload trainer.DrillPayload
		err     error
	)
	switch req.Stage {
	case string(trainer.StageContext), "stage1":
		if req.Stage1 == nil {
			writeError(w, http.StatusBadRequest, "stage1 payload required", "INVALID_STAGE")
			return
		}
		payload, err = s.trainer.SubmitStage1(r.Context(), req.AttemptID, *req.Stage1)
	case string(trainer.StageSetup), "stage2":
		if req.Stage2 == nil {
			writeError(w, http.StatusBadRequest, "stage2 payload required", "INVALID_STAGE")
			return
		}
		payload, err = s.trainer.SubmitStage2(r.Context(), req.AttemptID, *req.Stage2)
	default:
		writeError(w, http.StatusBadRequest, "stage must be context|setup", "INVALID_STAGE")
		return
	}
	if err != nil {
		slog.Error("deskapi: submit training stage failed", "attempt_id", req.AttemptID, "stage", req.Stage, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to submit training stage"), "TRAIN_STAGE_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

type trainRiskPreviewRequest struct {
	AttemptID        string                `json:"attempt_id"`
	Decision         trainer.DrillDecision `json:"decision"`
	StopPriceBlind   float64               `json:"stop_price_blind"`
	TargetPriceBlind float64               `json:"target_price_blind"`
	RiskUSD          float64               `json:"risk_usd"`
}

func (s *Server) handleTrainRiskPreview(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainRiskPreviewRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	prev, err := s.trainer.PreviewRisk(r.Context(), req.AttemptID, req.Decision, req.StopPriceBlind, req.TargetPriceBlind, req.RiskUSD)
	if err != nil {
		slog.Error("deskapi: training risk preview failed", "attempt_id", req.AttemptID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to preview training risk"), "TRAIN_RISK_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, prev)
}

func (s *Server) handleTrainCommit(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainer.CommitRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	payload, err := s.trainer.Commit(r.Context(), req)
	if err != nil {
		slog.Error("deskapi: training commit failed", "attempt_id", req.AttemptID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to commit training decision"), "TRAIN_COMMIT_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

type trainRevealRequest struct {
	AttemptID string `json:"attempt_id"`
}

func (s *Server) handleTrainReveal(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainRevealRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	res, err := s.trainer.Reveal(r.Context(), req.AttemptID)
	if err != nil {
		slog.Error("deskapi: training reveal failed", "attempt_id", req.AttemptID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to reveal training drill"), "TRAIN_REVEAL_ERROR")
		return
	}
	if res.HideSingleNetR {
		res.NetR = 0
		res.GroundTruth.UserPlanNetR = 0
	}
	writeJSON(w, http.StatusOK, res)
}

type trainFlagRequest struct {
	AttemptID    string `json:"attempt_id"`
	Contaminated bool   `json:"contaminated"`
}

func (s *Server) handleTrainFlag(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	var req trainFlagRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request payload", "INVALID_JSON")
		return
	}
	if err := s.trainer.FlagContaminated(r.Context(), req.AttemptID, req.Contaminated); err != nil {
		slog.Error("deskapi: training flag failed", "attempt_id", req.AttemptID, "err", err)
		writeError(w, http.StatusBadRequest, sanitizeTrainerError(err, "failed to flag training drill"), "TRAIN_FLAG_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "contaminated": req.Contaminated})
}

func (s *Server) handleTrainBlockSummary(w http.ResponseWriter, r *http.Request) {
	if s.trainer == nil {
		writeError(w, http.StatusServiceUnavailable, "trainer unavailable", "TRAIN_UNAVAILABLE")
		return
	}
	sessionID := strings.TrimSpace(r.URL.Query().Get("session_id"))
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "session_id is required", "INVALID_SESSION")
		return
	}
	sess, sErr := s.trainer.GetSession(r.Context(), sessionID)
	if sErr != nil {
		slog.Error("deskapi: get training session for summary failed", "session_id", sessionID, "err", sErr)
		writeError(w, http.StatusNotFound, sanitizeTrainerError(sErr, "training session not found"), "NOT_FOUND")
		return
	}
	summary, err := s.trainer.BlockSummary(r.Context(), sessionID)
	if err != nil {
		slog.Error("deskapi: training block summary failed", "session_id", sessionID, "err", err)
		writeError(w, http.StatusNotFound, sanitizeTrainerError(err, "failed to load block summary"), "NOT_FOUND")
		return
	}
	if sess.BatchSize > 0 && summary.TotalDrills < sess.BatchSize {
		summary.CumulativeNetR = 0
		summary.EffectiveNetR = 0
		summary.FrozenToxicNetR = 0
		summary.Attribution = trainer.AttributionBlock{}
		masked := make([]trainer.BlockEquityPoint, len(summary.EquityCurve))
		copy(masked, summary.EquityCurve)
		for i := range masked {
			masked[i].NetR = 0
			masked[i].CumNetR = 0
		}
		summary.EquityCurve = masked
	}
	writeJSON(w, http.StatusOK, summary)
}
