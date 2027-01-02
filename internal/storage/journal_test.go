package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestJournal_SessionTicketDecisionRoundTrip(t *testing.T) {
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	sess := types.OpportunitySession{
		SchemaVersion: types.OpportunitySessionSchemaVersion,
		ID:            "sess-1", EventID: "e1", Status: types.OpportunitySessionOpen,
		PulseDirection: types.CycleDirectionUp,
	}
	if err := j.SaveSession(sess); err != nil {
		t.Fatal(err)
	}
	tkt := types.DecisionTicket{
		SchemaVersion: types.DecisionTicketSchemaVersion,
		ID:            "t1", SessionID: "sess-1", Symbol: "BTC/USDT:USDT",
		Status: types.TicketStatusOpen, Grade: types.TicketGradeA,
	}
	if err := j.SaveTicket(tkt); err != nil {
		t.Fatal(err)
	}
	tkt.Status = types.TicketStatusAccepted
	if err := j.SaveTicket(tkt); err != nil {
		t.Fatal(err)
	}
	got, ok, err := j.GetTicket("t1")
	if err != nil || !ok || got.Status != types.TicketStatusAccepted {
		t.Fatalf("got=%+v ok=%v err=%v", got, ok, err)
	}
	if err := j.SaveDecision(types.DecisionRecord{
		SchemaVersion: types.DecisionRecordSchemaVersion,
		TicketID:      "t1", Decision: types.DecisionAccepted,
		ReasonCodes: []string{types.ReasonStructureGood}, DecidedAt: 1,
	}); err != nil {
		t.Fatal(err)
	}
	dec, ok, err := j.GetDecision("t1")
	if err != nil || !ok || dec.Decision != types.DecisionAccepted {
		t.Fatalf("dec=%+v", dec)
	}
	if err := j.SaveOutcome(CounterfactualOutcome{TicketID: "t1", SessionID: "sess-1", MFE: 1.2}); err != nil {
		t.Fatal(err)
	}
	outs, err := j.ListOutcomes()
	if err != nil || len(outs) != 1 || outs[0].MFE != 1.2 {
		t.Fatalf("outs=%v err=%v", outs, err)
	}
}

func TestJournalMetadataAttached(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	j.SetMetadata(ResearchMeta{
		GitSHA: "abc123", ConfigHash: "feedbeef",
		StrategyVersion: "v1", ExperimentID: "exp-1", Mode: "shadow",
	})
	if err := j.SaveTicket(types.DecisionTicket{ID: "t1"}); err != nil {
		t.Fatal(err)
	}
	rows, err := j.readAll()
	if err != nil || len(rows) == 0 {
		t.Fatalf("readAll: %v rows=%d", err, len(rows))
	}
	line := rows[0]
	if line.GitSHA != "abc123" || line.ConfigHash != "feedbeef" ||
		line.StrategyVersion != "v1" || line.ExperimentID != "exp-1" || line.Mode != "shadow" {
		t.Fatalf("metadata missing: %+v", line)
	}
}

func TestConfigHashOfStable(t *testing.T) {
	h1 := ConfigHashOf(map[string]any{"a": 1, "b": "x"})
	h2 := ConfigHashOf(map[string]any{"a": 1, "b": "x"})
	h3 := ConfigHashOf(map[string]any{"a": 1, "b": "y"})
	if h1 == "" || h1 != h2 || h1 == h3 {
		t.Fatalf("hash unstable: %q %q %q", h1, h2, h3)
	}
}

