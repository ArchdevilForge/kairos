package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestLoadString_Defaults(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatalf("LoadString empty: %v", err)
	}
	if cfg.Exchange != "bybit" {
		t.Fatalf("exchange: got %q want bybit", cfg.Exchange)
	}
	if cfg.DataManager.TopSymbols != 30 {
		t.Fatalf("topSymbols: got %d want 30", cfg.DataManager.TopSymbols)
	}
	if cfg.Exchanges.Primary != "bybit" {
		t.Fatalf("primary: got %q want bybit", cfg.Exchanges.Primary)
	}
	if len(cfg.DataManager.Exchanges) != 1 || cfg.DataManager.Exchanges[0] != "bybit" {
		t.Fatalf("dataManager.exchanges: got %v want [bybit]", cfg.DataManager.Exchanges)
	}
}

func TestLoadString_Override(t *testing.T) {
	t.Parallel()
	yaml := `
exchange: binance
dataManager:
  topSymbols: 200
`
	cfg, err := LoadString(yaml)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Exchange != "binance" {
		t.Fatalf("exchange: got %q", cfg.Exchange)
	}
	if cfg.DataManager.TopSymbols != 200 {
		t.Fatalf("topSymbols: got %d", cfg.DataManager.TopSymbols)
	}
	// Legacy alias must propagate to both authorities.
	if cfg.Exchanges.Primary != "binance" {
		t.Fatalf("primary should follow legacy exchange alias, got %q", cfg.Exchanges.Primary)
	}
	if len(cfg.DataManager.Exchanges) != 1 || cfg.DataManager.Exchanges[0] != "binance" {
		t.Fatalf("dataManager.exchanges should follow legacy alias, got %v", cfg.DataManager.Exchanges)
	}
}

func TestLoad_FromFile(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte("exchange: bybit\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Exchange != "bybit" || cfg.Exchanges.Primary != "bybit" {
		t.Fatalf("exchange: got %q primary %q", cfg.Exchange, cfg.Exchanges.Primary)
	}
}

func TestLoadEnvOverrides(t *testing.T) {
	cfg, err := LoadString("exchange: okx")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TELEGRAM_BOT_TOKEN", "tok")
	t.Setenv("TELEGRAM_CHAT_ID", "-100")
	t.Setenv("DINGTALK_WEBHOOK_URL", "https://oapi.dingtalk.com/robot/send?access_token=x")
	t.Setenv("DINGTALK_SECRET", "SECxyz")
	LoadEnvOverrides(cfg)
	if cfg.Telegram.BotToken != "tok" {
		t.Fatalf("token: %q", cfg.Telegram.BotToken)
	}
	if cfg.Telegram.ChatID != "-100" {
		t.Fatalf("chat: %q", cfg.Telegram.ChatID)
	}
	if cfg.DingTalk.WebhookURL == "" || cfg.DingTalk.Secret != "SECxyz" {
		t.Fatalf("dingtalk env: %+v", cfg.DingTalk)
	}
}

func TestSecretsNeverSerialized(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	cfg.Telegram.BotToken = "super-secret-token"
	cfg.Telegram.ChatID = "-1001234"
	cfg.DingTalk.WebhookURL = "https://oapi.dingtalk.com/robot/send?access_token=tok"
	cfg.DingTalk.Secret = "SECsecret"

	jsonOut, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	yamlOut, err := yaml.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"super-secret-token", "-1001234", "access_token=tok", "SECsecret"} {
		if strings.Contains(string(jsonOut), leak) {
			t.Fatalf("JSON serialization leaks secret %q", leak)
		}
		if strings.Contains(string(yamlOut), leak) {
			t.Fatalf("YAML serialization leaks secret %q", leak)
		}
	}
}

