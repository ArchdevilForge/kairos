package types

// MarketPhase represents the market cycle phase (spring/summer/autumn/winter).
type MarketPhase string

const (
	MarketPhaseSpring MarketPhase = "spring"
	MarketPhaseSummer MarketPhase = "summer"
	MarketPhaseAutumn MarketPhase = "autumn"
	MarketPhaseWinter MarketPhase = "winter"
)

// Severity represents alert severity level.
type Severity string

const (
	SeverityLow    Severity = "LOW"
	SeverityMedium Severity = "MEDIUM"
	SeverityHigh   Severity = "HIGH"
)

// Candle represents a single OHLCV candle. Timestamp is Unix seconds;
// adapters convert exchange-native milliseconds at the boundary.
// QuoteVol is the quote-currency volume (e.g. OKX volCcyQuote row[7] in USDT).
type Candle struct {
	Timestamp int64   `json:"timestamp" yaml:"timestamp"`
	Open      float64 `json:"open" yaml:"open"`
	High      float64 `json:"high" yaml:"high"`
	Low       float64 `json:"low" yaml:"low"`
	Close     float64 `json:"close" yaml:"close"`
	Volume    float64 `json:"volume" yaml:"volume"`
	QuoteVol  float64 `json:"quote_vol" yaml:"quote_vol"`
}

// Ticker represents normalized market data from an exchange ticker.
type Ticker struct {
	Symbol       string         `json:"symbol" yaml:"symbol"`
	LastPrice    *float64       `json:"last_price,omitempty" yaml:"last_price,omitempty"`
	QuoteVolume  *float64       `json:"quote_volume_24h,omitempty" yaml:"quote_volume_24h,omitempty"`
	ChangePct    *float64       `json:"change_24h_pct,omitempty" yaml:"change_24h_pct,omitempty"`
	OpenInterest *float64       `json:"open_interest,omitempty" yaml:"open_interest,omitempty"`
	FundingRate  *float64       `json:"funding_rate,omitempty" yaml:"funding_rate,omitempty"`
	Info         map[string]any `json:"info,omitempty" yaml:"info,omitempty"`
}

// AlertEvent represents a hard-data market alert for Delivery Channel fan-out.
type AlertEvent struct {
	Event     string         `json:"event" yaml:"event"`
	Symbol    string         `json:"symbol" yaml:"symbol"`
	Price     float64        `json:"price" yaml:"price"`
	Condition string         `json:"condition" yaml:"condition"`
	EventID   string         `json:"event_id" yaml:"event_id"`
	Timestamp string         `json:"timestamp" yaml:"timestamp"`
	Exchange  string         `json:"exchange" yaml:"exchange"`
	ChangePct float64        `json:"change_pct" yaml:"change_pct"`
	Severity  Severity       `json:"severity" yaml:"severity"`
	Data      map[string]any `json:"data,omitempty" yaml:"data,omitempty"`
}

// =============================================================================
// Config types — mirror config.yaml.example structure
// =============================================================================

// Config is the top-level Kairos configuration, loaded from config.yaml.
type Config struct {
	// Exchange is a legacy alias for exchanges.primary / dataManager.exchanges.
	// Load normalizes it into those fields; new configs should not set it.
	Exchange        string                `mapstructure:"exchange" json:"exchange,omitempty" yaml:"exchange,omitempty"`
	Telegram        TelegramConfig        `mapstructure:"telegram" json:"telegram" yaml:"telegram"`
	DingTalk        DingTalkConfig        `mapstructure:"dingTalk" json:"dingTalk" yaml:"dingTalk"`
	DataManager     DataManagerConfig     `mapstructure:"dataManager" json:"dataManager" yaml:"dataManager"`
	AlertPolicy     AlertPolicyConfig     `mapstructure:"alertPolicy" json:"alertPolicy" yaml:"alertPolicy"`
	PriceVelocity   PriceVelocityConfig   `mapstructure:"priceVelocity" json:"priceVelocity" yaml:"priceVelocity"`
	VolumeSpike     VolumeSpikeConfig     `mapstructure:"volumeSpike" json:"volumeSpike" yaml:"volumeSpike"`
	FuturesMetrics  FuturesMetricsConfig  `mapstructure:"futuresMetrics" json:"futuresMetrics" yaml:"futuresMetrics"`
	LongShortRatio  LongShortRatioConfig  `mapstructure:"longShortRatio" json:"longShortRatio" yaml:"longShortRatio"`
	Liquidation     LiquidationConfig     `mapstructure:"liquidation" json:"liquidation" yaml:"liquidation"`
	ResonanceScorer ResonanceScorerConfig `mapstructure:"resonanceScorer" json:"resonanceScorer" yaml:"resonanceScorer"`
	Exchanges       ExchangesConfig       `mapstructure:"exchanges" json:"exchanges" yaml:"exchanges"`
	Storage         StorageConfig         `mapstructure:"storage" json:"storage" yaml:"storage"`
	MarketPulse     MarketPulseConfig     `mapstructure:"marketPulse" json:"marketPulse" yaml:"marketPulse"`
	InPlay          InPlayConfig          `mapstructure:"inPlay" json:"inPlay" yaml:"inPlay"`
	Opportunity     OpportunityConfig     `mapstructure:"opportunity" json:"opportunity" yaml:"opportunity"`
	RiskGate        RiskGateConfig        `mapstructure:"riskGate" json:"riskGate" yaml:"riskGate"`
	Notice          NoticeConfig          `mapstructure:"notice" json:"notice" yaml:"notice"`
}

