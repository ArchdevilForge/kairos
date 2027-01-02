package deskapi

import (
	"testing"

	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

type stubAnnotationStore struct {
	anns []storage.GateAnnotation
}

func (s stubAnnotationStore) ListAnnotations() ([]storage.GateAnnotation, error) {
	return s.anns, nil
}

func TestComputeGateCompliance_MatchesSharedAuditWithExitPriceFallback(t *testing.T) {
	anns := []storage.GateAnnotation{
		{TicketID: "tk-1", Codes: []string{"COOLDOWN"}, Override: true},
	}
	rows := []evaluation.TicketRow{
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
				PathEndUnix:       1120,
				NetR:              -1.0,
				ExitPrice:         99.5,
				TouchedPresetStop: false,
				StopHitFirst:      false,
			},
		},
		{
			Ticket: types.DecisionTicket{
				ID:               "tk-scalp",
				Symbol:           "SOL/USDT:USDT",
				Direction:        types.CycleDirectionUp,
				EntryTriggeredAt: 2000,
				RiskPlan:         types.RiskPlan{StopPrice: 90.0},
			},
			Decision: types.DecisionAccepted,
			HasOut:   true,
			Outcome: storage.CounterfactualOutcome{
				TicketID:    "tk-scalp",
				PathEndUnix: 2090,
				NetR:        -0.3,
				ExitPrice:   95.0,
			},
		},
	}

	audit := evaluation.AuditGateCompliance(anns, rows)
	rep := computeGateCompliance(stubAnnotationStore{anns: anns}, rows, 0)

	if rep.TotalAnnotations != audit.TotalAnnotations ||
		rep.Overrides != audit.Overrides ||
		rep.ScalpViolations != len(audit.ScalpViolations) ||
		rep.ProtectiveStopExemptions != len(audit.ProtectiveStopExemptions) ||
		rep.EarlyProfitNotes != len(audit.EarlyProfitNotes) {
		t.Fatalf("computeGateCompliance mismatch: got %+v vs audit %+v", rep, audit)
	}
	if rep.ProtectiveStopExemptions != 1 || rep.ScalpViolations != 1 {
		t.Fatalf("expected 1 protective stop exemption and 1 scalp violation, got %+v", rep)
	}
}