func TestJournal_SeasonRegimeAndWinterDefenseHint(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}

	// 1. WINTER ticket -> both season_regime and winter_defense_hint persisted
	if err := j.SaveTicket(types.DecisionTicket{
		SchemaVersion: types.DecisionTicketSchemaVersion,
		ID:            "t-win",
		SessionID:     "s1",
		Symbol:        "BTC/USDT:USDT",
		Status:        types.TicketStatusOpen,
		SeasonRegime:  types.SeasonRegimeWinter,
	}); err != nil {
		t.Fatal(err)
	}
	gotWin, ok, err := j.GetTicket("t-win")
	if err != nil || !ok {
		t.Fatalf("GetTicket(t-win): ok=%v err=%v", ok, err)
	}
	if gotWin.SeasonRegime != types.SeasonRegimeWinter || gotWin.WinterDefenseHint == "" {
		t.Fatalf("expected WINTER + hint, got regime=%q hint=%q", gotWin.SeasonRegime, gotWin.WinterDefenseHint)
	}

	// 2. SUMMER ticket -> season_regime=SUMMER, winter_defense_hint omitted
	if err := j.SaveTicket(types.DecisionTicket{
		SchemaVersion: types.DecisionTicketSchemaVersion,
		ID:            "t-sum",
		SessionID:     "s1",
		Symbol:        "ETH/USDT:USDT",
		Status:        types.TicketStatusOpen,
		SeasonRegime:  types.SeasonRegimeSummer,
	}); err != nil {
		t.Fatal(err)
	}
	gotSum, ok, err := j.GetTicket("t-sum")
	if err != nil || !ok {
		t.Fatalf("GetTicket(t-sum): ok=%v err=%v", ok, err)
	}
	if gotSum.SeasonRegime != types.SeasonRegimeSummer || gotSum.WinterDefenseHint != "" {
		t.Fatalf("expected SUMMER + empty hint, got regime=%q hint=%q", gotSum.SeasonRegime, gotSum.WinterDefenseHint)
	}

	// 3. No cross-sectional input (SeasonRegime == ""), even with MarketCycle winter:
	// BOTH season_regime and winter_defense_hint MUST be absent in struct and raw JSONL.
	if err := j.SaveTicket(types.DecisionTicket{
		SchemaVersion: types.DecisionTicketSchemaVersion,
		ID:            "t-unm",
		SessionID:     "s1",
		Symbol:        "SOL/USDT:USDT",
		Status:        types.TicketStatusOpen,
		MarketCycle: types.CycleMap{
			LegacyClimate: types.MarketPhaseWinter,
			Nodes: map[string]types.CycleNode{
				"15m": {Timeframe: "15m", Phase: types.WavePhaseWinter},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveOutcome(CounterfactualOutcome{
		SchemaVersion: CounterfactualSchemaVersion,
		TicketID:      "t-unm",
		SessionID:     "s1",
		Symbol:        "SOL/USDT:USDT",
	}); err != nil {
		t.Fatal(err)
	}
	gotUnm, ok, err := j.GetTicket("t-unm")
	if err != nil || !ok {
		t.Fatalf("GetTicket(t-unm): ok=%v err=%v", ok, err)
	}
	if gotUnm.SeasonRegime != "" || gotUnm.WinterDefenseHint != "" {
		t.Fatalf("expected both fields empty when unmeasured, got regime=%q hint=%q",
			gotUnm.SeasonRegime, gotUnm.WinterDefenseHint)
	}
	outUnm, ok, err := j.GetOutcome("t-unm")
	if err != nil || !ok {
		t.Fatalf("GetOutcome(t-unm): ok=%v err=%v", ok, err)
	}
	if outUnm.SeasonRegime != "" || outUnm.WinterDefenseHint != "" {
		t.Fatalf("expected outcome fields empty when unmeasured, got regime=%q hint=%q",
			outUnm.SeasonRegime, outUnm.WinterDefenseHint)
	}
	rows, err := j.readAll()
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if r.ID == "t-unm" {
			raw := string(r.Payload)
			if strings.Contains(raw, `"season_regime"`) || strings.Contains(raw, `"winter_defense_hint"`) {
				t.Fatalf("journal %s payload for unmeasured record must omit both fields: %s", r.Kind, raw)
			}
		}
	}
}

func TestJournal_TrialBudgetAndRelapseHistoryStats(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_730_000_000, 0)

	// Rejected ticket does NOT count against trial budget; accepted/open/closed within 24h DO count; >24h old excluded.
	records := []types.DecisionTicket{
		{ID: "t-old", Symbol: "SOL/USDT:USDT", SetupPoint: types.SetupPoint1Breakout, Status: types.TicketStatusClosed, CreatedAt: now.Add(-26 * time.Hour).Unix()},
		{ID: "t-rej", Symbol: "SOL/USDT:USDT", SetupPoint: types.SetupPoint1Breakout, Status: types.TicketStatusRejected, CreatedAt: now.Add(-2 * time.Hour).Unix()},
		{ID: "t-1", Symbol: "SOL/USDT:USDT", SetupPoint: types.SetupPoint1Breakout, Status: types.TicketStatusClosed, Direction: types.CycleDirectionUp, ExitReason: types.ExitReasonProtectiveStop, ClosedAt: now.Add(-50 * time.Minute).Unix(), CreatedAt: now.Add(-55 * time.Minute).Unix()},
		{ID: "t-2", Symbol: "SOL/USDT:USDT", SetupPoint: types.SetupPoint1Breakout, Status: types.TicketStatusClosed, Direction: types.CycleDirectionDown, ExitReason: types.ExitReasonProtectiveStop, ClosedAt: now.Add(-15 * time.Minute).Unix(), CreatedAt: now.Add(-20 * time.Minute).Unix()},
		{ID: "t-3", Symbol: "SOL/USDT:USDT", SetupPoint: types.SetupPoint2MinorDiv, Status: types.TicketStatusOpen, Direction: types.CycleDirectionUp, CreatedAt: now.Add(-5 * time.Minute).Unix()},
	}
	for _, tk := range records {
		if err := j.SaveTicket(tk); err != nil {
			t.Fatal(err)
		}
	}
	for i, id := range []string{"t-old", "t-1", "t-2"} {
		r := 2.0 + float64(i)*0.2
		_ = j.SaveDecision(types.DecisionRecord{
			TicketID: id, Decision: types.DecisionAccepted,
			PlannedMaxLossUSD: &r, DecidedAt: now.Add(-time.Duration(60-i*20) * time.Minute).Unix(),
		})
	}

	sameSetup, sameSym, err := j.TrialBudgetStats("SOL/USDT:USDT", types.SetupPoint1Breakout, "t-cur", now, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if sameSetup != 2 || sameSym != 3 {
		t.Fatalf("TrialBudgetStats got sameSetup=%d sameSym=%d, want 2 and 3", sameSetup, sameSym)
	}

	rel, err := j.RelapseHistoryStats("SOL/USDT:USDT", "t-cur", now, 60*time.Minute, 10)
	if err != nil {
		t.Fatal(err)
	}
	if rel.GlobalConsecutiveStops != 2 || !rel.LastOutcomeWasLoss {
		t.Fatalf("RelapseHistoryStats stops=%d lastLoss=%v", rel.GlobalConsecutiveStops, rel.LastOutcomeWasLoss)
	}
	if rel.LastStopSameSymbolDirection != types.CycleDirectionDown {
		t.Fatalf("LastStopSameSymbolDirection=%q, want down", rel.LastStopSameSymbolDirection)
	}
	if rel.RecentTicketsInChurnWindow != 3 {
		t.Fatalf("RecentTicketsInChurnWindow=%d, want 3", rel.RecentTicketsInChurnWindow)
	}
	if len(rel.RecentPersonalRiskUSD) != 3 {
		t.Fatalf("RecentPersonalRiskUSD=%v, want 3 entries", rel.RecentPersonalRiskUSD)
	}
}

func TestJournal_IncrementalAppendAndTailRead(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{
		ID: "t-inc-1", SessionID: "s-1", Symbol: "BTC/USDT:USDT",
		Status: types.TicketStatusOpen, CreatedAt: 100,
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveDecision(types.DecisionRecord{
		TicketID: "t-inc-1", Decision: types.DecisionAccepted, DecidedAt: 101,
	}); err != nil {
		t.Fatal(err)
	}
	ret5 := 0.015
	if err := j.SaveOutcome(CounterfactualOutcome{
		TicketID: "t-inc-1", SessionID: "s-1", Symbol: "BTC/USDT:USDT",
		Decision: types.DecisionAccepted, Return5m: &ret5, Finalized: true, NetR: 1.5,
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveCandidates(SessionCandidates{
		SessionID: "s-1", EventID: "e-1",
		Candidates: []types.DirectionalCandidate{{Symbol: "BTC/USDT:USDT", LongScore: 2.5}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveAnnotation(GateAnnotation{
		TicketID: "t-inc-1", Codes: []string{"GATE_TEST"}, Override: true, At: 102,
	}); err != nil {
		t.Fatal(err)
	}

	if _, ok, err := j.GetTicket("t-inc-1"); err != nil || !ok {
		t.Fatalf("GetTicket: ok=%v err=%v", ok, err)
	}
	if _, ok, err := j.GetDecision("t-inc-1"); err != nil || !ok {
		t.Fatalf("GetDecision: ok=%v err=%v", ok, err)
	}
	if _, ok, err := j.GetOutcome("t-inc-1"); err != nil || !ok {
		t.Fatalf("GetOutcome: ok=%v err=%v", ok, err)
	}
	if _, ok, err := j.GetCandidates("s-1"); err != nil || !ok {
		t.Fatalf("GetCandidates: ok=%v err=%v", ok, err)
	}
	if anns, err := j.ListAnnotations(); err != nil || len(anns) != 1 {
		t.Fatalf("ListAnnotations: len=%d err=%v", len(anns), err)
	}
	if j.cursor.fullRebuilds != 0 || j.cursor.tailReads != 0 {
		t.Fatalf("expected 0 rebuilds and 0 tailReads after in-process appends, got rebuilds=%d tail=%d",
			j.cursor.fullRebuilds, j.cursor.tailReads)
	}

	// External append via a separate file descriptor must trigger incremental tail read only.
	extTicket := types.DecisionTicket{
		ID: "t-ext-2", SessionID: "s-1", Symbol: "ETH/USDT:USDT",
		Status: types.TicketStatusAccepted, CreatedAt: 200,
	}
	payload, err := json.Marshal(extTicket)
	if err != nil {
		t.Fatal(err)
	}
	extLine, err := json.Marshal(journalLine{
		Kind: JournalKindTicket, ID: extTicket.ID, At: time.Now().UTC(), Payload: payload,
	})
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(j.Path(), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(append(extLine, '\n')); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	got, ok, err := j.GetTicket("t-ext-2")
	if err != nil || !ok || got.Symbol != "ETH/USDT:USDT" {
		t.Fatalf("GetTicket(t-ext-2): got=%+v ok=%v err=%v", got, ok, err)
	}
	if j.cursor.tailReads != 1 || j.cursor.fullRebuilds != 0 {
		t.Fatalf("expected 1 tailRead and 0 fullRebuilds, got tail=%d rebuilds=%d",
			j.cursor.tailReads, j.cursor.fullRebuilds)
	}
}

func TestJournal_ExternalTruncateReplaceAndPartialLine(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{ID: "t-1", Symbol: "BTC/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{ID: "t-2", Symbol: "ETH/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}

	// 1. Append a partial trailing line (no newline, truncated JSON).
	partialPayload, _ := json.Marshal(types.DecisionTicket{ID: "t-partial", Symbol: "SOL/USDT:USDT", Status: types.TicketStatusAccepted})
	fullLine, _ := json.Marshal(journalLine{Kind: JournalKindTicket, ID: "t-partial", At: time.Now().UTC(), Payload: partialPayload})
	split := len(fullLine) / 2
	f, err := os.OpenFile(j.Path(), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(fullLine[:split]); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	// Partial line must not break existing records or appear prematurely.
	if _, ok, err := j.GetTicket("t-partial"); err != nil || ok {
		t.Fatalf("partial ticket should not be visible yet: ok=%v err=%v", ok, err)
	}
	if _, ok, err := j.GetTicket("t-1"); err != nil || !ok {
		t.Fatalf("existing ticket t-1 missing: ok=%v err=%v", ok, err)
	}

	// Finish writing the partial line.
	f, err = os.OpenFile(j.Path(), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(append(fullLine[split:], '\n')); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	if got, ok, err := j.GetTicket("t-partial"); err != nil || !ok || got.Symbol != "SOL/USDT:USDT" {
		t.Fatalf("completed partial ticket not visible: got=%+v ok=%v err=%v", got, ok, err)
	}
	if j.cursor.fullRebuilds != 0 {
		t.Fatalf("expected tail recovery without full rebuild, got fullRebuilds=%d", j.cursor.fullRebuilds)
	}

	// 2. Truncate file externally -> must rebuild from byte 0.
	if err := os.WriteFile(j.Path(), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	tickets, err := j.ListTickets("")
	if err != nil || len(tickets) != 0 {
		t.Fatalf("expected empty tickets after truncate, got len=%d err=%v", len(tickets), err)
	}
	if j.cursor.fullRebuilds == 0 {
		t.Fatalf("expected full rebuild after truncate")
	}

	// 3. Atomic rename replacement -> must rebuild and see new inode content.
	rebuildsBefore := j.cursor.fullRebuilds
	repPayload, _ := json.Marshal(types.DecisionTicket{ID: "t-rep", Symbol: "ARB/USDT:USDT", Status: types.TicketStatusOpen})
	repLine, _ := json.Marshal(journalLine{Kind: JournalKindTicket, ID: "t-rep", At: time.Now().UTC(), Payload: repPayload})
	tmpPath := filepath.Join(dir, "replace.jsonl")
	if err := os.WriteFile(tmpPath, append(repLine, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpPath, j.Path()); err != nil {
		t.Fatal(err)
	}
	gotRep, ok, err := j.GetTicket("t-rep")
	if err != nil || !ok || gotRep.Symbol != "ARB/USDT:USDT" {
		t.Fatalf("expected t-rep after atomic rename: got=%+v ok=%v err=%v", gotRep, ok, err)
	}
	if j.cursor.fullRebuilds != rebuildsBefore+1 {
		t.Fatalf("expected full rebuild on inode replacement, before=%d after=%d", rebuildsBefore, j.cursor.fullRebuilds)
	}
}

func TestJournal_DefensiveCopyAndSnapshot(t *testing.T) {
	dir := t.TempDir()
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(dir, "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_730_000_000, 0)
	plannedLoss := 12.5
	ret5 := 0.02

	_ = j.SaveTicket(types.DecisionTicket{
		ID: "t-cp-1", SessionID: "s-1", Symbol: "BTC/USDT:USDT",
		Status: types.TicketStatusClosed, Direction: types.CycleDirectionUp,
		ExitReason: types.ExitReasonProtectiveStop,
		CreatedAt:  now.Add(-20 * time.Minute).Unix(), ClosedAt: now.Add(-10 * time.Minute).Unix(),
		Reasons: []string{"r1"},
		MarketCycle: types.CycleMap{
			Nodes:   map[string]types.CycleNode{"4h": {Timeframe: "4h", Evidence: []types.Evidence{{Code: "E1"}}}},
			Summary: []string{"sum1"},
		},
	})
	_ = j.SaveDecision(types.DecisionRecord{
		TicketID: "t-cp-1", Decision: types.DecisionAccepted,
		ReasonCodes: []string{"GOOD"}, PlannedMaxLossUSD: &plannedLoss,
		DecidedAt: now.Add(-15 * time.Minute).Unix(),
	})
	_ = j.SaveOutcome(CounterfactualOutcome{
		TicketID: "t-cp-1", SessionID: "s-1", Symbol: "BTC/USDT:USDT",
		Decision: types.DecisionAccepted, Return5m: &ret5,
		Finalized: true, NetR: -1.0, PathEndUnix: now.Add(-10 * time.Minute).Unix(),
	})
	_ = j.SaveCandidates(SessionCandidates{
		SessionID: "s-1",
		Candidates: []types.DirectionalCandidate{
			{Symbol: "BTC/USDT:USDT", Reasons: []string{"cr1"}},
		},
	})
	_ = j.SaveAnnotation(GateAnnotation{
		TicketID: "t-cp-1", Codes: []string{"GATE_1"}, At: now.Unix(),
	})

	// Mutate returned copies and verify internal index is unaffected.
	tk, ok, _ := j.GetTicket("t-cp-1")
	if !ok {
		t.Fatal("missing ticket")
	}
	tk.Reasons[0] = "MUTATED"
	tk.MarketCycle.Summary[0] = "MUTATED"
	n4h := tk.MarketCycle.Nodes["4h"]
	n4h.Evidence[0].Code = "MUTATED"
	tk.MarketCycle.Nodes["4h"] = n4h
	tk.MarketCycle.Nodes["1d"] = types.CycleNode{Timeframe: "1d"}

	tk2, _, _ := j.GetTicket("t-cp-1")
	if tk2.Reasons[0] != "r1" || tk2.MarketCycle.Summary[0] != "sum1" ||
		tk2.MarketCycle.Nodes["4h"].Evidence[0].Code != "E1" || len(tk2.MarketCycle.Nodes) != 1 {
		t.Fatalf("ticket internal state mutated: %+v", tk2)
	}

	dec, _, _ := j.GetDecision("t-cp-1")
	dec.ReasonCodes[0] = "MUTATED"
	*dec.PlannedMaxLossUSD = 999
	dec2, _, _ := j.GetDecision("t-cp-1")
	if dec2.ReasonCodes[0] != "GOOD" || *dec2.PlannedMaxLossUSD != 12.5 {
		t.Fatalf("decision internal state mutated: %+v", dec2)
	}

	out, _, _ := j.GetOutcome("t-cp-1")
	*out.Return5m = 999
	out2, _, _ := j.GetOutcome("t-cp-1")
	if *out2.Return5m != 0.02 {
		t.Fatalf("outcome internal state mutated: %v", *out2.Return5m)
	}

	cand, _, _ := j.GetCandidates("s-1")
	cand.Candidates[0].Reasons[0] = "MUTATED"
	cand2, _, _ := j.GetCandidates("s-1")
	if cand2.Candidates[0].Reasons[0] != "cr1" {
		t.Fatalf("candidates internal state mutated: %+v", cand2)
	}

	anns, _ := j.ListAnnotations()
	anns[0].Codes[0] = "MUTATED"
	anns2, _ := j.ListAnnotations()
	if anns2[0].Codes[0] != "GATE_1" {
		t.Fatalf("annotations internal state mutated: %+v", anns2)
	}

	snap, err := j.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Tickets) != 1 || len(snap.Decisions) != 1 || len(snap.Outcomes) != 1 || len(snap.Annotations) != 1 {
		t.Fatalf("unexpected snapshot lengths: %+v", snap)
	}
	rel1, err := j.RelapseHistoryStats("BTC/USDT:USDT", "", now, time.Hour, 10)
	if err != nil {
		t.Fatal(err)
	}
	rel2 := RelapseHistoryStatsFromData(snap.Tickets, snap.Outcomes, snap.Decisions, "BTC/USDT:USDT", "", now, time.Hour, 10)
	if rel1.GlobalConsecutiveStops != rel2.GlobalConsecutiveStops ||
		rel1.LastOutcomeWasLoss != rel2.LastOutcomeWasLoss ||
		rel1.RecentTicketsInChurnWindow != rel2.RecentTicketsInChurnWindow ||
		!rel1.LastStopSameSymbolAt.Equal(rel2.LastStopSameSymbolAt) {
		t.Fatalf("RelapseHistoryStats mismatch: got=%+v snap=%+v", rel1, rel2)
	}
	if stops := GlobalConsecutiveStopsFromData(snap.Tickets, snap.Outcomes, now); stops != rel1.GlobalConsecutiveStops {
		t.Fatalf("GlobalConsecutiveStopsFromData mismatch: got=%d want=%d", stops, rel1.GlobalConsecutiveStops)
	}
}
