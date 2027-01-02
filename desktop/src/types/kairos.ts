import type { DeskClient } from '../services/deskClient';

export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export type CycleDirection = 'up' | 'down' | 'neutral';
export type WavePhase = 'spring' | 'summer' | 'autumn' | 'winter';
export type SeasonRegime = 'SPRING' | 'SUMMER' | 'AUTUMN' | 'WINTER' | '';
export type TimeframeRole = 'context' | 'setup' | 'trigger';
export type CycleAlignment = 'full_alignment' | 'counter_trend' | 'mixed' | 'no_trade';
export type TradeClass =
  | 'aligned_long'
  | 'aligned_short'
  | 'counter_trend_long'
  | 'counter_trend_short'
  | 'no_trade';

export type MarketState =
  | 'QUIET'
  | 'IMPULSE_UP'
  | 'IMPULSE_DOWN'
  | 'TRENDING_UP'
  | 'TRENDING_DOWN'
  | 'STRESS_UP'
  | 'STRESS_DOWN'
  | 'DECAY';

export type TicketGrade = 'A' | 'B' | 'C' | 'D';
export type TicketStatus =
  | 'open'
  | 'accepted'
  | 'waiting'
  | 'rejected'
  | 'missed'
  | 'closed'
  | 'expired';
export type HumanDecision = 'accepted' | 'waiting' | 'rejected' | 'missed';
export type Severity = 'LOW' | 'MEDIUM' | 'HIGH';
export type MarginMode = 'isolated' | 'cross' | string;
export type DrawingKind = 'hline' | 'ruler' | 'trend' | 'ray' | 'region' | 'fib';
export type ReviewSubjectType = 'ticket' | 'trade' | 'position';

export type ReasonCode =
  | 'structure_good'
  | 'structure_bad'
  | 'too_extended'
  | 'not_real_leader'
  | 'insufficient_room'
  | 'counter_trend'
  | 'market_breadth_weak'
  | 'funding_crowded'
  | 'late_to_event'
  | 'emotional_skip'
  | 'fear_of_loss'
  | 'manual_override';

export type SetupPoint =
  | 'POINT_1_BREAKOUT'
  | 'POINT_2_MINOR_DIV'
  | 'POINT_3_MID_TOP_SHORT'
  | 'POINT_4_SECOND_WAVE'
  | 'POINT_5_END_TOP_SHORT'
  | 'POINT_6_BOX_BOUNCE';

export type ExitReason =
  | 'PROTECTIVE_STOP'
  | 'FAKEOUT_ABORT'
  | 'STRUCTURAL_TRAIL'
  | 'TARGET_PARTIAL'
  | 'IMPULSE_EARLY';

export type GateCode =
  | 'GATE_CROSS_MARGIN'
  | 'GATE_SCALP_LT_5M'
  | 'GATE_COOLDOWN'
  | 'GATE_COOLDOWN_24H_LOCK'
  | 'GATE_COUNTER_CYCLE'
  | 'GATE_OUTSIDE_WINDOW'
  | 'GATE_RISK_TOO_LARGE'
  | 'GATE_NO_STOP'
  | 'GATE_NO_STOP_BASIS'
  | 'GATE_LEVERAGE_EXCEEDED'
  | 'GATE_NO_VALID_TICKET'
  | 'GATE_CHURN_FLIP_LT_5M'
  | 'GATE_SETUP_TRIAL_BUDGET';

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_vol: number;
}

export interface Evidence {
  code: string;
  description: string;
  value?: number;
}

export interface CycleNode {
  schema_version: string;
  timeframe: string;
  role: TimeframeRole;
  direction: CycleDirection;
  phase: WavePhase;
  trend_strength: number;
  structure_quality: number;
  momentum_change: number;
  volatility: number;
  volume_quality: number;
  room_up_pct: number;
  room_down_pct: number;
  confidence: number;
  evidence: Evidence[];
}

export interface CycleMap {
  schema_version: string;
  as_of_unix: number;
  legacy_climate: string;
  nodes: Record<string, CycleNode>;
  primary_direction: CycleDirection;
  alignment: CycleAlignment;
  trade_class: TradeClass;
  summary: string[];
}

export interface BoxPattern {
  symbol: string;
  timeframe: string;
  high: number;
  low: number;
  start_time: number;
  end_time: number;
  status: 'forming' | 'converging' | 'breakout_up' | 'breakout_down' | 'invalid';
  touch_high: number;
  touch_low: number;
  second_test_high: boolean;
  second_test_low: boolean;
  convergence_pct: number;
  volume_declining: boolean;
  breakout_price?: number | null;
  breakout_time?: number | null;
}

export interface MetricsPoint {
  time: number;
  open_interest?: number;
  oi_change_pct?: number;
  funding_rate?: number;
  long_short_ratio?: number;
  liq_total_usd?: number;
  liq_long_usd?: number;
  liq_short_usd?: number;
}

