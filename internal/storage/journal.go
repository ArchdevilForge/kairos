package storage

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

// Journal record kinds (one JSONL, last-write-wins per id where applicable).
const (
	JournalKindSession    = "session"
	JournalKindTicket     = "ticket"
	JournalKindDecision   = "decision"
	JournalKindOutcome    = "outcome"
	JournalKindCandidates = "candidates"
	JournalKindAnnotation = "annotation"
)

// JournalPath is the trading desk research log (sessions/tickets/decisions).
func JournalPath(cfg types.StorageConfig) string {
	return filepath.Join(Dir(cfg), "trading-journal.jsonl")
}

// Journal is an append-only JSONL store for the decision desk.
// ponytail: JSONL not SQLite until query load needs it.
type Journal struct {
	path string
	mu   sync.Mutex
	meta ResearchMeta

	syncState jsonlSyncState

	sessions    []types.OpportunitySession
	sessionIdx  map[string]int
	tickets     []types.DecisionTicket
	ticketIdx   map[string]int
	decisions   []types.DecisionRecord
	decisionIdx map[string]int
	outcomes    []CounterfactualOutcome
	outcomeIdx  map[string]int
	candidates  map[string]SessionCandidates
	annotations []GateAnnotation
}

// SetMetadata attaches reproducibility metadata to all subsequently appended
// lines. Call once at startup (engine wires git_sha/config_hash/strategy).
func (j *Journal) SetMetadata(m ResearchMeta) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.meta = m
}

// NewJournal opens or creates the trading journal.
func NewJournal(cfg types.StorageConfig) (*Journal, error) {
	dir := Dir(cfg)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("journal mkdir: %w", err)
	}
	return &Journal{path: JournalPath(cfg)}, nil
}

// Path returns the journal file path.
func (j *Journal) Path() string {
	if j == nil {
		return ""
	}
	return j.path
}

type journalLine struct {
	Kind    string          `json:"kind"`
	ID      string          `json:"id,omitempty"`
	At      time.Time       `json:"at"`
	Payload json.RawMessage `json:"payload"`

	// Research metadata (P1): 保证半年后能复现"哪个版本的策略产生了这行记录"。
	GitSHA          string `json:"git_sha,omitempty"`
	ConfigHash      string `json:"config_hash,omitempty"`
	StrategyVersion string `json:"strategy_version,omitempty"`
	ExperimentID    string `json:"experiment_id,omitempty"`
	Mode            string `json:"mode,omitempty"` // shadow | paper | live
}

// ResearchMeta is the reproducibility metadata attached to every journal line.
type ResearchMeta struct {
	GitSHA          string
	ConfigHash      string
	StrategyVersion string
	ExperimentID    string
	Mode            string
}