// RiskGateConfig mechanizes KAIROS_DOCTRINE §9b behavior rules
// (evaluated in internal/decision; numbers config-owned per Canonical §9).
type RiskGateConfig struct {
	Enabled bool `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	// CooldownMinutes: 同币亏损平仓后的再入冷却(§9b 规则 3, 30–60)。
	CooldownMinutes int `mapstructure:"cooldownMinutes" json:"cooldownMinutes" yaml:"cooldownMinutes"`
	// WindowStartHour/WindowEndHour: live 窗口(本地时区小时,跨午夜;§9b 规则 5)。
	WindowStartHour int `mapstructure:"windowStartHour" json:"windowStartHour" yaml:"windowStartHour"`
	WindowEndHour   int `mapstructure:"windowEndHour" json:"windowEndHour" yaml:"windowEndHour"`
	// Timezone: IANA 时区名(默认 "Asia/Shanghai",回退 UTC+8)。
	Timezone string `mapstructure:"timezone" json:"timezone,omitempty" yaml:"timezone,omitempty"`
	// TradingBankrollUSD: Engine A 合约实盘本金口径(默认 $40)。
	TradingBankrollUSD float64 `mapstructure:"tradingBankrollUSD" json:"tradingBankrollUSD,omitempty" yaml:"tradingBankrollUSD,omitempty"`
	// MaxLossUSD: 单笔预设最大损失上限(§9b 规则 6, 挑战账户 $100 口径)。
	MaxLossUSD float64 `mapstructure:"maxLossUSD" json:"maxLossUSD" yaml:"maxLossUSD"`
	// EnforceLeverageCap: 机械执行杠杆硬上限(默认 true: BTC/ETH <=10x, 山寨 <=5x)。
	EnforceLeverageCap *bool   `mapstructure:"enforceLeverageCap" json:"enforceLeverageCap,omitempty" yaml:"enforceLeverageCap,omitempty"`
	MaxMajorLeverage   float64 `mapstructure:"maxMajorLeverage" json:"maxMajorLeverage,omitempty" yaml:"maxMajorLeverage,omitempty"`
	MaxAltLeverage     float64 `mapstructure:"maxAltLeverage" json:"maxAltLeverage,omitempty" yaml:"maxAltLeverage,omitempty"`
	TrancheBaseUSD     float64 `mapstructure:"trancheBaseUSD" json:"trancheBaseUSD,omitempty" yaml:"trancheBaseUSD,omitempty"`
	// Phase 3b A1: 同点位试错预算上限(默认 3,即滚动窗口内第 4 张票硬拒;默认窗口 24h)。
	TrialBudgetMax         int     `mapstructure:"trialBudgetMax" json:"trialBudgetMax,omitempty" yaml:"trialBudgetMax,omitempty"`
	TrialBudgetWindowHours float64 `mapstructure:"trialBudgetWindowHours" json:"trialBudgetWindowHours,omitempty" yaml:"trialBudgetWindowHours,omitempty"`
	// Phase 3b A4: STRATEGY §12 犯病图谱事实警告阈值(只警告、永不拦截)。
	TiltReverseMinutes    int     `mapstructure:"tiltReverseMinutes" json:"tiltReverseMinutes,omitempty" yaml:"tiltReverseMinutes,omitempty"`
	ChurnConsecutiveStops int     `mapstructure:"churnConsecutiveStops" json:"churnConsecutiveStops,omitempty" yaml:"churnConsecutiveStops,omitempty"`
	ChurnWindowMinutes    int     `mapstructure:"churnWindowMinutes" json:"churnWindowMinutes,omitempty" yaml:"churnWindowMinutes,omitempty"`
	ChurnTicketCount      int     `mapstructure:"churnTicketCount" json:"churnTicketCount,omitempty" yaml:"churnTicketCount,omitempty"`
	SizeEscalationMult    float64 `mapstructure:"sizeEscalationMult" json:"sizeEscalationMult,omitempty" yaml:"sizeEscalationMult,omitempty"`
	RecentRiskSampleSize  int     `mapstructure:"recentRiskSampleSize" json:"recentRiskSampleSize,omitempty" yaml:"recentRiskSampleSize,omitempty"`
}

// OpportunityConfig gates the decision-desk path off MarketPulse.
type OpportunityConfig struct {
	Enabled              bool `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	ShadowMode           bool `mapstructure:"shadowMode" json:"shadowMode" yaml:"shadowMode"`
	MaxTicketsPerSession int  `mapstructure:"maxTicketsPerSession" json:"maxTicketsPerSession" yaml:"maxTicketsPerSession"`
	// AssumeSpreadOK allows tickets without L2 spread (shadow only; default false).
	AssumeSpreadOK bool `mapstructure:"assumeSpreadOK" json:"assumeSpreadOK" yaml:"assumeSpreadOK"`
	// OutcomeMaxAgeHours caps forward tracking (default 6).
	OutcomeMaxAgeHours float64 `mapstructure:"outcomeMaxAgeHours" json:"outcomeMaxAgeHours" yaml:"outcomeMaxAgeHours"`
	// RiskBudgets maps risk template (camelCase key) → risk_budget_pct of
	// equity. Canonical §9: numeric pct lives in config, not code constants.
	RiskBudgets map[string]float64 `mapstructure:"riskBudgets" json:"riskBudgets" yaml:"riskBudgets"`
	// MaxLeverage caps leverage on decision tickets (0 → 5 fallback).
	MaxLeverage float64 `mapstructure:"maxLeverage" json:"maxLeverage" yaml:"maxLeverage"`
	// MaxMajorLeverage / MaxAltLeverage: per-asset-class hard caps (defaults: BTC/ETH 10x, alts 5x).
	MaxMajorLeverage float64 `mapstructure:"maxMajorLeverage" json:"maxMajorLeverage,omitempty" yaml:"maxMajorLeverage,omitempty"`
	MaxAltLeverage   float64 `mapstructure:"maxAltLeverage" json:"maxAltLeverage,omitempty" yaml:"maxAltLeverage,omitempty"`
	// TrancheBaseUSD is the fixed accounting tranche base (e.g. 10000; profit-withdraw / loss-refill accounting only).
	TrancheBaseUSD float64 `mapstructure:"trancheBaseUSD" json:"trancheBaseUSD,omitempty" yaml:"trancheBaseUSD,omitempty"`
}

