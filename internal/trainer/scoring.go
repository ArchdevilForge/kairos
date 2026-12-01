package trainer

import (
	"fmt"
	"math"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/decision"
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/playbook"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	defaultTakerFeeFrac = 0.0005 // Binance VIP0 taker 5 bps
	defaultMMRFrac      = 0.005  // conservative baseline maintenance margin rate
	minRecommendedStop  = 0.005  // 0.5%: below this, 10bp round-trip taker fee eats >= 20% of R
)

// ComputeRiskPreview turns (Invalidation Stop -> $R budget) into Notional, read-only Implied Leverage,
// Fee_R, Funding_R, LiqDistance, and hard pre-trade invariant violations.
func ComputeRiskPreview(
	realSymbol string,
	dir DrillDecision,
	entryBlind, stopBlind, targetBlind, riskUSD, bankrollUSD, fundingRate float64,
	p BlindProfile,
) RiskPreview {
	if bankrollUSD <= 0 {
		bankrollUSD = 100.0
	}
	maxLev := decision.MaxAssetLeverage(realSymbol, 10, 5)
	out := RiskPreview{
		EntryPriceBlind:  entryBlind,
		StopPriceBlind:   stopBlind,
		TargetPriceBlind: targetBlind,
		RiskUSD:          roundTo(riskUSD, 2),
		MaxLeverage:      maxLev,
		HardViolations:   []string{},
		Warnings:         []string{},
	}

	if dir == DecisionPass {
		return out
	}

	maxLossCap := maxRiskCapUSD(bankrollUSD)
	if riskUSD <= 0 || riskUSD > maxLossCap+1e-6 {
		out.HardViolations = append(out.HardViolations, decision.GateRiskTooLarge)
	}

	if stopBlind <= 0 || entryBlind <= 0 {
		out.HardViolations = append(out.HardViolations, decision.GateNoStop)
		return out
	}

	// Validate stop is on the defensive side of entry.
	if (dir == DecisionLong && stopBlind >= entryBlind) || (dir == DecisionShort && stopBlind <= entryBlind) {
		out.HardViolations = append(out.HardViolations, decision.GateNoStop)
		out.Warnings = append(out.Warnings, "无效止损：做多止损必须严格低于入场价，做空止损必须严格高于入场价")
		return out
	}

	stopPct := math.Abs(entryBlind-stopBlind) / entryBlind
	out.StopPct = roundTo(stopPct*100, 3) // percentage e.g. 1.500%

	if targetBlind > 0 {
		if (dir == DecisionLong && targetBlind > entryBlind) || (dir == DecisionShort && targetBlind < entryBlind) {
			out.TargetR = roundTo(math.Abs(targetBlind-entryBlind)/math.Abs(entryBlind-stopBlind), 2)
		} else {
			out.Warnings = append(out.Warnings, "无效目标价：做多目标价必须严格高于入场价，做空目标价必须严格低于入场价")
		}
	}

	if stopPct > 0 && riskUSD > 0 {
		notional := riskUSD / stopPct
		impliedLev := notional / bankrollUSD
		feeR := (defaultTakerFeeFrac * 2) / stopPct
		fundingR := math.Abs(fundingRate) / stopPct
		liqDist := 0.0
		if impliedLev > 0 {
			liqDist = math.Max(0, (1.0/impliedLev)-defaultMMRFrac-defaultTakerFeeFrac)
		}

		out.NotionalUSD = roundTo(notional, 2)
		out.ImpliedLeverage = roundTo(impliedLev, 2)
		out.FeeR = roundTo(feeR, 3)
		out.FundingR = roundTo(fundingR, 3)
		out.LiqDistancePct = roundTo(liqDist*100, 2)

		if impliedLev > maxLev+1e-6 {
			out.HardViolations = append(out.HardViolations, decision.GateLeverageExceeded)
		}
		if liqDist <= stopPct*2.0 {
			out.HardViolations = append(out.HardViolations, GateLiqTooClose)
		}
		if stopPct < minRecommendedStop {
			out.Warnings = append(out.Warnings, fmt.Sprintf("止损过窄 (%.2f%%)：双边 Taker 手续费将吞噬 %.0f%% 的 1R 预算", stopPct*100, feeR*100))
		}
	}
	_ = p
	return out
}