export interface MarketBarsResponse {
  symbol: string;
  tf: Timeframe;
  exchange?: string;
  source?: string;
  fallback_from?: string;
  bars: Bar[];
  market_cycle?: CycleMap | null;
  symbol_cycle?: CycleMap | null;
  box?: BoxPattern | null;
  metrics: MetricsPoint[];
  stale?: boolean;
}

export interface AnomalyItem {
  symbol: string;
  event_type: string;
  severity: Severity;
  data: Record<string, unknown>;
  timestamp: number;
  exchange?: string;
  event_id?: string;
}

export type NoticeSceneFlag =
  | 'SCENE_POINT_1_BREAKOUT'
  | 'SCENE_POINT_2_MINOR_DIV'
  | 'SCENE_POINT_4_SECOND_WAVE'
  | 'SCENE_RESONANCE_LEADER';

export type NoticeBoxState = 'unknown' | 'inside_box' | 'boundary' | 'outside_box';
export type NoticeDeliveryStatus = 'sent' | 'suppressed' | 'dry_run' | 'failed' | 'coalescing';

export interface NoticeTriggerFacts {
  event_type: string;
  event_id?: string;
  exchange?: string;
  price?: number;
  volume_ratio?: number;
  volume_window_min?: number;
  price_change_pct?: number;
  velocity_window_sec?: number;
  oi_change_pct?: number;
  open_interest?: number;
  dimensions?: string[];
  dimension_count?: number;
  fact_summary: string;
}

export interface NoticeSceneDetail {
  flag: NoticeSceneFlag | string;
  summary: string;
}

export interface NoticeEnvTags {
  season_regime?: SeasonRegime;
  winter_defense_hint?: string;
  box_state: NoticeBoxState;
  box_width_pct?: number;
  box_pos?: number;
  btc_state?: string;
}

export interface Notice {
  schema_version: string;
  notice_id: string;
  ts: string;
  symbol: string;
  exchange?: string;
  trigger_facts: NoticeTriggerFacts;
  scenes?: NoticeSceneDetail[];
  env: NoticeEnvTags;
  delivery_status: NoticeDeliveryStatus;
  suppress_reason?: string;
  suppress_detail?: string;
  delivery_error?: string;
  disclaimer: string;
  rendered_telegram?: string;
}

export interface EntryPlan {
  mode: string;
  zone_low: number;
  zone_high: number;
  trigger: string;
  notes?: string[];
}

export interface RiskPlan {
  template_id: string;
  risk_budget_pct: number;
  entry_price: number;
  stop_price: number;
  stop_distance_pct: number;
  effective_stop_pct?: number;
  suggested_notional: number;
  max_notional: number;
  max_leverage: number;
  tranche_base_usd?: number;
  add_on_allowed: boolean;
}

export interface DecisionTicket {
  schema_version: string;
  id: string;
  session_id: string;
  wave_cluster_id?: string;
  symbol: string;
  playbook_id: string;
  setup_point?: SetupPoint | '';
  direction: CycleDirection;
  grade: TicketGrade;
  trade_class: TradeClass;
  market_cycle: CycleMap;
  symbol_cycle: CycleMap;
  entry_plan: EntryPlan;
  risk_plan: RiskPlan;
  stop_basis?: string;
  reasons: string[];
  warnings: string[];
  invalidations: string[];
  status: TicketStatus;
  season_regime?: SeasonRegime;
  winter_defense_hint?: string;
  exit_reason?: ExitReason | '';
  realized_funding_usd?: number;
  exit_price?: number;
  closed_at?: number;
  created_at: number;
  signal_at: number;
  entry_triggered_at?: number;
}

export interface DecisionRecord {
  schema_version: string;
  ticket_id: string;
  decision: HumanDecision;
  reason_codes: string[];
  note: string;
  planned_entry?: number | null;
  planned_stop?: number | null;
  planned_risk_r?: number | null;
  planned_max_loss_usd?: number | null;
  exit_reason?: ExitReason | '';
  realized_funding_usd?: number;
  exit_price?: number;
  closed_at?: number;
  touched_preset_stop?: boolean;
  fakeout_confirmed?: boolean;
  market_stress_active?: boolean;
  structure_intact?: boolean;
  decided_at: number;
}

export interface GateAnnotation {
  schema_version: string;
  ticket_id: string;
  codes: string[];
  override: boolean;
  note?: string;
  at: number;
}

export interface CounterfactualOutcome {
  schema_version: string;
  ticket_id: string;
  session_id: string;
  wave_cluster_id?: string;
  symbol: string;
  direction: CycleDirection;
  decision?: HumanDecision | '';
  season_regime?: SeasonRegime;
  winter_defense_hint?: string;
  return_5m?: number | null;
  return_15m?: number | null;
  return_1h?: number | null;
  return_4h?: number | null;
  mfe: number;
  mae: number;
  stop_hit_first: boolean;
  target_hit_first: boolean;
  max_realizable_r: number;
  mechanical_r: number;
  net_r: number;
  exit_reason?: ExitReason | '';
  realized_funding_usd?: number;
  realized_fee_usd?: number;
  realized_slippage_usd?: number;
  initial_1r_pct?: number;
  exit_price?: number;
  human_entry_price?: number;
  mech_human_entry_r?: number | null;
  policy_wave_r?: number | null;
  policy_5m_r?: number | null;
  policy_30m_r?: number | null;
  policy_bracket_r?: number | null;
  touched_preset_stop?: boolean;
  fakeout_confirmed?: boolean;
  market_stress_active?: boolean;
  structure_intact?: boolean;
  complete_5m: boolean;
  complete_15m: boolean;
  complete_1h: boolean;
  complete_4h: boolean;
  finalized: boolean;
  complete: boolean;
  path_start_unix?: number;
  path_end_unix?: number;
  as_of_unix: number;
}

