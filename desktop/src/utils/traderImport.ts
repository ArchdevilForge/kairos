import type { ImportedDeliveryInput } from '../types/kairos';

export interface ParsedTraderImport {
  suggestedName: string;
  deliveries: ImportedDeliveryInput[];
  skipped: number;
  warnings: string[];
}

type FieldKey =
  | 'symbol'
  | 'side'
  | 'open_time'
  | 'close_time'
  | 'entry_price'
  | 'exit_price'
  | 'leverage'
  | 'size'
  | 'margin'
  | 'realized_pnl'
  | 'roi_pct';

const HEADER_ALIASES: Record<FieldKey, readonly string[]> = {
  symbol: ['symbol', 'pair', 'contract', 'market', 'coin', '币种', '合约', '交易对', '标的'],
  side: ['side', 'direction', 'positionside', 'posside', '方向', '多空', '开平方向'],
  open_time: [
    'opentime',
    'entrytime',
    'openedat',
    'starttime',
    '开仓时间',
    '买入时间',
    '建仓时间',
    '时间',
    'date',
    'time',
  ],
  close_time: [
    'closetime',
    'exittime',
    'closedat',
    'endtime',
    '平仓时间',
    '卖出时间',
    '结束时间',
    '交割时间',
  ],
  entry_price: [
    'entryprice',
    'openprice',
    'avgentry',
    'avgentryprice',
    '开仓价',
    '开仓均价',
    '入场价',
    '买入均价',
  ],
  exit_price: [
    'exitprice',
    'closeprice',
    'avgexit',
    'avgexitprice',
    '平仓价',
    '平仓均价',
    '出场价',
    '卖出均价',
  ],
  leverage: ['leverage', 'lev', '杠杆', '倍数'],
  size: ['size', 'qty', 'quantity', 'amount', 'vol', 'volume', '数量', '持仓量', '仓位数量'],
  margin: ['margin', 'isolatedwallet', 'collateral', '保证金', '本金'],
  realized_pnl: [
    'realizedpnl',
    'pnl',
    'netpnl',
    'profit',
    'realisedpnl',
    '盈亏',
    '净盈亏',
    '实得盈亏',
    '收益',
    '已实现盈亏',
  ],
  roi_pct: ['roipct', 'roi', 'roe', 'roepct', '收益率', '回报率'],
};

const ALIAS_LOOKUP = (() => {
  const map = new Map<string, FieldKey>();
  for (const [field, aliases] of Object.entries(HEADER_ALIASES) as Array<
    [FieldKey, readonly string[]]
  >) {
    for (const alias of aliases) {
      map.set(normalizeHeader(alias), field);
    }
  }
  return map;
})();

const MAX_WARNINGS = 25;

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-./()（）[\]%$#]+/g, '');
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function suggestNameFromFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const stem = base.replace(/\.(csv|json|tsv|txt)$/i, '').trim();
  return stem.replace(/[_-]+/g, ' ').trim();
}

function parseCleanNumber(raw: unknown, opts?: { stripX?: boolean }): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === '—') {
    return null;
  }
  const lower = cleaned.toLowerCase();
  if (lower === 'nan' || lower === 'null' || lower === 'n/a' || lower === 'na' || lower === 'none') {
    return null;
  }
  let negative = false;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    negative = true;
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/[$¥€£,\s%+]/g, '');
  if (opts?.stripX) {
    cleaned = cleaned.replace(/[xX倍]+$/g, '');
  }
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return negative ? -Math.abs(num) : num;
}

function parseSide(raw: unknown): 'long' | 'short' | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase().replace(/[\s_\-]+/g, ' ');
  if (
    norm === 'long' ||
    norm === 'buy' ||
    norm === 'b' ||
    norm === 'l' ||
    norm === 'open long' ||
    norm === 'close short' ||
    norm === '做多' ||
    norm === '多' ||
    norm === '开多' ||
    norm === '买入' ||
    norm === '买入开多'
  ) {
    return 'long';
  }
  if (
    norm === 'short' ||
    norm === 'sell' ||
    norm === 's' ||
    norm === 'open short' ||
    norm === 'close long' ||
    norm === '做空' ||
    norm === '空' ||
    norm === '开空' ||
    norm === '卖出' ||
    norm === '卖出开空'
  ) {
    return 'short';
  }
  if (norm.includes('long') || norm.includes('做多') || norm.includes('开多')) {
    return 'long';
  }
  if (norm.includes('short') || norm.includes('做空') || norm.includes('开空')) {
    return 'short';
  }
  return null;
}

function parseTimestampSec(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }

  // Handle "YYYY-MM-DD HH:mm:ss" / "YYYY/MM/DD HH:mm:ss" reliably across engines.
  const spaceDt = trimmed.replace(/\//g, '-');
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(spaceDt)
    ? spaceDt.replace(' ', 'T')
    : spaceDt;

  const parsedMs = Date.parse(isoCandidate);
  if (Number.isFinite(parsedMs) && parsedMs > 0) {
    return Math.floor(parsedMs / 1000);
  }
  return null;
}