func (j *Journal) append(kind, id string, payload any) error {
	if j == nil {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	rec := journalLine{
		Kind: kind, ID: id, At: time.Now().UTC(), Payload: raw,
		GitSHA: j.meta.GitSHA, ConfigHash: j.meta.ConfigHash,
		StrategyVersion: j.meta.StrategyVersion,
		ExperimentID:    j.meta.ExperimentID, Mode: j.meta.Mode,
	}
	written, postInfo, err := appendJSONLLineWithStat(j.path, rec)
	if err == nil {
		if canApply, isFresh := j.syncState.canApplyOwnAppend(written, postInfo); canApply {
			if isFresh {
				j.resetIndexLocked()
			}
			j.applyPayloadLocked(kind, id, payload)
			j.syncState.recordOwnAppend(postInfo)
		}
	}
	return err
}

func (j *Journal) resetIndexLocked() {
	j.sessions = nil
	j.sessionIdx = make(map[string]int)
	j.tickets = nil
	j.ticketIdx = make(map[string]int)
	j.decisions = nil
	j.decisionIdx = make(map[string]int)
	j.outcomes = nil
	j.outcomeIdx = make(map[string]int)
	j.candidates = make(map[string]SessionCandidates)
	j.annotations = nil
}

func (j *Journal) applySessionLocked(s types.OpportunitySession) {
	if s.ID == "" {
		return
	}
	if j.sessionIdx == nil {
		j.sessionIdx = make(map[string]int)
	}
	cp := cloneSession(s)
	if idx, ok := j.sessionIdx[s.ID]; ok {
		j.sessions[idx] = cp
		return
	}
	j.sessionIdx[s.ID] = len(j.sessions)
	j.sessions = append(j.sessions, cp)
}

func (j *Journal) applyTicketLocked(t types.DecisionTicket) {
	if t.ID == "" {
		return
	}
	if j.ticketIdx == nil {
		j.ticketIdx = make(map[string]int)
	}
	cp := cloneTicket(t)
	if idx, ok := j.ticketIdx[t.ID]; ok {
		j.tickets[idx] = cp
		return
	}
	j.ticketIdx[t.ID] = len(j.tickets)
	j.tickets = append(j.tickets, cp)
}

func (j *Journal) applyDecisionLocked(lineID string, d types.DecisionRecord) {
	id := d.TicketID
	if id == "" {
		id = lineID
	}
	if id == "" {
		return
	}
	if j.decisionIdx == nil {
		j.decisionIdx = make(map[string]int)
	}
	cp := cloneDecision(d)
	if cp.TicketID == "" {
		cp.TicketID = id
	}
	if idx, ok := j.decisionIdx[id]; ok {
		j.decisions[idx] = cp
		return
	}
	j.decisionIdx[id] = len(j.decisions)
	j.decisions = append(j.decisions, cp)
}

func (j *Journal) applyOutcomeLocked(o CounterfactualOutcome) {
	if o.TicketID == "" {
		return
	}
	if j.outcomeIdx == nil {
		j.outcomeIdx = make(map[string]int)
	}
	cp := cloneOutcome(o)
	if idx, ok := j.outcomeIdx[o.TicketID]; ok {
		j.outcomes[idx] = cp
		return
	}
	j.outcomeIdx[o.TicketID] = len(j.outcomes)
	j.outcomes = append(j.outcomes, cp)
}

func (j *Journal) applyCandidatesLocked(lineID string, c SessionCandidates) {
	if j.candidates == nil {
		j.candidates = make(map[string]SessionCandidates)
	}
	cp := cloneCandidates(c)
	if c.SessionID != "" {
		j.candidates[c.SessionID] = cp
	}
	if lineID != "" && lineID != c.SessionID {
		j.candidates[lineID] = cp
	}
}

func (j *Journal) applyAnnotationLocked(a GateAnnotation) {
	if a.TicketID == "" {
		return
	}
	j.annotations = append(j.annotations, cloneAnnotation(a))
}

func (j *Journal) applyPayloadLocked(kind, id string, payload any) {
	switch kind {
	case JournalKindSession:
		if s, ok := payload.(types.OpportunitySession); ok {
			j.applySessionLocked(s)
		}
	case JournalKindTicket:
		if t, ok := payload.(types.DecisionTicket); ok {
			j.applyTicketLocked(t)
		}
	case JournalKindDecision:
		if d, ok := payload.(types.DecisionRecord); ok {
			j.applyDecisionLocked(id, d)
		}
	case JournalKindOutcome:
		if o, ok := payload.(CounterfactualOutcome); ok {
			j.applyOutcomeLocked(o)
		}
	case JournalKindCandidates:
		if c, ok := payload.(SessionCandidates); ok {
			j.applyCandidatesLocked(id, c)
		}
	case JournalKindAnnotation:
		if a, ok := payload.(GateAnnotation); ok {
			j.applyAnnotationLocked(a)
		}
	}
}

func (j *Journal) applyLineLocked(rec journalLine) {
	switch rec.Kind {
	case JournalKindSession:
		var s types.OpportunitySession
		if err := json.Unmarshal(rec.Payload, &s); err == nil {
			j.applySessionLocked(s)
		}
	case JournalKindTicket:
		var t types.DecisionTicket
		if err := json.Unmarshal(rec.Payload, &t); err == nil {
			j.applyTicketLocked(t)
		}
	case JournalKindDecision:
		var d types.DecisionRecord
		if err := json.Unmarshal(rec.Payload, &d); err == nil {
			j.applyDecisionLocked(rec.ID, d)
		}
	case JournalKindOutcome:
		var o CounterfactualOutcome
		if err := json.Unmarshal(rec.Payload, &o); err == nil {
			j.applyOutcomeLocked(o)
		}
	case JournalKindCandidates:
		var c SessionCandidates
		if err := json.Unmarshal(rec.Payload, &c); err == nil {
			j.applyCandidatesLocked(rec.ID, c)
		}
	case JournalKindAnnotation:
		var a GateAnnotation
		if err := json.Unmarshal(rec.Payload, &a); err == nil {
			j.applyAnnotationLocked(a)
		}
	}
}

func (j *Journal) syncLocked() error {
	return j.syncState.sync(j.path, j.resetIndexLocked, func(line string) bool {
		var rec journalLine
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			return false
		}
		j.applyLineLocked(rec)
		return true
	})
}

// SaveSession persists an opportunity session.
func (j *Journal) SaveSession(s types.OpportunitySession) error {
	return j.append(JournalKindSession, s.ID, s)
}

// SaveTicket persists a decision ticket (re-append updates status).
func (j *Journal) SaveTicket(t types.DecisionTicket) error {
	t.SeasonRegime = types.NormalizeSeasonRegime(t.SeasonRegime)
	t.WinterDefenseHint = types.WinterDefenseHintFor(t.SeasonRegime)
	t.SetupPoint = types.NormalizeSetupPoint(t.SetupPoint)
	return j.append(JournalKindTicket, t.ID, t)
}

