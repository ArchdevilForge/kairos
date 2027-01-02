package evaluation

import (
	"time"

	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// ExitAuditEntry records a single post-hoc exit compliance audit verdict.
type ExitAuditEntry struct {
	TicketID   string  `json:"ticket_id"`
	Symbol     string  `json:"symbol"`
	HoldSecs   int64   `json:"hold_secs"`
	NetR       float64 `json:"net_r"`
	ExitReason string  `json:"exit_reason,omitempty"`
	Category   string  `json:"category"`
	Score      float64 `json:"score"`
}

// GateComplianceAudit holds the aggregated entry-time gate annotations and
// post-hoc exit audit verdicts shared by kairos-eval and deskapi stats.
type GateComplianceAudit struct {
	Annotations              []storage.GateAnnotation
	TotalAnnotations         int
	RejectionsByCode         map[string]int
	Overrides                int
	ScalpViolations          []ExitAuditEntry
	ProtectiveStopExemptions []ExitAuditEntry
	EarlyProfitNotes         []ExitAuditEntry
}

// AuditGateCompliance aggregates gate annotations and runs the canonical
// post-hoc exit compliance audit over accepted ticket rows, including
// price-based stop-touch inference when explicit stop flags are unset.
func AuditGateCompliance(anns []storage.GateAnnotation, rows []TicketRow) GateComplianceAudit {
	audit := GateComplianceAudit{
		Annotations:      anns,
		TotalAnnotations: len(anns),
		RejectionsByCode: map[string]int{},
	}
	for _, a := range anns {
		for _, c := range a.Codes {
			audit.RejectionsByCode[c]++
		}
		if a.Override {
			audit.Overrides++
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
		if !touchedStop && r.Ticket.RiskPlan.StopPrice > 0 && r.Outcome.ExitPrice > 0 {
			if r.Ticket.Direction == types.CycleDirectionDown && r.Outcome.ExitPrice >= r.Ticket.RiskPlan.StopPrice {
				touchedStop = true
			} else if r.Ticket.Direction != types.CycleDirectionDown && r.Outcome.ExitPrice <= r.Ticket.RiskPlan.StopPrice {
				touchedStop = true
			}
		}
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
		entry := ExitAuditEntry{
			TicketID:   r.Ticket.ID,
			Symbol:     r.Ticket.Symbol,
			HoldSecs:   endTS - openTS,
			NetR:       r.Outcome.NetR,
			ExitReason: string(exitReason),
			Category:   string(res.Verdict),
			Score:      res.ScoreDelta,
		}
		switch {
		case res.IsViolation:
			audit.ScalpViolations = append(audit.ScalpViolations, entry)
		case res.Verdict == decision.VerdictProtectiveStopExempt:
			audit.ProtectiveStopExemptions = append(audit.ProtectiveStopExemptions, entry)
		case res.Verdict == decision.VerdictEarlyProfitNote:
			audit.EarlyProfitNotes = append(audit.EarlyProfitNotes, entry)
		}
	}

	return audit
}