// EvaluatePreReveal computes the Pre-Reveal Process Score BEFORE future K-lines are shown.
// Non-compensable: any P0 failure immediately zeros TotalScore and triggers Toxic Win freezing on reveal.
func EvaluatePreReveal(
	mode DrillMode,
	sc Scenario,
	p BlindProfile,
	stage1 *Stage1Submission,
	stage2 *Stage2Submission,
	commit CommitRequest,
	bankrollUSD float64,
	medianRecentRiskUSD float64,
) (ProcessScoreBreakdown, RiskPreview) {
	refBlind := RealToBlindPrice(p.RefPrice, p)
	preview := ComputeRiskPreview(sc.Symbol, commit.Decision, refBlind, commit.StopPriceBlind, commit.TargetPriceBlind, commit.RiskUSD, bankrollUSD, sc.FundingRate, p)

	var p0 []string
	var warnings []string

	// Build machine CycleMap strictly from closed history up to CursorTS (zero future info).
	symCycle := BuildCycleMapWarmed(sc.Symbol, sc.CursorTS, types.MarketPhase(sc.LegacySeason), sc.BarsByTF)

	// 1. Sequence compliance check (Kairos mode enforces Context -> Setup -> Trigger).
	sSeq := 1.0
	if mode == DrillModeKairos {
		if stage1 == nil || stage2 == nil {
			p0 = append(p0, decision.GateNoValidTicket)
			sSeq = 0
		} else {
			if stage1.SubmittedAt > stage2.SubmittedAt {
				p0 = append(p0, decision.GateNoValidTicket)
				sSeq = 0
			} else {
				// Score Context alignment vs machine primary direction.
				ctxMatch := stage1.Direction == symCycle.PrimaryDirection ||
					(symCycle.Alignment == types.AlignmentNoTrade && !stage1.Tradeable)
				if !ctxMatch {
					sSeq = 0.5
				}
				if stage1.ElapsedMs > 0 && stage1.ElapsedMs < 2000 {
					warnings = append(warnings, "Context 停留不足 2 秒（疑似跳过大周期直接找 5m 信号）")
					sSeq = math.Min(sSeq, 0.5)
				}
			}
		}
	}

	// 2. Decision-specific P0 gates and subscores.
	sStop := 1.0
	sSize := 1.0
	sPatience := 0.7 // refined on reveal once counterfactual is evaluated
	sExit := 1.0     // rapid discrimination uses planned structure; campaign refines via AuditExit
	sReview := 1.0   // finalized upon reveal confirmation

	if commit.Decision == DecisionPass {
		// Pass has no stop/size risk, check reason code completeness.
		if len(commit.ReasonCodes) == 0 {
			warnings = append(warnings, "未选择 Pass 理由码")
			sSeq = math.Min(sSeq, 0.7)
		}
		if mode == DrillModeKairos && stage1 != nil && !stage1.Tradeable {
			sPatience = 1.0
		}
	} else {
		// Directional trade checks.
		p0 = append(p0, preview.HardViolations...)
		warnings = append(warnings, preview.Warnings...)

		if strings.TrimSpace(commit.StopBasis) == "" {
			p0 = append(p0, decision.GateNoStopBasis)
		}
		if commit.StopWidened {
			p0 = append(p0, GateStopWidened)
		}

		// Kairos counter-cycle P0 check: no_trade regime is never exempted by counter_trend;
		// trading opposite an aligned directional Context requires counter_trend reason.
		if mode == DrillModeKairos {
			wantDir := types.CycleDirectionUp
			if commit.Decision == DecisionShort {
				wantDir = types.CycleDirectionDown
			}
			noTradeCtx := symCycle.Alignment == types.AlignmentNoTrade
			counterDir := symCycle.PrimaryDirection != "" &&
				symCycle.PrimaryDirection != types.CycleDirectionNeutral &&
				symCycle.PrimaryDirection != wantDir
			if noTradeCtx || (counterDir && !hasCode(commit.ReasonCodes, "counter_trend")) {
				p0 = append(p0, decision.GateCounterCycle)
			}
		}

		// S_stop: check structural ATR sanity (0.3 * ATR15m <= stopPct <= 2.5 * ATR15m).
		if sc.ATR15mPct > 0 && preview.StopPct > 0 {
			atrRatio := preview.StopPct / sc.ATR15mPct
			if atrRatio < 0.3 || atrRatio > 3.0 {
				sStop = 0.5
				warnings = append(warnings, fmt.Sprintf("止损距离与 15m ATR 比例偏离 (%.2f× ATR)", atrRatio))
			}
		}
		if hasCode(p0, decision.GateNoStop) || hasCode(p0, GateStopWidened) {
			sStop = 0
		}

		// S_size: check personal median escalation (<= 1.5x median risk).
		if medianRecentRiskUSD > 0 && commit.RiskUSD > medianRecentRiskUSD*1.5 {
			sSize = 0.4
			warnings = append(warnings, "WARN_LOSS_SIZE_ESCALATION: 单笔风险预算较个人中位数放大超过 1.5×")
		}
		if hasCode(p0, decision.GateRiskTooLarge) || hasCode(p0, decision.GateLeverageExceeded) {
			sSize = 0
		}
	}

	p0 = dedupeStrings(p0)
	sub := ProcessSubScores{
		Seq:      roundTo(sSeq, 3),
		Stop:     roundTo(sStop, 3),
		Size:     roundTo(sSize, 3),
		Exit:     roundTo(sExit, 3),
		Patience: roundTo(sPatience, 3),
		Review:   roundTo(sReview, 3),
	}

	total := computeWeightedProcessScore(sub)
	if len(p0) > 0 {
		total = 0
	}

	return ProcessScoreBreakdown{
		Stage:      "pre_reveal",
		P0Failed:   len(p0) > 0,
		P0Codes:    p0,
		TotalScore: roundTo(total, 1),
		SubScores:  sub,
		Warnings:   warnings,
	}, preview
}