// SaveDecision persists a human decision.
func (j *Journal) SaveDecision(d types.DecisionRecord) error {
	return j.append(JournalKindDecision, d.TicketID, d)
}

// CounterfactualOutcome tracks post-ticket path whether or not the human traded.
type CounterfactualOutcome struct {
	SchemaVersion string `json:"schema_version"`

	TicketID      string `json:"ticket_id"`
	SessionID     string `json:"session_id"`
	WaveClusterID string `json:"wave_cluster_id,omitempty"`
	Symbol        string `json:"symbol"`

	Direction types.CycleDirection `json:"direction"`
	Decision  types.HumanDecision  `json:"decision,omitempty"`

	// Phase 2c shadow-only advisory fields (owner decision 2026-11-11).
	// Populated ONLY when genuinely computed from faithful cross-sectional inputs.
	SeasonRegime      types.SeasonRegime `json:"season_regime,omitempty"`
	WinterDefenseHint string             `json:"winter_defense_hint,omitempty"`

	Return5m  *float64 `json:"return_5m,omitempty"`
	Return15m *float64 `json:"return_15m,omitempty"`
	Return1h  *float64 `json:"return_1h,omitempty"`
	Return4h  *float64 `json:"return_4h,omitempty"`

	// Path diagnostics (high/low based) — not tradable EV.
	MFE float64 `json:"mfe"`
	MAE float64 `json:"mae"`

	StopHitFirst   bool `json:"stop_hit_first"`
	TargetHitFirst bool `json:"target_hit_first"`

	// MaxRealizableR = best MFE in R units (path diagnosis only).
	MaxRealizableR float64 `json:"max_realizable_r"`
	// MechanicalR = result under stop/target/fixed-time-exit rules.
	MechanicalR float64 `json:"mechanical_r"`
	// NetR = canonical full-friction NetR (both-side fees + dynamic slippage + accumulated funding / pre-entry 1R).
	NetR float64 `json:"net_r"`

	// Additive Phase 1 close-out, friction, and counterfactual fields (Work Items 11, 12, 13).
	ExitReason          types.ExitReason `json:"exit_reason,omitempty"`
	RealizedFundingUSD  float64          `json:"realized_funding_usd,omitempty"`
	RealizedFeeUSD      float64          `json:"realized_fee_usd,omitempty"`
	RealizedSlippageUSD float64          `json:"realized_slippage_usd,omitempty"`
	Initial1RPct        float64          `json:"initial_1r_pct,omitempty"`
	ExitPrice           float64          `json:"exit_price,omitempty"`
	HumanEntryPrice     float64          `json:"human_entry_price,omitempty"`
	MechHumanEntryR     *float64         `json:"mech_human_entry_r,omitempty"`
	PolicyWaveR         *float64         `json:"policy_wave_r,omitempty"`
	Policy5mR           *float64         `json:"policy_5m_r,omitempty"`
	Policy30mR          *float64         `json:"policy_30m_r,omitempty"`
	PolicyBracketR      *float64         `json:"policy_bracket_r,omitempty"`
	TouchedPresetStop   bool             `json:"touched_preset_stop,omitempty"`
	FakeoutConfirmed    bool             `json:"fakeout_confirmed,omitempty"`
	MarketStressActive  bool             `json:"market_stress_active,omitempty"`
	StructureIntact     bool             `json:"structure_intact,omitempty"`

	Complete5m  bool `json:"complete_5m"`
	Complete15m bool `json:"complete_15m"`
	Complete1h  bool `json:"complete_1h"`
	Complete4h  bool `json:"complete_4h"`
	// Finalized: stop/target hit or fixed 1h time-exit reached — use for Selection Alpha.
	Finalized bool `json:"finalized"`
	// Complete is an alias of Finalized for older readers.
	Complete bool `json:"complete"`

	PathStartUnix int64 `json:"path_start_unix,omitempty"`
	PathEndUnix   int64 `json:"path_end_unix,omitempty"`
	AsOfUnix      int64 `json:"as_of_unix"`
}

// CounterfactualSchemaVersion is the outcome contract version.
const CounterfactualSchemaVersion = "counterfactual_outcome.v1"

// SaveOutcome persists a counterfactual/actual path outcome.
func (j *Journal) SaveOutcome(o CounterfactualOutcome) error {
	if o.SchemaVersion == "" {
		o.SchemaVersion = CounterfactualSchemaVersion
	}
	o.SeasonRegime = types.NormalizeSeasonRegime(o.SeasonRegime)
	o.WinterDefenseHint = types.WinterDefenseHintFor(o.SeasonRegime)
	return j.append(JournalKindOutcome, o.TicketID, o)
}

