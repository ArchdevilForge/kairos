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

func TestJournal_OwnAppendNoReread(t *testing.T) {
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")})
	if err != nil {
		t.Fatal(err)
	}

	if err := j.SaveSession(types.OpportunitySession{ID: "s1", EventID: "e1", Status: types.OpportunitySessionOpen}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{ID: "t1", SessionID: "s1", Symbol: "BTC/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveDecision(types.DecisionRecord{TicketID: "t1", Decision: types.DecisionAccepted, DecidedAt: 100}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveOutcome(CounterfactualOutcome{TicketID: "t1", SessionID: "s1", Symbol: "BTC/USDT:USDT", NetR: 1.5, Finalized: true}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveCandidates(SessionCandidates{SessionID: "s1", EventID: "e1", Candidates: []types.DirectionalCandidate{{Symbol: "BTC/USDT:USDT", LongScore: 0.9}}}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveAnnotation(GateAnnotation{TicketID: "t1", Codes: []string{"GATE_TEST"}, At: 101}); err != nil {
		t.Fatal(err)
	}

	if got, ok, err := j.GetTicket("t1"); err != nil || !ok || got.Symbol != "BTC/USDT:USDT" {
		t.Fatalf("GetTicket: got=%+v ok=%v err=%v", got, ok, err)
	}
	if got, ok, err := j.GetDecision("t1"); err != nil || !ok || got.Decision != types.DecisionAccepted {
		t.Fatalf("GetDecision: got=%+v ok=%v err=%v", got, ok, err)
	}
	if got, ok, err := j.GetOutcome("t1"); err != nil || !ok || got.NetR != 1.5 {
		t.Fatalf("GetOutcome: got=%+v ok=%v err=%v", got, ok, err)
	}
	if got, ok, err := j.GetCandidates("s1"); err != nil || !ok || len(got.Candidates) != 1 {
		t.Fatalf("GetCandidates: got=%+v ok=%v err=%v", got, ok, err)
	}
	if snap, err := j.Snapshot(); err != nil || len(snap.Tickets) != 1 || len(snap.Decisions) != 1 || len(snap.Outcomes) != 1 || len(snap.Annotations) != 1 {
		t.Fatalf("Snapshot: snap=%+v err=%v", snap, err)
	}

	if j.syncState.rebuilds != 0 || j.syncState.tailReads != 0 {
		t.Fatalf("expected 0 rebuilds and 0 tailReads after own appends, got rebuilds=%d tailReads=%d",
			j.syncState.rebuilds, j.syncState.tailReads)
	}
}

func TestJournal_ExternalAppendTailRead(t *testing.T) {
	cfg := types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")}
	j1, err := NewJournal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := j1.SaveTicket(types.DecisionTicket{ID: "t1", Symbol: "BTC/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := j1.GetTicket("t1"); err != nil || !ok {
		t.Fatalf("initial GetTicket: ok=%v err=%v", ok, err)
	}
	rebuildsBefore := j1.syncState.rebuilds
	tailReadsBefore := j1.syncState.tailReads

	// Append from an independent Journal handle (simulating `kairos-desk close` in another process).
	j2, err := NewJournal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := j2.SaveTicket(types.DecisionTicket{ID: "t1", Symbol: "BTC/USDT:USDT", Status: types.TicketStatusClosed}); err != nil {
		t.Fatal(err)
	}
	if err := j2.SaveTicket(types.DecisionTicket{ID: "t2", Symbol: "ETH/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}

	got1, ok, err := j1.GetTicket("t1")
	if err != nil || !ok || got1.Status != types.TicketStatusClosed {
		t.Fatalf("expected updated t1 closed via tail read, got=%+v ok=%v err=%v", got1, ok, err)
	}
	got2, ok, err := j1.GetTicket("t2")
	if err != nil || !ok || got2.Symbol != "ETH/USDT:USDT" {
		t.Fatalf("expected new t2 via tail read, got=%+v ok=%v err=%v", got2, ok, err)
	}

	if j1.syncState.rebuilds != rebuildsBefore {
		t.Fatalf("expected no full rebuild on external append, got rebuilds=%d (before=%d)", j1.syncState.rebuilds, rebuildsBefore)
	}
	if j1.syncState.tailReads != tailReadsBefore+1 {
		t.Fatalf("expected exactly 1 incremental tail read, got tailReads=%d (before=%d)", j1.syncState.tailReads, tailReadsBefore)
	}
}

func TestJournal_ExternalTruncateReplaceAndPartialLine(t *testing.T) {
	cfg := types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")}
	j, err := NewJournal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{ID: "t1", Symbol: "BTC/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveTicket(types.DecisionTicket{ID: "t2", Symbol: "ETH/USDT:USDT", Status: types.TicketStatusOpen}); err != nil {
		t.Fatal(err)
	}

	// 1. Truncate the file to 0 bytes -> must rebuild and drop stale entries.
	if err := os.Truncate(j.Path(), 0); err != nil {
		t.Fatal(err)
	}
	tickets, err := j.ListTickets("")
	if err != nil || len(tickets) != 0 {
		t.Fatalf("expected 0 tickets after truncate, got %d err=%v", len(tickets), err)
	}
	if j.syncState.rebuilds == 0 {
		t.Fatalf("expected rebuild after truncate")
	}

	// 2. Replace the file atomically via rename -> must detect inode change and rebuild.
	rec := journalLine{
		Kind:    JournalKindTicket,
		ID:      "t-replaced",
		At:      time.Now().UTC(),
		Payload: json.RawMessage(`{"id":"t-replaced","symbol":"SOL/USDT:USDT","status":"open"}`),
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	tmpPath := j.Path() + ".replace"
	if err := os.WriteFile(tmpPath, append(raw, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpPath, j.Path()); err != nil {
		t.Fatal(err)
	}
	rebuildsBeforeReplace := j.syncState.rebuilds
	got, ok, err := j.GetTicket("t-replaced")
	if err != nil || !ok || got.Symbol != "SOL/USDT:USDT" {
		t.Fatalf("expected t-replaced after atomic replace, got=%+v ok=%v err=%v", got, ok, err)
	}
	if j.syncState.rebuilds != rebuildsBeforeReplace+1 {
		t.Fatalf("expected rebuild after atomic replace, got rebuilds=%d (before=%d)", j.syncState.rebuilds, rebuildsBeforeReplace)
	}

	// 3. Partial trailing line without '\n' followed by completion.
	rec2 := journalLine{
		Kind:    JournalKindTicket,
		ID:      "t-partial",
		At:      time.Now().UTC(),
		Payload: json.RawMessage(`{"id":"t-partial","symbol":"XRP/USDT:USDT","status":"open"}`),
	}
	raw2, err := json.Marshal(rec2)
	if err != nil {
		t.Fatal(err)
	}
	half := len(raw2) / 2
	f, err := os.OpenFile(j.Path(), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(raw2[:half]); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	// Should still see t-replaced, and not yet t-partial.
	if _, ok, err := j.GetTicket("t-replaced"); err != nil || !ok {
		t.Fatalf("expected t-replaced to remain intact during partial line")
	}
	if _, ok, err := j.GetTicket("t-partial"); err != nil || ok {
		t.Fatalf("expected t-partial not visible before completion, ok=%v err=%v", ok, err)
	}

	// Finish writing the rest of the line + newline.
	f, err = os.OpenFile(j.Path(), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(append(raw2[half:], '\n')); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	gotPartial, ok, err := j.GetTicket("t-partial")
	if err != nil || !ok || gotPartial.Symbol != "XRP/USDT:USDT" {
		t.Fatalf("expected t-partial once completed, got=%+v ok=%v err=%v", gotPartial, ok, err)
	}
}

func TestJournal_DefensiveCopies(t *testing.T) {
	j, err := NewJournal(types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")})
	if err != nil {
		t.Fatal(err)
	}
	entry := 100.0
	ret5m := 0.5
	if err := j.SaveTicket(types.DecisionTicket{
		ID:      "t1",
		Symbol:  "BTC/USDT:USDT",
		Reasons: []string{"r1"},
		MarketCycle: types.CycleMap{
			Nodes: map[string]types.CycleNode{"15m": {Timeframe: "15m", Phase: types.WavePhaseSpring}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveDecision(types.DecisionRecord{
		TicketID:     "t1",
		Decision:     types.DecisionAccepted,
		ReasonCodes:  []string{"GOOD"},
		PlannedEntry: &entry,
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveOutcome(CounterfactualOutcome{
		TicketID: "t1",
		Return5m: &ret5m,
	}); err != nil {
		t.Fatal(err)
	}
	if err := j.SaveAnnotation(GateAnnotation{
		TicketID: "t1",
		Codes:    []string{"GATE_A"},
	}); err != nil {
		t.Fatal(err)
	}

	tk, _, _ := j.GetTicket("t1")
	tk.Reasons[0] = "MUTATED"
	tk.MarketCycle.Nodes["15m"] = types.CycleNode{Timeframe: "15m", Phase: types.WavePhaseWinter}

	dec, _, _ := j.GetDecision("t1")
	dec.ReasonCodes[0] = "MUTATED"
	*dec.PlannedEntry = 999.0

	out, _, _ := j.GetOutcome("t1")
	*out.Return5m = -99.0

	anns, _ := j.ListAnnotations()
	anns[0].Codes[0] = "MUTATED"

	// Re-read and verify cached state was not mutated.
	tk2, _, _ := j.GetTicket("t1")
	if tk2.Reasons[0] != "r1" || tk2.MarketCycle.Nodes["15m"].Phase != types.WavePhaseSpring {
		t.Fatalf("ticket cache mutated: %+v", tk2)
	}
	dec2, _, _ := j.GetDecision("t1")
	if dec2.ReasonCodes[0] != "GOOD" || *dec2.PlannedEntry != 100.0 {
		t.Fatalf("decision cache mutated: %+v", dec2)
	}
	out2, _, _ := j.GetOutcome("t1")
	if *out2.Return5m != 0.5 {
		t.Fatalf("outcome cache mutated: %+v", out2)
	}
	anns2, _ := j.ListAnnotations()
	if anns2[0].Codes[0] != "GATE_A" {
		t.Fatalf("annotation cache mutated: %+v", anns2)
	}
}

func TestNoticeJournal_IncrementalTailReadAndDefensiveCopies(t *testing.T) {
	cfg := types.StorageConfig{DatabasePath: filepath.Join(t.TempDir(), "k.db")}
	nj1, err := NewNoticeJournal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 11, 11, 12, 0, 0, 0, time.UTC)

	if err := nj1.SaveNotice(types.Notice{
		NoticeID:       "n1",
		CreatedAt:      base.Add(-20 * time.Minute),
		Symbol:         "SOL/USDT:USDT",
		TriggerFacts:   types.NoticeTriggerFacts{EventType: "volume_spike", Dimensions: []string{"vol"}},
		Scenes:         []types.NoticeSceneDetail{{Flag: "breakout", Summary: "orig"}},
		DeliveryStatus: types.NoticeStatusSent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := nj1.SaveFeedback(types.NoticeFeedback{
		NoticeID:   "n1",
		Action:     types.NoticeFeedbackSeen,
		RecordedAt: base.Add(-10 * time.Minute),
	}); err != nil {
		t.Fatal(err)
	}

	// Own appends must not trigger rebuilds or tail reads.
	got1, err := nj1.GetNotice("n1")
	if err != nil || got1 == nil {
		t.Fatalf("GetNotice: %v %v", got1, err)
	}
	if nj1.syncState.rebuilds != 0 || nj1.syncState.tailReads != 0 {
		t.Fatalf("expected 0 rebuilds/tailReads, got rebuilds=%d tailReads=%d", nj1.syncState.rebuilds, nj1.syncState.tailReads)
	}

	// Mutate returned notice and budget stats map to verify defensive copies.
	got1.TriggerFacts.Dimensions[0] = "MUTATED"
	got1.Scenes[0].Summary = "MUTATED"
	stats, err := nj1.BudgetStats("SOL/USDT:USDT", base, 24*time.Hour)
	if err != nil || stats.SentTotal != 1 || stats.AcceptedInDayWindow != 1 {
		t.Fatalf("BudgetStats: %+v err=%v", stats, err)
	}
	stats.SuppressedByReason["injected"] = 99

	got1Again, _ := nj1.GetNotice("n1")
	if got1Again.TriggerFacts.Dimensions[0] != "vol" || got1Again.Scenes[0].Summary != "orig" {
		t.Fatalf("notice cache mutated: %+v", got1Again)
	}
	statsAgain, _ := nj1.BudgetStats("SOL/USDT:USDT", base, 24*time.Hour)
	if _, exists := statsAgain.SuppressedByReason["injected"]; exists {
		t.Fatalf("SuppressedByReason mutated internal map")
	}

	// External append via a separate NoticeJournal handle -> incremental tail read.
	nj2, err := NewNoticeJournal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := nj2.SaveNotice(types.Notice{
		NoticeID:       "n2",
		CreatedAt:      base.Add(-5 * time.Minute),
		Symbol:         "SOL/USDT:USDT",
		TriggerFacts:   types.NoticeTriggerFacts{EventType: "price_velocity"},
		DeliveryStatus: types.NoticeStatusSuppressed,
		SuppressReason: types.NoticeSuppressInsideBox,
	}); err != nil {
		t.Fatal(err)
	}

	statsAfter, err := nj1.BudgetStats("SOL/USDT:USDT", base, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if statsAfter.TotalNotices != 2 || statsAfter.SuppressedTotal != 1 || statsAfter.SuppressedByReason[types.NoticeSuppressInsideBox] != 1 {
		t.Fatalf("unexpected stats after external append: %+v", statsAfter)
	}
	if nj1.syncState.rebuilds != 0 || nj1.syncState.tailReads != 1 {
		t.Fatalf("expected 0 rebuilds and 1 tailRead, got rebuilds=%d tailReads=%d", nj1.syncState.rebuilds, nj1.syncState.tailReads)
	}

	// LastAcceptedEvent must find n1 and ignore suppressed n2.
	rep, found, err := nj1.LastAcceptedEvent("SOL/USDT:USDT", "volume_spike", base.Add(-time.Hour), base)
	if err != nil || !found || rep.NoticeID != "n1" {
		t.Fatalf("LastAcceptedEvent: rep=%+v found=%v err=%v", rep, found, err)
	}
}

func TestHintStore_OwnAppendTailReadAndAtomicCompaction(t *testing.T) {
	dir := t.TempDir()
	cfg := types.StorageConfig{
		DatabasePath:            filepath.Join(dir, "k.db"),
		WatchHintRetentionHours: 24,
		WatchHintScoreBoost:     0.75,
	}
	h1, err := NewHintStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := h1.Record("BTC/USDT:USDT", "volume_spike", "bybit"); err != nil {
		t.Fatal(err)
	}
	boosts := h1.ActiveBoosts()
	if boosts["BTC/USDT:USDT"] != 0.75 {
		t.Fatalf("expected BTC boost 0.75, got %v", boosts)
	}
	if h1.syncState.rebuilds != 0 || h1.syncState.tailReads != 0 {
		t.Fatalf("expected 0 rebuilds/tailReads after own Record, got rebuilds=%d tailReads=%d", h1.syncState.rebuilds, h1.syncState.tailReads)
	}

	// Mutating returned boosts map must not affect internal store state.
	boosts["INJECTED"] = 99
	if _, exists := h1.ActiveBoosts()["INJECTED"]; exists {
		t.Fatalf("ActiveBoosts returned shared map")
	}

	// External process appends to watch-hints.jsonl -> tail read picks it up.
	h2, err := NewHintStore(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := h2.Record("ETH/USDT:USDT", "price_velocity", "okx"); err != nil {
		t.Fatal(err)
	}
	boosts = h1.ActiveBoosts()
	if boosts["BTC/USDT:USDT"] != 0.75 || boosts["ETH/USDT:USDT"] != 0.75 {
		t.Fatalf("expected both BTC and ETH boosts after external append, got %v", boosts)
	}
	if h1.syncState.rebuilds != 0 || h1.syncState.tailReads != 1 {
		t.Fatalf("expected 0 rebuilds and 1 tailRead, got rebuilds=%d tailReads=%d", h1.syncState.rebuilds, h1.syncState.tailReads)
	}

	// Seed a file with 100 expired entries and 3 active entries -> compaction removes expired entries atomically.
	compactPath := filepath.Join(dir, "watch-hints-compact.jsonl")
	var sb strings.Builder
	expiredAt := time.Now().UTC().Add(-48 * time.Hour)
	activeAt := time.Now().UTC().Add(-10 * time.Minute)
	for i := 0; i < 100; i++ {
		b, _ := json.Marshal(watchHint{Symbol: "OLD/USDT:USDT", EventType: "volume_spike", Exchange: "okx", At: expiredAt})
		sb.Write(b)
		sb.WriteByte('\n')
	}
	for _, sym := range []string{"BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT"} {
		b, _ := json.Marshal(watchHint{Symbol: sym, EventType: "volume_spike", Exchange: "okx", At: activeAt})
		sb.Write(b)
		sb.WriteByte('\n')
	}
	if err := os.WriteFile(compactPath, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	hc, err := NewHintStore(types.StorageConfig{
		WatchHintsPath:          compactPath,
		WatchHintRetentionHours: 24,
		WatchHintScoreBoost:     0.5,
	})
	if err != nil {
		t.Fatal(err)
	}
	// ActiveBoosts loads 100 expired + 3 active and triggers automatic compaction.
	gotBoosts := hc.ActiveBoosts()
	if len(gotBoosts) != 3 {
		t.Fatalf("expected 3 active boosts, got %v", gotBoosts)
	}
	rawAfter, err := os.ReadFile(compactPath)
	if err != nil {
		t.Fatal(err)
	}
	linesAfter := strings.Split(strings.TrimSpace(string(rawAfter)), "\n")
	if len(linesAfter) != 3 {
		t.Fatalf("expected compacted watch-hints.jsonl to have 3 lines, got %d", len(linesAfter))
	}

	// Verify subsequent Record + ActiveBoosts work without rebuild after compaction.
	rebuildsAfterCompact := hc.syncState.rebuilds
	if err := hc.Record("XRP/USDT:USDT", "oi_surge", "bybit"); err != nil {
		t.Fatal(err)
	}
	gotBoosts = hc.ActiveBoosts()
	if len(gotBoosts) != 4 || gotBoosts["XRP/USDT:USDT"] != 0.5 {
		t.Fatalf("expected 4 active boosts after Record, got %v", gotBoosts)
	}
	if hc.syncState.rebuilds != rebuildsAfterCompact {
		t.Fatalf("unexpected rebuild after post-compaction Record")
	}
}