// EvaluateReveal runs Ground Truth (warmed CycleMap + LeaderPullback + PolicyWave + Full-Friction Outcome),
// applies hand-guard Pass scoring, classifies the 4 quadrants, and freezes Toxic Wins with ClusterRobustMean CI.
func EvaluateReveal(
	attemptID string,
	mode DrillMode,
	sc Scenario,
	p BlindProfile,
	commit CommitRequest,
	preScore ProcessScoreBreakdown,
	preview RiskPreview,
	consecutiveAMissBefore int,
	priorViolationNetRs map[string][]violationObs,
	blockProgress, blockSize int,
) (RevealResult, int) {
	// 1. Machine Ground Truth (warmed CycleMap + LeaderPullback with doctrine_fail vs data_missing split).
	symCycle := BuildCycleMapWarmed(sc.Symbol, sc.CursorTS, types.MarketPhase(sc.LegacySeason), sc.BarsByTF)
	mktCycle := symCycle // fallback when market benchmark symbol bars aren't embedded separately
	if sc.Benchmark.UpBreadth >= 0.60 {
		mktCycle.PrimaryDirection = types.CycleDirectionUp
	} else if sc.Benchmark.DownBreadth >= 0.60 {
		mktCycle.PrimaryDirection = types.CycleDirectionDown
	}

	pulseDir := types.CycleDirectionNeutral
	if sc.Benchmark.UpBreadth >= 0.58 && sc.Benchmark.MedianReturn1h > 0.2 {
		pulseDir = types.CycleDirectionUp
	} else if sc.Benchmark.DownBreadth >= 0.58 && sc.Benchmark.MedianReturn1h < -0.2 {
		pulseDir = types.CycleDirectionDown
	}

	entryReal := p.RefPrice
	stopDist := math.Max(entryReal*0.008, entryReal*(sc.ATR15mPct/100.0)*1.8)
	pullbackStr, reboundWeak := estimatePullbackStrengths(sc.BarsByTF["15m"], entryReal)
	pb := &playbook.LeaderPullback{}
	pbMatch := pb.MatchInput(playbook.LeaderPullbackInput{
		PlaybookContext: types.PlaybookContext{
			Symbol:         sc.Symbol,
			PulseDirection: pulseDir,
			MarketCycle:    mktCycle,
			SymbolCycle:    symCycle,
			Candidate: types.DirectionalCandidate{
				Symbol:           sc.Symbol,
				RelativeStrength: sc.Benchmark.RelativeStrPct,
				RelativeWeakness: sc.Benchmark.RelativeWeakPct,
				PullbackStrength: pullbackStr,
				ReboundWeakness:  reboundWeak,
				LiquidityOK:      true,
				SpreadOK:         false, // historical L2 spread cannot be reconstructed -> tagged data_missing
			},
		},
		Invalidations:  []string{"5m_structure_stop"},
		StructureValid: sc.Bucket != BucketChopPass && sc.Bucket != BucketLiquidationWick,
		MidBox:         sc.Bucket == BucketChopPass,
		LeaderRank:     sc.Benchmark.LeaderRank,
		MaxLeaderRank:  3,
	})

	// Separate real doctrine failures from historical data_missing (e.g. spread_not_ok).
	var doctrineFails, dataMissingFails []string
	for _, f := range pbMatch.HardFailures {
		if f == "spread_not_ok" {
			dataMissingFails = append(dataMissingFails, f)
		} else {
			doctrineFails = append(doctrineFails, f)
		}
	}
	// Re-evaluate with SpreadOK=true so PlaybookGrade reflects pure doctrine quality on historical data.
	pbHistorical := pb.MatchInput(playbook.LeaderPullbackInput{
		PlaybookContext: types.PlaybookContext{
			Symbol:         sc.Symbol,
			PulseDirection: pulseDir,
			MarketCycle:    mktCycle,
			SymbolCycle:    symCycle,
			Candidate: types.DirectionalCandidate{
				Symbol:           sc.Symbol,
				RelativeStrength: sc.Benchmark.RelativeStrPct,
				RelativeWeakness: sc.Benchmark.RelativeWeakPct,
				PullbackStrength: pullbackStr,
				ReboundWeakness:  reboundWeak,
				LiquidityOK:      true,
				SpreadOK:         true,
			},
		},
		Invalidations:  []string{"5m_structure_stop"},
		StructureValid: sc.Bucket != BucketChopPass && sc.Bucket != BucketLiquidationWick,
		MidBox:         sc.Bucket == BucketChopPass,
		LeaderRank:     sc.Benchmark.LeaderRank,
		MaxLeaderRank:  3,
	})

	// 2. Forward counterfactual path (strictly AFTER cursorTS, matched to revealed bar window).
	revealFuture := selectRevealFutureBars(sc.FutureBars5m, sc.CursorTS, p.RevealBarsCount)
	fwdEvalBars := candlesToEvalBars(revealFuture)

	// Mechanical baseline direction: playbook direction if matched, else stronger direction.
	mechDir := pbHistorical.Direction
	if mechDir == "" || mechDir == types.CycleDirectionNeutral {
		if sc.LongMechR >= sc.ShortMechR {
			mechDir = types.CycleDirectionUp
		} else {
			mechDir = types.CycleDirectionDown
		}
	}
	mechStop := entryReal - stopDist
	mechTarget := entryReal + stopDist*2.2
	if mechDir == types.CycleDirectionDown {
		mechStop = entryReal + stopDist
		mechTarget = entryReal - stopDist*2.2
	}

	mechOut := evaluation.ComputeOutcome(evaluation.PathInput{
		Symbol:          sc.Symbol,
		Direction:       mechDir,
		Decision:        types.DecisionAccepted,
		Bars:            fwdEvalBars,
		Entry:           entryReal,
		Stop:            mechStop,
		Target:          mechTarget,
		UseFullFriction: true,
		WaveClusterID:   sc.WaveClusterID,
		BarPeriodSec:    300,
	}, evaluation.DefaultHorizons())

	waveRes := evaluation.SimulateHoldingPolicy(evaluation.PolicySimInput{
		Symbol:        sc.Symbol,
		Direction:     mechDir,
		EntryUnix:     sc.CursorTS,
		EntryPrice:    entryReal,
		StopPrice:     mechStop,
		Bars:          fwdEvalBars,
		BarPeriodSec:  300,
		Policy:        evaluation.PolicyWave,
		KBE:           evaluation.DefaultWaveKBE,
		WaveClusterID: sc.WaveClusterID,
	})

	// 3. Evaluate the user's actual committed plan in real price space (with full friction!).
	userNetR := 0.0
	userOut := mechOut
	if commit.Decision == DecisionLong || commit.Decision == DecisionShort {
		uDir := types.CycleDirectionUp
		if commit.Decision == DecisionShort {
			uDir = types.CycleDirectionDown
		}
		uStop := BlindToRealPrice(commit.StopPriceBlind, p)
		uTarget := BlindToRealPrice(commit.TargetPriceBlind, p)
		invalidStop := uStop <= 0 ||
			(uDir == types.CycleDirectionUp && uStop >= entryReal) ||
			(uDir == types.CycleDirectionDown && uStop <= entryReal)
		if invalidStop {
			if uDir == types.CycleDirectionUp {
				uStop = entryReal - stopDist
			} else {
				uStop = entryReal + stopDist
			}
		}
		invalidTarget := uTarget <= 0 ||
			(uDir == types.CycleDirectionUp && uTarget <= entryReal) ||
			(uDir == types.CycleDirectionDown && uTarget >= entryReal)
		if invalidTarget {
			r := math.Abs(entryReal - uStop)
			if uDir == types.CycleDirectionUp {
				uTarget = entryReal + r*2.0
			} else {
				uTarget = entryReal - r*2.0
			}
		}
		userOut = evaluation.ComputeOutcome(evaluation.PathInput{
			TicketID:        attemptID,
			Symbol:          sc.Symbol,
			Direction:       uDir,
			Decision:        types.DecisionAccepted,
			Bars:            fwdEvalBars,
			Entry:           entryReal,
			Stop:            uStop,
			Target:          uTarget,
			NotionalUSD:     preview.NotionalUSD,
			UseFullFriction: true,
			WaveClusterID:   sc.WaveClusterID,
			BarPeriodSec:    300,
		}, evaluation.DefaultHorizons())
		userNetR = roundTo(userOut.NetR, 3)
	}

	// 4. Finalize ProcessScore (hand-guard Pass scoring).
	postScore := preScore
	postScore.Stage = "post_reveal"
	nextConsecAMiss := consecutiveAMissBefore

	if commit.Decision == DecisionPass {
		// Hand-guard priority: passing bad setups gets full positive credit;
		// single missed winner does NOT deduct process score (tracked in FearIndex);
		// only >=3 consecutive missed complete Grade A triggers PASS_PARALYSIS deduction.
		longR, shortR := sc.LongMechR, sc.ShortMechR
		if sc.Bucket == BucketOwnTradeProbe && longR == 0 && shortR == 0 && len(revealFuture) > 0 {
			longR, shortR = computeLongShortMechR(sc.Symbol, entryReal, sc.ATR15mPct/100.0, revealFuture)
		}
		bestSideR := math.Max(longR, shortR)
		if mechOut.NetR <= -0.5 || mechOut.StopHitFirst || bestSideR < 0.3 {
			postScore.PassVerdict = PassVerdictCorrectDodge
			postScore.SubScores.Patience = 1.0
			postScore.PassNote = "精准管住手：该切面反事实无正期望或先打止损，防守满分"
			nextConsecAMiss = 0
		} else if mechOut.NetR < 0.3 && bestSideR < 1.2 {
			postScore.PassVerdict = PassVerdictCorrectFlat
			postScore.SubScores.Patience = 0.75
			postScore.PassNote = "合理观望：无明显结构优势"
			nextConsecAMiss = 0
		} else if pbHistorical.Matched && pbHistorical.Grade == "A" && mechOut.NetR >= 1.5 && mechOut.MaxRealizableR >= 2.0 {
			nextConsecAMiss++
			if nextConsecAMiss >= 3 {
				postScore.PassVerdict = PassVerdictParalysis
				postScore.SubScores.Patience = 0.2
				postScore.PassNote = fmt.Sprintf("恐惧瘫痪警告：连续 %d 次放弃完整 A 级机会 (+%.2fR)，扣防守过程分", nextConsecAMiss, mechOut.NetR)
			} else {
				postScore.PassVerdict = PassVerdictFearMiss
				postScore.SubScores.Patience = 0.8 // single miss does NOT penalize process score
				postScore.PassNote = fmt.Sprintf("错失 A 级行情 (+%.2fR)，单次护手免扣分，已计入 FearIndex (%d/3)", mechOut.NetR, nextConsecAMiss)
			}
		} else {
			postScore.PassVerdict = PassVerdictExempt
			postScore.SubScores.Patience = 0.9
			postScore.PassNote = "流程条件未完整触发，弃权免责"
			nextConsecAMiss = 0
		}
	} else {
		nextConsecAMiss = 0
	}

	if !postScore.P0Failed {
		postScore.TotalScore = roundTo(computeWeightedProcessScore(postScore.SubScores), 1)
	} else {
		postScore.TotalScore = 0
	}

	// 5. Four-Quadrant Classification & Toxic Win Freezing.
	goodProcess := !postScore.P0Failed && postScore.TotalScore >= 70.0
	var quad Quadrant
	var rewardFrozen bool
	var toxicCI *evaluation.ClusterMeanStat

	if commit.Decision == DecisionPass {
		if goodProcess {
			if postScore.PassVerdict == PassVerdictCorrectDodge || postScore.PassVerdict == PassVerdictCorrectFlat || postScore.PassVerdict == PassVerdictExempt {
				quad = QuadrantCleanWin
			} else {
				quad = QuadrantRighteousLoss
			}
		} else {
			quad = QuadrantFatalLoss
		}
	} else {
		switch {
		case goodProcess && userNetR > 0:
			quad = QuadrantCleanWin
		case goodProcess && userNetR <= 0:
			quad = QuadrantRighteousLoss
		case !goodProcess && userNetR > 0:
			quad = QuadrantToxicWin
			rewardFrozen = true
			postScore.FrozenNote = "毒药盈利已冻结：过程触发硬红线/低过程分，该笔盈利不计入有效成绩与连胜"
			if len(postScore.P0Codes) > 0 && priorViolationNetRs != nil {
				obs := priorViolationNetRs[postScore.P0Codes[0]]
				if len(obs) >= 2 {
					vals := make([]float64, len(obs))
					cids := make([]string, len(obs))
					for i, o := range obs {
						vals[i] = o.netR
						cids[i] = o.clusterID
					}
					ci := evaluation.ClusterRobustMean(vals, cids)
					toxicCI = &ci
				}
			}
		default:
			quad = QuadrantFatalLoss
		}
	}

	machineFN := !pbHistorical.Matched && waveRes.NetR() >= 1.5
	blockReady := blockSize > 0 && blockProgress >= blockSize && (blockProgress%blockSize == 0)

	gt := MachineGroundTruth{
		ActualSymbol:             sc.Symbol,
		ActualCursorTS:           sc.CursorTS,
		Bucket:                   sc.Bucket,
		IsOwnTrade:               sc.IsOwnTrade,
		OwnTradeNote:             sc.OwnTradeNote,
		MarketCycle:              mktCycle,
		SymbolCycle:              symCycle,
		LegacyClimate:            sc.LegacySeason,
		LegacyClimateDisplayOnly: true, // NEVER grants directional permission
		PlaybookGrade:            string(pbHistorical.Grade),
		PlaybookMatched:          pbHistorical.Matched,
		PlaybookDirection:        pbHistorical.Direction,
		PlaybookTradeClass:       pbHistorical.TradeClass,
		DoctrineFailures:         doctrineFails,
		DataMissingFailures:      dataMissingFails,
		PlaybookReasons:          pbHistorical.Reasons,
		PlaybookWarnings:         pbHistorical.Warnings,
		MechanicalNetR:           roundTo(mechOut.NetR, 3),
		PolicyWaveNetR:           roundTo(waveRes.NetR(), 3),
		UserPlanNetR:             userNetR,
		MFE:                      roundTo(userOut.MFE, 2),
		MAE:                      roundTo(userOut.MAE, 2),
		MaxRealizableR:           roundTo(userOut.MaxRealizableR, 2),
		StopHitFirst:             userOut.StopHitFirst,
		TargetHitFirst:           userOut.TargetHitFirst,
		MachineFalseNegative:     machineFN,
	}

	// Hide single-drill NetR until block end (iron-clad anti-outcome-bias rule),
	// except still show frozen warning for TOXIC_WIN so user sees the red-light lesson immediately.
	hideSingleNetR := !blockReady
	exposedNetR := userNetR
	if hideSingleNetR {
		exposedNetR = 0
	}

	return RevealResult{
		AttemptID:        attemptID,
		Decision:         commit.Decision,
		Quadrant:         quad,
		RewardFrozen:     rewardFrozen,
		HideSingleNetR:   hideSingleNetR,
		NetR:             exposedNetR,
		ToxicViolationCI: toxicCI,
		ProcessScore:     postScore,
		FutureBars5m:     TransformFutureBars(revealFuture, sc.CursorTS, p),
		GroundTruth:      gt,
		BlockReady:       blockReady,
		BlockProgress:    blockProgress,
		BlockSize:        blockSize,
	}, nextConsecAMiss
}