// GateAnnotation records a behavior-gate verdict on a ticket (doctrine §9b):
// rejected tickets stay as shadow/counterfactual records; overrides must leave
// a trace with the violated codes.
type GateAnnotation struct {
	SchemaVersion string `json:"schema_version"`

	TicketID string   `json:"ticket_id"`
	Codes    []string `json:"codes"` // GATE_* reason codes
	Override bool     `json:"override"`
	Note     string   `json:"note,omitempty"`
	At       int64    `json:"at"`
}

// GateAnnotationSchemaVersion is the annotation contract version.
const GateAnnotationSchemaVersion = "gate_annotation.v1"

// SaveAnnotation persists a gate annotation.
func (j *Journal) SaveAnnotation(a GateAnnotation) error {
	if a.SchemaVersion == "" {
		a.SchemaVersion = GateAnnotationSchemaVersion
	}
	return j.append(JournalKindAnnotation, a.TicketID, a)
}

// ListAnnotations returns all gate annotations in append order.
func (j *Journal) ListAnnotations() ([]GateAnnotation, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	if len(j.annotations) == 0 {
		return nil, nil
	}
	out := make([]GateAnnotation, len(j.annotations))
	for i, a := range j.annotations {
		out[i] = cloneAnnotation(a)
	}
	return out, nil
}

// CooldownStats summarizes same-symbol recent loss/stop history for dual-track cooldown (Work Item 9).
type CooldownStats struct {
	LastLossAt              time.Time
	ConsecutiveStops24h     int
	CumulativeTrialLoss24hR float64
}

// SameSymbolCooldownStatsFromOutcomes computes dual-track cooldown inputs for symbol from preloaded outcomes.
func SameSymbolCooldownStatsFromOutcomes(outs []CounterfactualOutcome, symbol string, now time.Time) CooldownStats {
	type timedOutcome struct {
		end    int64
		netR   float64
		isStop bool
	}
	var accepted []timedOutcome
	for i := range outs {
		o := &outs[i]
		if o.Symbol != symbol || o.Decision != types.DecisionAccepted || !o.Finalized {
			continue
		}
		end := o.PathEndUnix
		if end == 0 {
			end = o.AsOfUnix
		}
		isStop := o.NetR < 0 ||
			o.StopHitFirst ||
			o.ExitReason == types.ExitReasonProtectiveStop ||
			o.ExitReason == types.ExitReasonFakeoutAbort
		accepted = append(accepted, timedOutcome{end: end, netR: o.NetR, isStop: isStop})
	}
	sort.Slice(accepted, func(i, k int) bool {
		return accepted[i].end < accepted[k].end
	})

	var stats CooldownStats
	var latestLoss int64
	cutoff24h := now.Add(-24 * time.Hour).Unix()

	for _, item := range accepted {
		if item.netR < 0 && item.end > latestLoss {
			latestLoss = item.end
		}
		if !now.IsZero() && item.end >= cutoff24h && item.end <= now.Unix() {
			if item.netR < 0 {
				stats.CumulativeTrialLoss24hR += item.netR
			}
		}
	}
	// Count consecutive stops from the most recent accepted outcome within 24h backwards.
	for idx := len(accepted) - 1; idx >= 0; idx-- {
		item := accepted[idx]
		if !now.IsZero() && (item.end < cutoff24h || item.end > now.Unix()) {
			continue
		}
		if item.isStop {
			stats.ConsecutiveStops24h++
		} else {
			break
		}
	}
	if latestLoss > 0 {
		stats.LastLossAt = time.Unix(latestLoss, 0)
	}
	return stats
}

// SameSymbolCooldownStats computes the dual-track cooldown inputs for symbol as of now (Work Item 9).
func (j *Journal) SameSymbolCooldownStats(symbol string, now time.Time) (CooldownStats, error) {
	outs, err := j.ListOutcomes()
	if err != nil {
		return CooldownStats{}, err
	}
	return SameSymbolCooldownStatsFromOutcomes(outs, symbol, now), nil
}

// SessionCandidates is the ranked board attached to a session (may have 0 tickets).
type SessionCandidates struct {
	SessionID  string                       `json:"session_id"`
	EventID    string                       `json:"event_id"`
	Candidates []types.DirectionalCandidate `json:"candidates"`
}

// SaveCandidates stores the dual-sided rank board for a session.
func (j *Journal) SaveCandidates(c SessionCandidates) error {
	return j.append(JournalKindCandidates, c.SessionID, c)
}

// GetCandidates returns the latest candidate board for a session.
func (j *Journal) GetCandidates(sessionID string) (SessionCandidates, bool, error) {
	if j == nil {
		return SessionCandidates{}, false, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return SessionCandidates{}, false, err
	}
	c, ok := j.candidates[sessionID]
	if !ok {
		return SessionCandidates{}, false, nil
	}
	return cloneCandidates(c), true, nil
}

