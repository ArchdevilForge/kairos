package notify

import (
	"strings"
	"testing"

	"github.com/ArchdevilForge/kairos/internal/types"
)

func TestFormatDefaultEvent_Parity(t *testing.T) {
	t.Parallel()
	ev := types.AlertEvent{
		Event:     "price_velocity",
		Symbol:    "BTC/USDT:USDT",
		Price:     65000.5,
		ChangePct: 2.35,
		Condition: "return_60s >= 2%",
		Exchange:  "binance",
		Severity:  types.SeverityHigh,
		Timestamp: "2026-06-27T12:34:56Z",
	}

	tg := formatEvent(ev)
	dtTitle, dtBody := formatDingTalkEvent(ev)

	if dtTitle != "[高] BTC 价格异动" {
		t.Fatalf("unexpected dingtalk title: %q", dtTitle)
	}
	wantTG := strings.Join([]string{
		"<b>[高] BTC 价格异动</b>",
		"<b>非指令</b> " + manualFooter,
		"<b>价/变</b>: 65000.50 / +2.35% | 12:34 UTC",
		"<b>触发</b>: return_60s &gt;= 2%",
		"<b>交易所</b>: binance",
	}, "\n")
	if tg != wantTG {
		t.Fatalf("telegram mismatch:\ngot:\n%s\nwant:\n%s", tg, wantTG)
	}
	wantDT := strings.Join([]string{
		"### [高] BTC 价格异动",
		"**非指令** " + manualFooter,
		"**价/变**: 65000.50 / +2.35% | 12:34 UTC",
		"**触发**: return_60s >= 2%",
		"**交易所**: binance",
	}, "\n\n")
	if dtBody != wantDT {
		t.Fatalf("dingtalk mismatch:\ngot:\n%s\nwant:\n%s", dtBody, wantDT)
	}

	// Unknown event without Exchange omits 交易所 line.
	unknown := types.AlertEvent{
		Event:     "custom_signal",
		Symbol:    "ETH/USDT",
		Price:     3100,
		ChangePct: -1.5,
		Condition: "custom",
		Severity:  types.SeverityLow,
		Timestamp: "2026-06-27T01:02:03Z",
	}
	tgUnknown := formatEvent(unknown)
	_, dtUnknown := formatDingTalkEvent(unknown)
	for name, out := range map[string]string{"telegram": tgUnknown, "dingtalk": dtUnknown} {
		if !strings.Contains(out, "custom_signal") || strings.Contains(out, "交易所") {
			t.Fatalf("%s unknown event mismatch:\n%s", name, out)
		}
	}
}

func TestFormatResonance_AllDimensions(t *testing.T) {
	t.Parallel()
	ev := types.AlertEvent{
		Event:     "resonance",
		Symbol:    "BTC/USDT:USDT",
		Severity:  types.SeverityHigh,
		Timestamp: "2026-06-27T12:34:00Z",
		Data: map[string]any{
			"signal_score":    88.0,
			"dimension_count": 6,
			"dimensions": []any{
				"price_velocity", "volume_spike", "open_interest_change",
				"funding_rate_anomaly", "long_short_ratio", "liquidation", "unknown_dim",
			},
			"price_velocity_data":       map[string]any{"change_pct": 1.2, "window_seconds": 30},
			"volume_spike_data":         map[string]any{"ratio": 4.5},
			"open_interest_change_data": map[string]any{"change_pct": 6.0},
			"funding_rate_anomaly_data": map[string]any{"funding_rate": 0.001},
			"long_short_ratio_data":     map[string]any{"long_rate": 60, "short_rate": 40},
			"liquidation_data":          map[string]any{"total_liquidation_millions": 12.3},
		},
	}

	tg := formatEvent(ev)
	dtTitle, dtBody := formatDingTalkEvent(ev)

	if dtTitle != "[高] BTC 信号质量=88" {
		t.Fatalf("dingtalk title=%q", dtTitle)
	}
	for name, out := range map[string]string{"telegram": tg, "dingtalk": dtBody} {
		for _, want := range []string{"信号质量=88", "6个 | 12:34 UTC", "价格异动: 1.2% / 30s", "成交量异动: 4.5x", "持仓量异动: 6%", "资金费率异动: 0.001", "多空比异动: 多60% / 空40%", "爆仓异动: $12.3M", "unknown_dim"} {
			if !strings.Contains(out, want) {
				t.Fatalf("%s missing %q in:\n%s", name, want, out)
			}
		}
	}
	// Verify channel-specific list prefixes.
	if !strings.Contains(tg, "\n  ▸ 价格异动: 1.2% / 30s") {
		t.Fatalf("telegram should use ▸ list prefix:\n%s", tg)
	}
	if !strings.Contains(dtBody, "\n\n- 价格异动: 1.2% / 30s\n- 成交量异动: 4.5x") {
		t.Fatalf("dingtalk should use - bullet list:\n%s", dtBody)
	}
}

