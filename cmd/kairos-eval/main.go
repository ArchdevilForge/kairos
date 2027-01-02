// Command kairos-eval summarizes decision-desk EV from the trading journal.
//
//	kairos-eval summary
//	kairos-eval decisions
//	kairos-eval playbook [id]
//	kairos-eval long|short|countertrend
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/config"
	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/storage"
	"github.com/ArchdevilForge/kairos/internal/types"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "kairos-eval: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("kairos-eval", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	cfgPath := fs.String("config", "config.yaml", "config file")
	journalPath := fs.String("journal", "", "override journal path/dir")
	asJSON := fs.Bool("json", false, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}
	rest := fs.Args()
	cmd := "summary"
	if len(rest) > 0 {
		cmd = rest[0]
	}

	j, err := openJournal(*cfgPath, *journalPath)
	if err != nil {
		return err
	}
	if cmd == "help" || cmd == "-h" {
		fmt.Println("kairos-eval summary|decisions|playbook|long|short|countertrend|outcomes|gate")
		return nil
	}
	if cmd == "gate" {
		return gateReport(j, *asJSON)
	}
	rows, err := evaluation.BuildRows(j)
	if err != nil {
		return err
	}
	rep := evaluation.Summarize(rows)

	switch cmd {
	case "summary":
		if *asJSON {
			return encode(rep)
		}
		fmt.Printf("tickets=%d with_outcome=%d complete=%d\n", rep.TicketsTotal, rep.WithOutcome, rep.Complete)
		fmt.Printf("accepted:   n=%d complete=%d mean_net_r=%.4f win=%.2f\n", rep.Accepted.N, rep.Accepted.NComplete, rep.Accepted.MeanNetR, rep.Accepted.WinRate)
		fmt.Printf("rejected:   n=%d complete=%d mean_net_r=%.4f win=%.2f\n", rep.Rejected.N, rep.Rejected.NComplete, rep.Rejected.MeanNetR, rep.Rejected.WinRate)
		fmt.Printf("all:        n=%d complete=%d mean_net_r=%.4f\n", rep.AllQualified.N, rep.AllQualified.NComplete, rep.AllQualified.MeanNetR)
		fmt.Printf("selection_alpha(net_r)=%.4f  rejection_mean_net_r=%.4f\n", rep.SelectionAlpha, rep.RejectionMeanR)
		fmt.Printf("human_alpha(net-mech)=%.4f  (人工入场+退出 vs 机械规则; 正=干预加分 负=拖后腿)\n", rep.HumanAlpha)
		fmt.Printf("orthogonal_human_alpha: pool_mean_mech=%.3fR selection=%.3fR timing=%.3fR management=%.3fR max_abs_residual=%.3fR\n",
			rep.MeanPoolMechR, rep.MeanSelectionAlpha, rep.MeanTimingAlpha, rep.MeanManagementAlpha, rep.MaxAbsIdentityResidual)
		return nil

	case "decisions":
		if *asJSON {
			return encode(rows)
		}
		for _, r := range rows {
			netR := 0.0
			if r.HasOut {
				netR = r.Outcome.NetR
			}
			fmt.Printf("%s  %s  dec=%s  grade=%s  class=%s  netR=%.2f  complete=%v\n",
				r.Ticket.ID, r.Ticket.Symbol, r.Decision, r.Ticket.Grade, r.Ticket.TradeClass, netR, r.HasOut && r.Outcome.IsFinalized())
		}
		return nil

	case "playbook":
		id := types.PlaybookLeaderPullbackV1
		if len(rest) > 1 {
			id = rest[1]
		}
		g := rep.ByPlaybook[id]
		if *asJSON {
			return encode(map[string]any{"playbook": id, "stats": g})
		}
		fmt.Printf("playbook %s  n=%d complete=%d mean_net_r=%.4f win=%.2f\n", id, g.N, g.NComplete, g.MeanNetR, g.WinRate)
		return nil

	case "outcomes":
		outs, err := j.ListOutcomes()
		if err != nil {
			return err
		}
		if *asJSON {
			return encode(outs)
		}
		for _, o := range outs {
			r5 := 0.0
			if o.Return5m != nil {
				r5 = *o.Return5m
			}
			fmt.Printf("%s  %s  dec=%s  MFE=%.3f MAE=%.3f maxR=%.2f mechR=%.2f netR=%.2f complete=%v 5m=%.3f stop_first=%v\n",
				o.TicketID, o.Symbol, o.Decision, o.MFE, o.MAE, o.MaxRealizableR, o.MechanicalR, o.NetR, o.IsFinalized(), r5, o.StopHitFirst)
		}
		if len(outs) == 0 {
			fmt.Println("(no outcomes)")
		}
		return nil

	case "long", "short", "countertrend":
		filtered := rows[:0]
		for _, r := range rows {
			switch cmd {
			case "long":
				if r.Ticket.Direction == types.CycleDirectionUp {
					filtered = append(filtered, r)
				}
			case "short":
				if r.Ticket.Direction == types.CycleDirectionDown {
					filtered = append(filtered, r)
				}
			case "countertrend":
				if r.Ticket.TradeClass == types.TradeClassCounterTrendLong ||
					r.Ticket.TradeClass == types.TradeClassCounterTrendShort {
					filtered = append(filtered, r)
				}
			}
		}
		sub := evaluation.Summarize(filtered)
		if *asJSON {
			return encode(sub)
		}
		fmt.Printf("%s  n=%d mean_net_r=%.4f selection_alpha=%.4f\n", cmd, sub.TicketsTotal, sub.AllQualified.MeanNetR, sub.SelectionAlpha)
		return nil

	default:
		return fmt.Errorf("unknown command %q (summary|decisions|playbook|long|short|countertrend)", cmd)
	}
}

