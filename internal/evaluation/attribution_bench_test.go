package evaluation

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func BenchmarkBuildRows_500Tickets(b *testing.B) {
	j, err := storage.NewJournal(types.StorageConfig{DatabasePath: filepath.Join(b.TempDir(), "k.db")})
	if err != nil {
		b.Fatal(err)
	}
	syms := []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT", "XRP/USDT:USDT", "DOGE/USDT:USDT"}
	for i := 0; i < 500; i++ {
		id := fmt.Sprintf("tkt-%04d", i)
		sym := syms[i%len(syms)]
		if err := j.SaveTicket(types.DecisionTicket{
			ID:        id,
			SessionID: fmt.Sprintf("sess-%03d", i/5),
			Symbol:    sym,
			Direction: types.CycleDirectionUp,
			Status:    types.TicketStatusClosed,
			CreatedAt: int64(1_730_000_000 + i*60),
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveDecision(types.DecisionRecord{
			TicketID:  id,
			Decision:  types.DecisionAccepted,
			DecidedAt: int64(1_730_000_010 + i*60),
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveOutcome(storage.CounterfactualOutcome{
			TicketID:    id,
			SessionID:   fmt.Sprintf("sess-%03d", i/5),
			Symbol:      sym,
			Direction:   types.CycleDirectionUp,
			Decision:    types.DecisionAccepted,
			MechanicalR: 0.8,
			NetR:        0.7,
			Finalized:   true,
			Complete:    true,
			PathEndUnix: int64(1_730_003_600 + i*60),
		}); err != nil {
			b.Fatal(err)
		}
		if err := j.SaveAnnotation(storage.GateAnnotation{
			TicketID: id,
			Codes:    []string{"GATE_OK"},
			At:       int64(1_730_000_005 + i*60),
		}); err != nil {
			b.Fatal(err)
		}
	}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rows, err := BuildRows(j)
		if err != nil || len(rows) != 500 {
			b.Fatalf("BuildRows: len=%d err=%v", len(rows), err)
		}
	}
}