func TestFormatLiquidationAndLongShort(t *testing.T) {
	t.Parallel()
	liqEv := types.AlertEvent{
		Event:     "liquidation",
		Symbol:    "ETH/USDT:USDT",
		Severity:  types.SeverityMedium,
		Timestamp: "2026-06-27T01:02:00Z",
		Data: map[string]any{
			"total_liquidation_millions": 5.5,
			"long_liquidation_pct":       70,
			"short_liquidation_pct":      30,
			"reason":                     "zscore spike",
			"zscore":                     3.2,
		},
	}
	tgLiq := formatEvent(liqEv)
	dtLiqTitle, dtLiqBody := formatDingTalkEvent(liqEv)
	if dtLiqTitle != "[中] ETH 爆仓异动" {
		t.Fatalf("dingtalk liq title=%q", dtLiqTitle)
	}
	for name, out := range map[string]string{"telegram": tgLiq, "dingtalk": dtLiqBody} {
		if !strings.Contains(out, "$5.5M | Z=3.2 | 01:02 UTC") || !strings.Contains(out, "70% / 30%") || !strings.Contains(out, "zscore spike") {
			t.Fatalf("%s liquidation mismatch:\n%s", name, out)
		}
	}

	lsEv := types.AlertEvent{
		Event:     "long_short_ratio",
		Symbol:    "SOL/USDT:USDT",
		Severity:  types.SeverityLow,
		Timestamp: "2026-06-27T23:59:00Z",
		Data: map[string]any{
			"long_rate": 55, "short_rate": 45, "ls_ratio": 1.22,
			"reason": "extreme", "zscore": 2.1,
		},
	}
	tgLS := formatEvent(lsEv)
	dtLSTitle, dtLSBody := formatDingTalkEvent(lsEv)
	if dtLSTitle != "[低] SOL 多空比异动" {
		t.Fatalf("dingtalk ls title=%q", dtLSTitle)
	}
	for name, out := range map[string]string{"telegram": tgLS, "dingtalk": dtLSBody} {
		if !strings.Contains(out, "55% / 45% (比=1.22) | Z=2.1 | 23:59 UTC") || !strings.Contains(out, "extreme") {
			t.Fatalf("%s long/short mismatch:\n%s", name, out)
		}
	}
}

func TestFormatTimestampAndField(t *testing.T) {
	t.Parallel()
	if got := formatTimestamp("2026-06-27T01:02:03+00:00"); got != "01:02" {
		t.Fatalf("iso ts: %q", got)
	}
	if got := formatTimestamp("1234567890"); got != "12345" {
		t.Fatalf("short fallback: %q", got)
	}
	m := map[string]any{"x": nil}
	if formatField(m, "x", "?") != "?" || formatField(m, "missing", "-") != "-" {
		t.Fatal("formatField fallback")
	}
	if formatField(map[string]any{"n": 42}, "n", "?") != "42" {
		t.Fatal("formatField value")
	}
}

func TestEventNameAndSeverityZh(t *testing.T) {
	t.Parallel()
	if eventNameZh("resonance") != "多维度共振" {
		t.Fatal("eventNameZh")
	}
	if eventNameZh("custom_event") != "custom_event" {
		t.Fatal("unknown event")
	}
	if severityZh("HIGH") != "高" || severityZh("UNKNOWN") != "UNKNOWN" {
		t.Fatal("severityZh")
	}
}

func TestFormatResonance_NilData(t *testing.T) {
	t.Parallel()
	ev := types.AlertEvent{
		Event:     "resonance",
		Symbol:    "BTC",
		Severity:  types.SeverityHigh,
		Timestamp: "00:00",
	}
	tg := formatEvent(ev)
	_, dt := formatDingTalkEvent(ev)
	for name, out := range map[string]string{"telegram": tg, "dingtalk": dt} {
		if !strings.Contains(out, "信号质量=0") {
			t.Fatalf("%s nil data: %s", name, out)
		}
	}
}

