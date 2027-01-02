package evaluation

import (
	"testing"

	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestAuditGateCompliance_InfersStopTouchFromExitPrice(t *testing.T) {
	anns := []storage.GateAnnotation{
		{TicketID: "tk-1", Codes: []string{"COOLDOWN", "MAX_RISK"}, Override: true},
		{TicketID: "tk-2", Codes: []string{"COOLDOWN"}, Override: false},
	}

	rows := []TicketRow{
		// Long trade exited <5m at or below preset stop price without explicit TouchedPresetStop flag.
		{
			Ticket: types.DecisionTicket{
				ID:               "tk-long-stop",
				Symbol:           "BTC/USDT:USDT",
				Direction:        types.CycleDirectionUp,
				EntryTriggeredAt: 1000,
				RiskPlan:         types.RiskPlan{StopPrice: 100.0},
			},
			Decision: types.DecisionAccepted,
			HasOut:   true,
			Outcome: storage.CounterfactualOutcome{
				TicketID:          "tk-long-stop",
				PathEndUnix:       1120, // 2m hold (<5m)
				NetR:              -1.0,
				ExitPrice:         99.5, // <= StopPrice -> inferred stop touch
				TouchedPresetStop: false,
				StopHitFirst:      false,
			},
		},
		// Short trade exited <5m at or above preset stop price without explicit TouchedPresetStop flag.
		{
			Ticket: types.DecisionTicket{
				ID:               "tk-short-stop",
				Symbol:           "ETH/USDT:USDT",
				Direction:        types.CycleDirectionDown,
				EntryTriggeredAt: 2000,
				RiskPlan:         types.RiskPlan{StopPrice: 200.0},
			},
			Decision: types.DecisionAccepted,
			HasOut:   true,
			Outcome: storage.CounterfactualOutcome{
				TicketID:          "tk-short-stop",
				PathEndUnix:       2180, // 3m hold (<5m)
				NetR:              -0.9,
				ExitPrice:         201.0, // >= StopPrice -> inferred stop touch
				TouchedPresetStop: false,
				StopHitFirst:      false,
			},
		},
		// Long trade exited <5m above stop with negative R -> scalp violation.
		{
			Ticket: types.DecisionTicket{
				ID:               "tk-scalp",
				Symbol:           "SOL/USDT:USDT",
				Direction:        types.CycleDirectionUp,
				EntryTriggeredAt: 3000,
				RiskPlan:         types.RiskPlan{StopPrice: 90.0},
			},
			Decision: types.DecisionAccepted,
			HasOut:   true,
			Outcome: storage.CounterfactualOutcome{
				TicketID:    "tk-scalp",
				PathEndUnix: 3090, // 90s hold
				NetR:        -0.3,
				ExitPrice:   95.0, // did not touch stop
			},
		},
		// Rejected ticket should be ignored.
		{
			Ticket: types.DecisionTicket{
				ID:               "tk-rejected",
				Symbol:           "SOL/USDT:USDT",
				Direction:        types.CycleDirectionUp,
				EntryTriggeredAt: 4000,
			},
			Decision: types.DecisionRejected,
			HasOut:   true,
			Outcome: storage.CounterfactualOutcome{
				TicketID:    "tk-rejected",
				PathEndUnix: 4060,
				NetR:        -0.5,
			},
		},
	}

	audit := AuditGateCompliance(anns, rows)

	if audit.TotalAnnotations != 2 {
		t.Fatalf("TotalAnnotations = %d, want 2", audit.TotalAnnotations)
	}
	if audit.Overrides != 1 {
		t.Fatalf("Overrides = %d, want 1", audit.Overrides)
	}
	if audit.RejectionsByCode["COOLDOWN"] != 2 || audit.RejectionsByCode["MAX_RISK"] != 1 {
		t.Fatalf("unexpected RejectionsByCode: %#v", audit.RejectionsByCode)
	}
	if len(audit.ProtectiveStopExemptions) != 2 {
		t.Fatalf("ProtectiveStopExemptions = %d, want 2: %#v", len(audit.ProtectiveStopExemptions), audit.ProtectiveStopExemptions)
	}
	for _, e := range audit.ProtectiveStopExemptions {
		if e.Category != string(decision.VerdictProtectiveStopExempt) {
			t.Errorf("entry %s category = %q, want %q", e.TicketID, e.Category, decision.VerdictProtectiveStopExempt)
		}
	}
	if len(audit.ScalpViolations) != 1 || audit.ScalpViolations[0].TicketID != "tk-scalp" {
		t.Fatalf("ScalpViolations = %#v, want [tk-scalp]", audit.ScalpViolations)
	}
}