export interface ReviewAnnotation {
  subject_type: ReviewSubjectType;
  subject_id: string;
  note: string;
  setup_tags: string[];
  error_tags: string[];
  grade: string;
  emotion: string;
  planned_stop?: number | null;
  planned_target?: number | null;
  linked_ticket_id?: string;
  updated_at: number;
}

export interface TradeFillItem {
  fill_id: string;
  order_id: string;
  symbol: string;
  side: 'BUY' | 'SELL' | string;
  position_side: 'BOTH' | 'LONG' | 'SHORT' | string;
  price: number;
  qty: number;
  quote_qty: number;
  commission: number;
  commission_asset: string;
  realized_pnl: number;
  time_ms: number;
  trade_id: string;
}

export interface SyncedTrade {
  id: string;
  symbol: string;
  direction: 'long' | 'short' | CycleDirection;
  position_side: string;
  margin_mode: MarginMode;
  leverage: number;
  entry_price: number;
  exit_price: number;
  qty: number;
  entry_time_ms: number;
  exit_time_ms: number;
  realized_pnl: number;
  fee_usd: number;
  funding_usd: number;
  net_pnl: number;
  margin: number;
  liq_price: number;
  status: 'open' | 'closed' | string;
  linked_ticket_id?: string;
  gate_code?: string;
  review?: ReviewAnnotation | null;
  fills?: TradeFillItem[];
}

export interface PositionSnapshot {
  exchange?: string;
  symbol: string;
  position_side: string;
  margin_mode: MarginMode;
  leverage: number;
  qty: number;
  entry_price: number;
  mark_price: number;
  unrealized_pnl: number;
  liq_price: number;
  isolated_wallet: number;
  stop_loss?: number;
  take_profit?: number;
  position_value?: number;
  break_even_price?: number;
  cur_realised_pnl?: number;
  updated_at: number;
  linked_ticket_id?: string;
  review?: ReviewAnnotation | null;
}

export interface TicketBundle {
  ticket: DecisionTicket;
  decision?: DecisionRecord | null;
  outcome?: CounterfactualOutcome | null;
  annotations: GateAnnotation[];
  review?: ReviewAnnotation | null;
  fills?: TradeFillItem[];
  linked_trade?: SyncedTrade | null;
}

export interface SymbolMove {
  symbol: string;
  return_pct: number;
  relative_pct: number;
  z_score: number;
}

export interface MarketSnapshot {
  timestamp: number;
  universe_size: number;
  eligible_symbols: number;
  valid_symbols: number;
  valid_symbols_300s: number;
  valid_z_symbols: number;
  z_usable: boolean;
  fresh_ratio: number;
  median_return_60s: number;
  median_return_180s: number;
  median_return_300s: number;
  median_z_60s: number;
  up_breadth_60s: number;
  down_breadth_60s: number;
  advancers: number;
  decliners: number;
  neutral: number;
  btc_return_60s?: number | null;
  eth_return_60s?: number | null;
  leaders: SymbolMove[];
  laggards: SymbolMove[];
  data_ok: boolean;
  gate_reason?: string;
}

export interface PulseStatus {
  state: MarketState;
  direction?: CycleDirection | string;
  updated_at?: number;
  data_ok?: boolean;
  median_return_60s?: number;
  median_return_300s?: number;
  median_z_60s?: number;
  up_breadth_60s?: number;
  down_breadth_60s?: number;
  snapshot?: MarketSnapshot | null;
}

export interface CooldownEntry {
  symbol: string;
  expires_at: number;
  remaining_sec: number;
}

export interface AccountStatusView {
  exchange?: string;
  account_type?: string;
  margin_mode?: string;
  configured: boolean;
  api_key_masked: string;
  wallet_balance_usd: number;
  total_equity_usd?: number;
  available_balance_usd?: number;
  initial_margin_usd?: number;
  unrealized_pnl_usd: number;
  last_sync_at: number;
  sync_error?: string;
}

export interface SymbolCatalogItem {
  symbol: string;
  symbol_type?: string;
  full_name?: string;
  underlying_ticker?: string;
  market_region?: string;
}