// TelegramConfig holds Telegram delivery settings.
// Secrets come from env only and are excluded from every serialization format.
type TelegramConfig struct {
	Enabled  bool   `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	BotToken string `mapstructure:"-" json:"-" yaml:"-"` // env: TELEGRAM_BOT_TOKEN
	ChatID   string `mapstructure:"-" json:"-" yaml:"-"` // env: TELEGRAM_CHAT_ID
}

// DingTalkConfig holds DingTalk custom-robot webhook delivery settings.
// Secrets come from env only and are excluded from every serialization format.
type DingTalkConfig struct {
	Enabled    bool   `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	WebhookURL string `mapstructure:"-" json:"-" yaml:"-"` // env: DINGTALK_WEBHOOK_URL
	Secret     string `mapstructure:"-" json:"-" yaml:"-"` // env: DINGTALK_SECRET (optional sign)
}

// DataManagerConfig controls kairosd realtime ticker subscriptions and
// delivery dedup/cooldown windows.
type DataManagerConfig struct {
	Exchanges             []string `mapstructure:"exchanges" json:"exchanges" yaml:"exchanges"`
	TopSymbols            int      `mapstructure:"topSymbols" json:"topSymbols" yaml:"topSymbols"`
	RefreshIntervalHours  int      `mapstructure:"refreshIntervalHours" json:"refreshIntervalHours" yaml:"refreshIntervalHours"`
	DedupWindowSeconds    int      `mapstructure:"dedupWindowSeconds" json:"dedupWindowSeconds" yaml:"dedupWindowSeconds"`
	SymbolCooldownMinutes int      `mapstructure:"symbolCooldownMinutes" json:"symbolCooldownMinutes" yaml:"symbolCooldownMinutes"`
	// FeedSilentWarnSeconds: a connected ticker feed that delivers nothing for
	// this long logs a throttled WARN (default 300 = 5m; 0 disables). Logging
	// only — reconnect policy is a separate concern.
	FeedSilentWarnSeconds int `mapstructure:"feedSilentWarnSeconds" json:"feedSilentWarnSeconds" yaml:"feedSilentWarnSeconds"`
	// DeliveryWorkers bounds concurrent delivery goroutines (0 → default 4).
	DeliveryWorkers int `mapstructure:"deliveryWorkers" json:"deliveryWorkers,omitempty" yaml:"deliveryWorkers,omitempty"`
	// DeliveryQueueSize bounds the normal delivery queue capacity (0 → default 256).
	DeliveryQueueSize int `mapstructure:"deliveryQueueSize" json:"deliveryQueueSize,omitempty" yaml:"deliveryQueueSize,omitempty"`
	// DeliveryTimeoutSeconds bounds per-channel alert send timeout (0 → default 10).
	DeliveryTimeoutSeconds int `mapstructure:"deliveryTimeoutSeconds" json:"deliveryTimeoutSeconds,omitempty" yaml:"deliveryTimeoutSeconds,omitempty"`
}