// gateReport is the §9b compliance report: gate annotations (entry-time
// verdicts) + Phase 1 (Duration × ExitReason × RealizedR) post-hoc exit audit.
// <5m exits that touched their preset structural stop / fakeout confirmation /
// market_stress circuit breaker are classified as PROTECTIVE_STOP_EXEMPT (0%
// violation misclassification).
func gateReport(j *storage.Journal, asJSON bool) error {
	anns, err := j.ListAnnotations()
	if err != nil {
		return err
	}
	rows, err := evaluation.BuildRows(j)
	if err != nil {
		return err
	}

	byCode := map[string]int{}
	overrides := 0
	for _, a := range anns {
		for _, c := range a.Codes {
			byCode[c]++
		}
		if a.Override {
			overrides++
		}
	}

	type exitAuditEntry struct {
		TicketID   string  `json:"ticket_id"`
		Symbol     string  `json:"symbol"`
		HoldSecs   int64   `json:"hold_secs"`
		NetR       float64 `json:"net_r"`
		ExitReason string  `json:"exit_reason,omitempty"`
		Category   string  `json:"category"`
		Score      float64 `json:"score"`
	}
	var scalps []exitAuditEntry
	var protectiveExemptions []exitAuditEntry
	var earlyProfitNotes []exitAuditEntry

	for _, r := range rows {
		if r.Decision != types.DecisionAccepted || !r.HasOut {
			continue
		}
		open, end := r.Ticket.EntryTriggeredAt, r.Outcome.PathEndUnix
		if open == 0 || end == 0 {
			continue
		}
		exitReason := r.Outcome.ExitReason
		if exitReason == "" {
			exitReason = r.Ticket.ExitReason
		}
		touchedStop := r.Outcome.TouchedPresetStop || r.Outcome.StopHitFirst
		if !touchedStop && r.Ticket.RiskPlan.StopPrice > 0 && r.Outcome.ExitPrice > 0 {
			if r.Ticket.Direction == types.CycleDirectionDown && r.Outcome.ExitPrice >= r.Ticket.RiskPlan.StopPrice {
				touchedStop = true
			} else if r.Ticket.Direction != types.CycleDirectionDown && r.Outcome.ExitPrice <= r.Ticket.RiskPlan.StopPrice {
				touchedStop = true
			}
		}
		res := decision.AuditExit(decision.ExitAuditInput{
			TicketID:           r.Ticket.ID,
			HasValidTicket:     r.Ticket.ID != "",
			Symbol:             r.Ticket.Symbol,
			Direction:          r.Ticket.Direction,
			OpenedAt:           time.Unix(open, 0),
			ClosedAt:           time.Unix(end, 0),
			ExitReason:         exitReason,
			RealizedR:          r.Outcome.NetR,
			PresetStopPrice:    r.Ticket.RiskPlan.StopPrice,
			ExitPrice:          r.Outcome.ExitPrice,
			TouchedPresetStop:  touchedStop,
			FakeoutConfirmed:   r.Outcome.FakeoutConfirmed,
			MarketStressActive: r.Outcome.MarketStressActive,
			StructureIntact:    r.Outcome.StructureIntact,
		})
		entry := exitAuditEntry{
			TicketID:   r.Ticket.ID,
			Symbol:     r.Ticket.Symbol,
			HoldSecs:   end - open,
			NetR:       r.Outcome.NetR,
			ExitReason: string(exitReason),
			Category:   string(res.Verdict),
			Score:      res.ScoreDelta,
		}
		switch {
		case res.IsViolation:
			scalps = append(scalps, entry)
		case res.Verdict == decision.VerdictProtectiveStopExempt:
			protectiveExemptions = append(protectiveExemptions, entry)
		case res.Verdict == decision.VerdictEarlyProfitNote:
			earlyProfitNotes = append(earlyProfitNotes, entry)
		}
	}

	if asJSON {
		return encode(map[string]any{
			"annotations":                anns,
			"rejections_by_code":         byCode,
			"overrides":                  overrides,
			"scalp_violations":           scalps,
			"protective_stop_exemptions": protectiveExemptions,
			"early_profit_notes":         earlyProfitNotes,
		})
	}
	fmt.Printf("gate annotations=%d overrides=%d\n", len(anns), overrides)
	for code, n := range byCode {
		fmt.Printf("  %-22s %d\n", code, n)
	}
	fmt.Printf("protective (<5m) stop exemptions=%d (score=+1.0 compliant)\n", len(protectiveExemptions))
	for _, p := range protectiveExemptions {
		fmt.Printf("  %s  %s  hold=%ds netR=%.2f reason=%s\n", p.TicketID, p.Symbol, p.HoldSecs, p.NetR, p.ExitReason)
	}
	fmt.Printf("early profit (<5m, 0~+0.5R) notes=%d\n", len(earlyProfitNotes))
	for _, n := range earlyProfitNotes {
		fmt.Printf("  %s  %s  hold=%ds netR=%.2f\n", n.TicketID, n.Symbol, n.HoldSecs, n.NetR)
	}
	fmt.Printf("scalp (<5m) violations=%d\n", len(scalps))
	for _, s := range scalps {
		fmt.Printf("  %s  %s  hold=%ds netR=%.2f\n", s.TicketID, s.Symbol, s.HoldSecs, s.NetR)
	}
	if len(anns) == 0 && len(scalps) == 0 && len(protectiveExemptions) == 0 && len(earlyProfitNotes) == 0 {
		fmt.Println("(no gate activity)")
	}
	return nil
}

func openJournal(cfgPath, override string) (*storage.Journal, error) {
	if override != "" {
		dbPath := override
		if strings.HasSuffix(override, ".jsonl") {
			dbPath = filepath.Join(filepath.Dir(override), "kairos.db")
		} else if fi, err := os.Stat(override); err == nil && fi.IsDir() {
			dbPath = filepath.Join(override, "kairos.db")
		}
		return storage.NewJournal(types.StorageConfig{DatabasePath: dbPath})
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return storage.NewJournal(types.StorageConfig{DatabasePath: "data/kairos.db"})
	}
	return storage.NewJournal(cfg.Storage)
}

func encode(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
