import type { chartZh } from './chart.zh';

export const chartEn: Record<keyof typeof chartZh, string> = {
  // KairosChart - OHLC legend & loading
  'chart.noBars': 'No candlestick data',
  'chart.ohlcLegend':
    'O {open}  H {high}  L {low}  C {close}  {sign}{chg}%  Range {amp}%',
  'chart.loading': 'Loading…',
  'chart.loadingMore': 'Loading history…',

  // KairosChart - markers & tooltips
  'chart.noteAnomaly': '[Anomaly {severity}] {eventType} @ {time}',
  'chart.noteNotice': '[Notice] {summary} · {time}',
  'chart.noteTicketSignal': '[Ticket Signal] {time}',

  // KairosChart - drawing hints
  'chart.hintHline': 'Click to place horizontal line · Esc to cancel',
  'chart.hintRuler': 'Ruler: drag or click 2 points to measure · Esc to cancel',
  'chart.hintTrend': 'Trend line: drag or click 2 points · Shift to lock angle',
  'chart.hintRay': 'Ray: drag or click 2 points extending right',
  'chart.hintRegion': 'Region box: drag or click 2 opposite corners',
  'chart.hintFib': 'Fibonacci: drag or click high & low points',
  'chart.hintRulerStep2': 'Drag or click a second point to finish',
  'chart.hintShapeStep2': 'Move to preview, click or release to finish',
  'chart.rulerBars': '{count} bars',

  // KairosChart - replay & toolbar controls
  'chart.hideFuture': 'Hide Future',
  'chart.hideFutureOn': 'Hide Future On',
  'chart.hideFutureTitle': 'Hide Future · Zero-lookahead mode',
  'chart.showFullBarsTitle': 'Show full candlesticks',
  'chart.stepBackTitle': 'Step back (Left)',
  'chart.playTitle': 'Play replay (Space)',
  'chart.pauseTitle': 'Pause replay (Space)',
  'chart.stepForwardTitle': 'Step forward (Right)',
  'chart.stepSizeAria': 'Step size',
  'chart.stepBarsOption': '{count} bars',
  'chart.playSpeedAria': 'Playback speed',
  'chart.smcTitle': 'Toggle SMC market structure (BOS/CHoCH · Unmitigated Order Block · EQH/EQL)',
  'chart.rulerTitle': 'Ruler tool (auto-saved, click trash to clear)',
  'chart.hlineTitle': 'Horizontal line (drag vertically, click trash to clear)',
  'chart.moreToolsTitle': 'More drawing tools (Trend / Ray / Region / Fib)',
  'chart.toolTrend': 'Trend Line',
  'chart.toolRay': 'Ray',
  'chart.toolRegion': 'Region Box',
  'chart.toolFib': 'Fibonacci',
  'chart.magnetTitle': 'OHLC price magnet (hold Ctrl/Cmd to invert temporarily)',
  'chart.clearDrawingsTitle': 'Clear all {count} drawings & rulers',
  'chart.closePaneTitle': 'Close comparison pane',

  // EquityCurve
  'equity.title': 'Equity Curve',
  'equity.emptyHint': 'Not enough settled trades to plot the equity and wallet reconciliation curve.',
  'equity.legendBankroll': 'Trading Bankroll',
  'equity.legendWallet': 'Read-Only Wallet',
  'equity.modeEquity': 'Equity',
  'equity.modeDrawdown': 'Drawdown %',
  'equity.seriesBankroll': 'Bankroll',
  'equity.seriesWallet': 'Wallet',
  'equity.seriesDrawdown': 'DD%',
  'equity.readoutBankroll': 'Bankroll {value}',
  'equity.readoutWallet': 'Wallet {value}',
  'equity.readoutTrade': 'Trade {value}',
  'equity.readoutCumR': 'Cum. R {value}',
  'equity.readoutDrawdown': 'DD {value}',
};