func TestValidate_RejectsBrokenConfigs(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		yaml string
		want string
	}{
		{
			name: "primary not in realtime set",
			yaml: "exchanges:\n  primary: binance\ndataManager:\n  exchanges: [okx]\n",
			want: "must be included in dataManager.exchanges",
		},
		{
			name: "unknown exchange",
			yaml: "exchange: kraken\n",
			want: "not a supported exchange",
		},
		{
			name: "bad severity",
			yaml: "alertPolicy:\n  enabled: true\n  minSeverity: CRITICAL\n",
			want: "minSeverity",
		},
		{
			name: "empty allow list while enabled",
			yaml: "alertPolicy:\n  enabled: true\n  allowedEventTypes: []\n",
			want: "allowedEventTypes must not be empty",
		},
		{
			name: "resonance enabled but not allowed",
			yaml: "resonanceScorer:\n  enabled: true\nalertPolicy:\n  enabled: true\n  allowedEventTypes: [\"price_velocity\"]\n",
			want: "lacks \"resonance\"",
		},
		{
			name: "market pulse ratio out of range",
			yaml: "marketPulse:\n  enabled: true\n  minFreshRatio: 1.5\n",
			want: "minFreshRatio",
		},
		{
			name: "confirmation samples exceed window",
			yaml: "marketPulse:\n  enabled: true\n  impulse:\n    confirmationSamples: 5\n    confirmationWindowSamples: 4\n",
			want: "confirmationSamples",
		},
		{
			name: "retention below fixed trend window",
			yaml: "marketPulse:\n  enabled: true\n  historyRetentionSeconds: 120\n",
			want: "historyRetentionSeconds",
		},
		{
			name: "okx ws endpoint without scheme",
			yaml: "exchanges:\n  wsEndpoints:\n    okx: \"ws.okx.com:443/ws/v5/public\"\n",
			want: "must start with ws:// or wss://",
		},
		{
			name: "okx ws endpoint with scheme but no host",
			yaml: "exchanges:\n  wsEndpoints:\n    okx: \"wss://\"\n",
			want: "must include a host",
		},
		{
			name: "okx ws endpoint with wrong scheme",
			yaml: "exchanges:\n  wsEndpoints:\n    okx: \"https://ws.okx.com/ws/v5/public\"\n",
			want: "must start with ws:// or wss://",
		},
		{
			name: "bybit ws endpoint without scheme",
			yaml: "exchanges:\n  wsEndpoints:\n    bybit: \"stream.bybit.com/v5/public/linear\"\n",
			want: "must start with ws:// or wss://",
		},
		{
			name: "bybit ws endpoint with scheme but no host",
			yaml: "exchanges:\n  wsEndpoints:\n    bybit: \"wss://\"\n",
			want: "must include a host",
		},
		{
			name: "bybit ws endpoint with wrong scheme",
			yaml: "exchanges:\n  wsEndpoints:\n    bybit: \"https://stream.bybit.com/v5/public/linear\"\n",
			want: "must start with ws:// or wss://",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadString(tc.yaml)
			if err == nil {
				t.Fatalf("expected validation error containing %q, got nil", tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err.Error(), tc.want)
			}
		})
	}
}

// The OKX WS endpoint is config-owned so a future retire notice is a config
// change; unset must fall through to the port-443 adapter default.
func TestLoadString_OKXWSEndpointOverride(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatalf("LoadString empty: %v", err)
	}
	if cfg.Exchanges.WSEndpoints.OKX != "" {
		t.Fatalf("wsEndpoints.okx default: got %q, want empty (adapter default)", cfg.Exchanges.WSEndpoints.OKX)
	}

	custom := "wss://ws.okx.com:443/ws/v5/public"
	cfg, err = LoadString("exchanges:\n  wsEndpoints:\n    okx: " + custom + "\n")
	if err != nil {
		t.Fatalf("LoadString override: %v", err)
	}
	if cfg.Exchanges.WSEndpoints.OKX != custom {
		t.Fatalf("wsEndpoints.okx override: got %q, want %q", cfg.Exchanges.WSEndpoints.OKX, custom)
	}
}

func TestLoadString_BybitWSEndpointOverride(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatalf("LoadString empty: %v", err)
	}
	if cfg.Exchanges.WSEndpoints.Bybit != "" {
		t.Fatalf("wsEndpoints.bybit default: got %q, want empty (adapter default)", cfg.Exchanges.WSEndpoints.Bybit)
	}

	custom := "wss://stream-testnet.bybit.com/v5/public/linear"
	cfg, err = LoadString("exchanges:\n  wsEndpoints:\n    bybit: " + custom + "\n")
	if err != nil {
		t.Fatalf("LoadString override: %v", err)
	}
	if cfg.Exchanges.WSEndpoints.Bybit != custom {
		t.Fatalf("wsEndpoints.bybit override: got %q, want %q", cfg.Exchanges.WSEndpoints.Bybit, custom)
	}
}

func TestValidate_AggregatesAllProblems(t *testing.T) {
	t.Parallel()
	_, err := LoadString("exchange: kraken\ndataManager:\n  topSymbols: -1\n  dedupWindowSeconds: -1\n")
	if err == nil {
		t.Fatal("expected error")
	}
	for _, want := range []string{"kraken", "topSymbols", "dedupWindowSeconds"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("aggregated error missing %q: %v", want, err)
		}
	}
}

