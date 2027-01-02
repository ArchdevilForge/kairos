package trainer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
)

// Service orchestrates double-blind training packs, sessions, stage-gated drills,
// dual-ledger scoring, and block summaries.
type Service struct {
	packs *PackStore
	store *cache.Store

	opMu        sync.Mutex
	mu          sync.Mutex
	rng         *rand.Rand
	packCache   map[string][]Scenario
	scenIndex   map[string]map[string]Scenario // packID -> scenarioID -> Scenario
	memSessions map[string]*cache.TrainerSessionRow
	memAttempts map[string]*cache.TrainerAttemptRow
	memOrder    map[string][]string // sessionID -> attemptIDs in order
	nextAsset   int
}

// NewService creates a trainer Service backed by PackStore and optional SQLite cache.Store.
func NewService(packs *PackStore, store *cache.Store) *Service {
	if packs == nil {
		packs = NewPackStore("")
	}
	return &Service{
		packs: packs,
		store: store,
		//nolint:gosec // G404: non-cryptographic PRNG for double-blind drill randomization
		rng:         rand.New(rand.NewSource(time.Now().UnixNano())),
		packCache:   make(map[string][]Scenario),
		scenIndex:   make(map[string]map[string]Scenario),
		memSessions: make(map[string]*cache.TrainerSessionRow),
		memAttempts: make(map[string]*cache.TrainerAttemptRow),
		memOrder:    make(map[string][]string),
	}
}

// SetSeed overrides the RNG seed for deterministic tests.
func (s *Service) SetSeed(seed int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	//nolint:gosec // G404: deterministic non-cryptographic PRNG for drill tests
	s.rng = rand.New(rand.NewSource(seed))
}

// ListPacks lists available offline training packs on disk.
func (s *Service) ListPacks() ([]PackManifest, error) {
	return s.packs.ListPacks()
}

// BootstrapLocalPack builds a ready-to-train pack from the local SQLite cache if available.
func (s *Service) BootstrapLocalPack(ctx context.Context, packID, source string) (PackManifest, error) {
	m, err := SeedFromLocalCache(ctx, s.packs, s.store, packID, source)
	if err != nil {
		return PackManifest{}, err
	}
	s.mu.Lock()
	delete(s.packCache, m.PackID)
	delete(s.scenIndex, m.PackID)
	s.mu.Unlock()
	return m, nil
}

