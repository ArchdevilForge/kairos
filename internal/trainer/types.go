// Package trainer implements Kairos's double-blind K-line training engine,
// offline Binance Vision scenario miner, iron-clad dual-ledger scorer, and
// attribution diagnostics.
package trainer

import (
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/types"
)

// DrillMode controls whether Kairos doctrine rules (Context->Setup->Trigger +
// benchmark RS + LeaderPullback) or pure naked price-action discipline are enforced.
type DrillMode string

const (
	DrillModeKairos DrillMode = "kairos"
	DrillModeNaked  DrillMode = "naked"
)

// DrillStage tracks strict physical stage progression (never skips Context -> Setup -> Trigger).
type DrillStage string

const (
	StageContext   DrillStage = "context"
	StageSetup     DrillStage = "setup"
	StageTrigger   DrillStage = "trigger"
	StageCommitted DrillStage = "committed"
	StageRevealed  DrillStage = "revealed"
)

// ScenarioBucket classifies historical slices by objective market/outcome structure.
type ScenarioBucket string

const (
	BucketChopPass          ScenarioBucket = "chop_pass"          // 35% WINTER / dead chop Pass traps
	BucketTrendContinuation ScenarioBucket = "trend_continuation" // 20% SUMMER directional runs
	BucketLeaderPullback    ScenarioBucket = "leader_pullback"    // 15% Leader pullback / breakout setups
	BucketFakeoutTrap       ScenarioBucket = "fakeout_trap"       // 15% False breakout / stop-hunt sweeps
	BucketLiquidationWick   ScenarioBucket = "liquidation_wick"   // 10% Extreme wick / cascade spikes
	BucketOwnTradeProbe     ScenarioBucket = "own_trade_probe"    //  5% Anonymized own historical trade probes
)

// DefaultBucketWeights matches the frozen specification sample distribution.
var DefaultBucketWeights = map[ScenarioBucket]float64{
	BucketChopPass:          0.35,
	BucketTrendContinuation: 0.20,
	BucketLeaderPullback:    0.15,
	BucketFakeoutTrap:       0.15,
	BucketLiquidationWick:   0.10,
	BucketOwnTradeProbe:     0.05,
}

// DrillDecision is the user's committed action for a drill.
type DrillDecision string

const (
	DecisionPass  DrillDecision = "pass"
	DecisionLong  DrillDecision = "long"
	DecisionShort DrillDecision = "short"
)

// Quadrant classifies process quality vs outcome NetR (orthogonal axes).
type Quadrant string

const (
	QuadrantCleanWin      Quadrant = "CLEAN_WIN"
	QuadrantRighteousLoss Quadrant = "RIGHTEOUS_LOSS"
	QuadrantToxicWin      Quadrant = "TOXIC_WIN"
	QuadrantFatalLoss     Quadrant = "FATAL_LOSS"
)

// PassVerdict classifies Pass decisions via counterfactual outcome.
type PassVerdict string

const (
	PassVerdictCorrectDodge PassVerdict = "PASS_CORRECT_DODGE"
	PassVerdictCorrectFlat  PassVerdict = "PASS_CORRECT_FLAT"
	PassVerdictFearMiss     PassVerdict = "PASS_FEAR_MISS"
	PassVerdictParalysis    PassVerdict = "PASS_PARALYSIS"
	PassVerdictExempt       PassVerdict = "PASS_EXEMPT"
)

// GateStopWidened is the new P0 code for widening stop loss while in a position.
//
//nolint:gosec // G101: gate reason code constant, not a credential
const GateStopWidened = "GATE_STOP_WIDENED"

// GateLiqTooClose is the pre-trade invariant failure when liquidation distance <= 2 * stop distance.
const GateLiqTooClose = "GATE_LIQ_TOO_CLOSE"

// PackManifest describes a versioned offline training pack stored on disk.
type PackManifest struct {
	PackID        string                 `json:"pack_id"`
	Version       string                 `json:"version"`
	CreatedAt     int64                  `json:"created_at"`
	Source        string                 `json:"source"` // binance_vision | local_cache | mixed
	Symbols       []string               `json:"symbols"`
	Months        []string               `json:"months,omitempty"`
	ScenarioCount int                    `json:"scenario_count"`
	BucketCounts  map[ScenarioBucket]int `json:"bucket_counts"`
	SHA256        string                 `json:"sha256"`
}

