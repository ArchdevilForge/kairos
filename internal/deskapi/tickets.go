package deskapi

import (
	"math"
	"sort"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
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

	outcomeIdx := make(map[string]int, len(outcomes))
	outcomesBySymbol := make(map[string][]storage.CounterfactualOutcome)
	for i := range outcomes {
		o := outcomes[i]
		outcomeIdx[o.TicketID] = i
		if o.Decision == types.DecisionAccepted && o.Finalized {
			outcomesBySymbol[o.Symbol] = append(outcomesBySymbol[o.Symbol], o)
		}
	}
	var annsByID map[string][]storage.GateAnnotation
	if len(annotations) > 0 {
		annsByID = make(map[string][]storage.GateAnnotation, len(annotations))
		for _, a := range annotations {
			annsByID[a.TicketID] = append(annsByID[a.TicketID], a)
		}
	}
	var tradeByTicket map[string]cache.SyncedTrade
	var fillsByTrade map[string][]cache.TradeFill
	var tradeBuf []cache.SyncedTrade
	if len(syncedTrades) > 0 {
		tradeByTicket = make(map[string]cache.SyncedTrade, len(syncedTrades))
		tradeBuf = make([]cache.SyncedTrade, 0, len(syncedTrades))
		for _, st := range syncedTrades {
			if st.LinkedTicketID != "" {
				tradeByTicket[st.LinkedTicketID] = st
			}
		}
		if len(fills) > 0 {
			fillsByTrade = groupFillsByTrade(fills)
		}
	}

	decBuf := make([]types.DecisionRecord, 0, len(decisions))
	symSet := make(map[string]struct{}, len(outcomesBySymbol))
	bundles := make([]TicketBundle, len(tickets))
	for i := range tickets {
		t := tickets[i]
		symSet[t.Symbol] = struct{}{}
		b := &bundles[i]
		b.Ticket = t
		if annsByID != nil {
			b.Annotations = annsByID[t.ID]
		}
		if b.Annotations == nil {
			b.Annotations = []storage.GateAnnotation{}
		}
		if d, ok := decisions[t.ID]; ok {
			decBuf = append(decBuf, d)
			b.Decision = &decBuf[len(decBuf)-1]
		}
		if idx, ok := outcomeIdx[t.ID]; ok {
			b.Outcome = &outcomes[idx]
		}
		if tradeByTicket != nil {
			if st, ok := tradeByTicket[t.ID]; ok {
				tradeBuf = append(tradeBuf, st)
				b.LinkedTrade = &tradeBuf[len(tradeBuf)-1]
				if fillsByTrade != nil {
					b.Fills = fillsByTrade[st.ID]
				}
			}
		}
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
		symOutcomes := outcomesBySymbol[sym]
		if len(symOutcomes) == 0 {
			continue
		}
		cdStats := storage.SameSymbolCooldownStatsFromOutcomes(symOutcomes, sym, now)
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
	health.ConsecutiveStops24h = storage.GlobalConsecutiveStopsFromData(tickets, outcomes, now)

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
