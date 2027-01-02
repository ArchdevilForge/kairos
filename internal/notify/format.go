package notify

import (
	"fmt"
	"html"
	"strings"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/ArchdevilForge/kairos/internal/utils"
)

type alertBlockKind int

const (
	blockLabeled alertBlockKind = iota
	blockPlain
	blockList
)

type alertBlock struct {
	kind         alertBlockKind
	label        string
	sep          string
	text         string
	items        []string
	tgListPrefix string
}

// alertDoc is the channel-neutral structured representation of an outbound alert.
// All event routing, field extraction, and copy selection happen once in
// buildAlertDoc; channel renderers only apply markup and escaping.
type alertDoc struct {
	title  string
	blocks []alertBlock
}

func labeledBlock(label, sep, text string) alertBlock {
	return alertBlock{kind: blockLabeled, label: label, sep: sep, text: text}
}

func plainBlock(text string) alertBlock {
	return alertBlock{kind: blockPlain, text: text}
}

func listBlock(items []string, tgPrefix string) alertBlock {
	return alertBlock{kind: blockList, items: items, tgListPrefix: tgPrefix}
}

func buildAlertDoc(event types.AlertEvent) alertDoc {
	symbol := shortSymbol(event.Symbol)
	eventName := eventNameZh(event.Event)
	severity := severityZh(string(event.Severity))
	ts := formatTimestamp(event.Timestamp)

	switch event.Event {
	case "resonance":
		return buildResonanceDoc(event, symbol, severity, ts)
	case "liquidation":
		return buildLiquidationDoc(event, symbol, severity, ts)
	case "long_short_ratio":
		return buildLongShortDoc(event, symbol, severity, ts)
	case "market_impulse", "market_trend", "market_stress", "market_decay":
		return buildMarketPulseDoc(event, severity, ts)
	case "market_data_stale", "market_data_recovered":
		return buildDataHealthDoc(event, ts)
	default:
		return buildDefaultAlertDoc(event, symbol, eventName, severity, ts)
	}
}

func buildDefaultAlertDoc(event types.AlertEvent, symbol, eventName, severity, ts string) alertDoc {
	blocks := []alertBlock{
		labeledBlock("非指令", " ", manualFooter),
		labeledBlock("价/变", ": ", fmt.Sprintf("%.2f / %+.2f%% | %s UTC", event.Price, event.ChangePct, ts)),
		labeledBlock("触发", ": ", event.Condition),
	}
	if event.Exchange != "" {
		blocks = append(blocks, labeledBlock("交易所", ": ", event.Exchange))
	}
	return alertDoc{
		title:  fmt.Sprintf("[%s] %s %s", severity, symbol, eventName),
		blocks: blocks,
	}
}

func buildResonanceDoc(event types.AlertEvent, symbol, severity, ts string) alertDoc {
	data := event.Data
	if data == nil {
		data = map[string]any{}
	}
	dims := resonanceDimensions(data)
	dimCount := len(dims)
	if n := anyInt(data, "dimension_count"); n > 0 {
		dimCount = n
	}
	score := anyFloat(data, "signal_score")

	blocks := []alertBlock{
		labeledBlock("非指令", " ", manualFooter),
		labeledBlock("维度", ": ", fmt.Sprintf("%d个 | %s UTC", dimCount, ts)),
	}

	if len(dims) > 0 {
		items := make([]string, 0, len(dims))
		for _, dimStr := range dims {
			dimZh := eventNameZh(dimStr)
			dimData, _ := data[dimStr+"_data"].(map[string]any)
			if dimData == nil {
				dimData = map[string]any{}
			}
			switch dimStr {
			case "price_velocity":
				pct := formatField(dimData, "change_pct", "?")
				ws := formatField(dimData, "window_seconds", "?")
				items = append(items, fmt.Sprintf("%s: %s%% / %ss", dimZh, pct, ws))
			case "volume_spike":
				ratio := formatField(dimData, "ratio", "?")
				items = append(items, fmt.Sprintf("%s: %sx", dimZh, ratio))
			case "open_interest_change":
				pct := formatField(dimData, "change_pct", "?")
				items = append(items, fmt.Sprintf("%s: %s%%", dimZh, pct))
			case "funding_rate_anomaly":
				rate := formatField(dimData, "funding_rate", "?")
				items = append(items, fmt.Sprintf("%s: %s", dimZh, rate))
			case "long_short_ratio":
				longR := formatField(dimData, "long_rate", "?")
				shortR := formatField(dimData, "short_rate", "?")
				items = append(items, fmt.Sprintf("%s: 多%s%% / 空%s%%", dimZh, longR, shortR))
			case "liquidation":
				total := formatField(dimData, "total_liquidation_millions", "?")
				items = append(items, fmt.Sprintf("%s: $%sM", dimZh, total))
			default:
				items = append(items, dimZh)
			}
		}
		blocks = append(blocks, listBlock(items, "  ▸ "))
	}

	return alertDoc{
		title:  fmt.Sprintf("[%s] %s 信号质量=%.0f", severity, symbol, score),
		blocks: blocks,
	}
}