// LiquidityWeightConfig down-weights alerts for low market-cap symbols.
// Caps are fetched once from CoinGlass at subscribe/refresh (not realtime).
type LiquidityWeightConfig struct {
	Enabled      bool     `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	MinWeight    float64  `mapstructure:"minWeight" json:"minWeight" yaml:"minWeight"`
	MajorSymbols []string `mapstructure:"majorSymbols" json:"majorSymbols" yaml:"majorSymbols"`
}

// AlertPolicyConfig defines which event types and severity thresholds trigger alerts.
type AlertPolicyConfig struct {
	Enabled                  bool                  `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	AllowedEventTypes        []string              `mapstructure:"allowedEventTypes" json:"allowedEventTypes" yaml:"allowedEventTypes"`
	MinSeverity              string                `mapstructure:"minSeverity" json:"minSeverity" yaml:"minSeverity"`
	MinPriceChangePct        float64               `mapstructure:"minPriceChangePct" json:"minPriceChangePct" yaml:"minPriceChangePct"`
	MinVolumeRatio           float64               `mapstructure:"minVolumeRatio" json:"minVolumeRatio" yaml:"minVolumeRatio"`
	MinOpenInterestChangePct float64               `mapstructure:"minOpenInterestChangePct" json:"minOpenInterestChangePct" yaml:"minOpenInterestChangePct"`
	MinFundingRateAbs        float64               `mapstructure:"minFundingRateAbs" json:"minFundingRateAbs" yaml:"minFundingRateAbs"`
	MinFundingRateChangeAbs  float64               `mapstructure:"minFundingRateChangeAbs" json:"minFundingRateChangeAbs" yaml:"minFundingRateChangeAbs"`
	LiquidityWeight          LiquidityWeightConfig `mapstructure:"liquidityWeight" json:"liquidityWeight" yaml:"liquidityWeight"`
}