// CreateSession initializes a new double-blind training session.
func (s *Service) CreateSession(ctx context.Context, cfg SessionConfig) (SessionSummary, error) {
	if strings.TrimSpace(cfg.PackID) == "" {
		packs, err := s.packs.ListPacks()
		if err != nil || len(packs) == 0 {
			return SessionSummary{}, errors.New("no training packs available; run 'kairos-train seed' or bootstrap from local cache")
		}
		cfg.PackID = packs[0].PackID
	}
	if _, err := s.loadPack(cfg.PackID); err != nil {
		return SessionSummary{}, fmt.Errorf("load pack %q: %w", cfg.PackID, err)
	}
	if strings.TrimSpace(string(cfg.Mode)) == "" {
		cfg.Mode = DrillModeKairos
	} else if cfg.Mode != DrillModeKairos && cfg.Mode != DrillModeNaked {
		return SessionSummary{}, fmt.Errorf("invalid mode %q: must be kairos or naked", cfg.Mode)
	}
	if cfg.BatchSize == 0 {
		cfg.BatchSize = 10
	} else if cfg.BatchSize != 10 && cfg.BatchSize != 20 {
		return SessionSummary{}, fmt.Errorf("invalid batch_size %d: must be 10 or 20", cfg.BatchSize)
	}
	cfg.FocusBucket = ScenarioBucket(strings.TrimSpace(string(cfg.FocusBucket)))
	if cfg.FocusBucket != "" && !isValidBucket(cfg.FocusBucket) {
		return SessionSummary{}, fmt.Errorf("unknown focus_bucket %q", cfg.FocusBucket)
	}
	if cfg.BankrollUSD < 0 {
		return SessionSummary{}, fmt.Errorf("bankroll_usd must be non-negative")
	}
	if cfg.BankrollUSD == 0 {
		cfg.BankrollUSD = 100
	}
	if cfg.DefaultRiskUSD < 0 {
		return SessionSummary{}, fmt.Errorf("default_risk_usd must be non-negative")
	}
	if cfg.DefaultRiskUSD == 0 {
		cfg.DefaultRiskUSD = 3
	}

	now := time.Now().Unix()
	s.mu.Lock()
	id := fmt.Sprintf("trn_%d_%04d", now, s.rng.Intn(10000))
	s.mu.Unlock()

	row := cache.TrainerSessionRow{
		ID:             id,
		PackID:         cfg.PackID,
		Mode:           string(cfg.Mode),
		FocusBucket:    string(cfg.FocusBucket),
		BatchSize:      cfg.BatchSize,
		BankrollUSD:    cfg.BankrollUSD,
		DefaultRiskUSD: cfg.DefaultRiskUSD,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := s.saveSession(ctx, row); err != nil {
		return SessionSummary{}, err
	}
	return sessionRowToSummary(row, 0), nil
}

// GetSession returns session metadata and completed drill count.
func (s *Service) GetSession(ctx context.Context, sessionID string) (SessionSummary, error) {
	row, ok, err := s.getSession(ctx, sessionID)
	if err != nil {
		return SessionSummary{}, err
	}
	if !ok {
		return SessionSummary{}, fmt.Errorf("session %q not found", sessionID)
	}
	attempts, err := s.listAttempts(ctx, sessionID)
	if err != nil {
		return SessionSummary{}, err
	}
	completed := 0
	for _, a := range attempts {
		if a.Stage == string(StageRevealed) {
			completed++
		}
	}
	return sessionRowToSummary(row, completed), nil
}

// NextDrill samples the next anonymized scenario according to bucket weights + 14-day dedup
// and returns ONLY Stage 1 (Context 1d+4h in Kairos mode, or 1d+4h+1h+15m+5m in Naked mode).
func (s *Service) NextDrill(ctx context.Context, sessionID string) (DrillPayload, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	sess, ok, err := s.getSession(ctx, sessionID)
	if err != nil {
		return DrillPayload{}, err
	}
	if !ok {
		return DrillPayload{}, fmt.Errorf("session %q not found", sessionID)
	}

	scenarios, err := s.loadPack(sess.PackID)
	if err != nil || len(scenarios) == 0 {
		return DrillPayload{}, fmt.Errorf("pack %q has no scenarios", sess.PackID)
	}

	attempts, err := s.listAttempts(ctx, sessionID)
	if err != nil {
		return DrillPayload{}, err
	}
	revealedCount := countRevealed(attempts)
	// Resume an unfinished attempt if one exists (anti-cherry-picking: cannot skip unseen drill).
	for i := len(attempts) - 1; i >= 0; i-- {
		a := attempts[i]
		if a.Stage != string(StageRevealed) {
			return s.buildDrillPayload(sess, a, blockProgressBeforeReveal(revealedCount, sess.BatchSize))
		}
	}

	// Collect seen scenario IDs within 14 days for deduplication.
	seen := make(map[string]bool)
	if s.store != nil {
		if recent, err := s.store.RecentTrainerScenarioIDs(ctx, 14); err == nil {
			for k := range recent {
				seen[k] = true
			}
		}
	}
	for _, a := range attempts {
		seen[a.ScenarioID] = true
	}

	s.mu.Lock()
	chosen := s.sampleScenarioLocked(scenarios, ScenarioBucket(sess.FocusBucket), seen)
	s.nextAsset++
	assetNum := s.nextAsset
	bars5m := chosen.BarsByTF["5m"]
	refPrice := 100.0
	if len(bars5m) > 0 {
		refPrice = bars5m[len(bars5m)-1].Close
	}
	profile := NewBlindProfile(s.rng, refPrice, chosen.CursorTS, assetNum)
	attemptID := fmt.Sprintf("att_%d_%04d", time.Now().UnixNano()/1e6, s.rng.Intn(10000))
	s.mu.Unlock()

	profileBytes, err := json.Marshal(profile)
	if err != nil {
		return DrillPayload{}, err
	}

	initialStage := StageContext
	if DrillMode(sess.Mode) == DrillModeNaked {
		initialStage = StageTrigger
	}
	seqNo := len(attempts) + 1
	row := cache.TrainerAttemptRow{
		ID:               attemptID,
		SessionID:        sess.ID,
		SeqNo:            seqNo,
		ScenarioID:       chosen.ID,
		Bucket:           string(chosen.Bucket),
		Stage:            string(initialStage),
		BlindProfileJSON: string(profileBytes),
		StartedAtMs:      time.Now().UnixMilli(),
	}
	if err := s.saveAttempt(ctx, row); err != nil {
		return DrillPayload{}, err
	}

	payload, err := s.buildDrillPayload(sess, row, blockProgressBeforeReveal(revealedCount, sess.BatchSize))
	if err != nil {
		return DrillPayload{}, err
	}
	// Runtime leak assertion: guarantee zero real symbol / real timestamp leakage before returning.
	if raw, mErr := json.Marshal(payload); mErr == nil {
		if leakErr := AssertBlindPayloadClean(raw, chosen.Symbol, chosen.CursorTS, profile); leakErr != nil {
			return DrillPayload{}, fmt.Errorf("anti-leakage guard blocked payload: %w", leakErr)
		}
	}
	return payload, nil
}

// SubmitStage1 locks Context (1d+4h) reading and physically unlocks Stage 2 Setup (1h+15m + Peers).
func (s *Service) SubmitStage1(ctx context.Context, attemptID string, sub Stage1Submission) (DrillPayload, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	att, ok, err := s.getAttempt(ctx, attemptID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("attempt %q not found", attemptID)
	}
	if att.Stage != string(StageContext) {
		return DrillPayload{}, fmt.Errorf("attempt %q is at stage %s, expected context", attemptID, att.Stage)
	}
	sess, ok, err := s.getSession(ctx, att.SessionID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("session %q not found", att.SessionID)
	}

	if sub.SubmittedAt == 0 {
		sub.SubmittedAt = time.Now().UnixMilli()
	}
	b, _ := json.Marshal(sub)
	att.Stage1JSON = string(b)
	att.Stage = string(StageSetup)
	if err := s.saveAttempt(ctx, att); err != nil {
		return DrillPayload{}, err
	}
	attempts, err := s.listAttempts(ctx, sess.ID)
	if err != nil {
		return DrillPayload{}, err
	}
	return s.buildDrillPayload(sess, att, blockProgressBeforeReveal(countRevealed(attempts), sess.BatchSize))
}

// SubmitStage2 locks Setup (1h+15m + Peers) reading and physically unlocks Stage 3 Trigger (5m).
func (s *Service) SubmitStage2(ctx context.Context, attemptID string, sub Stage2Submission) (DrillPayload, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	att, ok, err := s.getAttempt(ctx, attemptID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("attempt %q not found", attemptID)
	}
	if att.Stage != string(StageSetup) {
		return DrillPayload{}, fmt.Errorf("attempt %q is at stage %s, expected setup", attemptID, att.Stage)
	}
	sess, ok, err := s.getSession(ctx, att.SessionID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("session %q not found", att.SessionID)
	}

	if sub.SubmittedAt == 0 {
		sub.SubmittedAt = time.Now().UnixMilli()
	}
	b, _ := json.Marshal(sub)
	att.Stage2JSON = string(b)
	att.Stage = string(StageTrigger)
	if err := s.saveAttempt(ctx, att); err != nil {
		return DrillPayload{}, err
	}
	attempts, err := s.listAttempts(ctx, sess.ID)
	if err != nil {
		return DrillPayload{}, err
	}
	return s.buildDrillPayload(sess, att, blockProgressBeforeReveal(countRevealed(attempts), sess.BatchSize))
}

// PreviewRisk calculates real-time R-sizing HUD values (Invalidation -> $R -> read-only Leverage & Fee_R).
func (s *Service) PreviewRisk(ctx context.Context, attemptID string, dir DrillDecision, stopBlind, targetBlind, riskUSD float64) (RiskPreview, error) {
	if !isValidDecision(dir) {
		return RiskPreview{}, fmt.Errorf("invalid decision %q: must be pass, long, or short", dir)
	}
	att, ok, err := s.getAttempt(ctx, attemptID)
	if err != nil || !ok {
		return RiskPreview{}, fmt.Errorf("attempt %q not found", attemptID)
	}
	sess, ok, err := s.getSession(ctx, att.SessionID)
	if err != nil || !ok {
		return RiskPreview{}, fmt.Errorf("session %q not found", att.SessionID)
	}
	sc, ok := s.lookupScenario(sess.PackID, att.ScenarioID)
	if !ok {
		return RiskPreview{}, fmt.Errorf("scenario %q not found", att.ScenarioID)
	}
	var profile BlindProfile
	if err := json.Unmarshal([]byte(att.BlindProfileJSON), &profile); err != nil {
		return RiskPreview{}, err
	}
	refBlind := RealToBlindPrice(profile.RefPrice, profile)
	return ComputeRiskPreview(sc.Symbol, dir, refBlind, stopBlind, targetBlind, riskUSD, sess.BankrollUSD, sc.FundingRate, profile), nil
}

// Commit locks the user's final trade/pass decision and computes Pre-Reveal ProcessScore
// BEFORE any future K-line is revealed.
func (s *Service) Commit(ctx context.Context, req CommitRequest) (DrillPayload, error) {
	if !isValidDecision(req.Decision) {
		return DrillPayload{}, fmt.Errorf("invalid decision %q: must be pass, long, or short", req.Decision)
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()

	att, ok, err := s.getAttempt(ctx, req.AttemptID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("attempt %q not found", req.AttemptID)
	}
	if att.Stage == string(StageCommitted) || att.Stage == string(StageRevealed) {
		return DrillPayload{}, fmt.Errorf("attempt %q already committed", req.AttemptID)
	}
	sess, ok, err := s.getSession(ctx, att.SessionID)
	if err != nil || !ok {
		return DrillPayload{}, fmt.Errorf("session %q not found", att.SessionID)
	}
	// In Kairos mode, enforce Stage 1 & Stage 2 completion before Commit (unless passing right after Stage 1 Context no_trade).
	if DrillMode(sess.Mode) == DrillModeKairos && att.Stage == string(StageContext) {
		return DrillPayload{}, errors.New("must submit Stage 1 Context before committing")
	}
	if DrillMode(sess.Mode) == DrillModeKairos && att.Stage == string(StageSetup) && req.Decision != DecisionPass {
		return DrillPayload{}, errors.New("must unlock Stage 3 Trigger before entering a directional trade")
	}

	sc, ok := s.lookupScenario(sess.PackID, att.ScenarioID)
	if !ok {
		return DrillPayload{}, fmt.Errorf("scenario %q not found", att.ScenarioID)
	}
	var profile BlindProfile
	if err := json.Unmarshal([]byte(att.BlindProfileJSON), &profile); err != nil {
		return DrillPayload{}, err
	}
	var st1 *Stage1Submission
	if att.Stage1JSON != "" {
		var tmp Stage1Submission
		if json.Unmarshal([]byte(att.Stage1JSON), &tmp) == nil {
			st1 = &tmp
		}
	}
	var st2 *Stage2Submission
	if att.Stage2JSON != "" {
		var tmp Stage2Submission
		if json.Unmarshal([]byte(att.Stage2JSON), &tmp) == nil {
			st2 = &tmp
		}
	}

	if req.Decision == DecisionLong || req.Decision == DecisionShort {
		if req.TargetPriceBlind < 0 {
			return DrillPayload{}, errors.New("target_price_blind must be positive")
		}
		if req.TargetPriceBlind > 0 {
			refBlind := RealToBlindPrice(profile.RefPrice, profile)
			if (req.Decision == DecisionLong && req.TargetPriceBlind <= refBlind) || (req.Decision == DecisionShort && req.TargetPriceBlind >= refBlind) {
				return DrillPayload{}, errors.New("target_price_blind must be above entry for long and below entry for short")
			}
		}
	}
	if req.Confidence < 1 || req.Confidence > 5 {
		req.Confidence = 3
	}

	attempts, err := s.listAttempts(ctx, sess.ID)
	if err != nil {
		return DrillPayload{}, err
	}
	medRisk := medianRecentRisk(attempts)

	preScore, _ := EvaluatePreReveal(DrillMode(sess.Mode), sc, profile, st1, st2, req, sess.BankrollUSD, medRisk)

	commitBytes, _ := json.Marshal(req)
	procBytes, _ := json.Marshal(preScore)
	att.CommitJSON = string(commitBytes)
	att.ProcessJSON = string(procBytes)
	att.Stage = string(StageCommitted)
	att.CommittedAtMs = time.Now().UnixMilli()
	if err := s.saveAttempt(ctx, att); err != nil {
		return DrillPayload{}, err
	}

	return s.buildDrillPayload(sess, att, blockProgressBeforeReveal(countRevealed(attempts), sess.BatchSize))
}

// Reveal unlocks future K-lines, Machine Ground Truth, 4-quadrant verdict, and Toxic Win freezing.
func (s *Service) Reveal(ctx context.Context, attemptID string) (RevealResult, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	att, ok, err := s.getAttempt(ctx, attemptID)
	if err != nil || !ok {
		return RevealResult{}, fmt.Errorf("attempt %q not found", attemptID)
	}
	if att.Stage == string(StageRevealed) && att.RevealJSON != "" {
		var cached RevealResult
		if json.Unmarshal([]byte(att.RevealJSON), &cached) == nil {
			return cached, nil
		}
	}
	if att.Stage != string(StageCommitted) {
		return RevealResult{}, fmt.Errorf("attempt %q must be committed before reveal (current stage: %s)", attemptID, att.Stage)
	}

	sess, ok, err := s.getSession(ctx, att.SessionID)
	if err != nil || !ok {
		return RevealResult{}, fmt.Errorf("session %q not found", att.SessionID)
	}
	sc, ok := s.lookupScenario(sess.PackID, att.ScenarioID)
	if !ok {
		return RevealResult{}, fmt.Errorf("scenario %q not found", att.ScenarioID)
	}
	var profile BlindProfile
	if err := json.Unmarshal([]byte(att.BlindProfileJSON), &profile); err != nil {
		return RevealResult{}, err
	}
	var commit CommitRequest
	if err := json.Unmarshal([]byte(att.CommitJSON), &commit); err != nil {
		return RevealResult{}, err
	}
	var preScore ProcessScoreBreakdown
	if err := json.Unmarshal([]byte(att.ProcessJSON), &preScore); err != nil {
		return RevealResult{}, err
	}

	refBlind := RealToBlindPrice(profile.RefPrice, profile)
	preview := ComputeRiskPreview(sc.Symbol, commit.Decision, refBlind, commit.StopPriceBlind, commit.TargetPriceBlind, commit.RiskUSD, sess.BankrollUSD, sc.FundingRate, profile)

	attempts, err := s.listAttempts(ctx, sess.ID)
	if err != nil {
		return RevealResult{}, err
	}
	priorViol := collectPriorViolationObs(attempts)
	revealedSoFar := countRevealed(attempts) + 1
	blockProgress := blockProgressAfterReveal(revealedSoFar, sess.BatchSize)

	rev, nextConsecAMiss := EvaluateReveal(
		attemptID,
		DrillMode(sess.Mode),
		sc,
		profile,
		commit,
		preScore,
		preview,
		sess.ConsecutiveAMiss,
		priorViol,
		blockProgress,
		sess.BatchSize,
	)

	revBytes, _ := json.Marshal(rev)
	procBytes, _ := json.Marshal(rev.ProcessScore)
	att.RevealJSON = string(revBytes)
	att.ProcessJSON = string(procBytes)
	att.Stage = string(StageRevealed)
	att.RevealedAtMs = time.Now().UnixMilli()
	if err := s.saveAttempt(ctx, att); err != nil {
		return RevealResult{}, err
	}

	sess.ConsecutiveAMiss = nextConsecAMiss
	sess.UpdatedAt = time.Now().Unix()
	_ = s.saveSession(ctx, sess)

	return rev, nil
}

// FlagContaminated marks an attempt as recognized ("疑似认出此图") so it is excluded from skill metrics.
func (s *Service) FlagContaminated(ctx context.Context, attemptID string, contaminated bool) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	if s.store != nil {
		return s.store.UpdateTrainerAttemptContaminated(ctx, attemptID, contaminated)
	}
	att, ok, err := s.getAttempt(ctx, attemptID)
	if err != nil || !ok {
		return fmt.Errorf("attempt %q not found", attemptID)
	}
	att.Contaminated = contaminated
	return s.saveAttempt(ctx, att)
}

// BlockSummary returns the settled block report (latest completed block or partial block if requested).
func (s *Service) BlockSummary(ctx context.Context, sessionID string) (BlockSummary, error) {
	sess, ok, err := s.getSession(ctx, sessionID)
	if err != nil || !ok {
		return BlockSummary{}, fmt.Errorf("session %q not found", sessionID)
	}
	attempts, err := s.listAttempts(ctx, sessionID)
	if err != nil {
		return BlockSummary{}, err
	}
	var revealed []blockAttemptRecord
	for _, a := range attempts {
		if a.Stage != string(StageRevealed) || a.RevealJSON == "" || a.CommitJSON == "" {
			continue
		}
		var cm CommitRequest
		var rv RevealResult
		if json.Unmarshal([]byte(a.CommitJSON), &cm) != nil || json.Unmarshal([]byte(a.RevealJSON), &rv) != nil {
			continue
		}
		revealed = append(revealed, blockAttemptRecord{
			SeqNo:        a.SeqNo,
			AttemptID:    a.ID,
			Contaminated: a.Contaminated,
			Commit:       cm,
			Reveal:       rv,
		})
	}
	blockIdx := 1
	if sess.BatchSize > 0 && len(revealed) > sess.BatchSize {
		blockIdx = (len(revealed)-1)/sess.BatchSize + 1
	}
	blockRecords := revealed
	if sess.BatchSize > 0 && len(revealed) > 0 {
		start := (blockIdx - 1) * sess.BatchSize
		if start < len(revealed) {
			blockRecords = revealed[start:]
		}
	}
	return ComputeBlockSummary(sessionID, blockIdx, blockRecords), nil
}

func (s *Service) buildDrillPayload(sess cache.TrainerSessionRow, att cache.TrainerAttemptRow, blockProgress int) (DrillPayload, error) {
	sc, ok := s.lookupScenario(sess.PackID, att.ScenarioID)
	if !ok {
		return DrillPayload{}, fmt.Errorf("scenario %q not found in pack %q", att.ScenarioID, sess.PackID)
	}
	var profile BlindProfile
	if err := json.Unmarshal([]byte(att.BlindProfileJSON), &profile); err != nil {
		return DrillPayload{}, err
	}

	mode := DrillMode(sess.Mode)
	stage := DrillStage(att.Stage)

	// Physically enforce Stage unlocking: never send 1h/15m/5m bars before their stage is unlocked!
	var unlocked []string
	switch {
	case mode == DrillModeNaked:
		unlocked = []string{"1d", "4h", "1h", "15m", "5m"}
	case stage == StageContext:
		unlocked = []string{"1d", "4h"}
	case stage == StageSetup:
		unlocked = []string{"1d", "4h", "1h", "15m"}
	default:
		unlocked = []string{"1d", "4h", "1h", "15m", "5m"}
	}

	barsByTF := make(map[string][]BlindBar, len(unlocked))
	for _, tf := range unlocked {
		barsByTF[tf] = TransformBars(sc.BarsByTF[tf], tfDurationSec(tf), sc.CursorTS, profile)
	}

	var bench *AnonymousBenchmarkStrip
	if mode == DrillModeKairos {
		includePeers := stage != StageContext
		bench = BuildAnonymousBenchmarkStrip(sc, includePeers)
	}

	var st1 *Stage1Submission
	if att.Stage1JSON != "" {
		var tmp Stage1Submission
		if json.Unmarshal([]byte(att.Stage1JSON), &tmp) == nil {
			st1 = &tmp
		}
	}
	var st2 *Stage2Submission
	if att.Stage2JSON != "" {
		var tmp Stage2Submission
		if json.Unmarshal([]byte(att.Stage2JSON), &tmp) == nil {
			st2 = &tmp
		}
	}
	var preScore *ProcessScoreBreakdown
	if att.ProcessJSON != "" {
		var tmp ProcessScoreBreakdown
		if json.Unmarshal([]byte(att.ProcessJSON), &tmp) == nil {
			preScore = &tmp
		}
	}

	curBlind := RealToBlindPrice(profile.RefPrice, profile)
	var riskPrev *RiskPreview
	if att.CommitJSON != "" {
		var cm CommitRequest
		if json.Unmarshal([]byte(att.CommitJSON), &cm) == nil {
			rp := ComputeRiskPreview(sc.Symbol, cm.Decision, curBlind, cm.StopPriceBlind, cm.TargetPriceBlind, cm.RiskUSD, sess.BankrollUSD, sc.FundingRate, profile)
			riskPrev = &rp
		}
	}

	return DrillPayload{
		AttemptID:        att.ID,
		SessionID:        sess.ID,
		SeqNo:            att.SeqNo,
		Mode:             mode,
		Stage:            stage,
		AssetAlias:       profile.AssetAlias,
		PriceDecimals:    profile.Decimals,
		CurrentPrice:     curBlind,
		UnlockedTFs:      unlocked,
		BarsByTF:         barsByTF,
		Benchmark:        bench,
		Stage1:           st1,
		Stage2:           st2,
		ProcessPreReveal: preScore,
		RiskPreview:      riskPrev,
		Contaminated:     att.Contaminated,
		BlockProgress:    blockProgress,
		BlockSize:        sess.BatchSize,
	}, nil
}

func (s *Service) sampleScenarioLocked(scenarios []Scenario, focus ScenarioBucket, seen map[string]bool) Scenario {
	byBucket := make(map[ScenarioBucket][]Scenario)
	var unseenAll []Scenario
	for _, sc := range scenarios {
		if focus != "" && sc.Bucket != focus {
			continue
		}
		if !seen[sc.ID] {
			byBucket[sc.Bucket] = append(byBucket[sc.Bucket], sc)
			unseenAll = append(unseenAll, sc)
		}
	}
	// If all unseen exhausted, allow reshuffling with fresh blind transform parameters.
	if len(unseenAll) == 0 {
		for _, sc := range scenarios {
			if focus != "" && sc.Bucket != focus {
				continue
			}
			byBucket[sc.Bucket] = append(byBucket[sc.Bucket], sc)
			unseenAll = append(unseenAll, sc)
		}
	}
	if len(unseenAll) == 0 {
		return scenarios[s.rng.Intn(len(scenarios))]
	}
	if focus != "" {
		return unseenAll[s.rng.Intn(len(unseenAll))]
	}

	// Weighted bucket draw respecting DefaultBucketWeights (35/20/15/15/10/5).
	totalW := 0.0
	type bw struct {
		b ScenarioBucket
		w float64
	}
	var avail []bw
	for b, list := range byBucket {
		if len(list) == 0 {
			continue
		}
		w := DefaultBucketWeights[b]
		if w <= 0 {
			w = 0.05
		}
		avail = append(avail, bw{b: b, w: w})
		totalW += w
	}
	sort.Slice(avail, func(i, j int) bool { return avail[i].b < avail[j].b })
	r := s.rng.Float64() * totalW
	acc := 0.0
	for _, item := range avail {
		acc += item.w
		if r <= acc {
			list := byBucket[item.b]
			return list[s.rng.Intn(len(list))]
		}
	}
	return unseenAll[s.rng.Intn(len(unseenAll))]
}

func (s *Service) loadPack(packID string) ([]Scenario, error) {
	s.mu.Lock()
	if cached, ok := s.packCache[packID]; ok {
		s.mu.Unlock()
		return cached, nil
	}
	s.mu.Unlock()

	scenarios, err := s.packs.LoadScenarios(packID)
	if err != nil {
		return nil, err
	}
	idx := make(map[string]Scenario, len(scenarios))
	for _, sc := range scenarios {
		idx[sc.ID] = sc
	}
	s.mu.Lock()
	s.packCache[packID] = scenarios
	s.scenIndex[packID] = idx
	s.mu.Unlock()
	return scenarios, nil
}

func (s *Service) lookupScenario(packID, scenarioID string) (Scenario, bool) {
	if _, err := s.loadPack(packID); err != nil {
		return Scenario{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sc, ok := s.scenIndex[packID][scenarioID]
	return sc, ok
}

func (s *Service) saveSession(ctx context.Context, row cache.TrainerSessionRow) error {
	if s.store != nil {
		return s.store.UpsertTrainerSession(ctx, row)
	}
	s.mu.Lock()
	cp := row
	s.memSessions[row.ID] = &cp
	s.mu.Unlock()
	return nil
}

func (s *Service) getSession(ctx context.Context, id string) (cache.TrainerSessionRow, bool, error) {
	if s.store != nil {
		return s.store.GetTrainerSession(ctx, id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.memSessions[id]
	if !ok {
		return cache.TrainerSessionRow{}, false, nil
	}
	return *r, true, nil
}

func (s *Service) saveAttempt(ctx context.Context, row cache.TrainerAttemptRow) error {
	if s.store != nil {
		return s.store.UpsertTrainerAttempt(ctx, row)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, existed := s.memAttempts[row.ID]
	cp := row
	s.memAttempts[row.ID] = &cp
	if !existed {
		s.memOrder[row.SessionID] = append(s.memOrder[row.SessionID], row.ID)
	}
	return nil
}

func (s *Service) getAttempt(ctx context.Context, id string) (cache.TrainerAttemptRow, bool, error) {
	if s.store != nil {
		return s.store.GetTrainerAttempt(ctx, id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.memAttempts[id]
	if !ok {
		return cache.TrainerAttemptRow{}, false, nil
	}
	return *r, true, nil
}

func (s *Service) listAttempts(ctx context.Context, sessionID string) ([]cache.TrainerAttemptRow, error) {
	if s.store != nil {
		return s.store.ListTrainerAttempts(ctx, sessionID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := s.memOrder[sessionID]
	out := make([]cache.TrainerAttemptRow, 0, len(ids))
	for _, id := range ids {
		if r, ok := s.memAttempts[id]; ok {
			out = append(out, *r)
		}
	}
	return out, nil
}

func sessionRowToSummary(r cache.TrainerSessionRow, completed int) SessionSummary {
	return SessionSummary{
		ID:               r.ID,
		PackID:           r.PackID,
		Mode:             DrillMode(r.Mode),
		FocusBucket:      ScenarioBucket(r.FocusBucket),
		BatchSize:        r.BatchSize,
		BankrollUSD:      r.BankrollUSD,
		DefaultRiskUSD:   r.DefaultRiskUSD,
		CompletedDrills:  completed,
		ConsecutiveAMiss: r.ConsecutiveAMiss,
		CreatedAt:        r.CreatedAt,
		UpdatedAt:        r.UpdatedAt,
	}
}

func isValidDecision(d DrillDecision) bool {
	return d == DecisionPass || d == DecisionLong || d == DecisionShort
}

func isValidBucket(b ScenarioBucket) bool {
	switch b {
	case BucketChopPass,
		BucketTrendContinuation,
		BucketLeaderPullback,
		BucketFakeoutTrap,
		BucketLiquidationWick,
		BucketOwnTradeProbe:
		return true
	default:
		return false
	}
}

func blockProgressBeforeReveal(revealedCount, batchSize int) int {
	if batchSize <= 0 {
		return revealedCount
	}
	return revealedCount % batchSize
}

func blockProgressAfterReveal(totalRevealed, batchSize int) int {
	if batchSize <= 0 || totalRevealed <= 0 {
		return totalRevealed
	}
	return (totalRevealed-1)%batchSize + 1
}

func countRevealed(attempts []cache.TrainerAttemptRow) int {
	n := 0
	for _, a := range attempts {
		if a.Stage == string(StageRevealed) {
			n++
		}
	}
	return n
}

func medianRecentRisk(attempts []cache.TrainerAttemptRow) float64 {
	var risks []float64
	for _, a := range attempts {
		if a.CommitJSON == "" {
			continue
		}
		var cm CommitRequest
		if json.Unmarshal([]byte(a.CommitJSON), &cm) == nil && cm.Decision != DecisionPass && cm.RiskUSD > 0 {
			risks = append(risks, cm.RiskUSD)
		}
	}
	if len(risks) > 10 {
		risks = risks[len(risks)-10:]
	}
	return medianFloat(risks)
}

func collectPriorViolationObs(attempts []cache.TrainerAttemptRow) map[string][]violationObs {
	out := make(map[string][]violationObs)
	for _, a := range attempts {
		if a.Stage != string(StageRevealed) || a.RevealJSON == "" {
			continue
		}
		var rv RevealResult
		if json.Unmarshal([]byte(a.RevealJSON), &rv) != nil {
			continue
		}
		for _, code := range rv.ProcessScore.P0Codes {
			out[code] = append(out[code], violationObs{
				netR:      rv.GroundTruth.UserPlanNetR,
				clusterID: fmt.Sprintf("day_%d", rv.GroundTruth.ActualCursorTS/86400),
			})
		}
	}
	return out
}
