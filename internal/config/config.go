package config

import (
	"fmt"
	"os"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/spf13/viper"
)

// Load reads config from a YAML file, applies environment overrides, and
// returns the parsed Config.
func Load(path string) (*types.Config, error) {
	v := viper.New()
	v.SetConfigFile(path)
	v.SetConfigType("yaml")

	if err := v.ReadInConfig(); err != nil {
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}

	// Set defaults matching the Python KairosArchitectureConfig defaults
	setDefaults(v)

	var cfg types.Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, fmt.Errorf("unmarshal config: %w", err)
	}

	LoadEnvOverrides(&cfg)
	Normalize(&cfg)
	if err := Validate(&cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// LoadString reads config from a raw YAML string (useful for tests).
func LoadString(yamlContent string) (*types.Config, error) {
	v := viper.New()
	v.SetConfigType("yaml")

	if err := v.ReadConfig(strings.NewReader(yamlContent)); err != nil {
		return nil, fmt.Errorf("read yaml string: %w", err)
	}

	setDefaults(v)

	var cfg types.Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, fmt.Errorf("unmarshal config: %w", err)
	}

	LoadEnvOverrides(&cfg)
	Normalize(&cfg)
	if err := Validate(&cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// LoadEnvOverrides applies environment variable overrides to the config.
// Only sets a field when the env var is non-empty.
func LoadEnvOverrides(cfg *types.Config) {
	if token := os.Getenv("TELEGRAM_BOT_TOKEN"); token != "" {
		cfg.Telegram.BotToken = token
	}
	if chatID := os.Getenv("TELEGRAM_CHAT_ID"); chatID != "" {
		cfg.Telegram.ChatID = chatID
	}
	if webhook := os.Getenv("DINGTALK_WEBHOOK_URL"); webhook != "" {
		cfg.DingTalk.WebhookURL = webhook
	}
	if secret := os.Getenv("DINGTALK_SECRET"); secret != "" {
		cfg.DingTalk.Secret = secret
	}
}

// setDefaults populates viper defaults. Exchange authorities (exchange,
// exchanges.primary, dataManager.exchanges) intentionally have no defaults
// here: Normalize resolves them after unmarshal so the legacy top-level
// `exchange` alias still works.
func setDefaults(v *viper.Viper) {
	v.SetDefault("telegram", map[string]any{
		"enabled": true,
	})

	// DingTalk custom-robot mirror; off until webhook env is set and enabled=true.
	v.SetDefault("dingTalk", map[string]any{
		"enabled": false,
	})

	v.SetDefault("dataManager", map[string]any{
		"topSymbols":                30,
		"refreshIntervalHours":      4,
		"dedupWindowSeconds":        5,
		"symbolCooldownMinutes":     30,
		"feedSilentWarnSeconds":     300,
		"deliveryWorkers":           4,
		"deliveryQueueSize":         256,
		"channelSendTimeoutSeconds": 10,
	})

	v.SetDefault("alertPolicy", map[string]any{
		"enabled": true,
		"allowedEventTypes": []string{
			"price_velocity",
			"resonance",
			"market_impulse",
			"market_trend",
			"market_stress",
			"market_decay",
		},
		"minSeverity":              "LOW",
		"minPriceChangePct":        0.9,
		"minVolumeRatio":           6.0,
		"minOpenInterestChangePct": 5.0,
		"minFundingRateAbs":        0.0005,
		"minFundingRateChangeAbs":  0.0003,
		"liquidityWeight": map[string]any{
			"enabled":   true,
			"minWeight": 0.5,
			"majorSymbols": []string{
				"BTC/USDT:USDT",
				"ETH/USDT:USDT",
			},
		},
	})

	v.SetDefault("priceVelocity", map[string]any{
		"enabled": true,
		"windows": []map[string]any{
			{"seconds": 60, "threshold": 0.9},
			{"seconds": 120, "threshold": 1.4},
		},
		"cooldownSeconds": 120,
	})

	v.SetDefault("volumeSpike", map[string]any{
		"enabled":           false,
		"multiplier":        3.0,
		"windowMinutes":     10,
		"minHistorySeconds": 600,
		"minNotifyInterval": "2m",
	})

	v.SetDefault("futuresMetrics", map[string]any{
		"enabled":             false,
		"pollIntervalSeconds": 300,
		"openInterest": map[string]any{
			"enabled":           false,
			"minChangePct":      5.0,
			"minNotifyInterval": "30m",
		},
		"fundingRate": map[string]any{
			"enabled":           false,
			"absRateThreshold":  0.0005,
			"minChangeAbs":      0.0003,
			"minNotifyInterval": "30m",
		},
	})

	v.SetDefault("longShortRatio", map[string]any{
		"enabled":              false,
		"pollIntervalSeconds":  300,
		"absThreshold":         80.0,
		"zscoreThreshold":      2.5,
		"zscoreWindow":         48,
		"velocityThresholdPct": 15.0,
		"minNotifyInterval":    "30m",
	})

	v.SetDefault("liquidation", map[string]any{
		"enabled":             false,
		"pollIntervalSeconds": 300,
		"absThresholdUsd":     1_000_000,
		"zscoreThreshold":     2.5,
		"zscoreWindow":        48,
		"imbalanceThreshold":  0.80,
		"minNotifyInterval":   "30m",
	})

	v.SetDefault("resonanceScorer", map[string]any{
		"enabled":         false,
		"windowSeconds":   300,
		"minDimensions":   2,
		"minScore":        55,
		"cooldownSeconds": 600,
	})

	v.SetDefault("storage", map[string]any{
		"databasePath":            "~/.local/share/kairos/kairos.db",
		"watchHintRetentionHours": 24.0,
		"watchHintScoreBoost":     0.5,
	})

	v.SetDefault("riskGate", map[string]any{
		"enabled":                true,
		"cooldownMinutes":        45,
		"windowStartHour":        18,
		"windowEndHour":          1,
		"timezone":               "Asia/Shanghai",
		"tradingBankrollUSD":     40.0,
		"maxLossUSD":             4,
		"enforceLeverageCap":     true,
		"maxMajorLeverage":       10.0,
		"maxAltLeverage":         5.0,
		"trancheBaseUSD":         10000.0,
		"trialBudgetMax":         3,
		"trialBudgetWindowHours": 24.0,
		"tiltReverseMinutes":     30,
		"churnConsecutiveStops":  2,
		"churnWindowMinutes":     60,
		"churnTicketCount":       3,
		"sizeEscalationMult":     1.5,
		"recentRiskSampleSize":   10,
	})
	v.SetDefault("opportunity", map[string]any{
		"enabled":              false,
		"shadowMode":           true,
		"maxTicketsPerSession": 3,
		"assumeSpreadOK":       false,
		"outcomeMaxAgeHours":   6,
		// Canonical §9: risk sizing is config-owned, not code constants.
		"riskBudgets": map[string]any{
			"alignedSpring": 0.75,
			"alignedSummer": 0.75,
			"alignedAutumn": 0.40,
			"counterTrend":  0.25,
			"mixedContext":  0.0,
			"noTrade":       0.0,
		},
		"maxLeverage":      5,
		"maxMajorLeverage": 10.0,
		"maxAltLeverage":   5.0,
		"trancheBaseUSD":   10000.0,
	})
	v.SetDefault("notice", map[string]any{
		"enabled":               false,
		"symbolCooldownMinutes": 240,
		"maxNoticesPerDay":      12,
		"eventDedupSeconds":     300,
		"eventCoalesceSeconds":  60,
		"suppressInsideBox":     true,
	})

	// MarketPulse defaults: disabled unless explicitly enabled. Shadow mode is
	// the safe first-run profile (compute + log, no Telegram policy change).
	v.SetDefault("marketPulse", map[string]any{
		"enabled":                 false,
		"shadowMode":              true,
		"snapshotIntervalSeconds": 5,
		"freshnessSeconds":        30,
		"maxLookupGapSeconds":     15,
		"warmupSeconds":           300,
		"historyRetentionSeconds": 900,
		// Coverage floor only: the snapshot already ignores stale symbols and
		// every alert reports its own coverage, so this needs to catch a blind
		// detector rather than enforce a quality bar. The old 0.80 turned a
		// handful of dead feeds into days of total silence.
		"minFreshRatio":   0.60,
		"minValidSymbols": 15,
		"noiseReturnPct":  0.08,
		// A blind detector must announce itself; silence is indistinguishable
		// from a calm market.
		"dataHealthAlertSeconds": 900,
		// Attention budget for market-wide interruptions (market_stress exempt).
		"maxAlertsPerDay": 6,
		"primarySymbols": []string{
			"BTC/USDT:USDT",
			"ETH/USDT:USDT",
		},
		"requirePrimaryConfirmation": true,
		// Z is recorded for enrichment; hard-gate off by default (P0 production lesson:
		// EWMA sigma often blocks real breadth moves). Enable after calibration.
		"volatility": map[string]any{
			"enabled":   false,
			"ewmaAlpha": 0.10,
			"floorPct":  0.03,
		},
		"impulse": map[string]any{
			// Raised from 0.65/0.18: at those levels 12 of 19 production alerts
			// fired on sub-0.25% median moves, which is noise for crypto perps
			// and the main source of alert fatigue.
			"minBreadth":                0.75,
			"minMedianReturnPct":        0.35,
			"minMedianZ":                1.5,
			"confirmationSamples":       3,
			"confirmationWindowSamples": 4,
		},
		"trend": map[string]any{
			"minBreadth":                0.60,
			"minMedianReturnPct":        0.45,
			"minPersistSeconds":         180,
			"confirmationSamples":       5,
			"confirmationWindowSamples": 6,
		},
		"stress": map[string]any{
			"minBreadth":         0.80,
			"minMedianReturnPct": 0.85,
			"minMedianZ":         2.5,
		},
		"decay": map[string]any{
			"enabled":            true,
			"maxBreadth":         0.50,
			"maxMedianReturnPct": 0.08,
			"persistSeconds":     60,
			"notify":             false,
			"quietResetSeconds":  60,
		},
		"leaders": map[string]any{
			"limit": 5,
		},
		"cooldownSeconds":               600,
		"stressCooldownSeconds":         900,
		"gateIndividualAlertsWhenQuiet": false, // Phase 3 switch; off in Phase 1
	})

	v.SetDefault("inPlay", map[string]any{
		"enabled":              false,
		"universeTopN":         150,
		"scanIntervalMinutes":  5,
		"prefilterLimit":       20,
		"concurrency":          4,
		"minQuoteVol24h":       15_000_000.0,
		"minOIUSD":             5_000_000.0,
		"rvolMin":              2.8,
		"rs15mMinPct":          2.2,
		"rs1hMinPct":           3.5,
		"oiDeltaMinPct":        3.0,
		"maxTier1PerScan":      2,
		"maxTier2PerScan":      4,
		"tier1CooldownMinutes": 120,
		"tier2CooldownMinutes": 60,
		"tier1MaxPerDay":       12,
	})
}