// GetOutcome returns the latest counterfactual row for a ticket.
func (j *Journal) GetOutcome(ticketID string) (CounterfactualOutcome, bool, error) {
	if j == nil {
		return CounterfactualOutcome{}, false, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return CounterfactualOutcome{}, false, err
	}
	idx, ok := j.outcomeIdx[ticketID]
	if !ok {
		return CounterfactualOutcome{}, false, nil
	}
	return cloneOutcome(j.outcomes[idx]), true, nil
}

func (j *Journal) readAll() ([]journalLine, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	var lines []journalLine
	err := scanJSONLLines(j.path, 2*1024*1024, func(line string) {
		var rec journalLine
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			return
		}
		lines = append(lines, rec)
	})
	if os.IsNotExist(err) {
		return nil, nil
	}
	return lines, err
}

// JournalSnapshot holds a point-in-time defensive copy of tickets, decisions,
// outcomes, and annotations read under a single lock and stat check.
// DecisionIdx and OutcomeIdx map ticket_id to slice indices in Decisions and Outcomes.
type JournalSnapshot struct {
	Tickets     []types.DecisionTicket
	Decisions   []types.DecisionRecord
	DecisionIdx map[string]int
	Outcomes    []CounterfactualOutcome
	OutcomeIdx  map[string]int
	Annotations []GateAnnotation
}

// Snapshot returns a consistent defensive copy of tickets, decisions, outcomes,
// and annotations in one synchronized pass.
func (j *Journal) Snapshot() (JournalSnapshot, error) {
	if j == nil {
		return JournalSnapshot{
			DecisionIdx: make(map[string]int),
			OutcomeIdx:  make(map[string]int),
		}, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return JournalSnapshot{}, err
	}
	return j.snapshotLocked(), nil
}

func (j *Journal) snapshotLocked() JournalSnapshot {
	tickets := make([]types.DecisionTicket, len(j.tickets))
	for i := range j.tickets {
		tickets[len(j.tickets)-1-i] = cloneTicket(j.tickets[i])
	}
	decisions := make([]types.DecisionRecord, len(j.decisions))
	for i := range j.decisions {
		decisions[i] = cloneDecision(j.decisions[i])
	}
	decisionIdx := maps.Clone(j.decisionIdx)
	if decisionIdx == nil {
		decisionIdx = make(map[string]int)
	}
	outcomes := make([]CounterfactualOutcome, len(j.outcomes))
	for i := range j.outcomes {
		outcomes[i] = cloneOutcome(j.outcomes[i])
	}
	outcomeIdx := maps.Clone(j.outcomeIdx)
	if outcomeIdx == nil {
		outcomeIdx = make(map[string]int)
	}
	var annotations []GateAnnotation
	if len(j.annotations) > 0 {
		totalCodes := 0
		for i := range j.annotations {
			totalCodes += len(j.annotations[i].Codes)
		}
		var codeSlab []string
		if totalCodes > 0 {
			codeSlab = make([]string, totalCodes)
		}
		codeOff := 0
		annotations = make([]GateAnnotation, len(j.annotations))
		for i := range j.annotations {
			a := j.annotations[i]
			if n := len(a.Codes); n > 0 {
				copy(codeSlab[codeOff:codeOff+n], a.Codes)
				a.Codes = codeSlab[codeOff : codeOff+n : codeOff+n]
				codeOff += n
			} else if a.Codes != nil {
				a.Codes = []string{}
			}
			annotations[i] = a
		}
	}
	return JournalSnapshot{
		Tickets:     tickets,
		Decisions:   decisions,
		DecisionIdx: decisionIdx,
		Outcomes:    outcomes,
		OutcomeIdx:  outcomeIdx,
		Annotations: annotations,
	}
}

// ListSessions returns sessions, last-write-wins by id, newest-first.
func (j *Journal) ListSessions() ([]types.OpportunitySession, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	out := make([]types.OpportunitySession, len(j.sessions))
	for i := range j.sessions {
		out[len(j.sessions)-1-i] = cloneSession(j.sessions[i])
	}
	return out, nil
}

// ListTickets returns tickets last-write-wins, newest-first. sessionID filters if non-empty.
func (j *Journal) ListTickets(sessionID string) ([]types.DecisionTicket, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	if sessionID == "" {
		out := make([]types.DecisionTicket, len(j.tickets))
		for i := range j.tickets {
			out[len(j.tickets)-1-i] = cloneTicket(j.tickets[i])
		}
		return out, nil
	}
	out := make([]types.DecisionTicket, 0, len(j.tickets))
	for i := len(j.tickets) - 1; i >= 0; i-- {
		if j.tickets[i].SessionID != sessionID {
			continue
		}
		out = append(out, cloneTicket(j.tickets[i]))
	}
	return out, nil
}