export interface DeskStatus {
  exchange: string;
  account_exchange?: string;
  symbols: string[];
  available_symbols?: string[];
  symbol_catalog?: SymbolCatalogItem[];
  timezone: string;
  in_live_window: boolean;
  window_start_hour: number;
  window_end_hour: number;
  pulse: PulseStatus;
  season_regime: SeasonRegime;
  winter_defense_hint?: string;
  market_cycle?: CycleMap | null;
  gate_health: {
    locked_24h_symbols: string[];
    active_cooldowns: CooldownEntry[];
    consecutive_stops_24h: number;
  };
  risk_config: {
    trading_bankroll_usd: number;
    max_loss_usd: number;
    max_major_leverage: number;
    max_alt_leverage: number;
    cooldown_minutes: number;
  };
  account: AccountStatusView;
  accounts?: Record<string, AccountStatusView>;
  proxy_url?: string;
}

export interface BootstrapPayload {
  status: DeskStatus;
  tickets: TicketBundle[];
  unplanned_trades: SyncedTrade[];
  open_positions: PositionSnapshot[];
  notices: Notice[];
  anomalies: AnomalyItem[];
}

export interface ExitAuditResult {
  verdict: string;
  code?: string;
  is_violation: boolean;
  score_delta: number;
  suggestion?: string;
}

export interface ChartDrawingPoint {
  time: number;
  price: number;
}

export interface ChartDrawingItem {
  id: number;
  symbol: string;
  kind: DrawingKind;
  points: ChartDrawingPoint[];
  label?: string;
  created_at: number;
  updated_at: number;
}

export interface CreateDrawingRequest {
  symbol: string;
  kind: DrawingKind;
  points: ChartDrawingPoint[];
  label?: string;
}

export interface UpdateDrawingRequest {
  points: ChartDrawingPoint[];
  label?: string;
}

export interface ReplayStateResponse {
  symbol: string;
  cursor_ts: number;
  bars_by_tf: Partial<Record<Timeframe, Bar[]>>;
  drawings: ChartDrawingItem[];
  anomalies: AnomalyItem[];
  notices: Notice[];
  tickets: TicketBundle[];
  fills: TradeFillItem[];
  market_cycle?: CycleMap | null;
  symbol_cycle?: CycleMap | null;
  box?: BoxPattern | null;
}

export interface UpdateSettingsRequest {
  trading_bankroll_usd?: number;
  max_loss_usd?: number;
  timezone?: string;
  proxy_url?: string;
  market_exchange?: string;
  account_exchange?: string;
  bybit_readonly_api_key?: string;
  bybit_readonly_api_secret?: string;
  binance_readonly_api_key?: string;
  binance_readonly_api_secret?: string;
  okx_readonly_api_key?: string;
  okx_readonly_api_secret?: string;
  okx_readonly_passphrase?: string;
}

export interface AccountSyncResponse {
  ok: boolean;
  skipped?: boolean;
  synced_trades: number;
  synced_fills: number;
  open_positions: number;
  account: DeskStatus['account'];
}

export interface GroupStats {
  n: number;
  n_complete: number;
  mean_net_r: number;
  mean_mechanical_r: number;
  mean_max_r: number;
  mean_5m?: number;
  win_rate: number;
}

export interface SummaryReport {
  tickets_total: number;
  with_outcome: number;
  complete_outcomes: number;
  accepted: GroupStats;
  rejected: GroupStats;
  waiting: GroupStats;
  missed: GroupStats;
  all_qualified: GroupStats;
  selection_alpha: number;
  rejection_mean_net_r: number;
  human_alpha: number;
  mean_pool_mech_r: number;
  mean_selection_alpha: number;
  mean_timing_alpha: number;
  mean_management_alpha: number;
  max_abs_identity_residual: number;
  by_trade_class?: Record<string, GroupStats>;
  by_grade?: Record<string, GroupStats>;
  by_playbook?: Record<string, GroupStats>;
  by_direction?: Record<string, GroupStats>;
}

export interface EquityPoint {
  time: number;
  bankroll_usd: number;
  wallet_usd?: number | null;
  trade_pnl_usd: number;
  cumulative_r: number;
  drawdown_pct: number;
}

export interface WalletReconciliation {
  exchange?: string;
  account_type?: string;
  margin_mode?: string;
  trading_bankroll_usd: number;
  realized_pnl_usd: number;
  fee_usd: number;
  funding_usd: number;
  net_pnl_usd: number;
  expected_bankroll_usd: number;
  wallet_balance_usd: number;
  total_equity_usd?: number;
  available_balance_usd?: number;
  initial_margin_usd?: number;
  unrealized_pnl_usd: number;
  discrepancy_usd: number;
  closed_trades_count?: number;
  open_positions_count?: number;
  win_count?: number;
  loss_count?: number;
  gross_profit_usd?: number;
  gross_loss_usd?: number;
  avg_leverage?: number;
  last_sync_at: number;
}

export interface SymbolStatsRow {
  symbol: string;
  closed_count: number;
  open_count: number;
  wins: number;
  win_rate: number;
  realized_pnl_usd: number;
  fee_usd: number;
  funding_usd: number;
  net_pnl_usd: number;
  unrealized_pnl_usd: number;
  total_notional_usd: number;
  avg_leverage: number;
  last_time_ms: number;
  sample_trade_id?: string;
}