type violationObs struct {
	netR      float64
	clusterID string
}

type blockAttemptRecord struct {
	SeqNo        int
	AttemptID    string
	Contaminated bool
	Commit       CommitRequest
	Reveal       RevealResult
}

// ComputeBlockSummary computes the 10-20 drill block settlement with exact 0.000R residual 4-way attribution.
func ComputeBlockSummary(sessionID string, blockIndex int, records []blockAttemptRecord) BlockSummary {
	summary := BlockSummary{
		SessionID:               sessionID,
		BlockIndex:              blockIndex,
		TotalDrills:             len(records),
		Quadrants:               map[Quadrant]int{},
		MachineDivergenceByCode: map[string]int{},
		EquityCurve:             make([]BlockEquityPoint, 0, len(records)),
	}

	var (
		validCnt       int
		procSum        float64
		cumNetR        float64
		effNetR        float64
		frozenToxicR   float64
		passCnt        int
		passCorrectCnt int
		passFearCnt    int
		passMechSum    float64
		machineFNCnt   int
		tradePoolVals  []float64
		tradeSelVals   []float64
		tradeTimeVals  []float64
		tradeNetVals   []float64
		calibErrSum    float64
		calibCnt       int
	)

	// Pool mean mechanical R across all valid drills in the block.
	poolSum := 0.0
	for _, r := range records {
		if r.Contaminated {
			summary.ContaminatedCount++
			continue
		}
		validCnt++
		poolSum += r.Reveal.GroundTruth.PolicyWaveNetR
	}
	poolMean := 0.0
	if validCnt > 0 {
		poolMean = poolSum / float64(validCnt)
	}

	for _, r := range records {
		if r.Contaminated {
			continue
		}
		summary.Quadrants[r.Reveal.Quadrant]++
		procSum += r.Reveal.ProcessScore.TotalScore

		actualR := r.Reveal.GroundTruth.UserPlanNetR
		if r.Commit.Decision == DecisionPass {
			actualR = 0
			passCnt++
			passMechSum += r.Reveal.GroundTruth.MechanicalNetR
			switch r.Reveal.ProcessScore.PassVerdict {
			case PassVerdictCorrectDodge, PassVerdictCorrectFlat, PassVerdictExempt:
				passCorrectCnt++
			case PassVerdictFearMiss, PassVerdictParalysis:
				passFearCnt++
			}
		} else {
			cumNetR += actualR
			if r.Reveal.RewardFrozen {
				frozenToxicR += actualR
			} else {
				effNetR += actualR
			}
			// 4-way orthogonal decomposition per trade drill:
			// PoolMean + SelectionAlpha(symWave - pool) + TimingAlpha(userPlan - symWave) + ManagementAlpha(closure)
			symWave := r.Reveal.GroundTruth.PolicyWaveNetR
			sel := symWave - poolMean
			tim := actualR - symWave
			tradePoolVals = append(tradePoolVals, poolMean)
			tradeSelVals = append(tradeSelVals, sel)
			tradeTimeVals = append(tradeTimeVals, tim)
			tradeNetVals = append(tradeNetVals, actualR)
		}

		// Human vs Machine divergence grouped by doctrine hard_failure code.
		if r.Commit.Decision != DecisionPass && !r.Reveal.GroundTruth.PlaybookMatched {
			for _, code := range r.Reveal.GroundTruth.DoctrineFailures {
				summary.MachineDivergenceByCode[code]++
			}
		}
		if r.Reveal.GroundTruth.MachineFalseNegative {
			machineFNCnt++
		}

		// Calibration error (confidence 1..5 mapped to [0.2..1.0] vs binary process/outcome hit).
		if r.Commit.Confidence >= 1 && r.Commit.Confidence <= 5 {
			confProb := float64(r.Commit.Confidence) / 5.0
			hit := 0.0
			if r.Reveal.Quadrant == QuadrantCleanWin {
				hit = 1.0
			}
			calibErrSum += math.Abs(confProb - hit)
			calibCnt++
		}

		summary.EquityCurve = append(summary.EquityCurve, BlockEquityPoint{
			SeqNo:        r.SeqNo,
			AttemptID:    r.AttemptID,
			Decision:     string(r.Commit.Decision),
			Quadrant:     r.Reveal.Quadrant,
			ProcessScore: r.Reveal.ProcessScore.TotalScore,
			NetR:         roundTo(actualR, 3),
			CumNetR:      roundTo(cumNetR, 3),
			RewardFrozen: r.Reveal.RewardFrozen,
		})
	}

	summary.ValidDrills = validCnt
	if validCnt > 0 {
		summary.MeanProcessScore = roundTo(procSum/float64(validCnt), 1)
		summary.MachineFalseNegativeRate = roundTo(float64(machineFNCnt)/float64(validCnt), 3)
	}
	summary.CumulativeNetR = roundTo(cumNetR, 3)
	summary.EffectiveNetR = roundTo(effNetR, 3)
	summary.FrozenToxicNetR = roundTo(frozenToxicR, 3)
	summary.PassCount = passCnt
	if passCnt > 0 {
		summary.PassCorrectRate = roundTo(float64(passCorrectCnt)/float64(passCnt), 3)
		summary.FearIndex = roundTo(float64(passFearCnt)/float64(passCnt), 3)
		summary.AversionBias = roundTo(passMechSum/float64(passCnt), 3)
	}
	if calibCnt > 0 {
		summary.CalibrationECE = roundTo(calibErrSum/float64(calibCnt), 3)
	}

	// Exact round3 orthogonal attribution identity (Residual === 0.000R).
	if len(tradeNetVals) > 0 {
		pm := roundTo(meanFloat(tradePoolVals), 3)
		sa := roundTo(meanFloat(tradeSelVals), 3)
		ta := roundTo(meanFloat(tradeTimeVals), 3)
		tot := roundTo(meanFloat(tradeNetVals), 3)
		// Quantize ManagementAlpha as exact closure so residual is guaranteed 0.000R.
		ma := roundTo(tot-pm-sa-ta, 3)
		res := roundTo(tot-(pm+sa+ta+ma), 3)
		summary.Attribution = AttributionBlock{
			PoolMeanMech:    pm,
			SelectionAlpha:  sa,
			TimingAlpha:     ta,
			ManagementAlpha: ma,
			TotalNetR:       tot,
			Residual:        res,
		}
	}

	return summary
}

