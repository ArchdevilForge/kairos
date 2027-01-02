package notice

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func BenchmarkDeliverLocked_2000Notices(b *testing.B) {
	nj, err := storage.NewNoticeJournal(types.StorageConfig{DatabasePath: filepath.Join(b.TempDir(), "k.db")})
	if err != nil {
		b.Fatal(err)
	}
	base := time.Date(2026, 11, 11, 12, 0, 0, 0, time.UTC)
	syms := []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT", "XRP/USDT:USDT", "DOGE/USDT:USDT"}
	for i := 0; i < 2000; i++ {
		status := types.NoticeStatusSuppressed
		reason := types.NoticeSuppressInsideBox
		if i%10 == 0 {
			status = types.NoticeStatusSent
			reason = ""
		}
		if err := nj.SaveNotice(types.Notice{
			NoticeID:       fmt.Sprintf("ntc-%05d", i),
			CreatedAt:      base.Add(-time.Duration(2000-i) * time.Minute),
			Symbol:         syms[i%len(syms)],
			TriggerFacts:   types.NoticeTriggerFacts{EventType: "volume_spike", FactSummary: "6x"},
			DeliveryStatus: status,
			SuppressReason: reason,
		}); err != nil {
			b.Fatal(err)
		}
	}

	svc := NewService(types.NoticeConfig{
		Enabled:               true,
		SymbolCooldownMinutes: 240,
		MaxNoticesPerDay:      12,
		EventDedupSeconds:     300,
	}, nj, nil)

	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ntc := types.Notice{
			NoticeID:     fmt.Sprintf("bench-%d", i),
			CreatedAt:    base.Add(time.Duration(i+1) * time.Second),
			Symbol:       syms[i%len(syms)],
			TriggerFacts: types.NoticeTriggerFacts{EventType: "price_velocity", FactSummary: "1.5%"},
		}
		svc.mu.Lock()
		out, needSend, token, sender := svc.prepareDeliverLocked(ntc, ntc.CreatedAt)
		svc.mu.Unlock()
		if needSend {
			sendErr := sender.SendText(ctx, ntc.RenderedTelegram)
			svc.mu.Lock()
			out = svc.finalizeDeliverLocked(ntc, token, sendErr)
			svc.mu.Unlock()
		}
		if out.err != nil {
			b.Fatalf("prepareDeliverLocked: %v", out.err)
		}
	}
}
