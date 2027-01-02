package storage

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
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

	cursor jsonlCursor

	sessions    []types.OpportunitySession
	sessionIdx  map[string]int
	tickets     []types.DecisionTicket
	ticketIdx   map[string]int
	decisions   map[string]types.DecisionRecord
	outcomes    []CounterfactualOutcome
	outcomeIdx  map[string]int
	candidates  map[string]SessionCandidates
	annotations []GateAnnotation
}

// JournalSnapshot holds a point-in-time consistent copy of journal records.
type JournalSnapshot struct {
	Tickets     []types.DecisionTicket
	Decisions   map[string]types.DecisionRecord
	Outcomes    []CounterfactualOutcome
	Annotations []GateAnnotation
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

func cloneStrings(src []string) []string {
	if src == nil {
		return nil
	}
	cp := make([]string, len(src))
	copy(cp, src)
	return cp
}

func cloneFloat64Ptr(p *float64) *float64 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneCycleMap(m types.CycleMap) types.CycleMap {
	if len(m.Nodes) == 0 && len(m.Summary) == 0 {
		if m.Nodes != nil {
			m.Nodes = make(map[string]types.CycleNode)
		}
		if m.Summary != nil {
			m.Summary = []string{}
		}
		return m
	}
	cp := m
	if m.Nodes != nil {
		nodes := make(map[string]types.CycleNode, len(m.Nodes))
		for k, n := range m.Nodes {
			if n.Evidence != nil {
				ev := make([]types.Evidence, len(n.Evidence))
				copy(ev, n.Evidence)
				n.Evidence = ev
			}
			nodes[k] = n
		}
		cp.Nodes = nodes
	}
	cp.Summary = cloneStrings(m.Summary)
	return cp
}

func cloneSession(s types.OpportunitySession) types.OpportunitySession {
	s.MarketCycle = cloneCycleMap(s.MarketCycle)
	return s
}

func cloneTicket(t types.DecisionTicket) types.DecisionTicket {
	t.MarketCycle = cloneCycleMap(t.MarketCycle)
	t.SymbolCycle = cloneCycleMap(t.SymbolCycle)
	t.EntryPlan.Notes = cloneStrings(t.EntryPlan.Notes)
	t.Reasons = cloneStrings(t.Reasons)
	t.Warnings = cloneStrings(t.Warnings)
	t.Invalidations = cloneStrings(t.Invalidations)
	return t
}

func cloneDecision(d types.DecisionRecord) types.DecisionRecord {
	d.ReasonCodes = cloneStrings(d.ReasonCodes)
	d.PlannedEntry = cloneFloat64Ptr(d.PlannedEntry)
	d.PlannedStop = cloneFloat64Ptr(d.PlannedStop)
	d.PlannedRiskR = cloneFloat64Ptr(d.PlannedRiskR)
	d.PlannedMaxLossUSD = cloneFloat64Ptr(d.PlannedMaxLossUSD)
	return d
}

func cloneOutcome(o CounterfactualOutcome) CounterfactualOutcome {
	o.Return5m = cloneFloat64Ptr(o.Return5m)
	o.Return15m = cloneFloat64Ptr(o.Return15m)
	o.Return1h = cloneFloat64Ptr(o.Return1h)
	o.Return4h = cloneFloat64Ptr(o.Return4h)
	o.MechHumanEntryR = cloneFloat64Ptr(o.MechHumanEntryR)
	o.PolicyWaveR = cloneFloat64Ptr(o.PolicyWaveR)
	o.Policy5mR = cloneFloat64Ptr(o.Policy5mR)
	o.Policy30mR = cloneFloat64Ptr(o.Policy30mR)
	o.PolicyBracketR = cloneFloat64Ptr(o.PolicyBracketR)
	return o
}

func cloneCandidates(c SessionCandidates) SessionCandidates {
	if c.Candidates != nil {
		list := make([]types.DirectionalCandidate, len(c.Candidates))
		for i, cand := range c.Candidates {
			cand.Reasons = cloneStrings(cand.Reasons)
			cand.Warnings = cloneStrings(cand.Warnings)
			list[i] = cand
		}
		c.Candidates = list
	}
	return c
}

func cloneAnnotation(a GateAnnotation) GateAnnotation {
	a.Codes = cloneStrings(a.Codes)
	return a
}

func (j *Journal) resetIndexLocked() {
	j.sessions = nil
	j.sessionIdx = make(map[string]int)
	j.tickets = nil
	j.ticketIdx = make(map[string]int)
	j.decisions = make(map[string]types.DecisionRecord)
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

func (j *Journal) applyDecisionLocked(d types.DecisionRecord, fallbackID string) {
	id := d.TicketID
	if id == "" {
		id = fallbackID
	}
	if id == "" {
		return
	}
	if j.decisions == nil {
		j.decisions = make(map[string]types.DecisionRecord)
	}
	j.decisions[id] = cloneDecision(d)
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

func (j *Journal) applyCandidatesLocked(c SessionCandidates, fallbackID string) {
	if j.candidates == nil {
		j.candidates = make(map[string]SessionCandidates)
	}
	cp := cloneCandidates(c)
	if c.SessionID != "" {
		j.candidates[c.SessionID] = cp
	}
	if fallbackID != "" && fallbackID != c.SessionID {
		j.candidates[fallbackID] = cp
	}
}

func (j *Journal) applyAnnotationLocked(a GateAnnotation) {
	if a.TicketID == "" {
		return
	}
	j.annotations = append(j.annotations, cloneAnnotation(a))
}

func (j *Journal) applyRawLineLocked(raw []byte) bool {
	var ln journalLine
	if err := json.Unmarshal(raw, &ln); err != nil {
		return false
	}
	switch ln.Kind {
	case JournalKindSession:
		var s types.OpportunitySession
		if err := json.Unmarshal(ln.Payload, &s); err == nil {
			j.applySessionLocked(s)
		}
	case JournalKindTicket:
		var t types.DecisionTicket
		if err := json.Unmarshal(ln.Payload, &t); err == nil {
			j.applyTicketLocked(t)
		}
	case JournalKindDecision:
		var d types.DecisionRecord
		if err := json.Unmarshal(ln.Payload, &d); err == nil {
			j.applyDecisionLocked(d, ln.ID)
		}
	case JournalKindOutcome:
		var o CounterfactualOutcome
		if err := json.Unmarshal(ln.Payload, &o); err == nil {
			j.applyOutcomeLocked(o)
		}
	case JournalKindCandidates:
		var c SessionCandidates
		if err := json.Unmarshal(ln.Payload, &c); err == nil {
			j.applyCandidatesLocked(c, ln.ID)
		}
	case JournalKindAnnotation:
		var a GateAnnotation
		if err := json.Unmarshal(ln.Payload, &a); err == nil {
			j.applyAnnotationLocked(a)
		}
	}
	return true
}

func (j *Journal) syncLocked() error {
	return j.cursor.sync(j.path, j.resetIndexLocked, j.applyRawLineLocked)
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
	written, postInfo, err := appendJSONLLineWithInfo(j.path, rec)
	if err == nil {
		j.cursor.recordAppend(written, postInfo, j.resetIndexLocked, func() {
			switch p := payload.(type) {
			case types.OpportunitySession:
				j.applySessionLocked(p)
			case types.DecisionTicket:
				j.applyTicketLocked(p)
			case types.DecisionRecord:
				j.applyDecisionLocked(p, id)
			case CounterfactualOutcome:
				j.applyOutcomeLocked(p)
			case SessionCandidates:
				j.applyCandidatesLocked(p, id)
			case GateAnnotation:
				j.applyAnnotationLocked(p)
			}
		})
	}
	return err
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
	accepted := make([]timedOutcome, 0, len(outs))
	for _, o := range outs {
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
	if j == nil {
		return CooldownStats{}, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return CooldownStats{}, err
	}
	return SameSymbolCooldownStatsFromOutcomes(j.outcomes, symbol, now), nil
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

// Snapshot returns a consistent point-in-time copy of tickets, decisions,
// outcomes, and annotations under a single lock and file sync.
func (j *Journal) Snapshot() (JournalSnapshot, error) {
	if j == nil {
		return JournalSnapshot{Decisions: map[string]types.DecisionRecord{}}, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return JournalSnapshot{}, err
	}
	snap := JournalSnapshot{
		Tickets:     make([]types.DecisionTicket, len(j.tickets)),
		Decisions:   make(map[string]types.DecisionRecord, len(j.decisions)),
		Outcomes:    make([]CounterfactualOutcome, len(j.outcomes)),
		Annotations: make([]GateAnnotation, len(j.annotations)),
	}
	for i, n := 0, len(j.tickets); i < n; i++ {
		snap.Tickets[i] = cloneTicket(j.tickets[n-1-i])
	}
	for id, d := range j.decisions {
		snap.Decisions[id] = cloneDecision(d)
	}
	for i, n := 0, len(j.outcomes); i < n; i++ {
		snap.Outcomes[i] = cloneOutcome(j.outcomes[n-1-i])
	}
	for i, a := range j.annotations {
		snap.Annotations[i] = cloneAnnotation(a)
	}
	return snap, nil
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
	for i, n := 0, len(j.sessions); i < n; i++ {
		out[i] = cloneSession(j.sessions[n-1-i])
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
	out := make([]types.DecisionTicket, 0, len(j.tickets))
	for i := len(j.tickets) - 1; i >= 0; i-- {
		t := j.tickets[i]
		if sessionID != "" && t.SessionID != sessionID {
			continue
		}
		out = append(out, cloneTicket(t))
	}
	return out, nil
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
	d, ok := j.decisions[ticketID]
	if !ok {
		return types.DecisionRecord{}, false, nil
	}
	return cloneDecision(d), true, nil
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
	for i, n := 0, len(j.outcomes); i < n; i++ {
		out[i] = cloneOutcome(j.outcomes[n-1-i])
	}
	return out, nil
}

// ListDecisions returns the latest human decision record per ticket id.
func (j *Journal) ListDecisions() (map[string]types.DecisionRecord, error) {
	if j == nil {
		return map[string]types.DecisionRecord{}, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return nil, err
	}
	latest := make(map[string]types.DecisionRecord, len(j.decisions))
	for id, d := range j.decisions {
		latest[id] = cloneDecision(d)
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
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return 0, 0, err
	}
	if window <= 0 {
		window = 24 * time.Hour
	}
	nowUnix := now.Unix()
	cutoffUnix := now.Add(-window).Unix()
	normTarget := types.NormalizeSetupPoint(setupPoint)

	for i := len(j.tickets) - 1; i >= 0; i-- {
		t := j.tickets[i]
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

type closedTrade struct {
	ticketID string
	symbol   string
	dir      types.CycleDirection
	endUnix  int64
	isStop   bool
	isLoss   bool
}

func collectClosedTrades(
	tickets []types.DecisionTicket,
	outcomes []CounterfactualOutcome,
	excludeTicketID string,
	now time.Time,
) []closedTrade {
	closedMap := make(map[string]closedTrade, len(outcomes))
	nowUnix := now.Unix()
	hasNow := !now.IsZero()

	for _, o := range outcomes {
		if o.TicketID == excludeTicketID || o.Decision != types.DecisionAccepted || !o.Finalized {
			continue
		}
		end := o.PathEndUnix
		if end == 0 {
			end = o.AsOfUnix
		}
		if hasNow && end > 0 && end > nowUnix {
			continue
		}
		isLoss := o.NetR < 0
		isStop := isLoss || o.StopHitFirst ||
			o.ExitReason == types.ExitReasonProtectiveStop ||
			o.ExitReason == types.ExitReasonFakeoutAbort
		closedMap[o.TicketID] = closedTrade{
			ticketID: o.TicketID,
			symbol:   o.Symbol,
			dir:      o.Direction,
			endUnix:  end,
			isStop:   isStop,
			isLoss:   isLoss,
		}
	}

	// Also merge tickets closed via `kairos-desk close` when outcome tracker has not finalized yet.
	for _, t := range tickets {
		if t.ID == excludeTicketID || t.Status != types.TicketStatusClosed {
			continue
		}
		if _, exists := closedMap[t.ID]; exists {
			continue
		}
		end := t.ClosedAt
		if end == 0 {
			end = t.CreatedAt
		}
		if hasNow && end > 0 && end > nowUnix {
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
		closedMap[t.ID] = closedTrade{
			ticketID: t.ID,
			symbol:   t.Symbol,
			dir:      t.Direction,
			endUnix:  end,
			isStop:   isStop,
			isLoss:   isLoss,
		}
	}

	closedList := make([]closedTrade, 0, len(closedMap))
	for _, ct := range closedMap {
		closedList = append(closedList, ct)
	}
	sort.Slice(closedList, func(i, k int) bool {
		if closedList[i].endUnix != closedList[k].endUnix {
			return closedList[i].endUnix < closedList[k].endUnix
		}
		return closedList[i].ticketID < closedList[k].ticketID
	})
	return closedList
}

// GlobalConsecutiveStopsFromData returns the trailing consecutive stop count from
// preloaded tickets and outcomes without scanning decisions or sorting personal risk rows.
func GlobalConsecutiveStopsFromData(
	tickets []types.DecisionTicket,
	outcomes []CounterfactualOutcome,
	now time.Time,
) int {
	closedList := collectClosedTrades(tickets, outcomes, "", now)
	stops := 0
	for i := len(closedList) - 1; i >= 0; i-- {
		if closedList[i].isStop {
			stops++
		} else {
			break
		}
	}
	return stops
}

// RelapseHistoryStats computes STRATEGY §12 relapse warning inputs from the journal as of now.
func (j *Journal) RelapseHistoryStats(
	symbol string,
	excludeTicketID string,
	now time.Time,
	churnWindow time.Duration,
	recentSampleSize int,
) (RelapseStats, error) {
	if j == nil {
		return RelapseStats{}, nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.syncLocked(); err != nil {
		return RelapseStats{}, err
	}
	return RelapseHistoryStatsFromData(j.tickets, j.outcomes, j.decisions, symbol, excludeTicketID, now, churnWindow, recentSampleSize), nil
}

// RelapseHistoryStatsFromData computes STRATEGY §12 relapse warning inputs from preloaded journal slices.
func RelapseHistoryStatsFromData(
	tickets []types.DecisionTicket,
	outcomes []CounterfactualOutcome,
	decisions map[string]types.DecisionRecord,
	symbol string,
	excludeTicketID string,
	now time.Time,
	churnWindow time.Duration,
	recentSampleSize int,
) RelapseStats {
	var stats RelapseStats

	ticketIDs := make(map[string]struct{}, len(tickets))
	for _, t := range tickets {
		ticketIDs[t.ID] = struct{}{}
	}

	closedList := collectClosedTrades(tickets, outcomes, excludeTicketID, now)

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

	for _, t := range tickets {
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
			if dec, ok := decisions[t.ID]; ok && dec.DecidedAt > 0 {
				ticketTS = dec.DecidedAt
			}
		}
		if !now.IsZero() && ticketTS > 0 && ticketTS >= cutoffChurn && ticketTS <= now.Unix() {
			stats.RecentTicketsInChurnWindow++
		}

		// Collect personal historical risk USD from accepted/closed trades.
		dec, hasDec := decisions[t.ID]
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
	for id, dec := range decisions {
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