func TestLoad_MissingFile(t *testing.T) {
	t.Parallel()
	_, err := Load("/nonexistent/kairos/config.yaml")
	if err == nil {
		t.Fatal("expected error for missing file")
	}
}

func TestLoadString_DefaultsLiquidityWeight(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	lw := cfg.AlertPolicy.LiquidityWeight
	if !lw.Enabled || lw.MinWeight != 0.5 {
		t.Fatalf("defaults: enabled=%v minWeight=%v", lw.Enabled, lw.MinWeight)
	}
	if len(lw.MajorSymbols) != 2 {
		t.Fatalf("majorSymbols: %v", lw.MajorSymbols)
	}
}

func TestLoadString_DefaultsMarketPulse(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	mp := cfg.MarketPulse
	if mp.Enabled {
		t.Fatal("marketPulse.enabled default should be false")
	}
	if !mp.ShadowMode {
		t.Fatal("shadowMode default should be true")
	}
	if mp.MinValidSymbols != 15 {
		t.Fatalf("minValidSymbols=%d", mp.MinValidSymbols)
	}
	if mp.Impulse.MinBreadth != 0.75 {
		t.Fatalf("impulse.minBreadth=%v", mp.Impulse.MinBreadth)
	}
	if mp.Impulse.MinMedianReturnPct != 0.35 {
		t.Fatalf("impulse.minMedianReturnPct=%v", mp.Impulse.MinMedianReturnPct)
	}
	if mp.DataHealthAlertSeconds != 900 {
		t.Fatalf("dataHealthAlertSeconds=%d", mp.DataHealthAlertSeconds)
	}
	if mp.MaxAlertsPerDay != 6 {
		t.Fatalf("maxAlertsPerDay=%d", mp.MaxAlertsPerDay)
	}
	if mp.MinFreshRatio != 0.60 {
		t.Fatalf("minFreshRatio=%v", mp.MinFreshRatio)
	}
	if mp.GateIndividualAlertsWhenQuiet {
		t.Fatal("gate should be off by default in Phase 1")
	}
}

func TestLoadString_DefaultsRiskGate(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	rg := cfg.RiskGate
	if !rg.Enabled {
		t.Fatal("riskGate.enabled default should be true")
	}
	if rg.CooldownMinutes != 45 {
		t.Fatalf("cooldownMinutes=%d", rg.CooldownMinutes)
	}
	if rg.WindowStartHour != 18 || rg.WindowEndHour != 1 {
		t.Fatalf("window=%d..%d", rg.WindowStartHour, rg.WindowEndHour)
	}
	if rg.MaxLossUSD != 4 {
		t.Fatalf("maxLossUSD=%v", rg.MaxLossUSD)
	}
}

func TestLoadString_MarketPulseOverride(t *testing.T) {
	t.Parallel()
	yaml := `
marketPulse:
  enabled: true
  shadowMode: true
  minValidSymbols: 12
  impulse:
    minBreadth: 0.7
`
	cfg, err := LoadString(yaml)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.MarketPulse.Enabled || !cfg.MarketPulse.ShadowMode {
		t.Fatalf("enabled/shadow: %+v", cfg.MarketPulse)
	}
	if cfg.MarketPulse.MinValidSymbols != 12 {
		t.Fatalf("minValidSymbols=%d", cfg.MarketPulse.MinValidSymbols)
	}
	if cfg.MarketPulse.Impulse.MinBreadth != 0.7 {
		t.Fatalf("minBreadth=%v", cfg.MarketPulse.Impulse.MinBreadth)
	}
}

