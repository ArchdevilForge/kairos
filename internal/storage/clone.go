package storage

import "github.com/ArchdevilForge/kairos/internal/types"

func cloneStringSlice(in []string) []string {
	if in == nil {
		return nil
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneFloat64Ptr(in *float64) *float64 {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func cloneCycleMap(in types.CycleMap) types.CycleMap {
	out := in
	out.Summary = cloneStringSlice(in.Summary)
	if in.Nodes != nil {
		out.Nodes = make(map[string]types.CycleNode, len(in.Nodes))
		for k, node := range in.Nodes {
			if node.Evidence != nil {
				ev := make([]types.Evidence, len(node.Evidence))
				copy(ev, node.Evidence)
				node.Evidence = ev
			}
			out.Nodes[k] = node
		}
	}
	return out
}

func cloneSession(in types.OpportunitySession) types.OpportunitySession {
	out := in
	out.MarketCycle = cloneCycleMap(in.MarketCycle)
	return out
}

func cloneTicket(in types.DecisionTicket) types.DecisionTicket {
	out := in
	out.MarketCycle = cloneCycleMap(in.MarketCycle)
	out.SymbolCycle = cloneCycleMap(in.SymbolCycle)
	out.EntryPlan.Notes = cloneStringSlice(in.EntryPlan.Notes)
	out.Reasons = cloneStringSlice(in.Reasons)
	out.Warnings = cloneStringSlice(in.Warnings)
	out.Invalidations = cloneStringSlice(in.Invalidations)
	return out
}

func cloneDecision(in types.DecisionRecord) types.DecisionRecord {
	out := in
	out.ReasonCodes = cloneStringSlice(in.ReasonCodes)
	out.PlannedEntry = cloneFloat64Ptr(in.PlannedEntry)
	out.PlannedStop = cloneFloat64Ptr(in.PlannedStop)
	out.PlannedRiskR = cloneFloat64Ptr(in.PlannedRiskR)
	out.PlannedMaxLossUSD = cloneFloat64Ptr(in.PlannedMaxLossUSD)
	return out
}

func cloneOutcome(in CounterfactualOutcome) CounterfactualOutcome {
	out := in
	out.Return5m = cloneFloat64Ptr(in.Return5m)
	out.Return15m = cloneFloat64Ptr(in.Return15m)
	out.Return1h = cloneFloat64Ptr(in.Return1h)
	out.Return4h = cloneFloat64Ptr(in.Return4h)
	out.MechHumanEntryR = cloneFloat64Ptr(in.MechHumanEntryR)
	out.PolicyWaveR = cloneFloat64Ptr(in.PolicyWaveR)
	out.Policy5mR = cloneFloat64Ptr(in.Policy5mR)
	out.Policy30mR = cloneFloat64Ptr(in.Policy30mR)
	out.PolicyBracketR = cloneFloat64Ptr(in.PolicyBracketR)
	return out
}

func cloneCandidates(in SessionCandidates) SessionCandidates {
	out := in
	if in.Candidates != nil {
		out.Candidates = make([]types.DirectionalCandidate, len(in.Candidates))
		for i, c := range in.Candidates {
			c.Reasons = cloneStringSlice(c.Reasons)
			c.Warnings = cloneStringSlice(c.Warnings)
			out.Candidates[i] = c
		}
	}
	return out
}

func cloneAnnotation(in GateAnnotation) GateAnnotation {
	out := in
	out.Codes = cloneStringSlice(in.Codes)
	return out
}

func cloneNotice(in types.Notice) types.Notice {
	out := in
	out.TriggerFacts.Dimensions = cloneStringSlice(in.TriggerFacts.Dimensions)
	if in.Scenes != nil {
		out.Scenes = make([]types.NoticeSceneDetail, len(in.Scenes))
		copy(out.Scenes, in.Scenes)
	}
	return out
}