func buildLiquidationDoc(event types.AlertEvent, symbol, severity, ts string) alertDoc {
	data := event.Data
	if data == nil {
		data = map[string]any{}
	}
	total := formatField(data, "total_liquidation_millions", "0")
	longPct := formatField(data, "long_liquidation_pct", "50")
	shortPct := formatField(data, "short_liquidation_pct", "50")
	reason := formatField(data, "reason", "?")
	zsText := optionalZ(data)

	return alertDoc{
		title: fmt.Sprintf("[%s] %s 爆仓异动", severity, symbol),
		blocks: []alertBlock{
			labeledBlock("非指令", " ", manualFooter),
			labeledBlock("金额", ": ", fmt.Sprintf("$%sM%s | %s UTC", total, zsText, ts)),
			labeledBlock("多/空", ": ", fmt.Sprintf("%s%% / %s%%", longPct, shortPct)),
			labeledBlock("原因", ": ", reason),
		},
	}
}

func buildLongShortDoc(event types.AlertEvent, symbol, severity, ts string) alertDoc {
	data := event.Data
	if data == nil {
		data = map[string]any{}
	}
	longR := formatField(data, "long_rate", "?")
	shortR := formatField(data, "short_rate", "?")
	ratio := formatField(data, "ls_ratio", "?")
	reason := formatField(data, "reason", "?")
	zsText := optionalZ(data)

	return alertDoc{
		title: fmt.Sprintf("[%s] %s 多空比异动", severity, symbol),
		blocks: []alertBlock{
			labeledBlock("非指令", " ", manualFooter),
			labeledBlock("多/空", ": ", fmt.Sprintf("%s%% / %s%% (比=%s)%s | %s UTC", longR, shortR, ratio, zsText, ts)),
			labeledBlock("原因", ": ", reason),
		},
	}
}