func TestFormatLiquidation_NilReason(t *testing.T) {
	t.Parallel()
	for _, data := range []map[string]any{nil, {}, {"zscore": nil}} {
		ev := types.AlertEvent{
			Event:     "liquidation",
			Symbol:    "BTC",
			Severity:  types.SeverityHigh,
			Timestamp: "00:00",
			Data:      data,
		}
		tg := formatEvent(ev)
		_, dt := formatDingTalkEvent(ev)
		for name, out := range map[string]string{"telegram": tg, "dingtalk": dt} {
			if strings.Contains(out, "<nil>") || strings.Contains(out, "&lt;nil&gt;") {
				t.Fatalf("%s nil zscore/reason must not leak nil:\n%s", name, out)
			}
			if !strings.Contains(out, "原因") {
				t.Fatalf("%s missing 原因:\n%s", name, out)
			}
		}
	}
}

func TestFormatMarketPulse_ImpulseAndDegradedCoverage(t *testing.T) {
	t.Parallel()
	btc := 0.31
	eth := 0.37
	ev := types.AlertEvent{
		Event:     "market_impulse",
		Symbol:    "MARKET",
		Severity:  types.SeverityHigh,
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":             "up",
			"state_from":            "QUIET",
			"state_to":              "IMPULSE_UP",
			"median_return_60s_pct": 0.23,
			"breadth":               0.76,
			"advancers":             22,
			"valid_symbols":         24,
			"universe_size":         30,
			"coverage":              0.80,
			"median_z_60s":          1.82,
			"btc_return_pct":        btc,
			"eth_return_pct":        eth,
			"leaders":               []string{"SOL/USDT:USDT", "DOGE/USDT:USDT"},
		},
	}

	tg := formatEvent(ev)
	dtTitle, dtBody := formatDingTalkEvent(ev)

	if dtTitle != "[启动] 市场向上启动" {
		t.Fatalf("dingtalk title=%q", dtTitle)
	}
	for name, text := range map[string]string{"telegram": tg, "dingtalk": dtBody} {
		for _, want := range []string{
			"市场向上启动",
			"仅供人工判断",
			"不自动交易",
			"QUIET",
			"IMPULSE_UP",
			"样本覆盖：24 / 30（80%）",
			"SOL",
			"DOGE",
			"打开盘面观察",
		} {
			if !strings.Contains(text, want) {
				t.Fatalf("%s missing %q in:\n%s", name, want, text)
			}
		}
		// Forbidden trading language.
		for _, bad := range []string{"开多", "开空", "买入", "卖出", "必涨"} {
			if strings.Contains(text, bad) {
				t.Fatalf("%s forbidden %q in %s", name, bad, text)
			}
		}
	}

	// Verify channel-specific movers list formatting.
	if !strings.Contains(tg, "领涨：\nSOL\nDOGE\n结论：") {
		t.Fatalf("telegram movers should be plain lines:\n%s", tg)
	}
	if !strings.Contains(dtBody, "领涨：\n\n- SOL\n- DOGE\n\n结论：") {
		t.Fatalf("dingtalk movers should be blank-line-separated bullet list:\n%s", dtBody)
	}

	// Full coverage (>= 0.99) omits 样本覆盖 on both channels.
	ev.Data["coverage"] = 1.0
	if strings.Contains(formatEvent(ev), "样本覆盖") {
		t.Fatalf("telegram should omit full coverage")
	}
	if _, dtFull := formatDingTalkEvent(ev); strings.Contains(dtFull, "样本覆盖") {
		t.Fatalf("dingtalk should omit full coverage")
	}
}