export interface RBucket {
  label: string;
  min_r: number;
  max_r: number;
  count: number;
  net_pnl_usd: number;
}

export interface RDistribution {
  buckets: RBucket[];
  total_trades: number;
  without_stop: number;
  mean_r: number;
  median_r: number;
  win_rate: number;
  profit_factor: number;
}

export interface GateComplianceReport {
  total_annotations: number;
  overrides: number;
  rejections_by_code: Record<string, number>;
  protective_stop_exemptions: number;
  early_profit_notes: number;
  scalp_violations: number;
  unplanned_trade_count: number;
  compliance_score: number;
}

export interface HourlyBucket {
  hour: number;
  label: string;
  count: number;
  wins: number;
  win_rate: number;
  net_pnl_usd: number;
  mean_r: number;
  in_live_window: boolean;
}

export interface TagMetricRow {
  tag: string;
  count: number;
  wins: number;
  win_rate: number;
  net_pnl_usd: number;
  mean_r: number;
  sample_ticket_id?: string;
  sample_trade_id?: string;
  sample_symbol?: string;
  sample_ts?: number;
}

export interface StatsPayload {
  equity_curve: EquityPoint[];
  wallet_reconciliation: WalletReconciliation;
  summary: SummaryReport;
  r_distribution: RDistribution;
  gate_compliance: GateComplianceReport;
  hourly_utc8: HourlyBucket[];
  tag_breakdown: {
    setup_tags: TagMetricRow[];
    error_tags: TagMetricRow[];
    grades: TagMetricRow[];
    emotions: TagMetricRow[];
  };
  by_symbol?: SymbolStatsRow[];
}

export type WsEvent =
  | {
      type: 'ticker';
      symbol: string;
      ts: number;
      price: number;
      change_24h_pct?: number;
      quote_volume_24h?: number;
      open_interest?: number;
      funding_rate?: number;
    }
  | {
      type: 'kline';
      symbol: string;
      tf: Timeframe;
      bar: Bar;
      closed: boolean;
    }
  | {
      type: 'bars_updated';
      symbol: string;
      tf: Timeframe;
      bars: Bar[];
    }
  | {
      type: 'pulse';
      pulse: PulseStatus;
      season_regime?: SeasonRegime;
    }
  | {
      type: 'anomaly';
      anomaly: AnomalyItem;
    }
  | {
      type: 'notice';
      notice: Notice;
    }
  | {
      type: 'ticket_updated';
      bundle: TicketBundle;
    }
  | {
      type: 'account_updated';
      account: DeskStatus['account'];
      open_positions?: PositionSnapshot[];
      synced_trades?: number;
      synced_fills?: number;
      synced_at_ms?: number;
    }
  | {
      type: 'catalog_updated';
      available_symbols: string[];
      symbol_catalog?: SymbolCatalogItem[];
    }
  | {
      type: 'subscribed';
      symbol: string;
      tfs: Timeframe[];
    }
  | {
      type: 'error';
      message: string;
    };

export interface WatchWorkspaceProps {
  client: DeskClient;
  bootstrap: BootstrapPayload;
  activeSymbol: string;
  onSelectSymbol: (sym: string) => void;
  splitMode: boolean;
  onToggleSplit: () => void;
  multiTfMode: boolean;
  onToggleMultiTf: () => void;
  activeTf: Timeframe;
  onSelectTf: (tf: Timeframe) => void;
}

export interface ReviewWorkspaceProps {
  client: DeskClient;
  bootstrap: BootstrapPayload;
  initialSymbol: string;
  initialCursorTs?: number;
  initialTicketId?: string;
  initialSubjectKind?: ReviewSubjectType;
  initialSubjectId?: string;
  onSelectSymbol: (sym: string) => void;
  onActiveSymbolChange?: (sym: string | null) => void;
  onRefreshBootstrap: () => Promise<void>;
  syncingAccount?: boolean;
  onSyncAccount?: () => Promise<AccountSyncResponse | undefined>;
}

export interface StatsWorkspaceProps {
  client: DeskClient;
  bootstrap: BootstrapPayload;
  onDrillDownReview: (
    symbol: string,
    cursorTs?: number,
    ticketId?: string,
    subjectKind?: ReviewSubjectType,
    subjectId?: string,
  ) => void;
  syncingAccount?: boolean;
  onSyncAccount?: () => Promise<AccountSyncResponse | undefined>;
}

// -----------------------------------------------------------------------------
// Double-Blind K-Line Trainer types (mirror internal/trainer/types.go)
// -----------------------------------------------------------------------------

export type TrainDrillMode = 'kairos' | 'naked';
export type TrainDrillStage = 'context' | 'setup' | 'trigger' | 'committed' | 'revealed';
export type TrainDecision = 'pass' | 'long' | 'short';
export type TrainQuadrant = 'CLEAN_WIN' | 'RIGHTEOUS_LOSS' | 'TOXIC_WIN' | 'FATAL_LOSS';
export type TrainScenarioBucket =
  | 'chop_pass'
  | 'trend_continuation'
  | 'leader_pullback'
  | 'fakeout_trap'
  | 'liquidation_wick'
  | 'own_trade_probe';