func buildMarketPulseDoc(event types.AlertEvent, severity, ts string) alertDoc {
	v := parseMarketPulse(event)

	blocks := []alertBlock{
		labeledBlock("非指令", " ", manualFooter),
	}
	if v.From != "" && v.To != "" {
		blocks = append(blocks, plainBlock(fmt.Sprintf("状态：%s → %s", v.From, v.To)))
	}

	switch event.Event {
	case "market_trend":
		blocks = append(blocks,
			plainBlock(fmt.Sprintf("%s：%+.2f%%", v.TrendLabel, v.Med300)),
			plainBlock(fmt.Sprintf("%s：%.0f%%", v.BreadthLabel, v.Breadth*100)),
		)
	default:
		blocks = append(blocks,
			plainBlock(fmt.Sprintf("%s：%+.2f%%", v.Med60Label, v.Med60)),
			plainBlock(fmt.Sprintf("广度：%.0f%%（%d / %d）", v.Breadth*100, v.Count, v.Valid)),
		)
		if v.MedZ != 0 {
			blocks = append(blocks, plainBlock(fmt.Sprintf("标准化强度：%+.2fσ", v.MedZ)))
		}
	}

	// Only mention coverage when it is degraded; a full-coverage reading needs
	// no caveat and the extra line would just add noise.
	if v.Universe > 0 && v.Coverage > 0 && v.Coverage < 0.99 {
		blocks = append(blocks, plainBlock(fmt.Sprintf("样本覆盖：%d / %d（%.0f%%）", v.Valid, v.Universe, v.Coverage*100)))
	}
	if v.BTC != nil {
		blocks = append(blocks, plainBlock(fmt.Sprintf("BTC：%+.2f%%", *v.BTC)))
	}
	if v.ETH != nil {
		blocks = append(blocks, plainBlock(fmt.Sprintf("ETH：%+.2f%%", *v.ETH)))
	}

	if len(v.Movers) > 0 {
		movers := make([]string, 0, len(v.Movers))
		for _, s := range v.Movers {
			movers = append(movers, shortSymbol(s))
		}
		blocks = append(blocks,
			plainBlock(v.MoversHead+"："),
			listBlock(movers, ""),
		)
	}

	if v.Conclusion != "" {
		blocks = append(blocks, plainBlock(v.Conclusion))
	}
	blocks = append(blocks, plainBlock(fmt.Sprintf("%s UTC | [%s]", ts, severity)))

	return alertDoc{
		title:  v.Title,
		blocks: blocks,
	}
}

// buildDataHealthDoc renders a detector-health notice. This is an operational
// message about the system, not a market signal, so it carries no trading copy.
func buildDataHealthDoc(event types.AlertEvent, ts string) alertDoc {
	data := event.Data
	if data == nil {
		data = map[string]any{}
	}
	mins := int(anyFloat(data, "outage_seconds") / 60)
	valid := anyInt(data, "valid_symbols")
	universe := anyInt(data, "universe_size")
	coverage := anyFloat(data, "coverage") * 100

	var title string
	var blocks []alertBlock
	if event.Event == "market_data_recovered" {
		title = "[恢复] 大盘检测器数据已恢复"
		blocks = []alertBlock{
			plainBlock(fmt.Sprintf("中断时长：约 %d 分钟", mins)),
			plainBlock(fmt.Sprintf("当前样本：%d / %d（覆盖率 %.0f%%）", valid, universe, coverage)),
		}
	} else {
		title = "[告警] 大盘检测器数据不足"
		blocks = []alertBlock{
			plainBlock(fmt.Sprintf("已持续：约 %d 分钟，期间不会产生大盘告警", mins)),
			plainBlock(fmt.Sprintf("原因：%s", formatField(data, "gate_reason", "unknown"))),
			plainBlock(fmt.Sprintf("样本：%d / %d（覆盖率 %.0f%%，要求 ≥%d 且 ≥%.0f%%）",
				valid, universe, coverage,
				anyInt(data, "min_valid"), anyFloat(data, "min_fresh_ratio")*100)),
		}
	}
	blocks = append(blocks, plainBlock(fmt.Sprintf("%s UTC", ts)))

	return alertDoc{
		title:  title,
		blocks: blocks,
	}
}

// renderTelegramHTML renders an alertDoc into Telegram HTML, applying
// html.EscapeString exactly once to every dynamic text span.
func renderTelegramHTML(doc alertDoc) string {
	lines := make([]string, 0, 1+len(doc.blocks))
	lines = append(lines, "<b>"+html.EscapeString(doc.title)+"</b>")
	for _, b := range doc.blocks {
		switch b.kind {
		case blockLabeled:
			lines = append(lines, "<b>"+html.EscapeString(b.label)+"</b>"+html.EscapeString(b.sep)+html.EscapeString(b.text))
		case blockPlain:
			lines = append(lines, html.EscapeString(b.text))
		case blockList:
			for _, item := range b.items {
				lines = append(lines, b.tgListPrefix+html.EscapeString(item))
			}
		}
	}
	return strings.Join(lines, "\n")
}