func TestFormatMarketPulse_TrendStressDecay(t *testing.T) {
	t.Parallel()
	trendEv := types.AlertEvent{
		Event:     "market_trend",
		Severity:  types.SeverityMedium,
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":              "up",
			"state_from":             "IMPULSE_UP",
			"state_to":               "TRENDING_UP",
			"median_return_300s_pct": 0.61,
			"breadth":                0.69,
			"leaders":                []string{"SOL/USDT:USDT"},
		},
	}
	for name, out := range map[string]string{"telegram": formatEvent(trendEv), "dingtalk": func() string { _, b := formatDingTalkEvent(trendEv); return b }()} {
		if !strings.Contains(out, "趋势确认") || !strings.Contains(out, "强于市场") {
			t.Fatalf("%s trend: %s", name, out)
		}
	}

	stressEv := types.AlertEvent{
		Event:     "market_stress",
		Severity:  types.SeverityHigh,
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":             "down",
			"state_from":            "TRENDING_UP",
			"state_to":              "STRESS_DOWN",
			"median_return_60s_pct": -0.48,
			"breadth":               0.86,
			"decliners":             25,
			"valid_symbols":         29,
			"median_z_60s":          -3.12,
			"laggards":              []string{"SUI/USDT:USDT"},
		},
	}
	for name, out := range map[string]string{"telegram": formatEvent(stressEv), "dingtalk": func() string { _, b := formatDingTalkEvent(stressEv); return b }()} {
		if !strings.Contains(out, "快速下跌") || !strings.Contains(out, "系统性快速波动") {
			t.Fatalf("%s stress: %s", name, out)
		}
	}

	decayEv := types.AlertEvent{
		Event:     "market_decay",
		Severity:  types.SeverityLow,
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":             "up",
			"state_from":            "TRENDING_UP",
			"state_to":              "DECAY",
			"median_return_60s_pct": 0.02,
			"breadth":               0.25,
			"advancers":             7,
			"valid_symbols":         28,
		},
	}
	for name, out := range map[string]string{"telegram": formatEvent(decayEv), "dingtalk": func() string { _, b := formatDingTalkEvent(decayEv); return b }()} {
		if !strings.Contains(out, "市场趋势衰减") || !strings.Contains(out, "继续盯盘价值下降") {
			t.Fatalf("%s decay: %s", name, out)
		}
	}
}

func TestFormatDataHealth_StaleAndRecovered(t *testing.T) {
	t.Parallel()
	staleEv := types.AlertEvent{
		Event:     "market_data_stale",
		Timestamp: "2026-07-25T08:15:00Z",
		Data: map[string]any{
			"outage_seconds":  300.0,
			"valid_symbols":   4,
			"universe_size":   20,
			"coverage":        0.2,
			"gate_reason":     "ws_stale <50% & reconnect",
			"min_valid":       10,
			"min_fresh_ratio": 0.5,
		},
	}
	tgStale := formatEvent(staleEv)
	dtStaleTitle, dtStaleBody := formatDingTalkEvent(staleEv)

	if dtStaleTitle != "[告警] 大盘检测器数据不足" {
		t.Fatalf("dingtalk stale title=%q", dtStaleTitle)
	}
	for name, out := range map[string]string{"telegram": tgStale, "dingtalk": dtStaleBody} {
		for _, want := range []string{
			"[告警] 大盘检测器数据不足",
			"已持续：约 5 分钟，期间不会产生大盘告警",
			"样本：4 / 20（覆盖率 20%，要求 ≥10 且 ≥50%）",
			"08:15 UTC",
		} {
			if !strings.Contains(out, want) {
				t.Fatalf("%s stale missing %q in:\n%s", name, want, out)
			}
		}
		if strings.Contains(out, manualFooter) {
			t.Fatalf("%s operational health notice must not carry trading footer:\n%s", name, out)
		}
	}
	if !strings.Contains(tgStale, "原因：ws_stale &lt;50% &amp; reconnect") {
		t.Fatalf("telegram stale should escape gate_reason once:\n%s", tgStale)
	}
	if !strings.Contains(dtStaleBody, "原因：ws_stale <50% & reconnect") {
		t.Fatalf("dingtalk stale should keep raw gate_reason:\n%s", dtStaleBody)
	}

	recoveredEv := types.AlertEvent{
		Event:     "market_data_recovered",
		Timestamp: "2026-07-25T08:25:00Z",
		Data: map[string]any{
			"outage_seconds": 600.0,
			"valid_symbols":  20,
			"universe_size":  20,
			"coverage":       1.0,
		},
	}
	tgRec := formatEvent(recoveredEv)
	dtRecTitle, dtRecBody := formatDingTalkEvent(recoveredEv)

	if dtRecTitle != "[恢复] 大盘检测器数据已恢复" {
		t.Fatalf("dingtalk recovered title=%q", dtRecTitle)
	}
	for name, out := range map[string]string{"telegram": tgRec, "dingtalk": dtRecBody} {
		for _, want := range []string{
			"[恢复] 大盘检测器数据已恢复",
			"中断时长：约 10 分钟",
			"当前样本：20 / 20（覆盖率 100%）",
			"08:25 UTC",
		} {
			if !strings.Contains(out, want) {
				t.Fatalf("%s recovered missing %q in:\n%s", name, want, out)
			}
		}
		if strings.Contains(out, manualFooter) {
			t.Fatalf("%s recovered notice must not carry trading footer:\n%s", name, out)
		}
	}
}

