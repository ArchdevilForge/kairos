package deskapi

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func BenchmarkBuildTicketBundlesAndGateHealth_2000Lines(b *testing.B) {
	cfg := types.Config{
		Storage: types.StorageConfig{
			DatabasePath: filepath.Join(b.TempDir(), "k.db"),
		},
	}
	p := engine.NewPipeline(&cfg, nil)
	if err := p.EnsureDeskStorage(); err != nil {
		b.Fatal(err)
	}
	j := p.Journal()
	if j == nil {
		b.Fatal("expected pipeline journal")
	}
	syms := []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT", "XRP/USDT:USDT", "DOGE/USDT:USDT"}
	base := time.Unix(1_730_000_000, 0).UTC()
	for i := 0; i < 500; i++ {
		id := fmt.Sprintf("tkt-%04d", i)
		sym := syms[i%len(syms)]
		ts := base.Add(time.Duration(i) * time.Minute).Unix()
		if err := j.SaveTicket(types.DecisionTicket{
			ID:        id,
			SessionID: fmt.Sprintf("sess-%03d", i/5),
			Symbol:    sym,
			Direction: types.CycleDirectionUp,
			Status:    types.TicketStatusClosed,
			CreatedAt: ts,
			ClosedAt:  ts + 300,
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveDecision(types.DecisionRecord{
			TicketID:  id,
			Decision:  types.DecisionAccepted,
			DecidedAt: ts + 10,
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveOutcome(storage.CounterfactualOutcome{
			TicketID:    id,
			SessionID:   fmt.Sprintf("sess-%03d", i/5),
			Symbol:      sym,
			Direction:   types.CycleDirectionUp,
			Decision:    types.DecisionAccepted,
			NetR:        0.5,
			Finalized:   true,
			PathEndUnix: ts + 300,
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveAnnotation(storage.GateAnnotation{
			TicketID: id,
			Codes:    []string{"GATE_OK"},
			At:       ts + 5,
		}); err != nil {
			b.Fatal(err)
		}
	}

	srv := NewServer(p, nil, "tok")
	defer srv.Close()
	now := base.Add(600 * time.Minute)
	gcfg := decision.BehaviorGateConfig{CooldownMinutes: 45}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		bundles, _ := srv.buildTicketBundlesAndGateHealth(now, gcfg, nil, nil)
		if len(bundles) != 500 {
			b.Fatalf("expected 500 bundles, got %d", len(bundles))
		}
	}
}