export interface TrainPackManifest {
  pack_id: string;
  version: string;
  created_at: number;
  source: string;
  symbols: string[];
  months?: string[];
  scenario_count: number;
  bucket_counts: Record<string, number>;
  sha256: string;
}

export interface TrainPeerSnapshot {
  alias: string;
  change_15m_pct: number;
  change_1h_pct: number;
  change_4h_pct: number;
  series?: number[];
}

export interface TrainBenchmarkStrip {
  up_breadth: number;
  down_breadth: number;
  median_return_1h: number;
  benchmark_series?: number[];
  rs_series?: number[];
  relative_str_pct: number;
  intraday_clock: string;
  funding_hint: 'positive' | 'negative' | 'neutral' | string;
  peers?: TrainPeerSnapshot[];
}

export interface TrainStage1Submission {
  direction: CycleDirection;
  phase: WavePhase;
  tradeable: boolean;
  elapsed_ms: number;
  submitted_at?: number;
}

export interface TrainStage2Submission {
  relative_role: 'leader' | 'neutral' | 'laggard';
  hold_quality: 'strong_hold' | 'average' | 'weak_fade';
  elapsed_ms: number;
  submitted_at?: number;
}

export interface TrainCommitRequest {
  attempt_id: string;
  decision: TrainDecision;
  stop_price_blind: number;
  target_price_blind: number;
  risk_usd: number;
  reason_codes: string[];
  stop_basis: string;
  confidence: number;
  elapsed_ms: number;
  stop_widened?: boolean;
}

export interface TrainRiskPreview {
  entry_price_blind: number;
  stop_price_blind: number;
  target_price_blind?: number;
  stop_pct: number;
  target_r?: number;
  risk_usd: number;
  notional_usd: number;
  implied_leverage: number;
  max_leverage: number;
  fee_r: number;
  funding_r: number;
  liq_distance_pct: number;
  hard_violations: string[];
  warnings: string[];
}

export interface TrainProcessSubScores {
  seq: number;
  stop: number;
  size: number;
  exit: number;
  patience: number;
  review: number;
}

export interface TrainProcessScore {
  stage: 'pre_reveal' | 'post_reveal' | string;
  p0_failed: boolean;
  p0_codes: string[];
  total_score: number;
  sub_scores: TrainProcessSubScores;
  warnings: string[];
  pass_verdict?: string;
  pass_note?: string;
  frozen_note?: string;
}

export interface TrainDrillPayload {
  attempt_id: string;
  session_id: string;
  seq_no: number;
  mode: TrainDrillMode;
  stage: TrainDrillStage;
  asset_alias: string;
  price_decimals: number;
  current_price: number;
  unlocked_tfs: Timeframe[];
  bars_by_tf: Record<string, Bar[]>;
  benchmark?: TrainBenchmarkStrip | null;
  stage1?: TrainStage1Submission | null;
  stage2?: TrainStage2Submission | null;
  process_pre_reveal?: TrainProcessScore | null;
  risk_preview?: TrainRiskPreview | null;
  contaminated: boolean;
  block_progress: number;
  block_size: number;
}

export interface TrainSessionConfig {
  pack_id: string;
  mode: TrainDrillMode;
  focus_bucket?: TrainScenarioBucket | '';
  batch_size: number;
  bankroll_usd: number;
  default_risk_usd: number;
}

export interface TrainSessionSummary {
  id: string;
  pack_id: string;
  mode: TrainDrillMode;
  focus_bucket?: string;
  batch_size: number;
  bankroll_usd: number;
  default_risk_usd: number;
  completed_drills: number;
  consecutive_a_miss: number;
  created_at: number;
  updated_at: number;
}

export interface TrainClusterMeanStat {
  n: number;
  n_clusters: number;
  mean: number;
  cluster_se: number;
  t_stat: number;
  ci95_low: number;
  ci95_high: number;
}

export interface TrainMachineGroundTruth {
  actual_symbol: string;
  actual_cursor_ts: number;
  bucket: TrainScenarioBucket | string;
  is_own_trade?: boolean;
  own_trade_note?: string;
  market_cycle: CycleMap;
  symbol_cycle: CycleMap;
  legacy_climate: string;
  legacy_climate_display_only: boolean;
  playbook_grade: string;
  playbook_matched: boolean;
  playbook_direction: CycleDirection;
  playbook_trade_class: TradeClass;
  doctrine_failures: string[];
  data_missing_failures: string[];
  playbook_reasons: string[];
  playbook_warnings: string[];
  mechanical_net_r: number;
  policy_wave_net_r: number;
  user_plan_net_r: number;
  mfe_pct: number;
  mae_pct: number;
  max_realizable_r: number;
  stop_hit_first: boolean;
  target_hit_first: boolean;
  machine_false_negative: boolean;
}