// PeerSnapshot holds a normalized peer coin return curve up to cursor_ts (strictly closed bars).
type PeerSnapshot struct {
	Alias        string    `json:"alias"` // P1 / P2 / P3
	Change15mPct float64   `json:"change_15m_pct"`
	Change1hPct  float64   `json:"change_1h_pct"`
	Change4hPct  float64   `json:"change_4h_pct"`
	Series       []float64 `json:"series"` // normalized to 100 at window start (last 24 x 5m bars)
}

// BenchmarkSnapshot holds strictly closed cross-sectional market context up to cursor_ts.
type BenchmarkSnapshot struct {
	UpBreadth       float64        `json:"up_breadth"`        // [0, 1] fraction of universe rising over 1h
	DownBreadth     float64        `json:"down_breadth"`      // [0, 1] fraction of universe falling over 1h
	MedianReturn1h  float64        `json:"median_return_1h"`  // cross-sectional median % return
	BenchmarkSeries []float64      `json:"benchmark_series"`  // normalized to 100 (last 48 x 5m bars)
	RSSeries        []float64      `json:"rs_series"`         // target normalized - benchmark normalized
	RelativeStrPct  float64        `json:"relative_str_pct"`  // target 1h % - median 1h %
	RelativeWeakPct float64        `json:"relative_weak_pct"` // median 1h % - target 1h %
	LeaderRank      int            `json:"leader_rank"`
	LaggardRank     int            `json:"laggard_rank"`
	Peers           []PeerSnapshot `json:"peers"`
}

// Scenario is one self-contained historical training slice stored in an offline pack.
// Raw fields (Symbol, CursorTS, FutureBars5m) MUST NEVER be serialized into blind payloads.
type Scenario struct {
	ID            string                    `json:"id"`
	Symbol        string                    `json:"symbol"`
	Source        string                    `json:"source"`
	CursorTS      int64                     `json:"cursor_ts"` // strict close timestamp: all history has open + period <= CursorTS
	Bucket        ScenarioBucket            `json:"bucket"`
	WaveClusterID string                    `json:"wave_cluster_id"`
	IsOwnTrade    bool                      `json:"is_own_trade,omitempty"`
	OwnTradeNote  string                    `json:"own_trade_note,omitempty"`
	FundingRate   float64                   `json:"funding_rate"`
	ATR15mPct     float64                   `json:"atr_15m_pct"`
	BarsByTF      map[string][]types.Candle `json:"bars_by_tf"`     // strictly closed bars <= CursorTS: 1d,4h,1h,15m,5m
	FutureBars5m  []types.Candle            `json:"future_bars_5m"` // strictly > CursorTS (for reveal & outcome)
	FutureBars1m  []types.Candle            `json:"future_bars_1m,omitempty"`
	Benchmark     BenchmarkSnapshot         `json:"benchmark"`
	LongMechR     float64                   `json:"long_mech_r"`
	ShortMechR    float64                   `json:"short_mech_r"`
	LegacySeason  string                    `json:"legacy_season"`
}

// BlindProfile defines per-attempt server-side anonymization parameters.
// Mirror MUST always be false for crypto perpetual futures.
type BlindProfile struct {
	AssetAlias         string  `json:"asset_alias"`          // e.g. ASSET-07
	Anchor             float64 `json:"anchor"`               // log-uniform in [10, 1000]
	RefPrice           float64 `json:"ref_price"`            // real close at cursor_ts
	Scale              float64 `json:"scale"`                // Anchor / RefPrice
	Decimals           int     `json:"decimals"`             // dynamic [2, 8]
	VirtualEpochOffset int64   `json:"virtual_epoch_offset"` // shift mapping cursor day to virtual Monday while preserving UTC clock
	VolumeScale        float64 `json:"volume_scale"`
	Mirror             bool    `json:"mirror"` // invariant: always false
	RevealBarsCount    int     `json:"reveal_bars_count"`
}

// BlindBar is an anonymized OHLCV bar safe to transmit to the desktop client.
type BlindBar struct {
	Time   int64   `json:"time"` // virtual timestamp preserving UTC intraday phase
	Open   float64 `json:"open"`
	High   float64 `json:"high"`
	Low    float64 `json:"low"`
	Close  float64 `json:"close"`
	Volume float64 `json:"volume"`
}