// PriceVelocityConfig defines short-term price velocity thresholds.
type PriceVelocityConfig struct {
	Enabled         bool          `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	Windows         []PriceWindow `mapstructure:"windows" json:"windows" yaml:"windows"`
	CooldownSeconds int           `mapstructure:"cooldownSeconds" json:"cooldownSeconds" yaml:"cooldownSeconds"`
}

// PriceWindow defines a single velocity observation window.
type PriceWindow struct {
	Seconds   int     `mapstructure:"seconds" json:"seconds" yaml:"seconds"`
	Threshold float64 `mapstructure:"threshold" json:"threshold" yaml:"threshold"`
}

// VolumeSpikeConfig defines volume spike detection parameters.
type VolumeSpikeConfig struct {
	Enabled           bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	Multiplier        float64 `mapstructure:"multiplier" json:"multiplier" yaml:"multiplier"`
	WindowMinutes     int     `mapstructure:"windowMinutes" json:"windowMinutes" yaml:"windowMinutes"`
	MinHistorySeconds int     `mapstructure:"minHistorySeconds" json:"minHistorySeconds" yaml:"minHistorySeconds"`
	MinNotifyInterval string  `mapstructure:"minNotifyInterval" json:"minNotifyInterval" yaml:"minNotifyInterval"`
}

// FuturesMetricsConfig controls open interest and funding rate polling.
type FuturesMetricsConfig struct {
	Enabled             bool              `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	PollIntervalSeconds int               `mapstructure:"pollIntervalSeconds" json:"pollIntervalSeconds" yaml:"pollIntervalSeconds"`
	OpenInterest        OIConfig          `mapstructure:"openInterest" json:"openInterest" yaml:"openInterest"`
	FundingRate         FundingRateConfig `mapstructure:"fundingRate" json:"fundingRate" yaml:"fundingRate"`
}

// OIConfig controls open interest change detection.
type OIConfig struct {
	Enabled           bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	MinChangePct      float64 `mapstructure:"minChangePct" json:"minChangePct" yaml:"minChangePct"`
	MinNotifyInterval string  `mapstructure:"minNotifyInterval" json:"minNotifyInterval" yaml:"minNotifyInterval"`
}

// FundingRateConfig controls funding rate anomaly detection.
type FundingRateConfig struct {
	Enabled           bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	AbsRateThreshold  float64 `mapstructure:"absRateThreshold" json:"absRateThreshold" yaml:"absRateThreshold"`
	MinChangeAbs      float64 `mapstructure:"minChangeAbs" json:"minChangeAbs" yaml:"minChangeAbs"`
	MinNotifyInterval string  `mapstructure:"minNotifyInterval" json:"minNotifyInterval" yaml:"minNotifyInterval"`
}

// LongShortRatioConfig controls long/short ratio anomaly detection.
type LongShortRatioConfig struct {
	Enabled              bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	PollIntervalSeconds  int     `mapstructure:"pollIntervalSeconds" json:"pollIntervalSeconds" yaml:"pollIntervalSeconds"`
	AbsThreshold         float64 `mapstructure:"absThreshold" json:"absThreshold" yaml:"absThreshold"`
	ZscoreThreshold      float64 `mapstructure:"zscoreThreshold" json:"zscoreThreshold" yaml:"zscoreThreshold"`
	ZscoreWindow         int     `mapstructure:"zscoreWindow" json:"zscoreWindow" yaml:"zscoreWindow"`
	VelocityThresholdPct float64 `mapstructure:"velocityThresholdPct" json:"velocityThresholdPct" yaml:"velocityThresholdPct"`
	MinNotifyInterval    string  `mapstructure:"minNotifyInterval" json:"minNotifyInterval" yaml:"minNotifyInterval"`
}

// LiquidationConfig controls liquidation event detection.
type LiquidationConfig struct {
	Enabled             bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	PollIntervalSeconds int     `mapstructure:"pollIntervalSeconds" json:"pollIntervalSeconds" yaml:"pollIntervalSeconds"`
	AbsThresholdUsd     float64 `mapstructure:"absThresholdUsd" json:"absThresholdUsd" yaml:"absThresholdUsd"`
	ZscoreThreshold     float64 `mapstructure:"zscoreThreshold" json:"zscoreThreshold" yaml:"zscoreThreshold"`
	ZscoreWindow        int     `mapstructure:"zscoreWindow" json:"zscoreWindow" yaml:"zscoreWindow"`
	ImbalanceThreshold  float64 `mapstructure:"imbalanceThreshold" json:"imbalanceThreshold" yaml:"imbalanceThreshold"`
	MinNotifyInterval   string  `mapstructure:"minNotifyInterval" json:"minNotifyInterval" yaml:"minNotifyInterval"`
}

// ResonanceScorerConfig controls multi-dimension signal resonance scoring.
type ResonanceScorerConfig struct {
	Enabled         bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	WindowSeconds   int     `mapstructure:"windowSeconds" json:"windowSeconds" yaml:"windowSeconds"`
	MinDimensions   int     `mapstructure:"minDimensions" json:"minDimensions" yaml:"minDimensions"`
	MinScore        float64 `mapstructure:"minScore" json:"minScore" yaml:"minScore"`
	CooldownSeconds int     `mapstructure:"cooldownSeconds" json:"cooldownSeconds" yaml:"cooldownSeconds"`
}