func TestFormatHTMLEscaping_SinglePassAndNoLeakToDingTalk(t *testing.T) {
	t.Parallel()
	// 1. Special characters in Severity on market_pulse must be escaped once
	//    in Telegram (not double-escaped) and unescaped in DingTalk.
	mpEv := types.AlertEvent{
		Event:     "market_impulse",
		Symbol:    "MARKET",
		Severity:  types.Severity("HIGH<A&B>"),
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"direction":             "up",
			"median_return_60s_pct": 0.25,
			"breadth":               0.8,
			"advancers":             16,
			"valid_symbols":         20,
		},
	}
	tgMP := formatEvent(mpEv)
	_, dtMP := formatDingTalkEvent(mpEv)

	if !strings.Contains(tgMP, "12:00 UTC | [HIGH&lt;A&amp;B&gt;]") {
		t.Fatalf("telegram market_pulse severity must be single-escaped:\n%s", tgMP)
	}
	if strings.Contains(tgMP, "&amp;lt;") || strings.Contains(tgMP, "&amp;amp;") {
		t.Fatalf("telegram market_pulse double-escaped severity:\n%s", tgMP)
	}
	if !strings.Contains(dtMP, "12:00 UTC | [HIGH<A&B>]") {
		t.Fatalf("dingtalk market_pulse severity should remain raw:\n%s", dtMP)
	}
	if strings.Contains(dtMP, "&lt;") || strings.Contains(dtMP, "<b>") {
		t.Fatalf("dingtalk market_pulse leaked HTML:\n%s", dtMP)
	}

	// 2. Special characters in resonance dimension names and values must be
	//    escaped in Telegram and kept raw in DingTalk.
	resEv := types.AlertEvent{
		Event:     "resonance",
		Symbol:    "BTC<1&2>/USDT:USDT",
		Severity:  types.Severity("SEV<X&Y>"),
		Timestamp: "2026-07-25T12:00:00Z",
		Data: map[string]any{
			"signal_score":    90.0,
			"dimension_count": 2,
			"dimensions":      []string{"price_velocity", "custom<dim&1>"},
			"price_velocity_data": map[string]any{
				"change_pct":     "<1.5&2>",
				"window_seconds": "60<s&>",
			},
		},
	}
	tgRes := formatEvent(resEv)
	dtResTitle, dtResBody := formatDingTalkEvent(resEv)

	for _, want := range []string{
		"<b>[SEV&lt;X&amp;Y&gt;] BTC&lt;1&amp;2&gt; 信号质量=90</b>",
		"  ▸ 价格异动: &lt;1.5&amp;2&gt;% / 60&lt;s&amp;&gt;s",
		"  ▸ custom&lt;dim&amp;1&gt;",
	} {
		if !strings.Contains(tgRes, want) {
			t.Fatalf("telegram resonance missing single-escaped %q in:\n%s", want, tgRes)
		}
	}
	if strings.Contains(tgRes, "&amp;lt;") || strings.Contains(tgRes, "&amp;amp;") {
		t.Fatalf("telegram resonance double-escaped:\n%s", tgRes)
	}
	if dtResTitle != "[SEV<X&Y>] BTC<1&2> 信号质量=90" {
		t.Fatalf("dingtalk resonance title should be raw, got %q", dtResTitle)
	}
	for _, want := range []string{
		"- 价格异动: <1.5&2>% / 60<s&>s",
		"- custom<dim&1>",
	} {
		if !strings.Contains(dtResBody, want) {
			t.Fatalf("dingtalk resonance missing raw %q in:\n%s", want, dtResBody)
		}
	}
	if strings.Contains(dtResBody, "&lt;") || strings.Contains(dtResBody, "&amp;") || strings.Contains(dtResBody, "<b>") {
		t.Fatalf("dingtalk resonance leaked HTML:\n%s", dtResBody)
	}
}