// AnonymousBenchmarkStrip is the blind top ribbon rendered in Kairos doctrine mode.
type AnonymousBenchmarkStrip struct {
	UpBreadth       float64        `json:"up_breadth"`
	DownBreadth     float64        `json:"down_breadth"`
	MedianReturn1h  float64        `json:"median_return_1h"`
	BenchmarkSeries []float64      `json:"benchmark_series"`
	RSSeries        []float64      `json:"rs_series"`
	RelativeStrPct  float64        `json:"relative_str_pct"`
	IntradayClock   string         `json:"intraday_clock"` // e.g. "UTC 14:25" (zero date/year)
	FundingHint     string         `json:"funding_hint"`   // "positive" | "negative" | "neutral"
	Peers           []PeerSnapshot `json:"peers,omitempty"`
}

// Stage1Submission locks the trader's Context (1d+4h) reading before Setup/Trigger unlock.
type Stage1Submission struct {
	Direction   types.CycleDirection `json:"direction"` // up | down | neutral
	Phase       types.WavePhase      `json:"phase"`     // spring | summer | autumn | winter
	Tradeable   bool                 `json:"tradeable"`
	ElapsedMs   int64                `json:"elapsed_ms"`
	SubmittedAt int64                `json:"submitted_at"`
}

// Stage2Submission locks the trader's Setup (1h+15m + Peers) reading before 5m Trigger unlock.
type Stage2Submission struct {
	RelativeRole string `json:"relative_role"` // leader | neutral | laggard
	HoldQuality  string `json:"hold_quality"`  // strong_hold | average | weak_fade
	ElapsedMs    int64  `json:"elapsed_ms"`
	SubmittedAt  int64  `json:"submitted_at"`
}

// CommitRequest locks the trader's final decision before future K-lines are revealed.
type CommitRequest struct {
	AttemptID        string        `json:"attempt_id"`
	Decision         DrillDecision `json:"decision"`
	StopPriceBlind   float64       `json:"stop_price_blind"`
	TargetPriceBlind float64       `json:"target_price_blind"`
	RiskUSD          float64       `json:"risk_usd"`
	ReasonCodes      []string      `json:"reason_codes"`
	StopBasis        string        `json:"stop_basis"`
	Confidence       int           `json:"confidence"` // 1..5
	ElapsedMs        int64         `json:"elapsed_ms"`
	StopWidened      bool          `json:"stop_widened,omitempty"`
}

// RiskPreview is computed deterministically from Invalidation -> $R -> read-only Leverage.
type RiskPreview struct {
	EntryPriceBlind  float64  `json:"entry_price_blind"`
	StopPriceBlind   float64  `json:"stop_price_blind"`
	TargetPriceBlind float64  `json:"target_price_blind,omitempty"`
	StopPct          float64  `json:"stop_pct"`
	TargetR          float64  `json:"target_r,omitempty"`
	RiskUSD          float64  `json:"risk_usd"`
	NotionalUSD      float64  `json:"notional_usd"`
	ImpliedLeverage  float64  `json:"implied_leverage"`
	MaxLeverage      float64  `json:"max_leverage"`
	FeeR             float64  `json:"fee_r"`
	FundingR         float64  `json:"funding_r"`
	LiqDistancePct   float64  `json:"liq_distance_pct"`
	HardViolations   []string `json:"hard_violations"`
	Warnings         []string `json:"warnings"`
}

// ProcessSubScores holds the 6 weighted process dimensions in [0, 1].
type ProcessSubScores struct {
	Seq      float64 `json:"seq"`      // 0.20
	Stop     float64 `json:"stop"`     // 0.25
	Size     float64 `json:"size"`     // 0.15
	Exit     float64 `json:"exit"`     // 0.20
	Patience float64 `json:"patience"` // 0.10
	Review   float64 `json:"review"`   // 0.10
}