export interface TrainRevealResult {
  attempt_id: string;
  decision: TrainDecision;
  quadrant: TrainQuadrant;
  reward_frozen: boolean;
  hide_single_net_r: boolean;
  net_r: number;
  toxic_violation_ci?: TrainClusterMeanStat | null;
  process_score: TrainProcessScore;
  future_bars_5m: Bar[];
  ground_truth: TrainMachineGroundTruth;
  block_ready: boolean;
  block_progress: number;
  block_size: number;
}

export interface TrainBlockEquityPoint {
  seq_no: number;
  attempt_id: string;
  decision: string;
  quadrant: TrainQuadrant;
  process_score: number;
  net_r: number;
  cum_net_r: number;
  reward_frozen: boolean;
}

export interface TrainBlockSummary {
  session_id: string;
  block_index: number;
  total_drills: number;
  valid_drills: number;
  contaminated_count: number;
  quadrants: Record<string, number>;
  mean_process_score: number;
  cumulative_net_r: number;
  effective_net_r: number;
  frozen_toxic_net_r: number;
  pass_count: number;
  pass_correct_rate: number;
  fear_index: number;
  aversion_bias: number;
  attribution: {
    pool_mean_mech: number;
    selection_alpha: number;
    timing_alpha: number;
    management_alpha: number;
    total_net_r: number;
    residual: number;
  };
  machine_divergence_by_code: Record<string, number>;
  machine_false_negative_rate: number;
  equity_curve: TrainBlockEquityPoint[];
  calibration_ece: number;
}

export type TraderSource = 'binance' | 'okx' | 'hyperliquid' | 'imported' | 'snapshot';

export interface ImportedDeliveryInput {
  symbol: string;
  side: 'long' | 'short';
  open_time: number;
  close_time: number;
  entry_price: number;
  exit_price: number;
  leverage: number;
  size?: number;
  margin?: number;
  realized_pnl?: number;
  roi_pct?: number;
}

export interface ImportTraderRequest {
  nickname: string;
  external_id?: string;
  deliveries: ImportedDeliveryInput[];
}

export interface ImportTraderResponse {
  trader: TraderProfile;
  count: number;
  skipped: number;
  warnings: string[];
}

export interface TraderProfile {
  id: string;
  source: TraderSource;
  external_id: string;
  nickname: string;
  roi_30d: number;
  pnl_30d: number;
  win_rate: number;
  aum: number;
  mdd: number;
  account_value?: number;
  lead_days: number;
  followers: number;
  snapshot?: boolean;
  pinned?: boolean;
  venue?: string;
  source_url?: string;
  data_as_of?: string;
  delivery_count?: number;
  disclaimer?: string;
}

export interface TraderDelivery {
  id: string;
  trader_id: string;
  trader_name: string;
  source: TraderSource;
  symbol: string;
  side: 'long' | 'short';
  open_time: number;
  close_time: number;
  entry_price: number;
  exit_price: number;
  leverage: number;
  size: number;
  margin: number;
  realized_pnl: number;
  roi_pct: number;
  status: 'closed' | 'partial' | 'open';
}

export interface TraderLivePosition {
  trader_id: string;
  trader_name: string;
  source: TraderSource;
  symbol: string;
  side: 'long' | 'short';
  entry_price: number;
  mark_price: number;
  leverage: number;
  size: number;
  unrealized_pnl: number;
  roi_pct: number;
  open_time?: number;
}

export interface TraderListResponse {
  traders: TraderProfile[];
  total: number;
  source: string;
  warnings?: string[];
  fetched_at: number;
  cached?: boolean;
  stale?: boolean;
}

export interface TraderRecordsResponse {
  trader_id: string;
  source: string;
  external_id: string;
  deliveries: TraderDelivery[];
  positions: TraderLivePosition[];
  hidden: boolean;
  fetched_at: number;
}

export interface TrainWorkspaceProps {
  client: DeskClient;
  bootstrap: BootstrapPayload;
  active?: boolean;
  onDrillDownReview?: (
    symbol: string,
    cursorTs?: number,
    ticketId?: string,
    subjectKind?: ReviewSubjectType,
    subjectId?: string,
  ) => void;
}

export interface WatchlistItem {
  symbol: string;
  tier: number;
  note: string;
  added_at: number;
}

export interface WatchlistUpsertRequest {
  symbol: string;
  tier?: number;
  note?: string;
}

export interface OptionsPulse {
  currency: 'BTC' | 'ETH';
  spot: number;
  dvol: number;
  dvol_chg_24h: number;
  dvol_pctile_30d: number;
  dvol_state: 'compressed' | 'normal' | 'elevated';
  atm_iv: number;
  call_wall_strike: number;
  call_wall_oi: number;
  call_wall_dist_pct: number;
  put_wall_strike: number;
  put_wall_oi: number;
  put_wall_dist_pct: number;
  max_pain_strike: number;
  put_call_oi_ratio: number;
  near_wall: boolean;
  vol_expansion_hint: boolean;
  expiry_note: string;
  contracts_count: number;
  updated_at: number;
}

export type ScreenerOiSignal =
  | 'quiet_build'
  | 'trend_build'
  | 'short_build'
  | 'squeeze'
  | 'none';