function pushWarning(warnings: string[], message: string): void {
  if (warnings.length < MAX_WARNINGS) {
    warnings.push(message);
  }
}

function extractFieldMap(obj: Record<string, unknown>): Map<FieldKey, unknown> {
  const mapped = new Map<FieldKey, unknown>();
  for (const [key, val] of Object.entries(obj)) {
    const field = ALIAS_LOOKUP.get(normalizeHeader(key));
    if (field && !mapped.has(field)) {
      mapped.set(field, val);
    }
  }
  return mapped;
}

function buildDeliveryFromMap(
  fields: Map<FieldKey, unknown>,
  rowLabel: string,
  warnings: string[],
  copiedCloseCounter: { count: number },
): ImportedDeliveryInput | null {
  const rawSymbol = fields.get('symbol');
  const symbol = typeof rawSymbol === 'string' ? rawSymbol.trim().toUpperCase() : '';
  if (!symbol) {
    pushWarning(warnings, `${rowLabel}: missing symbol`);
    return null;
  }

  const side = parseSide(fields.get('side'));
  if (!side) {
    pushWarning(warnings, `${rowLabel} (${symbol}): invalid side`);
    return null;
  }

  const openTime = parseTimestampSec(fields.get('open_time'));
  if (!openTime) {
    pushWarning(warnings, `${rowLabel} (${symbol}): invalid open_time`);
    return null;
  }

  const rawClose = fields.get('close_time');
  let closeTime: number;
  if (rawClose == null || (typeof rawClose === 'string' && rawClose.trim() === '')) {
    closeTime = openTime;
    copiedCloseCounter.count += 1;
  } else {
    const parsedClose = parseTimestampSec(rawClose);
    if (!parsedClose || parsedClose < openTime) {
      pushWarning(warnings, `${rowLabel} (${symbol}): invalid close_time`);
      return null;
    }
    closeTime = parsedClose;
  }

  const entryPrice = parseCleanNumber(fields.get('entry_price'));
  if (entryPrice == null || entryPrice <= 0) {
    pushWarning(warnings, `${rowLabel} (${symbol}): invalid entry_price`);
    return null;
  }

  const exitPrice = parseCleanNumber(fields.get('exit_price'));
  if (exitPrice == null || exitPrice <= 0) {
    pushWarning(warnings, `${rowLabel} (${symbol}): invalid exit_price`);
    return null;
  }

  const levRaw = parseCleanNumber(fields.get('leverage'), { stripX: true });
  const leverage = levRaw != null && levRaw > 0 ? levRaw : 5;

  const delivery: ImportedDeliveryInput = {
    symbol,
    side,
    open_time: openTime,
    close_time: closeTime,
    entry_price: entryPrice,
    exit_price: exitPrice,
    leverage,
  };

  const size = parseCleanNumber(fields.get('size'));
  if (size != null && size > 0) delivery.size = size;

  const margin = parseCleanNumber(fields.get('margin'));
  if (margin != null && margin > 0) delivery.margin = margin;

  const realizedPnl = parseCleanNumber(fields.get('realized_pnl'));
  if (realizedPnl != null) delivery.realized_pnl = realizedPnl;

  const roiPct = parseCleanNumber(fields.get('roi_pct'));
  if (roiPct != null) delivery.roi_pct = roiPct;

  return delivery;
}

function finalizeWarnings(
  warnings: string[],
  copiedCloseCount: number,
  totalWarningsBeforeCap: number,
): string[] {
  const out = [...warnings];
  if (copiedCloseCount > 0) {
    out.unshift(`${copiedCloseCount} row(s) omitted close_time; defaulted to open_time`);
  }
  if (totalWarningsBeforeCap > MAX_WARNINGS) {
    out.push(`...and ${totalWarningsBeforeCap - MAX_WARNINGS} more warning(s)`);
  }
  return out;
}

function parseJsonRows(
  parsed: unknown,
): { rows: unknown[]; suggestedName?: string } | null {
  if (Array.isArray(parsed)) {
    return { rows: parsed };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const nameCandidate =
      typeof obj.nickname === 'string' && obj.nickname.trim()
        ? obj.nickname.trim()
        : typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim()
          : typeof obj.trader_name === 'string' && obj.trader_name.trim()
            ? obj.trader_name.trim()
            : undefined;

    if (Array.isArray(obj.deliveries)) {
      return { rows: obj.deliveries, suggestedName: nameCandidate };
    }
    if (Array.isArray(obj.trades)) {
      return { rows: obj.trades, suggestedName: nameCandidate };
    }
    if (Array.isArray(obj.rows)) {
      return { rows: obj.rows, suggestedName: nameCandidate };
    }
    if (
      obj.result &&
      typeof obj.result === 'object' &&
      Array.isArray((obj.result as Record<string, unknown>).rows)
    ) {
      return {
        rows: (obj.result as Record<string, unknown>).rows as unknown[],
        suggestedName: nameCandidate,
      };
    }
  }
  return null;
}

