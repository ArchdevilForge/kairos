package deskapi

import (
	"math"
	"sort"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/storage"
)

func (s *Server) buildTicketBundlesAndGateHealth(
	now time.Time,
	gcfg decision.BehaviorGateConfig,
	syncedTrades []cache.SyncedTrade,
	fills []cache.TradeFill,
) ([]TicketBundle, GateHealth) {
	health := GateHealth{
		Locked24hSymbols: []string{},
		ActiveCooldowns:  []CooldownEntry{},
	}
	j := s.journal()
	if j == nil {
		return []TicketBundle{}, health
	}

	snap, err := j.Snapshot()
	if err != nil {
		return []TicketBundle{}, health
	}
	tickets := snap.Tickets
	decisions := snap.Decisions
	outcomes := snap.Outcomes
	annotations := snap.Annotations

	annsByID := make(map[string][]storage.GateAnnotation, len(annotations))
	for i := range annotations {
		tid := annotations[i].TicketID
		if existing, ok := annsByID[tid]; ok {
			annsByID[tid] = append(existing, annotations[i])
		} else {
			annsByID[tid] = annotations[i : i+1 : i+1]
		}
	}
	tradeIdxByTicket := make(map[string]int, len(syncedTrades))
	for i := range syncedTrades {
		if syncedTrades[i].LinkedTicketID != "" {
			tradeIdxByTicket[syncedTrades[i].LinkedTicketID] = i
		}
	}
	fillsByTrade := groupFillsByTrade(fills)

	symSet := make(map[string]struct{}, 32)
	bundles := make([]TicketBundle, 0, len(tickets))
	for i := range tickets {
		t := &tickets[i]
		symSet[t.Symbol] = struct{}{}
		b := TicketBundle{
			Ticket:      *t,
			Annotations: annsByID[t.ID],
		}
		if b.Annotations == nil {
			b.Annotations = []storage.GateAnnotation{}
		}
		if idx, ok := snap.DecisionIdx[t.ID]; ok {
			b.Decision = &decisions[idx]
		}
		if idx, ok := snap.OutcomeIdx[t.ID]; ok {
			b.Outcome = &outcomes[idx]
		}
		if idx, ok := tradeIdxByTicket[t.ID]; ok {
			stCopy := syncedTrades[idx]
			b.LinkedTrade = &stCopy
			b.Fills = fillsByTrade[stCopy.ID]
		}
		bundles = append(bundles, b)
	}

	cooldownDur := time.Duration(gcfg.CooldownMinutes) * time.Minute
	if cooldownDur <= 0 {
		cooldownDur = 45 * time.Minute
	}
	syms := make([]string, 0, len(symSet))
	for sym := range symSet {
		syms = append(syms, sym)
	}
	sort.Strings(syms)
	for _, sym := range syms {
		cdStats := storage.SameSymbolCooldownStatsFromOutcomes(outcomes, sym, now)
		if cdStats.ConsecutiveStops24h >= 2 || cdStats.CumulativeTrialLoss24hR <= -1.5 {
			stillIn24h := cdStats.LastLossAt.IsZero() || now.Sub(cdStats.LastLossAt) < 24*time.Hour
			if stillIn24h {
				health.Locked24hSymbols = append(health.Locked24hSymbols, sym)
				continue
			}
		}
		if !cdStats.LastLossAt.IsZero() {
			rem := cooldownDur - now.Sub(cdStats.LastLossAt)
			if rem > 0 {
				health.ActiveCooldowns = append(health.ActiveCooldowns, CooldownEntry{
					Symbol:       sym,
					ExpiresAt:    cdStats.LastLossAt.Add(cooldownDur).Unix(),
					RemainingSec: int64(rem.Seconds()),
				})
			}
		}
	}
	rel := storage.RelapseHistoryStatsFromSnapshot(snap, "", "", now, time.Hour, 10)
	health.ConsecutiveStops24h = rel.GlobalConsecutiveStops

	return bundles, health
}

func groupFillsByTrade(fills []cache.TradeFill) map[string][]cache.TradeFill {
	out := make(map[string][]cache.TradeFill)
	for _, f := range fills {
		if f.TradeID != "" {
			out[f.TradeID] = append(out[f.TradeID], f)
		}
	}
	return out
}

func decisionConfigFromServer(s *Server) decision.BehaviorGateConfig {
	return decision.BehaviorGateConfigFrom(s.activeConfig().RiskGate)
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