// ProcessScoreBreakdown is the non-compensable dual-ledger process verdict.
type ProcessScoreBreakdown struct {
	Stage       string           `json:"stage"` // pre_reveal | post_reveal
	P0Failed    bool             `json:"p0_failed"`
	P0Codes     []string         `json:"p0_codes"`
	TotalScore  float64          `json:"total_score"` // 0 if P0Failed, else 0..100
	SubScores   ProcessSubScores `json:"sub_scores"`
	Warnings    []string         `json:"warnings"`
	PassVerdict PassVerdict      `json:"pass_verdict,omitempty"`
	PassNote    string           `json:"pass_note,omitempty"`
	FrozenNote  string           `json:"frozen_note,omitempty"`
}

// MachineGroundTruth is revealed only AFTER commit to enable Human vs Machine comparison.
type MachineGroundTruth struct {
	ActualSymbol             string               `json:"actual_symbol"`
	ActualCursorTS           int64                `json:"actual_cursor_ts"`
	Bucket                   ScenarioBucket       `json:"bucket"`
	IsOwnTrade               bool                 `json:"is_own_trade,omitempty"`
	OwnTradeNote             string               `json:"own_trade_note,omitempty"`
	MarketCycle              types.CycleMap       `json:"market_cycle"`
	SymbolCycle              types.CycleMap       `json:"symbol_cycle"`
	LegacyClimate            string               `json:"legacy_climate"`
	LegacyClimateDisplayOnly bool                 `json:"legacy_climate_display_only"`
	PlaybookGrade            string               `json:"playbook_grade"`
	PlaybookMatched          bool                 `json:"playbook_matched"`
	PlaybookDirection        types.CycleDirection `json:"playbook_direction"`
	PlaybookTradeClass       types.TradeClass     `json:"playbook_trade_class"`
	DoctrineFailures         []string             `json:"doctrine_failures"`
	DataMissingFailures      []string             `json:"data_missing_failures"`
	PlaybookReasons          []string             `json:"playbook_reasons"`
	PlaybookWarnings         []string             `json:"playbook_warnings"`
	MechanicalNetR           float64              `json:"mechanical_net_r"`
	PolicyWaveNetR           float64              `json:"policy_wave_net_r"`
	UserPlanNetR             float64              `json:"user_plan_net_r"`
	MFE                      float64              `json:"mfe_pct"`
	MAE                      float64              `json:"mae_pct"`
	MaxRealizableR           float64              `json:"max_realizable_r"`
	StopHitFirst             bool                 `json:"stop_hit_first"`
	TargetHitFirst           bool                 `json:"target_hit_first"`
	MachineFalseNegative     bool                 `json:"machine_false_negative"`
}

// RevealResult is returned by POST /api/v1/train/reveal after Pre-reveal score lock.
type RevealResult struct {
	AttemptID        string                      `json:"attempt_id"`
	Decision         DrillDecision               `json:"decision"`
	Quadrant         Quadrant                    `json:"quadrant"`
	RewardFrozen     bool                        `json:"reward_frozen"`
	HideSingleNetR   bool                        `json:"hide_single_net_r"` // true during block until block end
	NetR             float64                     `json:"net_r"`             // 0 when HideSingleNetR unless block ended
	ToxicViolationCI *evaluation.ClusterMeanStat `json:"toxic_violation_ci,omitempty"`
	ProcessScore     ProcessScoreBreakdown       `json:"process_score"`
	FutureBars5m     []BlindBar                  `json:"future_bars_5m"`
	GroundTruth      MachineGroundTruth          `json:"ground_truth"`
	BlockReady       bool                        `json:"block_ready"`
	BlockProgress    int                         `json:"block_progress"`
	BlockSize        int                         `json:"block_size"`
}

// DrillPayload is the sanitized view of an attempt sent to the frontend.
// Only unlocked timeframes are populated in BarsByTF.
type DrillPayload struct {
	AttemptID        string                   `json:"attempt_id"`
	SessionID        string                   `json:"session_id"`
	SeqNo            int                      `json:"seq_no"`
	Mode             DrillMode                `json:"mode"`
	Stage            DrillStage               `json:"stage"`
	AssetAlias       string                   `json:"asset_alias"`
	PriceDecimals    int                      `json:"price_decimals"`
	CurrentPrice     float64                  `json:"current_price"`
	UnlockedTFs      []string                 `json:"unlocked_tfs"`
	BarsByTF         map[string][]BlindBar    `json:"bars_by_tf"`
	Benchmark        *AnonymousBenchmarkStrip `json:"benchmark,omitempty"`
	Stage1           *Stage1Submission        `json:"stage1,omitempty"`
	Stage2           *Stage2Submission        `json:"stage2,omitempty"`
	ProcessPreReveal *ProcessScoreBreakdown   `json:"process_pre_reveal,omitempty"`
	RiskPreview      *RiskPreview             `json:"risk_preview,omitempty"`
	Contaminated     bool                     `json:"contaminated"`
	BlockProgress    int                      `json:"block_progress"`
	BlockSize        int                      `json:"block_size"`
}