// TicketModes returns the latest recorded journal Mode ("shadow", "paper", "live") per ticket ID.
func (j *Journal) TicketModes() (map[string]string, error) {
	lines, err := j.readAll()
	if err != nil {
		return nil, err
	}
	modes := make(map[string]string)
	for _, ln := range lines {
		if ln.Mode == "" {
			continue
		}
		if ln.Kind != JournalKindTicket && ln.Kind != JournalKindDecision && ln.Kind != JournalKindOutcome {
			continue
		}
		id := strings.TrimSpace(ln.ID)
		if id == "" {
			continue
		}
		modes[id] = strings.ToLower(strings.TrimSpace(ln.Mode))
	}
	return modes, nil
}

// GetTicket returns the latest ticket by id (last append wins).
func (j *Journal) GetTicket(id string) (types.DecisionTicket, bool, error) {
	if j == nil {
		return types.DecisionTicket{}, false, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return types.DecisionTicket{}, false, err
	}
	idx, ok := j.ticketIdx[id]
	if !ok {
		return types.DecisionTicket{}, false, nil
	}
	return cloneTicket(j.tickets[idx]), true, nil
}

// GetDecision returns the latest human decision for a ticket.
func (j *Journal) GetDecision(ticketID string) (types.DecisionRecord, bool, error) {
	if j == nil {
		return types.DecisionRecord{}, false, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return types.DecisionRecord{}, false, err
	}
	idx, ok := j.decisionIdx[ticketID]
	if !ok {
		return types.DecisionRecord{}, false, nil
	}
	return cloneDecision(j.decisions[idx]), true, nil
}

// ListOutcomes returns latest outcome per ticket id.
func (j *Journal) ListOutcomes() ([]CounterfactualOutcome, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	out := make([]CounterfactualOutcome, len(j.outcomes))
	for i := range j.outcomes {
		out[len(j.outcomes)-1-i] = cloneOutcome(j.outcomes[i])
	}
	return out, nil
}