func TestLoad_ExampleConfigAlignsWithTypes(t *testing.T) {
	t.Parallel()
	cfg, err := Load(filepath.Join("..", "..", "config", "config.yaml.example"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LongShortRatio.Enabled || cfg.Liquidation.Enabled || cfg.ResonanceScorer.Enabled {
		t.Fatalf("detector sections: ls=%v liq=%v res=%v",
			cfg.LongShortRatio.Enabled, cfg.Liquidation.Enabled, cfg.ResonanceScorer.Enabled)
	}
	wantTypes := map[string]bool{
		"price_velocity": true,
		"resonance":      true,
		"market_impulse": true,
		"market_trend":   true,
		"market_stress":  true,
		"market_decay":   true,
	}
	if len(cfg.AlertPolicy.AllowedEventTypes) != len(wantTypes) {
		t.Fatalf("allowedEventTypes: %v", cfg.AlertPolicy.AllowedEventTypes)
	}
	for _, tpe := range cfg.AlertPolicy.AllowedEventTypes {
		if !wantTypes[tpe] {
			t.Fatalf("unexpected allowedEventType %q in %v", tpe, cfg.AlertPolicy.AllowedEventTypes)
		}
	}
	if !cfg.AlertPolicy.LiquidityWeight.Enabled || cfg.AlertPolicy.LiquidityWeight.MinWeight != 0.5 {
		t.Fatalf("liquidityWeight: enabled=%v minWeight=%v",
			cfg.AlertPolicy.LiquidityWeight.Enabled, cfg.AlertPolicy.LiquidityWeight.MinWeight)
	}
	if len(cfg.AlertPolicy.LiquidityWeight.MajorSymbols) < 2 {
		t.Fatalf("majorSymbols: %v", cfg.AlertPolicy.LiquidityWeight.MajorSymbols)
	}
	if cfg.Exchanges.Primary != "bybit" {
		t.Fatalf("example exchanges.primary: got %q want bybit", cfg.Exchanges.Primary)
	}
	if len(cfg.DataManager.Exchanges) != 1 || cfg.DataManager.Exchanges[0] != "bybit" {
		t.Fatalf("example dataManager.exchanges: got %v want [bybit]", cfg.DataManager.Exchanges)
	}
	// Example keeps marketPulse disabled (Phase 1 opt-in).
	if cfg.MarketPulse.Enabled {
		t.Fatal("example marketPulse.enabled should be false")
	}
	if !cfg.MarketPulse.ShadowMode {
		t.Fatal("example marketPulse.shadowMode should be true")
	}
}

func TestOpportunity_RiskBudgetDefaults(t *testing.T) {
	t.Parallel()
	cfg, err := LoadString("")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{
		"alignedSpring": 0.75,
		"alignedSummer": 0.75,
		"alignedAutumn": 0.40,
		"counterTrend":  0.25,
		"mixedContext":  0.0,
		"noTrade":       0.0,
	}
	for k, v := range want {
		if got := cfg.Opportunity.RiskBudgets[k]; got != v {
			t.Fatalf("opportunity.riskBudgets.%s: got %v want %v", k, got, v)
		}
	}
	if cfg.Opportunity.MaxLeverage != 5 {
		t.Fatalf("opportunity.maxLeverage: got %v want 5", cfg.Opportunity.MaxLeverage)
	}
}

func TestOpportunity_RiskBudgetOverride(t *testing.T) {
	t.Parallel()
	yaml := `
opportunity:
  riskBudgets:
    counterTrend: 0.10
    alignedAutumn: 0.30
  maxLeverage: 3
`
	cfg, err := LoadString(yaml)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Opportunity.RiskBudgets["counterTrend"]; got != 0.10 {
		t.Fatalf("counterTrend: got %v want 0.10", got)
	}
	if got := cfg.Opportunity.RiskBudgets["alignedAutumn"]; got != 0.30 {
		t.Fatalf("alignedAutumn: got %v want 0.30", got)
	}
	// Unset keys keep the viper default (merge, not replace).
	if got := cfg.Opportunity.RiskBudgets["alignedSpring"]; got != 0.75 {
		t.Fatalf("alignedSpring: got %v want default 0.75", got)
	}
	if cfg.Opportunity.MaxLeverage != 3 {
		t.Fatalf("maxLeverage: got %v want 3", cfg.Opportunity.MaxLeverage)
	}
}

func TestValidate_RejectsNegativeRiskBudget(t *testing.T) {
	t.Parallel()
	_, err := LoadString("opportunity:\n  riskBudgets:\n    counterTrend: -0.1\n")
	if err == nil {
		t.Fatal("negative risk budget must fail validation")
	}
}

func TestLoadString_IgnoresLegacyWatchHintKeys(t *testing.T) {
	yamlCfg := `
storage:
  databasePath: "/tmp/kairos.db"
  watchHintsPath: "/tmp/watch-hints.jsonl"
  watchHintRetentionHours: 48
  watchHintScoreBoost: 1.25
`
	cfg, err := LoadString(yamlCfg)
	if err != nil {
		t.Fatalf("LoadString with legacy watch hint keys failed: %v", err)
	}
	if cfg.Storage.DatabasePath != "/tmp/kairos.db" {
		t.Fatalf("storage.databasePath: got %q want /tmp/kairos.db", cfg.Storage.DatabasePath)
	}
}