function detectDelimiter(headerLine: string): ',' | '\t' {
  let commas = 0;
  let tabs = 0;
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i += 1) {
    const ch = headerLine[i];
    if (ch === '"') {
      if (inQuotes && headerLine[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === ',') commas += 1;
      else if (ch === '\t') tabs += 1;
    }
  }
  return tabs > commas ? '\t' : ',';
}

function parseDelimitedText(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(cell);
      cell = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  if (row.some((v) => v.trim() !== '')) {
    rows.push(row);
  }
  return rows;
}

export function parseTraderImportFile(text: string, filename: string): ParsedTraderImport {
  const clean = stripBom(text).trim();
  const baseSuggestedName = suggestNameFromFilename(filename);
  if (!clean) {
    return {
      suggestedName: baseSuggestedName,
      deliveries: [],
      skipped: 0,
      warnings: ['File is empty'],
    };
  }

  const lowerName = filename.toLowerCase();
  const looksJson =
    lowerName.endsWith('.json') || clean.startsWith('[') || clean.startsWith('{');

  if (looksJson) {
    try {
      const parsed = JSON.parse(clean) as unknown;
      const extracted = parseJsonRows(parsed);
      if (!extracted) {
        return {
          suggestedName: baseSuggestedName,
          deliveries: [],
          skipped: 0,
          warnings: [
            'Unsupported JSON structure (expected array, {deliveries}, {trades}, {rows}, or Dune {result:{rows}})',
          ],
        };
      }
      const deliveries: ImportedDeliveryInput[] = [];
      const warnings: string[] = [];
      let skipped = 0;
      const copiedCloseCounter = { count: 0 };

      for (let i = 0; i < extracted.rows.length; i += 1) {
        const raw = extracted.rows[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          skipped += 1;
          pushWarning(warnings, `Row ${i + 1}: expected object`);
          continue;
        }
        const delivery = buildDeliveryFromMap(
          extractFieldMap(raw as Record<string, unknown>),
          `Row ${i + 1}`,
          warnings,
          copiedCloseCounter,
        );
        if (delivery) {
          deliveries.push(delivery);
        } else {
          skipped += 1;
        }
      }

      return {
        suggestedName: extracted.suggestedName || baseSuggestedName,
        deliveries,
        skipped,
        warnings: finalizeWarnings(warnings, copiedCloseCounter.count, skipped),
      };
    } catch (err) {
      if (lowerName.endsWith('.json')) {
        return {
          suggestedName: baseSuggestedName,
          deliveries: [],
          skipped: 0,
          warnings: [
            `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          ],
        };
      }
      // Fall through to delimited parsing if extension isn't .json.
    }
  }

  const firstLineBreak = clean.search(/\r?\n/);
  const firstLine = firstLineBreak >= 0 ? clean.slice(0, firstLineBreak) : clean;
  const delimiter = detectDelimiter(firstLine);
  const table = parseDelimitedText(clean, delimiter);

  if (table.length < 2) {
    return {
      suggestedName: baseSuggestedName,
      deliveries: [],
      skipped: 0,
      warnings: ['CSV/TSV requires a header row and at least one data row'],
    };
  }

  const headerRow = table[0];
  const colToField: Array<FieldKey | null> = headerRow.map((h) => {
    const norm = normalizeHeader(h);
    return ALIAS_LOOKUP.get(norm) ?? null;
  });

  if (!colToField.includes('symbol') || !colToField.includes('entry_price')) {
    return {
      suggestedName: baseSuggestedName,
      deliveries: [],
      skipped: 0,
      warnings: [
        'Missing required columns (need symbol / side / open_time / entry_price / exit_price)',
      ],
    };
  }

  const deliveries: ImportedDeliveryInput[] = [];
  const warnings: string[] = [];
  let skipped = 0;
  const copiedCloseCounter = { count: 0 };

  for (let r = 1; r < table.length; r += 1) {
    const cells = table[r];
    const fields = new Map<FieldKey, unknown>();
    for (let c = 0; c < colToField.length; c += 1) {
      const field = colToField[c];
      if (!field || fields.has(field)) continue;
      fields.set(field, cells[c] ?? '');
    }
    const delivery = buildDeliveryFromMap(
      fields,
      `Row ${r + 1}`,
      warnings,
      copiedCloseCounter,
    );
    if (delivery) {
      deliveries.push(delivery);
    } else {
      skipped += 1;
    }
  }

  return {
    suggestedName: baseSuggestedName,
    deliveries,
    skipped,
    warnings: finalizeWarnings(warnings, copiedCloseCounter.count, skipped),
  };
}