// ListDecisions returns the latest human decision record per ticket id.
func (j *Journal) ListDecisions() (map[string]types.DecisionRecord, error) {
	if j == nil {
		return nil, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	latest := make(map[string]types.DecisionRecord, len(j.decisionIdx))
	for id, idx := range j.decisionIdx {
		latest[id] = cloneDecision(j.decisions[idx])
	}
	return latest, nil
}

// TrialBudgetStats counts active/accepted/closed trial tickets in [now-window, now] for Phase 3b A1.
// Explicitly rejected, missed, or expired candidate tickets do not consume the owner's 3-trial budget.
func (j *Journal) TrialBudgetStats(
	symbol string,
	setupPoint types.SetupPoint,
	excludeTicketID string,
	now time.Time,
	window time.Duration,
) (sameSetup int, sameSymbol int, err error) {
	if j == nil {
		return 0, 0, nil
	}
	tickets, err := j.ListTickets("")
	if err != nil {
		return 0, 0, err
	}
	if window <= 0 {
		window = 24 * time.Hour
	}
	nowUnix := now.Unix()
	cutoffUnix := now.Add(-window).Unix()
	normTarget := types.NormalizeSetupPoint(setupPoint)

	for _, t := range tickets {
		if t.ID == excludeTicketID || t.Symbol != symbol {
			continue
		}
		if t.Status == types.TicketStatusRejected ||
			t.Status == types.TicketStatusMissed ||
			t.Status == types.TicketStatusExpired {
			continue
		}
		ts := t.CreatedAt
		if ts == 0 {
			ts = t.SignalAt
		}
		if !now.IsZero() && ts > 0 && (ts < cutoffUnix || ts > nowUnix) {
			continue
		}
		sameSymbol++
		if normTarget != "" && types.NormalizeSetupPoint(t.SetupPoint) == normTarget {
			sameSetup++
		}
	}
	return sameSetup, sameSymbol, nil
}

// RelapseStats carries pure journal-derived facts for STRATEGY §12 relapse warnings (Phase 3b A4).
type RelapseStats struct {
	LastStopSameSymbolAt        time.Time
	LastStopSameSymbolDirection types.CycleDirection
	GlobalConsecutiveStops      int
	RecentTicketsInChurnWindow  int
	LastOutcomeWasLoss          bool
	RecentPersonalRiskUSD       []float64
}

// RelapseHistoryStats computes STRATEGY §12 relapse warning inputs from the journal as of now.
func (j *Journal) RelapseHistoryStats(
	symbol string,
	excludeTicketID string,
	now time.Time,
	churnWindow time.Duration,
	recentSampleSize int,
) (RelapseStats, error) {
	var stats RelapseStats
	if j == nil {
		return stats, nil
	}
	snap, err := j.Snapshot()
	if err != nil {
		return stats, err
	}
	return RelapseHistoryStatsFromSnapshot(
		snap,
		symbol,
		excludeTicketID,
		now,
		churnWindow,
		recentSampleSize,
	), nil
}

// RelapseHistoryStatsFromSnapshot computes STRATEGY §12 relapse warning inputs from a preloaded JournalSnapshot.
func RelapseHistoryStatsFromSnapshot(
	snap JournalSnapshot,
	symbol string,
	excludeTicketID string,
	now time.Time,
	churnWindow time.Duration,
	recentSampleSize int,
) RelapseStats {
	tickets := snap.Tickets
	outcomes := snap.Outcomes
	decisions := snap.Decisions
	decisionIdx := snap.DecisionIdx
	var stats RelapseStats

	ticketIDs := make(map[string]struct{}, len(tickets))
	for i := range tickets {
		ticketIDs[tickets[i].ID] = struct{}{}
	}

	type closedTrade struct {
		ticketID string
		symbol   string
		dir      types.CycleDirection
		endUnix  int64
		isStop   bool
		isLoss   bool
	}
	closedList := make([]closedTrade, 0, len(outcomes))
	closedIDs := make(map[string]struct{}, len(outcomes))

	for i := range outcomes {
		o := &outcomes[i]
		if o.TicketID == excludeTicketID || o.Decision != types.DecisionAccepted || !o.Finalized {
			continue
		}
		end := o.PathEndUnix
		if end == 0 {
			end = o.AsOfUnix
		}
		if !now.IsZero() && end > 0 && end > now.Unix() {
			continue
		}
		isLoss := o.NetR < 0
		isStop := isLoss || o.StopHitFirst ||
			o.ExitReason == types.ExitReasonProtectiveStop ||
			o.ExitReason == types.ExitReasonFakeoutAbort
		closedIDs[o.TicketID] = struct{}{}
		closedList = append(closedList, closedTrade{
			ticketID: o.TicketID,
			symbol:   o.Symbol,
			dir:      o.Direction,
			endUnix:  end,
			isStop:   isStop,
			isLoss:   isLoss,
		})
	}

	// Also merge tickets closed via `kairos-desk close` when outcome tracker has not finalized yet.
	for i := range tickets {
		t := &tickets[i]
		if t.ID == excludeTicketID || t.Status != types.TicketStatusClosed {
			continue
		}
		if _, exists := closedIDs[t.ID]; exists {
			continue
		}
		end := t.ClosedAt
		if end == 0 {
			end = t.CreatedAt
		}
		if !now.IsZero() && end > 0 && end > now.Unix() {
			continue
		}
		isStop := t.ExitReason == types.ExitReasonProtectiveStop ||
			t.ExitReason == types.ExitReasonFakeoutAbort
		isLoss := isStop
		if t.ExitPrice > 0 && t.RiskPlan.EntryPrice > 0 {
			switch t.Direction {
			case types.CycleDirectionUp:
				if t.ExitPrice < t.RiskPlan.EntryPrice {
					isLoss = true
				}
			case types.CycleDirectionDown:
				if t.ExitPrice > t.RiskPlan.EntryPrice {
					isLoss = true
				}
			}
			if isLoss && (t.ExitReason == "" || t.RiskPlan.StopPrice > 0) {
				if (t.Direction == types.CycleDirectionUp && t.ExitPrice <= t.RiskPlan.StopPrice*1.0005) ||
					(t.Direction == types.CycleDirectionDown && t.ExitPrice >= t.RiskPlan.StopPrice*0.9995) {
					isStop = true
				}
			}
		}
		closedIDs[t.ID] = struct{}{}
		closedList = append(closedList, closedTrade{
			ticketID: t.ID,
			symbol:   t.Symbol,
			dir:      t.Direction,
			endUnix:  end,
			isStop:   isStop,
			isLoss:   isLoss,
		})
	}

	sort.Slice(closedList, func(i, k int) bool {
		if closedList[i].endUnix != closedList[k].endUnix {
			return closedList[i].endUnix < closedList[k].endUnix
		}
		return closedList[i].ticketID < closedList[k].ticketID
	})

	for _, ct := range closedList {
		if ct.symbol == symbol && ct.isStop && ct.endUnix > 0 {
			stats.LastStopSameSymbolAt = time.Unix(ct.endUnix, 0)
			stats.LastStopSameSymbolDirection = ct.dir
		}
	}
	for i := len(closedList) - 1; i >= 0; i-- {
		if closedList[i].isStop {
			stats.GlobalConsecutiveStops++
		} else {
			break
		}
	}
	if len(closedList) > 0 {
		stats.LastOutcomeWasLoss = closedList[len(closedList)-1].isLoss
	}

	if churnWindow <= 0 {
		churnWindow = 60 * time.Minute
	}
	if recentSampleSize <= 0 {
		recentSampleSize = 10
	}
	cutoffChurn := now.Add(-churnWindow).Unix()

	type timedRisk struct {
		at      int64
		id      string
		riskUSD float64
	}
	riskRows := make([]timedRisk, 0, len(tickets))

	for i := range tickets {
		t := &tickets[i]
		if t.ID == excludeTicketID {
			continue
		}
		if t.Status == types.TicketStatusRejected ||
			t.Status == types.TicketStatusMissed ||
			t.Status == types.TicketStatusExpired {
			continue
		}
		ticketTS := t.CreatedAt
		if ticketTS == 0 {
			ticketTS = t.SignalAt
		}
		if ticketTS == 0 {
			if idx, ok := decisionIdx[t.ID]; ok && decisions[idx].DecidedAt > 0 {
				ticketTS = decisions[idx].DecidedAt
			}
		}
		if !now.IsZero() && ticketTS > 0 && ticketTS >= cutoffChurn && ticketTS <= now.Unix() {
			stats.RecentTicketsInChurnWindow++
		}

		// Collect personal historical risk USD from accepted/closed trades.
		dIdx, hasDec := decisionIdx[t.ID]
		var dec *types.DecisionRecord
		if hasDec {
			dec = &decisions[dIdx]
		}
		ts := ticketTS
		if hasDec && dec.DecidedAt > 0 {
			ts = dec.DecidedAt
		}
		isTraded := t.Status == types.TicketStatusAccepted ||
			t.Status == types.TicketStatusClosed ||
			(hasDec && dec.Decision == types.DecisionAccepted)
		if !isTraded {
			continue
		}
		if !now.IsZero() && ts > 0 && ts > now.Unix() {
			continue
		}
		riskUSD := 0.0
		if hasDec && dec.PlannedMaxLossUSD != nil && *dec.PlannedMaxLossUSD > 0 {
			riskUSD = *dec.PlannedMaxLossUSD
		} else if t.RiskPlan.SuggestedNotional > 0 {
			stopPct := t.RiskPlan.EffectiveStopPct
			if stopPct <= 0 {
				stopPct = t.RiskPlan.StopDistancePct
			}
			if stopPct > 0 {
				riskUSD = t.RiskPlan.SuggestedNotional * (stopPct / 100.0)
			}
		}
		if riskUSD > 0 {
			riskRows = append(riskRows, timedRisk{at: ts, id: t.ID, riskUSD: riskUSD})
		}
	}
	// Also check decisions whose ticket might only have PlannedMaxLossUSD without ticket status update.
	for id, idx := range decisionIdx {
		dec := &decisions[idx]
		if id == excludeTicketID || dec.Decision != types.DecisionAccepted {
			continue
		}
		if _, exists := ticketIDs[id]; exists {
			continue
		}
		if dec.PlannedMaxLossUSD != nil && *dec.PlannedMaxLossUSD > 0 {
			riskRows = append(riskRows, timedRisk{at: dec.DecidedAt, id: id, riskUSD: *dec.PlannedMaxLossUSD})
		}
	}

	sort.Slice(riskRows, func(i, k int) bool {
		if riskRows[i].at != riskRows[k].at {
			return riskRows[i].at < riskRows[k].at
		}
		return riskRows[i].id < riskRows[k].id
	})
	if len(riskRows) > recentSampleSize {
		riskRows = riskRows[len(riskRows)-recentSampleSize:]
	}
	for _, r := range riskRows {
		stats.RecentPersonalRiskUSD = append(stats.RecentPersonalRiskUSD, r.riskUSD)
	}

	return stats
}

// DetectGitSHA returns the current commit revision: build-info vcs.revision
// (release builds) or .git/HEAD (dev checkout). Empty when undetectable.
func DetectGitSHA() string {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, s := range bi.Settings {
			if s.Key == "vcs.revision" && s.Value != "" {
				return s.Value
			}
		}
	}
	// Dev fallback: read .git/HEAD one level up from the working dir.
	raw, err := os.ReadFile(filepath.Join("..", ".git", "HEAD"))
	if err != nil {
		return ""
	}
	ref := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(ref, "ref: ") {
		return ref[:min(len(ref), 12)]
	}
	b, err := os.ReadFile(filepath.Join("..", ".git", strings.TrimPrefix(ref, "ref: ")))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))[:12]
}

// ConfigHashOf returns a short sha256 fingerprint of the marshaled config —
// enough to distinguish "which config ran this session".
func ConfigHashOf(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return fmt.Sprintf("%x", sum[:6])
}