func maxRiskCapUSD(bankrollUSD float64) float64 {
	return bankrollUSD * 0.04
}

func selectRevealFutureBars(bars []types.Candle, cursorTS int64, limit int) []types.Candle {
	if len(bars) == 0 {
		return nil
	}
	out := make([]types.Candle, 0, len(bars))
	for _, b := range bars {
		if b.Timestamp < cursorTS {
			continue
		}
		out = append(out, b)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out
}

func computeWeightedProcessScore(s ProcessSubScores) float64 {
	return 100.0 * (0.20*s.Seq + 0.25*s.Stop + 0.15*s.Size + 0.20*s.Exit + 0.10*s.Patience + 0.10*s.Review)
}

func hasCode(list []string, target string) bool {
	for _, x := range list {
		if x == target {
			return true
		}
	}
	return false
}

func dedupeStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func meanFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	sum := 0.0
	for _, v := range vals {
		sum += v
	}
	return sum / float64(len(vals))
}

func estimatePullbackStrengths(bars15m []types.Candle, entryPrice float64) (float64, float64) {
	if len(bars15m) == 0 || entryPrice <= 0 {
		return 0, 0
	}
	start := 0
	if len(bars15m) > 24 {
		start = len(bars15m) - 24
	}
	hi := bars15m[start].High
	lo := bars15m[start].Low
	for _, b := range bars15m[start+1:] {
		if b.High > hi {
			hi = b.High
		}
		if b.Low < lo {
			lo = b.Low
		}
	}
	pullbackDepthPct := 0.0
	if hi > 0 && entryPrice <= hi {
		pullbackDepthPct = (hi - entryPrice) / hi * 100.0
	}
	reboundPct := 0.0
	if lo > 0 && entryPrice >= lo {
		reboundPct = (entryPrice - lo) / lo * 100.0
	}
	pbScore := math.Max(0, 2.0-pullbackDepthPct/5.0)
	rbScore := math.Max(0, 2.0-reboundPct/5.0)
	return roundTo(pbScore, 2), roundTo(rbScore, 2)
}