// ExchangesConfig defines exchange selection. Symbol normalization is fixed
// to canonical USDT perpetuals in the adapters.
type ExchangesConfig struct {
	Primary string `mapstructure:"primary" json:"primary" yaml:"primary"`
	// WSEndpoints overrides adapter ticker WebSocket endpoints. Empty means the
	// adapter default, so an exchange-side endpoint migration is config-only.
	WSEndpoints WSEndpointsConfig `mapstructure:"wsEndpoints" json:"wsEndpoints,omitempty" yaml:"wsEndpoints,omitempty"`
}

// WSEndpointsConfig holds per-exchange WebSocket endpoint overrides.
type WSEndpointsConfig struct {
	OKX   string `mapstructure:"okx" json:"okx,omitempty" yaml:"okx,omitempty"`
	Bybit string `mapstructure:"bybit" json:"bybit,omitempty" yaml:"bybit,omitempty"`
}

// StorageConfig defines persistence configuration. DatabasePath anchors the
// storage directory; MarketPulse events/outcomes and watch hints are JSONL
// sidecar files next to it.
type StorageConfig struct {
	DatabasePath            string  `mapstructure:"databasePath" json:"databasePath" yaml:"databasePath"`
	WatchHintsPath          string  `mapstructure:"watchHintsPath" json:"watchHintsPath" yaml:"watchHintsPath"`
	WatchHintRetentionHours float64 `mapstructure:"watchHintRetentionHours" json:"watchHintRetentionHours" yaml:"watchHintRetentionHours"`
	WatchHintScoreBoost     float64 `mapstructure:"watchHintScoreBoost" json:"watchHintScoreBoost" yaml:"watchHintScoreBoost"`
}

// InPlayConfig configures the independent closed-bar altcoin scanner (Scheme B).
// It runs on a separate top-turnover USDT perpetual universe from MarketPulse and
// emits desktop-only Tier-1 (in_play_breakout) and Tier-2 (in_play_watch) events.
type InPlayConfig struct {
	Enabled              bool    `mapstructure:"enabled" json:"enabled" yaml:"enabled"`
	UniverseTopN         int     `mapstructure:"universeTopN" json:"universeTopN" yaml:"universeTopN"`
	ScanIntervalMinutes  int     `mapstructure:"scanIntervalMinutes" json:"scanIntervalMinutes" yaml:"scanIntervalMinutes"`
	PrefilterLimit       int     `mapstructure:"prefilterLimit" json:"prefilterLimit" yaml:"prefilterLimit"`
	Concurrency          int     `mapstructure:"concurrency" json:"concurrency" yaml:"concurrency"`
	MinQuoteVol24h       float64 `mapstructure:"minQuoteVol24h" json:"minQuoteVol24h" yaml:"minQuoteVol24h"`
	MinOIUSD             float64 `mapstructure:"minOIUSD" json:"minOIUSD" yaml:"minOIUSD"`
	RVOLMin              float64 `mapstructure:"rvolMin" json:"rvolMin" yaml:"rvolMin"`
	RS15mMinPct          float64 `mapstructure:"rs15mMinPct" json:"rs15mMinPct" yaml:"rs15mMinPct"`
	RS1hMinPct           float64 `mapstructure:"rs1hMinPct" json:"rs1hMinPct" yaml:"rs1hMinPct"`
	OIDeltaMinPct        float64 `mapstructure:"oiDeltaMinPct" json:"oiDeltaMinPct" yaml:"oiDeltaMinPct"`
	MaxTier1PerScan      int     `mapstructure:"maxTier1PerScan" json:"maxTier1PerScan" yaml:"maxTier1PerScan"`
	MaxTier2PerScan      int     `mapstructure:"maxTier2PerScan" json:"maxTier2PerScan" yaml:"maxTier2PerScan"`
	Tier1CooldownMinutes int     `mapstructure:"tier1CooldownMinutes" json:"tier1CooldownMinutes" yaml:"tier1CooldownMinutes"`
	Tier2CooldownMinutes int     `mapstructure:"tier2CooldownMinutes" json:"tier2CooldownMinutes" yaml:"tier2CooldownMinutes"`
	Tier1MaxPerDay       int     `mapstructure:"tier1MaxPerDay" json:"tier1MaxPerDay" yaml:"tier1MaxPerDay"`
}