// SessionConfig creates a training session.
type SessionConfig struct {
	PackID         string         `json:"pack_id"`
	Mode           DrillMode      `json:"mode"`
	FocusBucket    ScenarioBucket `json:"focus_bucket,omitempty"` // empty = balanced distribution
	BatchSize      int            `json:"batch_size"`             // 10 or 20 (default 10)
	BankrollUSD    float64        `json:"bankroll_usd"`           // default 100
	DefaultRiskUSD float64        `json:"default_risk_usd"`       // default 3
}

// SessionSummary describes an active or past training session.
type SessionSummary struct {
	ID               string         `json:"id"`
	PackID           string         `json:"pack_id"`
	Mode             DrillMode      `json:"mode"`
	FocusBucket      ScenarioBucket `json:"focus_bucket,omitempty"`
	BatchSize        int            `json:"batch_size"`
	BankrollUSD      float64        `json:"bankroll_usd"`
	DefaultRiskUSD   float64        `json:"default_risk_usd"`
	CompletedDrills  int            `json:"completed_drills"`
	ConsecutiveAMiss int            `json:"consecutive_a_miss"`
	CreatedAt        int64          `json:"created_at"`
	UpdatedAt        int64          `json:"updated_at"`
}

// AttributionBlock holds the zero-residual 4-way orthogonal R decomposition for a drill block.
type AttributionBlock struct {
	PoolMeanMech    float64 `json:"pool_mean_mech"`
	SelectionAlpha  float64 `json:"selection_alpha"`
	TimingAlpha     float64 `json:"timing_alpha"`
	ManagementAlpha float64 `json:"management_alpha"`
	TotalNetR       float64 `json:"total_net_r"`
	Residual        float64 `json:"residual"`
}

// BlockEquityPoint is one drill step on the block NetR curve.
type BlockEquityPoint struct {
	SeqNo        int      `json:"seq_no"`
	AttemptID    string   `json:"attempt_id"`
	Decision     string   `json:"decision"`
	Quadrant     Quadrant `json:"quadrant"`
	ProcessScore float64  `json:"process_score"`
	NetR         float64  `json:"net_r"`
	CumNetR      float64  `json:"cum_net_r"`
	RewardFrozen bool     `json:"reward_frozen"`
}

// BlockSummary is revealed at the end of every 10-20 drill block.
type BlockSummary struct {
	SessionID                string             `json:"session_id"`
	BlockIndex               int                `json:"block_index"`
	TotalDrills              int                `json:"total_drills"`
	ValidDrills              int                `json:"valid_drills"`
	ContaminatedCount        int                `json:"contaminated_count"`
	Quadrants                map[Quadrant]int   `json:"quadrants"`
	MeanProcessScore         float64            `json:"mean_process_score"`
	CumulativeNetR           float64            `json:"cumulative_net_r"`
	EffectiveNetR            float64            `json:"effective_net_r"` // excludes frozen toxic wins
	FrozenToxicNetR          float64            `json:"frozen_toxic_net_r"`
	PassCount                int                `json:"pass_count"`
	PassCorrectRate          float64            `json:"pass_correct_rate"`
	FearIndex                float64            `json:"fear_index"`
	AversionBias             float64            `json:"aversion_bias"`
	Attribution              AttributionBlock   `json:"attribution"`
	MachineDivergenceByCode  map[string]int     `json:"machine_divergence_by_code"`
	MachineFalseNegativeRate float64            `json:"machine_false_negative_rate"`
	EquityCurve              []BlockEquityPoint `json:"equity_curve"`
	CalibrationECE           float64            `json:"calibration_ece"`
}