// renderDingTalkMarkdown renders an alertDoc into a DingTalk markdown title
// and body with blank-line paragraph spacing and bullet lists.
func renderDingTalkMarkdown(doc alertDoc) (string, string) {
	sections := make([]string, 0, 1+len(doc.blocks))
	sections = append(sections, "### "+doc.title)
	for _, b := range doc.blocks {
		switch b.kind {
		case blockLabeled:
			sections = append(sections, "**"+b.label+"**"+b.sep+b.text)
		case blockPlain:
			sections = append(sections, b.text)
		case blockList:
			if len(b.items) == 0 {
				continue
			}
			bullets := make([]string, 0, len(b.items))
			for _, item := range b.items {
				bullets = append(bullets, "- "+item)
			}
			sections = append(sections, strings.Join(bullets, "\n"))
		}
	}
	return doc.title, strings.Join(sections, "\n\n")
}

// ---------------------------------------------------------------------------
// Shared formatting utilities
// ---------------------------------------------------------------------------

func marketPulseTitle(eventType, dir string) string {
	switch eventType {
	case "market_impulse":
		if dir == "down" {
			return "[启动] 市场向下启动"
		}
		return "[启动] 市场向上启动"
	case "market_trend":
		if dir == "down" {
			return "[趋势] 市场下跌趋势确认"
		}
		return "[趋势] 市场上涨趋势确认"
	case "market_stress":
		if dir == "down" {
			return "[急变] 市场快速下跌"
		}
		return "[急变] 市场快速上涨"
	case "market_decay":
		return "[衰减] 市场趋势衰减"
	default:
		return "市场异动"
	}
}

func shortSymbol(sym string) string {
	s := strings.ReplaceAll(sym, "/USDT:USDT", "")
	s = strings.ReplaceAll(s, "/USDT", "")
	return s
}

func anyFloat(m map[string]any, key string) float64 {
	return utils.FloatFromMap(m, key)
}

func anyFloatPtr(m map[string]any, key string) *float64 {
	v, ok := m[key]
	if !ok || v == nil {
		return nil
	}
	f := anyFloat(m, key)
	return &f
}

func anyInt(m map[string]any, key string) int {
	v, ok := m[key]
	if !ok || v == nil {
		return 0
	}
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return 0
	}
}

func anyStringSlice(m map[string]any, key string) []string {
	v, ok := m[key]
	if !ok || v == nil {
		return nil
	}
	switch xs := v.(type) {
	case []string:
		return xs
	case []any:
		out := make([]string, 0, len(xs))
		for _, x := range xs {
			out = append(out, fmt.Sprint(x))
		}
		return out
	default:
		return nil
	}
}

func eventNameZh(event string) string {
	m := map[string]string{
		"price_velocity":        "价格异动",
		"volume_spike":          "成交量异动",
		"open_interest_change":  "持仓量异动",
		"funding_rate_anomaly":  "资金费率异动",
		"long_short_ratio":      "多空比异动",
		"liquidation":           "爆仓异动",
		"resonance":             "多维度共振",
		"market_impulse":        "市场启动",
		"market_trend":          "市场趋势确认",
		"market_stress":         "市场快速波动",
		"market_decay":          "市场趋势衰减",
		"market_data_stale":     "检测器数据不足",
		"market_data_recovered": "检测器数据恢复",
	}
	if v, ok := m[event]; ok {
		return v
	}
	return event
}

func severityZh(severity string) string {
	m := map[string]string{"LOW": "低", "MEDIUM": "中", "HIGH": "高"}
	if v, ok := m[severity]; ok {
		return v
	}
	return severity
}

// formatTimestamp extracts HH:MM from an ISO 8601 timestamp.
func formatTimestamp(ts string) string {
	if idx := strings.Index(ts, "T"); idx >= 0 {
		t := ts[idx+1:]
		if len(t) > 5 {
			t = t[:5]
		}
		return t
	}
	if len(ts) > 5 {
		return ts[:5]
	}
	return ts
}

// formatField returns the string representation of a key in a map, or
// fallback if missing / nil.
func formatField(m map[string]any, key, fallback string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return fallback
	}
	return fmt.Sprint(v)
}