export type ScreenerRegime =
  | 'squeeze_seed'
  | 'oi_anomaly'
  | 'leader'
  | 'extended'
  | 'neutral';

export interface ScreenerItem {
  symbol: string;
  price: number;
  quote_vol_24h: number;
  oi_usd: number;
  change_24h_pct: number;
  rs_vs_btc_24h_pct: number;
  rs_resilience_score: number;
  bbw_pctile_4h: number;
  atr_squeeze_ratio: number;
  atr_4h_pct: number;
  headroom_30d_pct: number;
  headroom_90d_pct?: number;
  sector?: string;
  is_new_listing?: boolean;
  turnover_rank?: number;
  leader_score?: number;
  leader_tier?: 'true_leader' | 'emerging' | 'follower';
  is_sector_leader?: boolean;
  oi_chg_1h_pct: number | null;
  oi_chg_4h_pct: number | null;
  oi_chg_24h_pct: number | null;
  oi_to_vol_ratio: number;
  oi_signal: ScreenerOiSignal;
  funding_rate_pct: number | null;
  crowded: boolean;
  activity_14d: number;
  seed_score: number;
  fit_score?: number;
  rec_rank?: number;
  rec_tier?: 'top' | 'watch' | 'avoid';
  rec_bias?: 'long' | 'short' | 'neutral';
  ema20_dist_pct?: number;
  rec_reasons?: string[];
  regime: ScreenerRegime;
  tags: string[];
  watchlisted: boolean;
}

export interface ScreenerResponse {
  exchange: string;
  updated_at: number;
  stale: boolean;
  refreshing: boolean;
  btc_change_24h_pct: number;
  market_pulse_state: string;
  options: OptionsPulse[];
  items: ScreenerItem[];
  error?: string;
}

export interface FileDialogFilter {
  name: string;
  extensions: string[];
}

export interface SaveFileOptions {
  defaultName: string;
  content: string;
  encoding?: 'utf8' | 'base64';
  mimeType?: string;
  title?: string;
  filters?: FileDialogFilter[];
}

export interface SaveFileResult {
  saved: boolean;
  canceled: boolean;
  filePath?: string;
  error?: string;
}

export interface OpenJsonFileOptions {
  title?: string;
  filters?: FileDialogFilter[];
}

export interface OpenJsonFileResult {
  canceled: boolean;
  filePath?: string;
  content?: string;
  error?: string;
}

export interface CopyImageResult {
  ok: boolean;
  error?: string;
}

export interface BackupImportedTraderRow {
  id: string;
  nickname: string;
  profile_json: string;
  deliveries_json: string;
  created_at: number;
  updated_at: number;
}

export interface BackupTrainerSessionRow {
  id: string;
  pack_id: string;
  mode: string;
  focus_bucket: string;
  batch_size: number;
  bankroll_usd: number;
  default_risk_usd: number;
  consecutive_a_miss: number;
  created_at: number;
  updated_at: number;
}

export interface BackupTrainerAttemptRow {
  id: string;
  session_id: string;
  seq_no: number;
  scenario_id: string;
  bucket: string;
  stage: string;
  blind_profile_json: string;
  stage1_json: string;
  stage2_json: string;
  commit_json: string;
  process_json: string;
  reveal_json: string;
  contaminated: boolean;
  started_at_ms: number;
  committed_at_ms: number;
  revealed_at_ms: number;
}

export interface BackupSqliteTables {
  chart_drawings: ChartDrawingItem[];
  imported_traders: BackupImportedTraderRow[];
  trainer_sessions: BackupTrainerSessionRow[];
  trainer_attempts: BackupTrainerAttemptRow[];
}

export interface BackupTableCounts {
  chart_drawings: number;
  imported_traders: number;
  trainer_sessions: number;
  trainer_attempts: number;
}

export interface BackupExportResponse {
  schema_version: number;
  exported_at: string;
  tables: BackupSqliteTables;
  counts: BackupTableCounts;
}

export type BackupImportMode = 'merge' | 'replace';

export interface BackupImportRequest {
  schema_version: number;
  mode: BackupImportMode;
  tables: BackupSqliteTables;
}

export interface BackupImportResponse {
  ok: boolean;
  schema_version: number;
  mode: BackupImportMode;
  counts: BackupTableCounts;
}

export interface KairosDesktopBridge {
  getConfig: () => Promise<{ url: string; wsUrl: string; token: string }>;
  syncNow: () => Promise<void>;
  notify: (payload: { id?: string; title: string; body: string; symbol?: string }) => void;
  setZoomFactor?: (factor: number) => void;
  copyImageToClipboard?: (dataUrl: string) => Promise<CopyImageResult>;
  saveFile?: (options: SaveFileOptions) => Promise<SaveFileResult>;
  openJsonFile?: (options?: OpenJsonFileOptions) => Promise<OpenJsonFileResult>;
  onTriggerSync?: (cb: () => void) => () => void;
  onFocusSymbol?: (cb: (symbol: string) => void) => () => void;
}

declare global {
  interface Window {
    kairosDesktop?: KairosDesktopBridge;
  }
}
