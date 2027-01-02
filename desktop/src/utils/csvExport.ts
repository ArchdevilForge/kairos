import type { SymbolStatsRow, SyncedTrade, TradeFillItem } from '../types/kairos';

export const UTF8_BOM = '\uFEFF';
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CSV_NEEDS_QUOTE_RE = /[",\r\n]/;

/**
 * Prevents spreadsheet formula injection (CSV/DDE injection) by prefixing strings
 * that start with `=`, `+`, `-`, `@`, tab, or CR with a single quote `'`.
 */
export function sanitizeCsvFormula(text: string): string {
  if (!text) return '';
  return FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
}

/**
 * Formats a finite number with fixed decimal precision, or empty string for invalid values.
 */
export function formatCsvNumber(value: number | null | undefined, decimals = 4): string {
  if (value == null || typeof value !== 'number' || !Number.isFinite(value)) return '';
  return value.toFixed(decimals);
}

/**
 * Formats an epoch timestamp (ms or sec) as ISO 8601 UTC string.
 */
export function formatCsvIsoTimestamp(ts: number | null | undefined): string {
  if (ts == null || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

interface CsvNumericCell {
  readonly __csvNumber: string;
}

function numCell(value: number | null | undefined, decimals = 4): CsvNumericCell {
  return { __csvNumber: formatCsvNumber(value, decimals) };
}

function isCsvNumericCell(value: unknown): value is CsvNumericCell {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__csvNumber' in value &&
    typeof (value as CsvNumericCell).__csvNumber === 'string'
  );
}

/**
 * Escapes a single cell per RFC 4180 and guards string cells against formula injection.
 * Numeric values (JS `number` or `numCell`) are formatted cleanly without leading quote
 * so spreadsheets preserve numeric math for negative PnL values while string cells
 * starting with `=`, `+`, `-`, `@` are escaped.
 */
export function escapeCsvCell(value: unknown, decimals = 4): string {
  if (value === null || value === undefined) return '';
  if (isCsvNumericCell(value)) {
    return value.__csvNumber;
  }
  if (typeof value === 'number') {
    return formatCsvNumber(value, decimals);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  const safe = sanitizeCsvFormula(String(value));
  if (CSV_NEEDS_QUOTE_RE.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Builds an RFC 4180 CSV document with UTF-8 BOM and CRLF line endings.
 */
export function buildCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines: string[] = [];
  lines.push(headers.map((h) => escapeCsvCell(h)).join(','));
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(','));
  }
  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function cleanCsvSymbol(symbol: string): string {
  return (symbol || '').replace(/:USDT$/i, '');
}

/**
 * Builds an RFC 4180 CSV of synced trades (open & closed) for ReviewWorkspace.
 */
export function buildSyncedTradesCsv(trades: readonly SyncedTrade[]): string {
  const headers = [
    'trade_id',
    'symbol',
    'direction',
    'position_side',
    'margin_mode',
    'status',
    'leverage',
    'qty',
    'entry_price',
    'exit_price',
    'entry_time_iso',
    'exit_time_iso',
    'realized_pnl_usd',
    'fee_usd',
    'funding_usd',
    'net_pnl_usd',
    'margin_usd',
    'liq_price',
    'linked_ticket_id',
    'gate_code',
  ] as const;

  const rows = trades.map((tr) => [
    tr.id,
    cleanCsvSymbol(tr.symbol),
    tr.direction,
    tr.position_side,
    tr.margin_mode,
    tr.status,
    numCell(tr.leverage, 2),
    numCell(tr.qty, 6),
    numCell(tr.entry_price, 6),
    tr.exit_price > 0 ? numCell(tr.exit_price, 6) : '',
    formatCsvIsoTimestamp(tr.entry_time_ms),
    formatCsvIsoTimestamp(tr.exit_time_ms),
    numCell(tr.realized_pnl, 4),
    numCell(tr.fee_usd, 4),
    numCell(tr.funding_usd, 4),
    numCell(tr.net_pnl, 4),
    numCell(tr.margin, 4),
    tr.liq_price > 0 ? numCell(tr.liq_price, 6) : '',
    tr.linked_ticket_id ?? '',
    tr.gate_code ?? '',
  ]);

  return buildCsv(headers, rows);
}

/**
 * Builds an RFC 4180 CSV of visible execution fills for ReviewWorkspace.
 */
export function buildTradeFillsCsv(fills: readonly TradeFillItem[]): string {
  const headers = [
    'fill_id',
    'order_id',
    'trade_id',
    'symbol',
    'side',
    'position_side',
    'time_iso',
    'price',
    'qty',
    'quote_qty',
    'commission',
    'commission_asset',
    'realized_pnl_usd',
  ] as const;

  const rows = fills.map((f) => [
    f.fill_id,
    f.order_id,
    f.trade_id,
    cleanCsvSymbol(f.symbol),
    f.side,
    f.position_side,
    formatCsvIsoTimestamp(f.time_ms),
    numCell(f.price, 6),
    numCell(f.qty, 6),
    numCell(f.quote_qty, 4),
    numCell(f.commission, 6),
    f.commission_asset,
    numCell(f.realized_pnl, 4),
  ]);

  return buildCsv(headers, rows);
}

/**
 * Builds an RFC 4180 CSV of per-symbol performance metrics for StatsWorkspace.
 */
export function buildSymbolStatsCsv(rowsInput: readonly SymbolStatsRow[]): string {
  const headers = [
    'symbol',
    'closed_count',
    'open_count',
    'wins',
    'win_rate_pct',
    'realized_pnl_usd',
    'fee_usd',
    'funding_usd',
    'net_pnl_usd',
    'unrealized_pnl_usd',
    'total_notional_usd',
    'avg_leverage',
    'last_trade_iso',
  ] as const;

  const rows = rowsInput.map((row) => [
    cleanCsvSymbol(row.symbol),
    numCell(row.closed_count, 0),
    numCell(row.open_count, 0),
    numCell(row.wins, 0),
    numCell(row.win_rate * 100, 2),
    numCell(row.realized_pnl_usd, 4),
    numCell(row.fee_usd, 4),
    numCell(row.funding_usd, 4),
    numCell(row.net_pnl_usd, 4),
    numCell(row.unrealized_pnl_usd, 4),
    numCell(row.total_notional_usd, 2),
    numCell(row.avg_leverage, 2),
    formatCsvIsoTimestamp(row.last_time_ms),
  ]);

  return buildCsv(headers, rows);
}

/**
 * Builds an RFC 4180 CSV of closed trade summaries for StatsWorkspace.
 */
export function buildClosedTradesCsv(trades: readonly SyncedTrade[]): string {
  const closed = trades.filter((tr) => tr.status === 'closed');
  return buildSyncedTradesCsv(closed);
}

export function buildCsvFilename(prefix: string, date: Date = new Date()): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    '-',
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join('');
  return `kairos-${prefix}-${stamp}.csv`;
}
