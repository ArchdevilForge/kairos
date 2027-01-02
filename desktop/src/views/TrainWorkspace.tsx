import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  ExternalLink,
  FastForward,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Shuffle,
  TrendingDown,
  TrendingUp,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import KairosChart, {
  type ChartDrawMode,
  type ChartPriceLineSpec,
  type ChartTimeAnnotation,
  type ChartTraderDelivery,
} from '../chart/KairosChart';
import { syncChartGroup, type SyncChartHandle } from '../chart/syncCharts';
import { KeyEventsPopover } from '../components/KeyEventsPopover';
import { ModalShell } from '../components/ModalShell';
import { PaginationBar } from '../components/PaginationBar';
import { CandlestickLoader } from '../components/Skeleton';
import { ToolbarDropdown } from '../components/ToolbarDropdown';
import { TraderOverlayPanel } from '../components/TraderOverlayPanel';
import { TrainQuickOrderDock, type DockPickTarget } from '../components/TrainQuickOrderDock';
import { useI18n } from '../i18n';
import type {
  Bar,
  ChartDrawingItem,
  ChartDrawingPoint,
  CycleDirection,
  DrawingKind,
  MarketBarsResponse,
  Timeframe,
  TradeFillItem,
  TrainWorkspaceProps,
} from '../types/kairos';
import { sameSymbol } from '../utils/doctrine';
import { fmtPctPoints, fmtPrice, fmtUsd } from '../utils/format';
import {
  BUILTIN_TRAIN_EVENTS,
  KEY_EVENTS_CHANGED_EVENT,
  loadCustomTrainEvents,
  saveCustomTrainEvents,
  type TrainKeyEvent,
} from '../utils/trainEvents';
import {
  DEFAULT_LEVERAGE,
  DEFAULT_TOTAL_TRANCHES,
  DEFAULT_TRANCHE_COUNT,
  LEVERAGE_PRESETS,
  MAX_PAPER_LEVERAGE,
  RISK_PCT_PRESETS,
  TRANCHE_PRESETS,
  calcAddOnMarginForUnits,
  calcEquivalentTranches,
  calcRiskBasedSizing,
  calcTrailingStopUpdate,
  calcTrancheMargin,
  calcTranchePlan,
  calcTrancheUsage,
  evalBarExits,
  evalPendingOrderTrigger,
  formatTrancheCount,
  isMajorPerpSymbol,
  mergeSameSidePosition,
  validatePaperOrderSizing,
  type PaperOrderType,
  type PaperTpTarget,
  type PendingPaperOrder,
  type RiskPctPreset,
  type SizingMode,
  type TranchePreset,
} from '../utils/positionSizing';
import { useTraderOverlay } from '../utils/traderOverlayStore';
import {
  STEP_BAR_OPTIONS,
  loadReplayStepBars,
  saveReplayStepBars,
  type StepBarOption,
} from '../utils/replayPrefs';

type ReplayTf = '1h' | '15m' | '5m';
type TrainLoadMode = 'boot' | 'random' | 'jump' | 'symbol' | 'event';

interface PaperPosition {
  id: string;
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  entryTime: number;
  margin: number;
  leverage: number;
  tranches: number;
  qty: number;
  initialQty?: number;
  feeRate: number;
  entryFee: number;
  sl: number;
  tp: number;
  tpTargets?: PaperTpTarget[];
  trailingStopDist?: number;
}

interface PaperTradeRecord {
  id: string;
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  margin: number;
  leverage: number;
  tranches?: number;
  grossPnl: number;
  feeUsd: number;
  netPnl: number;
  roePct: number;
  reason: 'manual' | 'sl' | 'tp' | 'liq';
}

interface ReplayDataset {
  sessionKey: number;
  symbol: string;
  bars5m: Bar[];
  bars15m: Bar[];
  bars1h: Bar[];
}

const DEFAULT_REPLAY_TFS: readonly ReplayTf[] = ['1h', '15m', '5m'];
const INITIAL_BALANCE_USD = 10000;
const PAPER_ACCOUNT_STORAGE_KEY = 'kairos.train.paperAccount.v1';
const SHOW_KEY_EVENTS_STORAGE_KEY = 'kairos.train.showKeyEvents.v1';
const MAX_PERSISTED_TRADES = 200;
const MAX_PERSISTED_FILLS = 200;
const MAX_PERSISTED_FILLS_PER_SYMBOL = 100;
const MAX_PERSISTED_DRAWINGS_PER_SYMBOL = 100;
const MAX_PERSISTED_DRAWING_SYMBOLS = 50;
const MIN_VALID_REPLAY_TS = 1546300800;
const EMPTY_DRAWINGS: ChartDrawingItem[] = [];
const VALID_DRAWING_KINDS: ReadonlySet<string> = new Set([
  'hline',
  'ruler',
  'trend',
  'ray',
  'region',
  'fib',
]);
const FEE_RATE_OPTIONS: readonly number[] = [0.02, 0.04, 0.05, 0.055];
const MAX_BARS_PER_TF = 60000;
const FORWARD_TFS: readonly ReplayTf[] = ['5m', '15m', '1h'];
const TF_STEP_SEC: Record<ReplayTf, number> = { '5m': 300, '15m': 900, '1h': 3600 };
/** Start pulling the next forward page once the cached future drops below this many bars. */
const FORWARD_PREFETCH_BARS = 240;
const FORWARD_RETRY_MS = 5_000;
/** The next 5m bar closes ten minutes after the last cached bar opened. */
const NEXT_5M_CLOSE_SEC = 600;
const EMPTY_FILLS: TradeFillItem[] = [];
const TF_ONLY_ARRAY: Record<ReplayTf, readonly Timeframe[]> = {
  '1h': ['1h'],
  '15m': ['15m'],
  '5m': ['5m'],
};
const DEEP_CRYPTO_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC',
  'DOT', 'UNI', 'AAVE', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'TON', 'TRX',
  'ATOM', 'ETC', 'BCH', 'FIL', 'INJ',
]);
const SPEED_MS: Record<1 | 2 | 5, number> = {
  1: 650,
  2: 320,
  5: 130,
};

function upperBoundClosedBars(bars: readonly Bar[], cursorTs: number, tfSec: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time + tfSec <= cursorTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundTime(bars: readonly Bar[], minTime: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time < minTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function stripQuoteSuffix(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function parsePositiveFloat(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  const v = Number(trimmed);
  return Number.isFinite(v) && v > 0 ? v : NaN;
}

function inferPriceDecimals(px: number): number {
  const abs = Math.abs(px);
  if (!Number.isFinite(abs) || abs === 0) return 2;
  if (abs >= 1000) return 2;
  if (abs >= 1) return 4;
  return Math.min(8, Math.max(4, 3 - Math.floor(Math.log10(abs))));
}

function toDateTimeLocalValue(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDateTimeLocalValue(val: string): number | null {
  if (!val.trim()) return null;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function fmtCursorClock(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '--';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function mergeBarsSorted(a: readonly Bar[], b: readonly Bar[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const bar of a) {
    if (bar && Number.isFinite(bar.time) && bar.close > 0) {
      byTime.set(bar.time, bar);
    }
  }
  for (const bar of b) {
    if (bar && Number.isFinite(bar.time) && bar.close > 0) {
      byTime.set(bar.time, bar);
    }
  }
  return Array.from(byTime.values()).sort((x, y) => x.time - y.time);
}

/**
 * Combines pre-filtered closed historical HTF bars with causal aggregations from revealed 5m bars.
 * Starts binary search past lastBaseOpen so stepping forward stays O(log N + K).
 */
function buildVisibleHigherTfBars(
  closedBase: readonly Bar[],
  visible5m: readonly Bar[],
  tfSec: number,
): Bar[] {
  const lastBaseOpen = closedBase.length > 0 ? closedBase[closedBase.length - 1].time : -1;
  const startIdx = lastBaseOpen >= 0 ? lowerBoundTime(visible5m, lastBaseOpen + tfSec) : 0;
  if (startIdx >= visible5m.length) return closedBase as Bar[];

  const extraBuckets = new Map<number, Bar>();
  for (let i = startIdx; i < visible5m.length; i += 1) {
    const bar5m = visible5m[i];
    const bucketOpen = Math.floor(bar5m.time / tfSec) * tfSec;
    if (bucketOpen <= lastBaseOpen) continue;
    const prev = extraBuckets.get(bucketOpen);
    if (!prev) {
      extraBuckets.set(bucketOpen, {
        time: bucketOpen,
        open: bar5m.open,
        high: bar5m.high,
        low: bar5m.low,
        close: bar5m.close,
        volume: bar5m.volume,
        quote_vol: bar5m.quote_vol,
      });
    } else {
      prev.high = Math.max(prev.high, bar5m.high);
      prev.low = Math.min(prev.low, bar5m.low);
      prev.close = bar5m.close;
      prev.volume += bar5m.volume;
      prev.quote_vol += bar5m.quote_vol;
    }
  }

  if (extraBuckets.size === 0) return closedBase as Bar[];
  const tail = Array.from(extraBuckets.values()).sort((a, b) => a.time - b.time);
  return [...closedBase, ...tail];
}

function calcLiqPrice(entryPrice: number, side: 'long' | 'short', leverage: number): number {
  const distFactor = Math.max(0.002, (1 / Math.max(1, leverage)) * 0.9);
  return side === 'long' ? entryPrice * (1 - distFactor) : entryPrice * (1 + distFactor);
}

function calcPositionPnl(
  pos: PaperPosition,
  exitPrice: number,
): { grossPnl: number; feeUsd: number; netPnl: number; roePct: number } {
  const grossPnl =
    pos.side === 'long'
      ? (exitPrice - pos.entryPrice) * pos.qty
      : (pos.entryPrice - exitPrice) * pos.qty;
  const exitFee = pos.qty * exitPrice * pos.feeRate;
  const feeUsd = pos.entryFee + exitFee;
  const netPnl = grossPnl - feeUsd;
  const roePct = pos.margin > 0 ? (netPnl / pos.margin) * 100 : 0;
  return { grossPnl, feeUsd, netPnl, roePct };
}

function computePartialSettlement(
  pos: PaperPosition,
  ratio: number,
  exitPrice: number,
  exitTime: number,
  reason: 'manual' | 'sl' | 'tp' | 'liq',
  tag: string,
): {
  closedPart: PaperPosition;
  remainPart: PaperPosition | null;
  fill: TradeFillItem;
  trade: PaperTradeRecord;
  realizedPnl: number;
  feeUsd: number;
} {
  const isFull = ratio >= 0.9999;
  const closedPart: PaperPosition = isFull
    ? pos
    : {
        ...pos,
        margin: pos.margin * ratio,
        qty: pos.qty * ratio,
        entryFee: pos.entryFee * ratio,
        tranches: pos.tranches * ratio,
      };
  const remainPart: PaperPosition | null = isFull
    ? null
    : {
        ...pos,
        margin: pos.margin - closedPart.margin,
        qty: pos.qty - closedPart.qty,
        entryFee: pos.entryFee - closedPart.entryFee,
        tranches: Math.max(0, pos.tranches - closedPart.tranches),
      };
  const { grossPnl, feeUsd, netPnl, roePct } = calcPositionPnl(closedPart, exitPrice);
  const realizedPnl = reason === 'liq' ? Math.max(-closedPart.margin, netPnl) : netPnl;
  const exitFee = closedPart.qty * exitPrice * closedPart.feeRate;
  const exitSide = closedPart.side === 'long' ? 'SELL' : 'BUY';
  const fillId = `${closedPart.id}-${tag}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const fill: TradeFillItem = {
    fill_id: fillId,
    order_id: fillId,
    symbol: closedPart.symbol,
    side: exitSide,
    position_side: closedPart.side === 'long' ? 'LONG' : 'SHORT',
    price: exitPrice,
    qty: closedPart.qty,
    quote_qty: closedPart.qty * exitPrice,
    commission: exitFee,
    commission_asset: 'USDT',
    realized_pnl: realizedPnl,
    time_ms: exitTime * 1000,
    trade_id: fillId,
  };
  const trade: PaperTradeRecord = {
    id: isFull ? closedPart.id : fillId,
    symbol: closedPart.symbol,
    side: closedPart.side,
    entryPrice: closedPart.entryPrice,
    exitPrice,
    entryTime: closedPart.entryTime,
    exitTime,
    margin: closedPart.margin,
    leverage: closedPart.leverage,
    tranches: closedPart.tranches,
    grossPnl,
    feeUsd,
    netPnl: realizedPnl,
    roePct: closedPart.margin > 0 ? (realizedPnl / closedPart.margin) * 100 : roePct,
    reason,
  };
  return { closedPart, remainPart, fill, trade, realizedPnl, feeUsd };
}

interface PersistedPaperAccount {
  balance: number;
  cumulativeFees: number;
  trades: PaperTradeRecord[];
  selectedTranches: TranchePreset | null;
  marginInput: number;
  leverage: number;
  sizingMode?: SizingMode;
  riskPct?: number;
  riskUsd?: number;
  pendingOrders?: PendingPaperOrder[];
  selectedSymbol?: string;
  cursorTs?: number;
  position?: PaperPosition | null;
  fills?: TradeFillItem[];
  drawingsBySymbol?: Record<string, ChartDrawingItem[]>;
}

function isTranchePreset(raw: unknown): raw is TranchePreset {
  return raw === 1 || raw === 2 || raw === 3;
}

function isSizingMode(raw: unknown): raw is SizingMode {
  return raw === 'tranches' || raw === 'risk_pct' || raw === 'risk_usd';
}

function isValidTpTarget(raw: unknown): raw is PaperTpTarget {
  if (!raw || typeof raw !== 'object') return false;
  const t = raw as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    typeof t.price === 'number' &&
    Number.isFinite(t.price) &&
    t.price > 0 &&
    typeof t.closeRatio === 'number' &&
    Number.isFinite(t.closeRatio) &&
    t.closeRatio > 0 &&
    t.closeRatio <= 1 &&
    typeof t.moveSlToBe === 'boolean'
  );
}

function isValidPendingOrder(raw: unknown): raw is PendingPaperOrder {
  if (!raw || typeof raw !== 'object') return false;
  const o = raw as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.symbol === 'string' &&
    (o.side === 'long' || o.side === 'short') &&
    (o.orderType === 'limit' || o.orderType === 'stop') &&
    typeof o.triggerPrice === 'number' &&
    Number.isFinite(o.triggerPrice) &&
    o.triggerPrice > 0 &&
    typeof o.margin === 'number' &&
    Number.isFinite(o.margin) &&
    o.margin > 0 &&
    typeof o.leverage === 'number' &&
    Number.isFinite(o.leverage) &&
    o.leverage >= 1 &&
    typeof o.tranches === 'number' &&
    Number.isFinite(o.tranches) &&
    typeof o.qty === 'number' &&
    Number.isFinite(o.qty) &&
    o.qty > 0 &&
    typeof o.feeRate === 'number' &&
    Number.isFinite(o.feeRate) &&
    typeof o.sl === 'number' &&
    Number.isFinite(o.sl) &&
    typeof o.tp === 'number' &&
    Number.isFinite(o.tp) &&
    typeof o.createdAt === 'number' &&
    Number.isFinite(o.createdAt)
  );
}

function isValidTradeRecord(raw: unknown): raw is PaperTradeRecord {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.symbol === 'string' &&
    (r.side === 'long' || r.side === 'short') &&
    typeof r.entryPrice === 'number' &&
    Number.isFinite(r.entryPrice) &&
    typeof r.exitPrice === 'number' &&
    Number.isFinite(r.exitPrice) &&
    typeof r.entryTime === 'number' &&
    Number.isFinite(r.entryTime) &&
    typeof r.exitTime === 'number' &&
    Number.isFinite(r.exitTime) &&
    typeof r.margin === 'number' &&
    Number.isFinite(r.margin) &&
    typeof r.leverage === 'number' &&
    Number.isFinite(r.leverage) &&
    (r.tranches === undefined || (typeof r.tranches === 'number' && Number.isFinite(r.tranches))) &&
    typeof r.grossPnl === 'number' &&
    Number.isFinite(r.grossPnl) &&
    typeof r.feeUsd === 'number' &&
    Number.isFinite(r.feeUsd) &&
    typeof r.netPnl === 'number' &&
    Number.isFinite(r.netPnl) &&
    typeof r.roePct === 'number' &&
    Number.isFinite(r.roePct) &&
    (r.reason === 'manual' || r.reason === 'sl' || r.reason === 'tp' || r.reason === 'liq')
  );
}

function isValidPaperPosition(raw: unknown): raw is PaperPosition {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.symbol === 'string' &&
    r.symbol.length > 0 &&
    (r.side === 'long' || r.side === 'short') &&
    typeof r.entryPrice === 'number' &&
    Number.isFinite(r.entryPrice) &&
    r.entryPrice > 0 &&
    typeof r.entryTime === 'number' &&
    Number.isFinite(r.entryTime) &&
    r.entryTime >= MIN_VALID_REPLAY_TS &&
    typeof r.margin === 'number' &&
    Number.isFinite(r.margin) &&
    r.margin > 0 &&
    typeof r.leverage === 'number' &&
    Number.isFinite(r.leverage) &&
    r.leverage >= 1 &&
    r.leverage <= MAX_PAPER_LEVERAGE &&
    typeof r.tranches === 'number' &&
    Number.isFinite(r.tranches) &&
    r.tranches >= 0 &&
    typeof r.qty === 'number' &&
    Number.isFinite(r.qty) &&
    r.qty > 0 &&
    typeof r.feeRate === 'number' &&
    Number.isFinite(r.feeRate) &&
    r.feeRate >= 0 &&
    typeof r.entryFee === 'number' &&
    Number.isFinite(r.entryFee) &&
    r.entryFee >= 0 &&
    typeof r.sl === 'number' &&
    Number.isFinite(r.sl) &&
    r.sl >= 0 &&
    typeof r.tp === 'number' &&
    Number.isFinite(r.tp) &&
    r.tp >= 0
  );
}

function isValidTradeFill(raw: unknown): raw is TradeFillItem {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.fill_id === 'string' &&
    r.fill_id.length > 0 &&
    typeof r.order_id === 'string' &&
    typeof r.symbol === 'string' &&
    r.symbol.length > 0 &&
    typeof r.side === 'string' &&
    typeof r.position_side === 'string' &&
    typeof r.price === 'number' &&
    Number.isFinite(r.price) &&
    r.price > 0 &&
    typeof r.qty === 'number' &&
    Number.isFinite(r.qty) &&
    r.qty > 0 &&
    typeof r.quote_qty === 'number' &&
    Number.isFinite(r.quote_qty) &&
    typeof r.commission === 'number' &&
    Number.isFinite(r.commission) &&
    typeof r.commission_asset === 'string' &&
    typeof r.realized_pnl === 'number' &&
    Number.isFinite(r.realized_pnl) &&
    typeof r.time_ms === 'number' &&
    Number.isFinite(r.time_ms) &&
    r.time_ms > 0 &&
    typeof r.trade_id === 'string'
  );
}

function isValidDrawingPoint(raw: unknown): raw is ChartDrawingPoint {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.time === 'number' &&
    Number.isFinite(r.time) &&
    typeof r.price === 'number' &&
    Number.isFinite(r.price)
  );
}

function isValidChartDrawing(raw: unknown): raw is ChartDrawingItem {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === 'number' &&
    Number.isFinite(r.id) &&
    typeof r.symbol === 'string' &&
    r.symbol.length > 0 &&
    typeof r.kind === 'string' &&
    VALID_DRAWING_KINDS.has(r.kind) &&
    Array.isArray(r.points) &&
    r.points.length > 0 &&
    r.points.every(isValidDrawingPoint) &&
    (r.label === undefined || typeof r.label === 'string') &&
    typeof r.created_at === 'number' &&
    Number.isFinite(r.created_at) &&
    typeof r.updated_at === 'number' &&
    Number.isFinite(r.updated_at)
  );
}

function capFillsForStorage(fills: readonly TradeFillItem[]): TradeFillItem[] {
  const perSymbolCounts = new Map<string, number>();
  const kept: TradeFillItem[] = [];
  // Iterate newest-first so we preserve the most recent fills per symbol and overall.
  for (let i = fills.length - 1; i >= 0 && kept.length < MAX_PERSISTED_FILLS; i -= 1) {
    const fill = fills[i];
    const count = perSymbolCounts.get(fill.symbol) ?? 0;
    if (count >= MAX_PERSISTED_FILLS_PER_SYMBOL) continue;
    perSymbolCounts.set(fill.symbol, count + 1);
    kept.push(fill);
  }
  kept.reverse();
  return kept;
}

function sanitizeDrawingsBySymbol(raw: unknown): Record<string, ChartDrawingItem[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  const out: Record<string, ChartDrawingItem[]> = {};
  let symbolCount = 0;
  for (const [sym, list] of entries) {
    if (symbolCount >= MAX_PERSISTED_DRAWING_SYMBOLS) break;
    if (typeof sym !== 'string' || sym.trim().length === 0 || !Array.isArray(list)) continue;
    const valid = list.filter(isValidChartDrawing).slice(-MAX_PERSISTED_DRAWINGS_PER_SYMBOL);
    if (valid.length > 0) {
      out[sym] = valid;
      symbolCount += 1;
    }
  }
  return out;
}

function getNextDrawingId(drawingsBySymbol: Record<string, ChartDrawingItem[]>): number {
  let maxId = 0;
  for (const list of Object.values(drawingsBySymbol)) {
    for (const d of list) {
      if (Number.isFinite(d.id) && d.id > maxId) maxId = d.id;
    }
  }
  return maxId + 1;
}

function loadPersistedPaperAccount(): PersistedPaperAccount {
  const defaultMargin = calcTrancheMargin(INITIAL_BALANCE_USD, DEFAULT_TRANCHE_COUNT);
  const defaults: PersistedPaperAccount = {
    balance: INITIAL_BALANCE_USD,
    cumulativeFees: 0,
    trades: [],
    selectedTranches: DEFAULT_TRANCHE_COUNT,
    marginInput: defaultMargin,
    leverage: DEFAULT_LEVERAGE,
    sizingMode: 'tranches',
    riskPct: 1,
    riskUsd: 100,
    pendingOrders: [],
    selectedSymbol: undefined,
    cursorTs: undefined,
    position: null,
    fills: [],
    drawingsBySymbol: {},
  };
  try {
    const raw = window.localStorage.getItem(PAPER_ACCOUNT_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<PersistedPaperAccount>;
    if (!parsed || typeof parsed !== 'object') return defaults;
    const balance =
      typeof parsed.balance === 'number' && Number.isFinite(parsed.balance) && parsed.balance >= 0
        ? parsed.balance
        : INITIAL_BALANCE_USD;
    const cumulativeFees =
      typeof parsed.cumulativeFees === 'number' &&
      Number.isFinite(parsed.cumulativeFees) &&
      parsed.cumulativeFees >= 0
        ? parsed.cumulativeFees
        : 0;
    const hasSelectedField = 'selectedTranches' in parsed;
    const selectedTranches: TranchePreset | null = !hasSelectedField
      ? DEFAULT_TRANCHE_COUNT
      : isTranchePreset(parsed.selectedTranches)
        ? parsed.selectedTranches
        : parsed.selectedTranches === null
          ? null
          : DEFAULT_TRANCHE_COUNT;
    const marginInput =
      selectedTranches !== null
        ? calcTrancheMargin(balance, selectedTranches)
        : typeof parsed.marginInput === 'number' &&
            Number.isFinite(parsed.marginInput) &&
            parsed.marginInput > 0
          ? parsed.marginInput
          : calcTrancheMargin(balance, DEFAULT_TRANCHE_COUNT);
    const leverage =
      typeof parsed.leverage === 'number' &&
      Number.isFinite(parsed.leverage) &&
      parsed.leverage >= 1 &&
      parsed.leverage <= MAX_PAPER_LEVERAGE
        ? parsed.leverage
        : DEFAULT_LEVERAGE;
    const trades = Array.isArray(parsed.trades)
      ? parsed.trades.filter(isValidTradeRecord).slice(0, MAX_PERSISTED_TRADES)
      : [];
    const sizingMode: SizingMode = isSizingMode(parsed.sizingMode) ? parsed.sizingMode : 'tranches';
    const riskPct =
      typeof parsed.riskPct === 'number' && Number.isFinite(parsed.riskPct) && parsed.riskPct > 0
        ? parsed.riskPct
        : 1;
    const riskUsd =
      typeof parsed.riskUsd === 'number' && Number.isFinite(parsed.riskUsd) && parsed.riskUsd > 0
        ? parsed.riskUsd
        : 100;
    const pendingOrders: PendingPaperOrder[] = Array.isArray(parsed.pendingOrders)
      ? parsed.pendingOrders
          .filter(isValidPendingOrder)
          .map((ord) => ({
            ...ord,
            tpTargets: Array.isArray(ord.tpTargets) ? ord.tpTargets.filter(isValidTpTarget) : undefined,
          }))
      : [];
    const selectedSymbol =
      typeof parsed.selectedSymbol === 'string' && parsed.selectedSymbol.trim().length > 0
        ? parsed.selectedSymbol.trim()
        : undefined;
    const cursorTs =
      typeof parsed.cursorTs === 'number' &&
      Number.isFinite(parsed.cursorTs) &&
      parsed.cursorTs >= MIN_VALID_REPLAY_TS
        ? Math.floor(parsed.cursorTs)
        : undefined;
    const rawPosition = isValidPaperPosition(parsed.position) ? parsed.position : null;
    const position: PaperPosition | null = rawPosition
      ? {
          ...rawPosition,
          tpTargets: Array.isArray(rawPosition.tpTargets)
            ? rawPosition.tpTargets.filter(isValidTpTarget)
            : undefined,
        }
      : null;
    const fills = Array.isArray(parsed.fills)
      ? capFillsForStorage(parsed.fills.filter(isValidTradeFill))
      : [];
    const drawingsBySymbol = sanitizeDrawingsBySymbol(parsed.drawingsBySymbol);
    return {
      balance,
      cumulativeFees,
      trades,
      selectedTranches,
      marginInput,
      leverage,
      sizingMode,
      riskPct,
      riskUsd,
      pendingOrders,
      selectedSymbol,
      cursorTs,
      position,
      fills,
      drawingsBySymbol,
    };
  } catch {
    return defaults;
  }
}

const TrainWorkspaceInner: React.FC<TrainWorkspaceProps> = ({
  client,
  bootstrap,
  active = true,
  onDrillDownReview,
}) => {
  const { t, locale } = useI18n();

  const catalogBySymbol = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of bootstrap.status.symbol_catalog ?? []) {
      if (item.symbol && item.symbol_type) {
        map.set(item.symbol, item.symbol_type.toLowerCase());
      }
    }
    return map;
  }, [bootstrap.status.symbol_catalog]);

  const symbolOptions = useMemo<string[]>(() => {
    const raw =
      bootstrap.status.available_symbols && bootstrap.status.available_symbols.length > 0
        ? bootstrap.status.available_symbols
        : bootstrap.status.symbols && bootstrap.status.symbols.length > 0
          ? bootstrap.status.symbols
          : ['BTC/USDT:USDT', 'ETH/USDT:USDT', 'SOL/USDT:USDT'];
    const uniq = Array.from(new Set(raw));
    // Show crypto pairs first in dropdown; non-crypto (stock/tradfi/forex) remain selectable at tail.
    const cryptoSyms: string[] = [];
    const otherSyms: string[] = [];
    for (const sym of uniq) {
      const st = catalogBySymbol.get(sym);
      if (st && st !== 'crypto') otherSyms.push(sym);
      else cryptoSyms.push(sym);
    }
    return [...cryptoSyms, ...otherSyms];
  }, [bootstrap.status.available_symbols, bootstrap.status.symbols, catalogBySymbol]);

  const randomCryptoPool = useMemo<string[]>(() => {
    const cryptoOnly = symbolOptions.filter((sym) => {
      const st = catalogBySymbol.get(sym);
      return !st || st === 'crypto';
    });
    if (cryptoOnly.length === 0) return symbolOptions;
    const topSet = new Set(bootstrap.status.symbols ?? []);
    const preferred = cryptoOnly.filter((sym) => {
      const base = sym.split('/')[0]?.toUpperCase() ?? '';
      return topSet.has(sym) || DEEP_CRYPTO_BASES.has(base);
    });
    return preferred.length > 0 ? preferred : cryptoOnly;
  }, [bootstrap.status.symbols, catalogBySymbol, symbolOptions]);

  const initialAccount = useMemo(() => loadPersistedPaperAccount(), []);

  const initialSymbol = useMemo(() => {
    if (
      initialAccount.selectedSymbol &&
      symbolOptions.includes(initialAccount.selectedSymbol)
    ) {
      return initialAccount.selectedSymbol;
    }
    return symbolOptions.includes('BTC/USDT:USDT') ? 'BTC/USDT:USDT' : symbolOptions[0];
  }, [initialAccount.selectedSymbol, symbolOptions]);

  // Replay session state
  const [selectedSymbol, setSelectedSymbol] = useState<string>(initialSymbol);
  const [timeInput, setTimeInput] = useState<string>(() =>
    toDateTimeLocalValue(
      initialAccount.cursorTs ?? Math.floor(Date.now() / 1000) - 7 * 86400,
    ),
  );
  const [dataset, setDataset] = useState<ReplayDataset | null>(null);
  const [cursorTs, setCursorTs] = useState<number>(() => initialAccount.cursorTs ?? 0);
  const [focusedTf, setFocusedTf] = useState<ReplayTf | null>(null);
  const [syncZoom, setSyncZoom] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('kairos.train.syncZoom') === 'sync';
    } catch {
      return false;
    }
  });
  const [randomDays, setRandomDays] = useState<30 | 180 | 365 | 730 | 1095 | 1825 | 2555>(() => {
    try {
      const saved = Number(window.localStorage.getItem('kairos.train.randomDays'));
      if (
        saved === 30 ||
        saved === 180 ||
        saved === 365 ||
        saved === 730 ||
        saved === 1095 ||
        saved === 1825 ||
        saved === 2555
      ) {
        return saved;
      }
    } catch {
      // Ignore storage error.
    }
    return 365;
  });
  const [feeRatePct, setFeeRatePct] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('kairos.train.feeRatePct.v2'));
      if (FEE_RATE_OPTIONS.includes(saved)) return saved;
    } catch {
      // Ignore storage error.
    }
    return 0.055;
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMeta, setLoadingMeta] = useState<{
    mode: TrainLoadMode;
    symbol: string;
    targetTs?: number;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [playing, setPlaying] = useState<boolean>(false);
  const [playSpeed, setPlaySpeed] = useState<1 | 2 | 5>(1);
  const [stepBars, setStepBars] = useState<StepBarOption>(() => loadReplayStepBars());
  const handleChangeStepBars = useCallback((raw: number) => {
    const saved = saveReplayStepBars(raw);
    setStepBars(saved);
  }, []);
  const [loadingMoreByTf, setLoadingMoreByTf] = useState<Record<ReplayTf, boolean>>({
    '1h': false,
    '15m': false,
    '5m': false,
  });
  // In-flight count of forward (future) page fetches, so the UI can show loading feedback.
  const [forwardInFlight, setForwardInFlight] = useState<number>(0);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);

  const [randomSymbolMode, setRandomSymbolMode] = useState<'current' | 'all'>(() => {
    try {
      return window.localStorage.getItem('kairos.train.randomSymbolMode') === 'all'
        ? 'all'
        : 'current';
    } catch {
      return 'current';
    }
  });
  const traderOverlay = useTraderOverlay(client);
  const [traderPanelOpen, setTraderPanelOpen] = useState<boolean>(false);
  const [eventsPanelOpen, setEventsPanelOpen] = useState<boolean>(false);
  const [customEvents, setCustomEvents] = useState<TrainKeyEvent[]>(() => loadCustomTrainEvents());
  const [showEventContext, setShowEventContext] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(SHOW_KEY_EVENTS_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [blotterOpen, setBlotterOpen] = useState<boolean>(false);
  const [tradeLogPage, setTradeLogPage] = useState<number>(1);
  const [dockToggleSignal, setDockToggleSignal] = useState<number>(0);
  const resumeBlotterAfterPickRef = useRef<boolean>(false);
  const handleSelectTrancheRef = useRef<(preset: TranchePreset) => void>(() => {});

  useEffect(() => {
    const onEventsChanged = () => setCustomEvents(loadCustomTrainEvents());
    window.addEventListener(KEY_EVENTS_CHANGED_EVENT, onEventsChanged);
    return () => window.removeEventListener(KEY_EVENTS_CHANGED_EVENT, onEventsChanged);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(SHOW_KEY_EVENTS_STORAGE_KEY, showEventContext ? '1' : '0');
    } catch {
      // Ignore storage error.
    }
  }, [showEventContext]);

  // Pause automatic playback whenever the Train tab becomes hidden.
  useEffect(() => {
    if (!active) {
      ++playbackRevisionRef.current;
      setPlaying(false);
    }
  }, [active]);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.randomSymbolMode', randomSymbolMode);
    } catch {
      // Ignore storage error.
    }
  }, [randomSymbolMode]);

  // Paper trading simulator state (persisted across tab switches & restarts until manual reset)
  const restoredPosition =
    initialAccount.position && initialAccount.position.symbol === initialSymbol
      ? initialAccount.position
      : null;
  const [balance, setBalance] = useState<number>(() => initialAccount.balance);
  const [cumulativeFees, setCumulativeFees] = useState<number>(() => initialAccount.cumulativeFees);
  const [selectedTranches, setSelectedTranches] = useState<TranchePreset | null>(
    () => initialAccount.selectedTranches,
  );
  const [marginInput, setMarginInput] = useState<number>(() => initialAccount.marginInput);
  const [marginText, setMarginText] = useState<string>(() =>
    initialAccount.marginInput > 0 ? initialAccount.marginInput.toFixed(2) : '',
  );
  const [sizingMode, setSizingMode] = useState<SizingMode>(() => initialAccount.sizingMode ?? 'tranches');
  const [riskPct, setRiskPct] = useState<number>(() => initialAccount.riskPct ?? 1);
  const [riskPctText, setRiskPctText] = useState<string>(() => String(initialAccount.riskPct ?? 1));
  const [riskUsd, setRiskUsd] = useState<number>(() => initialAccount.riskUsd ?? 100);
  const [riskUsdText, setRiskUsdText] = useState<string>(() => String(initialAccount.riskUsd ?? 100));
  const [orderType, setOrderType] = useState<PaperOrderType>('market');
  const [entryTriggerInput, setEntryTriggerInput] = useState<string>('');
  const [pendingOrders, setPendingOrders] = useState<PendingPaperOrder[]>(
    () => initialAccount.pendingOrders ?? [],
  );
  const [multiTpEnabled, setMultiTpEnabled] = useState<boolean>(false);
  const [tp1Input, setTp1Input] = useState<string>('');
  const [tp1RatioPct, setTp1RatioPct] = useState<number>(50);
  const [tp1AutoBe, setTp1AutoBe] = useState<boolean>(true);
  const [tp2Input, setTp2Input] = useState<string>('');
  const [tp2RatioPct, setTp2RatioPct] = useState<number>(50);
  const [trailingEnabled, setTrailingEnabled] = useState<boolean>(false);
  const [trailingPctText, setTrailingPctText] = useState<string>('1.0');
  const [addMarginText, setAddMarginText] = useState<string>('');
  const [leverage, setLeverage] = useState<number>(() => initialAccount.leverage);
  const [slInput, setSlInput] = useState<string>(() =>
    restoredPosition && restoredPosition.sl > 0
      ? restoredPosition.sl.toFixed(inferPriceDecimals(restoredPosition.entryPrice))
      : '',
  );
  const [tpInput, setTpInput] = useState<string>(() =>
    restoredPosition && restoredPosition.tp > 0
      ? restoredPosition.tp.toFixed(inferPriceDecimals(restoredPosition.entryPrice))
      : '',
  );
  const [pickTarget, setPickTarget] = useState<'none' | DockPickTarget>('none');
  const [sharedDrawMode, setSharedDrawMode] = useState<ChartDrawMode>('none');
  const [tradeErr, setTradeErr] = useState<string | null>(null);
  const [position, setPosition] = useState<PaperPosition | null>(() => restoredPosition);
  const [trades, setTrades] = useState<PaperTradeRecord[]>(() => initialAccount.trades);
  const [fills, setFills] = useState<TradeFillItem[]>(() => initialAccount.fills ?? []);
  const [drawingsBySymbol, setDrawingsBySymbol] = useState<Record<string, ChartDrawingItem[]>>(
    () => initialAccount.drawingsBySymbol ?? {},
  );
  const drawingIdRef = useRef<number>(
    getNextDrawingId(initialAccount.drawingsBySymbol ?? {}),
  );

  useEffect(() => {
    if (selectedTranches === null) return;
    const synced = calcTrancheMargin(balance, selectedTranches);
    setMarginInput(synced);
    setMarginText(synced > 0 ? synced.toFixed(2) : '');
  }, [balance, selectedTranches]);

  useEffect(() => {
    try {
      const payload: PersistedPaperAccount = {
        balance,
        cumulativeFees,
        trades: trades.slice(0, MAX_PERSISTED_TRADES),
        selectedTranches,
        marginInput,
        leverage,
        sizingMode,
        riskPct,
        riskUsd,
        pendingOrders,
        selectedSymbol,
        cursorTs: cursorTs > 0 ? cursorTs : undefined,
        position,
        fills: capFillsForStorage(fills),
        drawingsBySymbol: sanitizeDrawingsBySymbol(drawingsBySymbol),
      };
      window.localStorage.setItem(PAPER_ACCOUNT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage error.
    }
  }, [
    balance,
    cumulativeFees,
    cursorTs,
    drawingsBySymbol,
    fills,
    leverage,
    marginInput,
    pendingOrders,
    position,
    riskPct,
    riskUsd,
    selectedSymbol,
    selectedTranches,
    sizingMode,
    trades,
  ]);

  // Refs for race-free async operations and chart sync
  const loadReqIdRef = useRef<number>(0);
  const sessionKeyRef = useRef<number>(0);
  const historyFetchRef = useRef<Map<string, { inFlight: boolean; exhausted: boolean }>>(new Map());
  // Per-TF forward pagination guards: an in-flight promise per timeframe (no global dead-end flag).
  const forwardFetchRef = useRef<Map<ReplayTf, Promise<Bar[]>>>(new Map());
  const forwardRetryAtRef = useRef<Map<ReplayTf, number>>(new Map());
  const replayAbortRef = useRef<AbortController | null>(null);
  const steppingRef = useRef<number | null>(null);
  const playbackRevisionRef = useRef(0);
  const positionRef = useRef(position);
  positionRef.current = position;
  const pendingOrdersRef = useRef(pendingOrders);
  pendingOrdersRef.current = pendingOrders;
  const syncHandlesRef = useRef<Map<string, SyncChartHandle>>(new Map());
  const syncCallbacksRef = useRef<Map<string, (h: SyncChartHandle | null) => void>>(new Map());
  const syncDisposeRef = useRef<(() => void) | null>(null);
  const didBootRef = useRef<boolean>(false);
  const syncZoomRef = useRef<boolean>(syncZoom);
  syncZoomRef.current = syncZoom;

  const resyncCharts = useCallback(() => {
    if (syncDisposeRef.current) {
      syncDisposeRef.current();
      syncDisposeRef.current = null;
    }
    const handleMap = syncHandlesRef.current;
    const preferredOrder = ['naked-train-5m', 'naked-train-15m', 'naked-train-1h'];
    const ordered: SyncChartHandle[] = [];
    for (const id of preferredOrder) {
      const h = handleMap.get(id);
      if (h) ordered.push(h);
    }
    for (const [id, h] of handleMap.entries()) {
      if (!preferredOrder.includes(id)) ordered.push(h);
    }
    if (ordered.length >= 2) {
      syncDisposeRef.current = syncChartGroup(ordered, {
        syncRange: syncZoomRef.current,
        syncRangeMode: 'proportional',
      });
    }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.syncZoom', syncZoom ? 'sync' : 'free');
    } catch {
      // Ignore storage failure in restricted environments.
    }
    resyncCharts();
  }, [syncZoom, resyncCharts]);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.randomDays', String(randomDays));
    } catch {
      // Ignore storage error.
    }
  }, [randomDays]);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.feeRatePct.v2', String(feeRatePct));
    } catch {
      // Ignore storage error.
    }
  }, [feeRatePct]);

  useEffect(() => {
    const controller = new AbortController();
    replayAbortRef.current = controller;
    return () => {
      controller.abort();
      replayAbortRef.current = null;
      ++loadReqIdRef.current;
      ++sessionKeyRef.current;
      forwardFetchRef.current.clear();
      didBootRef.current = false;
      if (syncDisposeRef.current) {
        syncDisposeRef.current();
        syncDisposeRef.current = null;
      }
    };
  }, []);

  const registerSync = useCallback(
    (id: string) => {
      let cb = syncCallbacksRef.current.get(id);
      if (!cb) {
        cb = (handle: SyncChartHandle | null) => {
          if (handle) syncHandlesRef.current.set(id, handle);
          else syncHandlesRef.current.delete(id);
          resyncCharts();
        };
        syncCallbacksRef.current.set(id, cb);
      }
      return cb;
    },
    [resyncCharts],
  );

  const barsForTfOf = useCallback(
    (ds: ReplayDataset, tf: ReplayTf): Bar[] => {
      if (tf === '1h') return ds.bars1h;
      if (tf === '15m') return ds.bars15m;
      return ds.bars5m;
    },
    [],
  );

  // Pull exactly one newer page for a single timeframe and merge it into the dataset.
  // Deduped per TF so parallel callers (playback tick + user click) share one request.
  const fetchForwardTf = useCallback(
    (ds: ReplayDataset, tf: ReplayTf): Promise<Bar[]> => {
      if (sessionKeyRef.current !== ds.sessionKey) return Promise.resolve([]);
      const guards = forwardFetchRef.current;
      const existing = guards.get(tf);
      if (existing) return existing;

      const bars = barsForTfOf(ds, tf);
      if (bars.length === 0) return Promise.resolve<Bar[]>([]);
      const capturedSession = ds.sessionKey;
      const stepSec = TF_STEP_SEC[tf];
      const lastTime = bars[bars.length - 1].time;
      const nowSec = Math.floor(Date.now() / 1000);
      const beforeTs = Math.min(nowSec, lastTime + 600 * stepSec);

      setForwardInFlight((n) => n + 1);
      const task = (async (): Promise<Bar[]> => {
        try {
          const res = await client.getMarketBars({
            symbol: ds.symbol,
            tf,
            limit: 1000,
            beforeTs,
            signal: replayAbortRef.current?.signal,
          });
          if (sessionKeyRef.current !== capturedSession) return [];
          const newer = res.bars.filter(
            (b) => b.time > lastTime && b.time + stepSec <= nowSec && b.close > 0,
          );
          if (newer.length === 0) {
            forwardRetryAtRef.current.set(tf, Date.now() + FORWARD_RETRY_MS);
            return [];
          }
          forwardRetryAtRef.current.delete(tf);

          let merged = mergeBarsSorted(bars, newer);
          if (merged.length > MAX_BARS_PER_TF) merged = merged.slice(merged.length - MAX_BARS_PER_TF);

          setDataset((prev) => {
            if (!prev || prev.sessionKey !== capturedSession) return prev;
            const cap = (arr: Bar[]) =>
              arr.length > MAX_BARS_PER_TF ? arr.slice(arr.length - MAX_BARS_PER_TF) : arr;
            if (tf === '5m') return { ...prev, bars5m: cap(mergeBarsSorted(prev.bars5m, newer)) };
            if (tf === '15m') return { ...prev, bars15m: cap(mergeBarsSorted(prev.bars15m, newer)) };
            return { ...prev, bars1h: cap(mergeBarsSorted(prev.bars1h, newer)) };
          });
          return merged;
        } catch {
          if (sessionKeyRef.current === capturedSession) {
            forwardRetryAtRef.current.set(tf, Date.now() + FORWARD_RETRY_MS);
          }
          return [];
        }
      })();

      // Cleanup is attached after the guard is stored so a synchronous throw cannot
      // clear the entry before it exists, and it only clears its own entry (a newer
      // session may already own the slot).
      const holder: { current: Promise<Bar[]> | null } = { current: null };
      const tracked = task.finally(() => {
        if (guards.get(tf) === holder.current) guards.delete(tf);
        if (sessionKeyRef.current === capturedSession) {
          setForwardInFlight((n) => Math.max(0, n - 1));
        }
      });
      holder.current = tracked;
      guards.set(tf, tracked);
      return tracked;
    },
    [barsForTfOf, client],
  );

  const prefetchForwardBars = useCallback(
    (ds: ReplayDataset, cursorTsAt: number) => {
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      for (const tf of FORWARD_TFS) {
        const bars = barsForTfOf(ds, tf);
        if (bars.length === 0) continue;
        if ((forwardRetryAtRef.current.get(tf) ?? 0) > nowMs) continue;
        const stepSec = TF_STEP_SEC[tf];
        const lastTime = bars[bars.length - 1].time;
        // Already at the live market edge for this TF.
        if (lastTime + 2 * stepSec > nowSec) continue;
        // Enough cached future relative to the cursor for this TF.
        if (lastTime >= cursorTsAt + FORWARD_PREFETCH_BARS * stepSec) continue;
        void fetchForwardTf(ds, tf);
      }
    },
    [barsForTfOf, fetchForwardTf],
  );

  // Visible bars strictly at or before cursorTs (binary search slice avoids scanning tail)
  const visible5mBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0 || dataset.bars5m.length === 0) return [];
    const endIdx = upperBoundClosedBars(dataset.bars5m, cursorTs, 300);
    return dataset.bars5m.slice(0, endIdx);
  }, [cursorTs, dataset]);

  const visible15mBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0) return [];
    const closed = dataset.bars15m.slice(0, upperBoundClosedBars(dataset.bars15m, cursorTs, 900));
    return buildVisibleHigherTfBars(closed, visible5mBars, 900);
  }, [cursorTs, dataset, visible5mBars]);

  const visible1hBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0) return [];
    const closed = dataset.bars1h.slice(0, upperBoundClosedBars(dataset.bars1h, cursorTs, 3600));
    return buildVisibleHigherTfBars(closed, visible5mBars, 3600);
  }, [cursorTs, dataset, visible5mBars]);

  const markPrice = useMemo<number>(
    () => (visible5mBars.length > 0 ? visible5mBars[visible5mBars.length - 1].close : 0),
    [visible5mBars],
  );

  const settleActivePosition = useCallback(
    (exitPrice: number, exitTime: number, reason: 'manual' | 'sl' | 'tp' | 'liq', activePos?: PaperPosition | null) => {
      const targetPos = activePos ?? position;
      if (!targetPos || exitPrice <= 0) return;
      const { grossPnl, feeUsd, netPnl, roePct } = calcPositionPnl(targetPos, exitPrice);
      const realizedPnl = reason === 'liq' ? Math.max(-targetPos.margin, netPnl) : netPnl;
      const exitFee = targetPos.qty * exitPrice * targetPos.feeRate;
      setBalance((prev) => Math.max(0, prev + realizedPnl));
      setCumulativeFees((prev) => prev + feeUsd);
      const exitSide = targetPos.side === 'long' ? 'SELL' : 'BUY';
      const fillId = `${targetPos.id}-exit-${Date.now()}`;
      setFills((prev) => [
        ...prev,
        {
          fill_id: fillId,
          order_id: fillId,
          symbol: targetPos.symbol,
          side: exitSide,
          position_side: targetPos.side === 'long' ? 'LONG' : 'SHORT',
          price: exitPrice,
          qty: targetPos.qty,
          quote_qty: targetPos.qty * exitPrice,
          commission: exitFee,
          commission_asset: 'USDT',
          realized_pnl: realizedPnl,
          time_ms: exitTime * 1000,
          trade_id: fillId,
        },
      ]);
      setTrades((prev) => [
        {
          id: targetPos.id,
          symbol: targetPos.symbol,
          side: targetPos.side,
          entryPrice: targetPos.entryPrice,
          exitPrice,
          entryTime: targetPos.entryTime,
          exitTime,
          margin: targetPos.margin,
          leverage: targetPos.leverage,
          tranches: targetPos.tranches,
          grossPnl,
          feeUsd,
          netPnl: realizedPnl,
          roePct: targetPos.margin > 0 ? (realizedPnl / targetPos.margin) * 100 : roePct,
          reason,
        },
        ...prev,
      ]);
      setPosition(null);
      setAddMarginText('');
      setSlInput('');
      setTpInput('');
      setTp1Input('');
      setTp2Input('');
      setTradeErr(null);
    },
    [position],
  );

  const closePartialPosition = useCallback(
    (ratio: number) => {
      if (!position || markPrice <= 0 || cursorTs <= 0) return;
      const barTime = visible5mBars[visible5mBars.length - 1]?.time ?? cursorTs - 300;
      if (ratio <= 0 || ratio >= 1) {
        settleActivePosition(markPrice, barTime, 'manual', position);
        return;
      }
      const { remainPart, fill, trade, realizedPnl, feeUsd } = computePartialSettlement(
        position,
        ratio,
        markPrice,
        barTime,
        'manual',
        'trim',
      );
      setBalance((prev) => Math.max(0, prev + realizedPnl));
      setCumulativeFees((prev) => prev + feeUsd);
      setFills((prev) => [...prev, fill]);
      setTrades((prev) => [trade, ...prev]);
      setPosition(remainPart);
      setTradeErr(null);
    },
    [cursorTs, markPrice, position, settleActivePosition, visible5mBars],
  );

  const loadReplayAt = useCallback(
    async (
      symbol: string,
      rawTargetTs: number,
      opts?: { exact?: boolean; mode?: TrainLoadMode; preservePosition?: boolean },
    ) => {
      const reqId = ++loadReqIdRef.current;
      const signal = replayAbortRef.current?.signal;
      setPlaying(false);
      setLoading(true);
      setLoadingMeta({
        mode: opts?.mode ?? 'jump',
        symbol,
        targetTs: rawTargetTs,
      });
      setErrorMsg(null);
      setTradeErr(null);
      setReplayNotice(null);

      // Settle any unclosed simulated position on the old chart cleanly before switching,
      // unless we are hydrating a persisted session on boot for the same symbol.
      const keepOpenPosition = Boolean(
        opts?.preservePosition &&
          positionRef.current &&
          positionRef.current.symbol === symbol,
      );
      if (!keepOpenPosition) {
        if (position && markPrice > 0 && cursorTs > 0) {
          settleActivePosition(markPrice, cursorTs - 300, 'manual', position);
        } else {
          setPosition(null);
          setSlInput('');
          setTpInput('');
        }
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const targetTs = Math.min(nowSec - 300, Math.max(1546300800, Math.floor(rawTargetTs / 300) * 300));
      const fetchBefore5m = Math.min(nowSec, targetTs + 150 * 300);
      const speculativeHigher = Boolean(opts?.exact || targetTs >= nowSec - 180 * 86400);
      const isHistorical5m = fetchBefore5m < nowSec - 600;
      const before15mSpec = targetTs - 900 + 1;
      const before1hSpec = targetTs - 3600 + 1;

      try {
        let hitListingFallback = false;
        let specRes15m: MarketBarsResponse | null = null;
        let specRes1h: MarketBarsResponse | null = null;

        let res5m: MarketBarsResponse;
        if (speculativeHigher) {
          const [r5m, r15m, r1h] = await Promise.all([
            client.getMarketBars({
              symbol,
              tf: '5m',
              limit: 300,
              beforeTs: fetchBefore5m,
              includeCycle: false,
              useWindowCache: isHistorical5m,
              signal,
            }),
            client
              .getMarketBars({
                symbol,
                tf: '15m',
                limit: 300,
                beforeTs: before15mSpec,
                includeCycle: false,
                useWindowCache: before15mSpec < nowSec - 1800,
                signal,
              })
              .catch(() => null),
            client
              .getMarketBars({
                symbol,
                tf: '1h',
                limit: 300,
                beforeTs: before1hSpec,
                includeCycle: false,
                useWindowCache: before1hSpec < nowSec - 7200,
                signal,
              })
              .catch(() => null),
          ]);
          res5m = r5m;
          specRes15m = r15m;
          specRes1h = r1h;
        } else {
          res5m = await client.getMarketBars({
            symbol,
            tf: '5m',
            limit: 300,
            beforeTs: fetchBefore5m,
            includeCycle: false,
            useWindowCache: isHistorical5m,
            signal,
          });
        }
        if (loadReqIdRef.current !== reqId) return;

        if (res5m.bars.length === 0 && fetchBefore5m < nowSec - 600) {
          hitListingFallback = true;
          // Progressively fall back (730d -> 365d -> 180d -> 90d -> now) when date precedes listing.
          for (const fallbackDays of [730, 365, 180, 90]) {
            if (targetTs < nowSec - (fallbackDays + 5) * 86400) {
              const fallbackBefore = Math.min(nowSec, nowSec - fallbackDays * 86400 + 150 * 300);
              res5m = await client.getMarketBars({
                symbol,
                tf: '5m',
                limit: 300,
                beforeTs: fallbackBefore,
                includeCycle: false,
                useWindowCache: fallbackBefore < nowSec - 600,
                signal,
              });
              if (loadReqIdRef.current !== reqId) return;
              if (res5m.bars.length > 0) break;
            }
          }
          if (res5m.bars.length === 0) {
            res5m = await client.getMarketBars({
              symbol,
              tf: '5m',
              limit: 300,
              beforeTs: nowSec,
              includeCycle: false,
              signal,
            });
            if (loadReqIdRef.current !== reqId) return;
          }
        }

        const bars5m = mergeBarsSorted(res5m.bars.filter((b) => b.time + 300 <= nowSec), []);
        if (bars5m.length === 0) {
          setErrorMsg(`${t('train.loadError')}: ${stripQuoteSuffix(symbol)}`);
          setLoading(false);
          return;
        }

        const minIdx = opts?.exact
          ? Math.min(20, bars5m.length - 1)
          : Math.min(120, Math.floor(bars5m.length * 0.55));
        const maxIdx = opts?.exact
          ? bars5m.length - 1
          : Math.max(minIdx, bars5m.length - Math.min(120, Math.floor(bars5m.length * 0.25)));

        let chosenIdx = minIdx;
        let bestDiff = Infinity;
        for (let i = minIdx; i <= maxIdx; i += 1) {
          const closeTs = bars5m[i].time + 300;
          const diff = Math.abs(closeTs - targetTs);
          if (diff < bestDiff) {
            bestDiff = diff;
            chosenIdx = i;
          }
        }
        // When a random target predates listing and fell back to available bars, randomize within them.
        if (!opts?.exact && bestDiff > 7 * 86400 && maxIdx > minIdx) {
          chosenIdx = minIdx + Math.floor(Math.random() * (maxIdx - minIdx + 1));
        }
        const effectiveCursorTs = bars5m[chosenIdx].time + 300;

        const useSpeculative =
          !hitListingFallback &&
          Math.abs(effectiveCursorTs - targetTs) <= 900 &&
          specRes15m !== null &&
          specRes1h !== null;

        // Fetch strictly closed 15m and 1h bars up to effectiveCursorTs (zero lookahead)
        let res15m: MarketBarsResponse;
        let res1h: MarketBarsResponse;
        if (useSpeculative && specRes15m && specRes1h) {
          res15m = specRes15m;
          res1h = specRes1h;
        } else {
          const before15m = effectiveCursorTs - 900 + 1;
          const before1h = effectiveCursorTs - 3600 + 1;
          [res15m, res1h] = await Promise.all([
            client.getMarketBars({
              symbol,
              tf: '15m',
              limit: 300,
              beforeTs: before15m,
              includeCycle: false,
              useWindowCache: before15m < nowSec - 1800,
              signal,
            }),
            client.getMarketBars({
              symbol,
              tf: '1h',
              limit: 300,
              beforeTs: before1h,
              includeCycle: false,
              useWindowCache: before1h < nowSec - 7200,
              signal,
            }),
          ]);
        }
        if (loadReqIdRef.current !== reqId) return;

        const bars15m = mergeBarsSorted(
          res15m.bars.filter((b) => b.time + 900 <= effectiveCursorTs),
          [],
        );
        const bars1h = mergeBarsSorted(
          res1h.bars.filter((b) => b.time + 3600 <= effectiveCursorTs),
          [],
        );

        const nextKey = ++sessionKeyRef.current;
        historyFetchRef.current.clear();
        forwardFetchRef.current.clear();
        forwardRetryAtRef.current.clear();
        setForwardInFlight(0);
        setLoadingMoreByTf({ '1h': false, '15m': false, '5m': false });
        setReplayNotice(null);
        setPickTarget('none');
        setSharedDrawMode('none');
        setSelectedSymbol(symbol);
        setTimeInput(toDateTimeLocalValue(effectiveCursorTs));
        setCursorTs(effectiveCursorTs);
        const nextDataset = {
          sessionKey: nextKey,
          symbol,
          bars5m,
          bars15m,
          bars1h,
        };
        setDataset(nextDataset);

        // Immediately warm the forward buffer for every TF so playback never starts at the edge.
        prefetchForwardBars(nextDataset, effectiveCursorTs);

        // Quietly backfill older history behind cursor for all 3 TFs after first paint (abort-safe).
        const backfillTargets: ReadonlyArray<{ tf: ReplayTf; oldest: number }> = [
          { tf: '5m', oldest: bars5m.length >= 100 ? bars5m[0].time : 0 },
          { tf: '15m', oldest: bars15m.length >= 100 ? bars15m[0].time : 0 },
          { tf: '1h', oldest: bars1h.length >= 100 ? bars1h[0].time : 0 },
        ];
        for (const target of backfillTargets) {
          if (target.oldest <= 0) continue;
          const warmKey = `${nextKey}|${target.tf}`;
          historyFetchRef.current.set(warmKey, { inFlight: true, exhausted: false });
          void client
            .getMarketBars({
              symbol,
              tf: target.tf,
              limit: 700,
              beforeTs: target.oldest,
              includeCycle: false,
              useWindowCache: true,
              signal,
            })
            .then((extra) => {
              if (sessionKeyRef.current !== nextKey) return;
              const older = extra.bars.filter((b) => b.time < target.oldest);
              historyFetchRef.current.set(warmKey, {
                inFlight: false,
                exhausted: older.length === 0,
              });
              if (older.length > 0) {
                setDataset((prev) => {
                  if (!prev || prev.sessionKey !== nextKey) return prev;
                  if (target.tf === '5m') {
                    return { ...prev, bars5m: mergeBarsSorted(older, prev.bars5m) };
                  }
                  if (target.tf === '15m') {
                    return { ...prev, bars15m: mergeBarsSorted(older, prev.bars15m) };
                  }
                  return { ...prev, bars1h: mergeBarsSorted(older, prev.bars1h) };
                });
              }
            })
            .catch(() => {
              if (sessionKeyRef.current === nextKey) {
                historyFetchRef.current.set(warmKey, { inFlight: false, exhausted: false });
              }
            });
        }
      } catch (err) {
        if (loadReqIdRef.current !== reqId) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (loadReqIdRef.current === reqId) {
          setLoading(false);
          setLoadingMeta(null);
        }
      }
    },
    [client, cursorTs, markPrice, position, prefetchForwardBars, settleActivePosition, t],
  );

  // Launch immediately into a naked 3-TF chart replay on mount, restoring persisted session if present.
  useEffect(() => {
    if (didBootRef.current) return;
    const timer = window.setTimeout(() => {
      didBootRef.current = true;
      if (initialAccount.cursorTs && initialAccount.cursorTs >= MIN_VALID_REPLAY_TS) {
        void loadReplayAt(initialSymbol, initialAccount.cursorTs, {
          exact: true,
          mode: 'boot',
          preservePosition: true,
        });
      } else {
        const defaultTs = Math.floor(Date.now() / 1000) - 7 * 86400;
        void loadReplayAt(initialSymbol, defaultTs, { exact: false, mode: 'boot' });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [initialAccount.cursorTs, initialSymbol, loadReplayAt]);

  const handleRandomSession = useCallback(() => {
    let nextSym = selectedSymbol;
    if (randomSymbolMode === 'all') {
      const pool =
        randomCryptoPool.length > 1
          ? randomCryptoPool.filter((s) => s !== selectedSymbol)
          : randomCryptoPool;
      nextSym = pool[Math.floor(Math.random() * pool.length)] ?? selectedSymbol;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const daysBack = 3 + Math.random() * (randomDays - 3);
    const rawTs = Math.floor((nowSec - daysBack * 86400) / 300) * 300;
    void loadReplayAt(nextSym, rawTs, { exact: false, mode: 'random' });
  }, [loadReplayAt, randomCryptoPool, randomDays, randomSymbolMode, selectedSymbol]);

  const handleJumpTime = useCallback(() => {
    const parsed = fromDateTimeLocalValue(timeInput);
    if (parsed == null) return;
    void loadReplayAt(selectedSymbol, parsed, { exact: true, mode: 'jump' });
  }, [loadReplayAt, selectedSymbol, timeInput]);

  const handleSymbolChange = useCallback(
    (nextSym: string) => {
      const targetTs = fromDateTimeLocalValue(timeInput) ?? (cursorTs || Math.floor(Date.now() / 1000) - 7 * 86400);
      void loadReplayAt(nextSym, targetTs, { exact: true, mode: 'symbol' });
    },
    [cursorTs, loadReplayAt, timeInput],
  );

  // Seamless scroll-left infinite history pagination (capped at MAX_BARS_PER_TF)
  const handleLoadMoreHistory = useCallback(
    async (tf: ReplayTf, oldestTimeSec: number) => {
      if (!dataset || !Number.isFinite(oldestTimeSec) || oldestTimeSec <= 0) return;
      const existingLen =
        tf === '5m'
          ? dataset.bars5m.length
          : tf === '15m'
            ? dataset.bars15m.length
            : dataset.bars1h.length;
      const key = `${dataset.sessionKey}|${tf}`;
      if (existingLen >= MAX_BARS_PER_TF) {
        historyFetchRef.current.set(key, { inFlight: false, exhausted: true });
        return;
      }
      const guard = historyFetchRef.current.get(key) ?? { inFlight: false, exhausted: false };
      if (guard.inFlight || guard.exhausted) return;

      historyFetchRef.current.set(key, { inFlight: true, exhausted: false });
      setLoadingMoreByTf((prev) => ({ ...prev, [tf]: true }));
      const capturedSessionKey = dataset.sessionKey;

      try {
        const res = await client.getMarketBars({
          symbol: dataset.symbol,
          tf,
          limit: 1000,
          beforeTs: oldestTimeSec,
          signal: replayAbortRef.current?.signal,
        });
        if (sessionKeyRef.current !== capturedSessionKey) return;

        const older = res.bars.filter((b) => b.time < oldestTimeSec);
        if (older.length === 0) {
          historyFetchRef.current.set(key, { inFlight: false, exhausted: true });
          return;
        }
        historyFetchRef.current.set(key, { inFlight: false, exhausted: false });
        setDataset((prev) => {
          if (!prev || prev.sessionKey !== capturedSessionKey) return prev;
          const merged = mergeBarsSorted(older, barsForTfOf(prev, tf)).slice(-MAX_BARS_PER_TF);
          if (tf === '5m') return { ...prev, bars5m: merged };
          if (tf === '15m') return { ...prev, bars15m: merged };
          return { ...prev, bars1h: merged };
        });
      } catch {
        if (sessionKeyRef.current === capturedSessionKey) {
          historyFetchRef.current.set(key, { inFlight: false, exhausted: false });
        }
      } finally {
        if (sessionKeyRef.current === capturedSessionKey) {
          setLoadingMoreByTf((prev) => ({ ...prev, [tf]: false }));
        }
      }
    },
    [barsForTfOf, client, dataset],
  );

  const loadMoreFnRef = useRef(handleLoadMoreHistory);
  loadMoreFnRef.current = handleLoadMoreHistory;
  const loadMoreHandlers = useMemo<Record<ReplayTf, (oldestTs: number) => void>>(
    () => ({
      '1h': (ts: number) => void loadMoreFnRef.current('1h', ts),
      '15m': (ts: number) => void loadMoreFnRef.current('15m', ts),
      '5m': (ts: number) => void loadMoreFnRef.current('5m', ts),
    }),
    [],
  );

  const stepForward = useCallback(
    async (barsCount: number, runUntilExit = false, playbackRevision?: number) => {
      const reqId = loadReqIdRef.current;
      if (loading || steppingRef.current === reqId) return;
      if (!dataset || dataset.bars5m.length === 0 || cursorTs <= 0) return;
      steppingRef.current = reqId;
      const runPositionId = runUntilExit ? positionRef.current?.id : undefined;
      try {
        const base = dataset;
        let bars5m = base.bars5m;
        let futureBars = bars5m.filter((b) => b.time + 300 > cursorTs);

        const lastOpen = bars5m[bars5m.length - 1].time;
        const atLiveEdge = lastOpen + NEXT_5M_CLOSE_SEC > Math.floor(Date.now() / 1000);
        const requiredBars = runUntilExit ? 1 : barsCount;
        if (futureBars.length < requiredBars && !atLiveEdge) {
          const merged5m = await fetchForwardTf(base, '5m');
          if (loadReqIdRef.current !== reqId) return;
          if (playbackRevision !== undefined && playbackRevisionRef.current !== playbackRevision) return;
          if (merged5m.length > 0) bars5m = merged5m;
          futureBars = bars5m.filter((b) => b.time + 300 > cursorTs);
        }
        if (futureBars.length === 0) {
          setPlaying(false);
          setReplayNotice(t(atLiveEdge ? 'train.noFutureBars' : 'train.forwardUnavailable'));
          return;
        }

        const initialPos = positionRef.current;
        if (runUntilExit && (!initialPos || initialPos.id !== runPositionId)) return;
        const slice = runUntilExit ? futureBars : futureBars.slice(0, barsCount);
        let nextCursorTs = cursorTs;

        let curPos: PaperPosition | null = initialPos
          ? {
              ...initialPos,
              tpTargets: initialPos.tpTargets?.map((tgt) => ({ ...tgt })),
            }
          : null;
        let curPending = [...pendingOrdersRef.current];
        let pendingChanged = false;
        let posChanged = false;
        let syncedSl: number | null = null;
        let syncedTp: number | null = null;
        let balanceDelta = 0;
        let feeDelta = 0;
        const newFills: TradeFillItem[] = [];
        const newTrades: PaperTradeRecord[] = [];

        for (const bar of slice) {
          nextCursorTs = bar.time + 300;

          // 1. Evaluate pending limit/stop orders BEFORE exit checks on each revealed 5m bar.
          if (!curPos && curPending.length > 0) {
            const matchIdx = curPending.findIndex((ord) => {
              if (ord.symbol !== base.symbol) return false;
              return evalPendingOrderTrigger(ord, bar).triggered;
            });
            if (matchIdx >= 0) {
              const ord = curPending[matchIdx];
              const { fillPrice } = evalPendingOrderTrigger(ord, bar);
              curPending = [...curPending.slice(0, matchIdx), ...curPending.slice(matchIdx + 1)];
              pendingChanged = true;
              const entryNotional = ord.qty * fillPrice;
              const entryFee = entryNotional * ord.feeRate;
              const posId = `paper-${Date.now()}-${matchIdx}`;
              curPos = {
                id: posId,
                symbol: ord.symbol,
                side: ord.side,
                entryPrice: fillPrice,
                entryTime: bar.time,
                margin: ord.margin,
                leverage: ord.leverage,
                tranches: ord.tranches,
                qty: ord.qty,
                initialQty: ord.qty,
                feeRate: ord.feeRate,
                entryFee,
                sl: ord.sl,
                tp: ord.tp,
                tpTargets: ord.tpTargets?.map((tgt) => ({ ...tgt })),
                trailingStopDist: ord.trailingStopDist,
              };
              posChanged = true;
              syncedSl = ord.sl > 0 ? ord.sl : null;
              syncedTp = ord.tp > 0 ? ord.tp : null;
              newFills.push({
                fill_id: `${posId}-entry`,
                order_id: `${posId}-entry`,
                symbol: ord.symbol,
                side: ord.side === 'long' ? 'BUY' : 'SELL',
                position_side: ord.side === 'long' ? 'LONG' : 'SHORT',
                price: fillPrice,
                qty: ord.qty,
                quote_qty: entryNotional,
                commission: entryFee,
                commission_asset: 'USDT',
                realized_pnl: 0,
                time_ms: bar.time * 1000,
                trade_id: `${posId}-entry`,
              });
            }
          }

          // 2. Conservative intrabar exit checks (`liq` before `sl` before `tp` / `tpTargets`).
          if (curPos) {
            const liqPrice = calcLiqPrice(curPos.entryPrice, curPos.side, curPos.leverage);
            const ev = evalBarExits(curPos, bar, liqPrice);
            if (ev.fullExit) {
              const settled = computePartialSettlement(
                curPos,
                1,
                ev.fullExit.price,
                bar.time,
                ev.fullExit.reason,
                'exit',
              );
              balanceDelta += settled.realizedPnl;
              feeDelta += settled.feeUsd;
              newFills.push(settled.fill);
              newTrades.push(settled.trade);
              curPos = null;
              posChanged = true;
              break;
            }
            if (ev.partialFills.length > 0) {
              for (const pf of ev.partialFills) {
                if (!curPos) break;
                if (curPos.tpTargets) {
                  curPos = {
                    ...curPos,
                    tpTargets: curPos.tpTargets.map((tgt) =>
                      tgt.id === pf.targetId ? { ...tgt, filled: true } : tgt,
                    ),
                  };
                }
                const baseQty =
                  curPos.initialQty && curPos.initialQty > 0 ? curPos.initialQty : curPos.qty;
                const effectiveRatio = curPos.qty > 0 ? Math.min(1, (baseQty * pf.closeRatio) / curPos.qty) : 1;
                const settled = computePartialSettlement(
                  curPos,
                  effectiveRatio,
                  pf.price,
                  bar.time,
                  'tp',
                  'tp',
                );
                balanceDelta += settled.realizedPnl;
                feeDelta += settled.feeUsd;
                newFills.push(settled.fill);
                newTrades.push(settled.trade);
                curPos = settled.remainPart;
                posChanged = true;
                if (curPos && pf.moveSlToBe) {
                  const shouldMoveBe =
                    curPos.sl <= 0 ||
                    (curPos.side === 'long'
                      ? curPos.sl < curPos.entryPrice
                      : curPos.sl > curPos.entryPrice);
                  if (shouldMoveBe) {
                    curPos = { ...curPos, sl: curPos.entryPrice };
                    syncedSl = curPos.entryPrice;
                  }
                }
              }
              if (!curPos) break;
            }

            // 3. Monotonic trailing stop advancement from favorable bar extremes.
            if (curPos && curPos.trailingStopDist && curPos.trailingStopDist > 0) {
              const nextSl = calcTrailingStopUpdate(
                curPos.side,
                curPos.sl,
                curPos.trailingStopDist,
                bar,
              );
              if (nextSl !== curPos.sl) {
                curPos = { ...curPos, sl: nextSl };
                posChanged = true;
                syncedSl = nextSl;
              }
            }
          }
        }

        setCursorTs(nextCursorTs);
        setTimeInput(toDateTimeLocalValue(nextCursorTs));
        setReplayNotice(null);

        if (balanceDelta !== 0) {
          setBalance((prev) => Math.max(0, prev + balanceDelta));
        }
        if (feeDelta !== 0) {
          setCumulativeFees((prev) => prev + feeDelta);
        }
        if (newFills.length > 0) {
          setFills((prev) => [...prev, ...newFills]);
        }
        if (newTrades.length > 0) {
          setTrades((prev) => [...newTrades.slice().reverse(), ...prev]);
        }
        if (pendingChanged) {
          setPendingOrders(curPending);
        }
        if (posChanged) {
          setPosition(curPos);
          if (!curPos) {
            setAddMarginText('');
            setSlInput('');
            setTpInput('');
            setTp1Input('');
            setTp2Input('');
            setTradeErr(null);
          } else {
            const dec = inferPriceDecimals(curPos.entryPrice);
            if (syncedSl !== null && syncedSl > 0) {
              setSlInput(syncedSl.toFixed(dec));
            }
            if (syncedTp !== null && syncedTp > 0) {
              setTpInput(syncedTp.toFixed(dec));
            }
          }
        }
        const lastCachedOpen = bars5m[bars5m.length - 1].time;
        if (
          nextCursorTs >= lastCachedOpen + 300 &&
          lastCachedOpen + NEXT_5M_CLOSE_SEC > Math.floor(Date.now() / 1000)
        ) {
          setPlaying(false);
        }
        const stepDataset = bars5m === base.bars5m ? base : { ...base, bars5m };
        prefetchForwardBars(stepDataset, nextCursorTs);
      } finally {
        if (steppingRef.current === reqId) steppingRef.current = null;
      }
    },
    [cursorTs, dataset, fetchForwardTf, loading, prefetchForwardBars, settleActivePosition, t],
  );

  const stepBackward = useCallback(
    async (barsCount: number) => {
      const reqId = loadReqIdRef.current;
      if (loading || steppingRef.current === reqId || barsCount <= 0) return;
      if (!dataset || dataset.bars5m.length === 0 || cursorTs <= 0) return;
      steppingRef.current = reqId;
      ++playbackRevisionRef.current;
      setPlaying(false);
      try {
        const base = dataset;
        const capturedSessionKey = base.sessionKey;
        let bars5m = base.bars5m;
        let closedEnd = upperBoundClosedBars(bars5m, cursorTs, 300);

        // If we don't have enough older 5m bars loaded behind cursorTs, pull an older page first.
        if (closedEnd <= barsCount) {
          const oldest5m = bars5m[0]?.time ?? 0;
          if (oldest5m > 0 && bars5m.length < MAX_BARS_PER_TF) {
            setLoadingMoreByTf((prev) => ({ ...prev, '5m': true }));
            try {
              const res = await client.getMarketBars({
                symbol: base.symbol,
                tf: '5m',
                limit: 1000,
                beforeTs: oldest5m,
                includeCycle: false,
                useWindowCache: true,
                signal: replayAbortRef.current?.signal,
              });
              if (loadReqIdRef.current !== reqId || sessionKeyRef.current !== capturedSessionKey) {
                return;
              }
              const older = res.bars.filter((b) => b.time < oldest5m && b.close > 0);
              if (older.length > 0) {
                bars5m = mergeBarsSorted(older, bars5m).slice(-MAX_BARS_PER_TF);
                setDataset((prev) => {
                  if (!prev || prev.sessionKey !== capturedSessionKey) return prev;
                  return {
                    ...prev,
                    bars5m: mergeBarsSorted(older, prev.bars5m).slice(-MAX_BARS_PER_TF),
                  };
                });
                closedEnd = upperBoundClosedBars(bars5m, cursorTs, 300);
              }
            } catch {
              // Fall back to whatever bars are already cached.
            } finally {
              if (sessionKeyRef.current === capturedSessionKey) {
                setLoadingMoreByTf((prev) => ({ ...prev, '5m': false }));
              }
            }
          }
        }

        if (closedEnd <= 1) {
          setReplayNotice(t('train.noOlderBars'));
          return;
        }

        const targetIdx = Math.max(0, closedEnd - 1 - barsCount);
        let nextCursorTs = bars5m[targetIdx].time + 300;

        // Prevent look-ahead bias when a paper position is open: block rewinding before entryTime.
        const activePosition = positionRef.current;
        let blockedByPosition = false;
        if (activePosition && activePosition.symbol === base.symbol) {
          const minAllowedCursorTs = activePosition.entryTime + 300;
          if (cursorTs <= minAllowedCursorTs) {
            setReplayNotice(t('train.rewindBlockedOpenPos'));
            return;
          }
          if (nextCursorTs < minAllowedCursorTs) {
            nextCursorTs = minAllowedCursorTs;
            blockedByPosition = true;
          }
        }

        if (nextCursorTs >= cursorTs) {
          setReplayNotice(
            blockedByPosition ? t('train.rewindBlockedOpenPos') : t('train.noOlderBars'),
          );
          return;
        }

        setCursorTs(nextCursorTs);
        setTimeInput(toDateTimeLocalValue(nextCursorTs));
        setReplayNotice(blockedByPosition ? t('train.rewindBlockedOpenPos') : null);

        // Quietly keep 15m and 1h history buffered behind the rewound cursor.
        const oldest15m = base.bars15m[0]?.time ?? 0;
        if (oldest15m > 0 && nextCursorTs - oldest15m < 60 * 900) {
          void loadMoreFnRef.current('15m', oldest15m);
        }
        const oldest1h = base.bars1h[0]?.time ?? 0;
        if (oldest1h > 0 && nextCursorTs - oldest1h < 60 * 3600) {
          void loadMoreFnRef.current('1h', oldest1h);
        }
      } finally {
        if (steppingRef.current === reqId) steppingRef.current = null;
      }
    },
    [client, cursorTs, dataset, loading, t],
  );

  const handleStepCursor = useCallback(
    (delta: 1 | -1) => {
      if (delta > 0) void stepForward(1);
      else void stepBackward(1);
    },
    [stepBackward, stepForward],
  );

  // Playback timer
  useEffect(() => {
    if (!playing) return;
    const revision = playbackRevisionRef.current;
    const id = window.setInterval(() => {
      void stepForward(1, false, revision);
    }, SPEED_MS[playSpeed]);
    return () => window.clearInterval(id);
  }, [playSpeed, playing, stepForward]);

  const buildConfiguredTpTargets = useCallback(
    (side: 'long' | 'short', refEntry: number): PaperTpTarget[] | undefined => {
      if (!multiTpEnabled) return undefined;
      const targets: PaperTpTarget[] = [];
      const p1 = parsePositiveFloat(tp1Input);
      const p2 = parsePositiveFloat(tp2Input);
      const validSide = (px: number) =>
        Number.isFinite(px) && px > 0 && (side === 'long' ? px > refEntry : px < refEntry);
      if (validSide(p1) && tp1RatioPct > 0) {
        targets.push({
          id: 'tp1',
          price: p1,
          closeRatio: Math.min(1, Math.max(0.05, tp1RatioPct / 100)),
          moveSlToBe: tp1AutoBe,
        });
      }
      if (validSide(p2) && tp2RatioPct > 0) {
        targets.push({
          id: 'tp2',
          price: p2,
          closeRatio: Math.min(1, Math.max(0.05, tp2RatioPct / 100)),
          moveSlToBe: false,
        });
      }
      return targets.length > 0 ? targets : undefined;
    },
    [multiTpEnabled, tp1AutoBe, tp1Input, tp1RatioPct, tp2Input, tp2RatioPct],
  );

  const openPaperPosition = useCallback(
    (side: 'long' | 'short') => {
      if (!dataset || markPrice <= 0 || visible5mBars.length === 0 || position) return;
      const isPending = orderType !== 'market';
      const refEntry = isPending ? parsePositiveFloat(entryTriggerInput) : markPrice;
      if (!Number.isFinite(refEntry) || refEntry <= 0) {
        setTradeErr(t('train.err.needEntryTrigger'));
        return;
      }

      const slVal = parsePositiveFloat(slInput);
      const tpVal = parsePositiveFloat(tpInput);
      const sl = Number.isFinite(slVal) ? slVal : 0;
      const tp = Number.isFinite(tpVal) ? tpVal : 0;
      const feeRate = feeRatePct / 100;

      let effectiveMargin = 0;
      let notional = 0;
      let qty = 0;
      let tranches = 0;

      if (sizingMode !== 'tranches') {
        const riskCheck = calcRiskBasedSizing({
          balance,
          availableMargin: Math.max(0, balance),
          mode: sizingMode,
          riskPct,
          riskUsd,
          entryPrice: refEntry,
          stopPrice: sl,
          side,
          leverage,
          feeRate,
          symbol: dataset.symbol,
        });
        if (!riskCheck.ok && riskCheck.errorKey) {
          setTradeErr(t(riskCheck.errorKey));
          return;
        }
        effectiveMargin = riskCheck.requiredMargin;
        notional = riskCheck.notional;
        qty = riskCheck.qty;
        tranches = riskCheck.tranches;
      } else {
        const availableMargin = Math.max(0, balance);
        const sizingCheck = validatePaperOrderSizing({
          margin: marginInput,
          leverage,
          availableMargin,
          totalCapital: balance,
          symbol: dataset.symbol,
        });
        if (!sizingCheck.ok && sizingCheck.errorKey) {
          setTradeErr(t(sizingCheck.errorKey));
          return;
        }
        if (sl > 0) {
          if (side === 'long' && sl >= refEntry) {
            setTradeErr(t('train.err.invalidSlLong'));
            return;
          }
          if (side === 'short' && sl <= refEntry) {
            setTradeErr(t('train.err.invalidSlShort'));
            return;
          }
        }
        effectiveMargin = Math.min(balance, marginInput);
        notional = effectiveMargin * leverage;
        qty = notional / refEntry;
        tranches =
          selectedTranches !== null
            ? selectedTranches
            : (calcEquivalentTranches(balance, effectiveMargin) ?? sizingCheck.tranches);
      }

      if (tp > 0) {
        if (side === 'long' && tp <= refEntry) {
          setTradeErr(t('train.err.invalidTpLong'));
          return;
        }
        if (side === 'short' && tp >= refEntry) {
          setTradeErr(t('train.err.invalidTpShort'));
          return;
        }
      }

      const tpTargets = buildConfiguredTpTargets(side, refEntry);
      const trailPct = parsePositiveFloat(trailingPctText);
      const trailingStopDist =
        trailingEnabled && Number.isFinite(trailPct) && trailPct > 0
          ? refEntry * (trailPct / 100)
          : undefined;
      const barTime = visible5mBars[visible5mBars.length - 1].time;

      if (isPending) {
        const pendingId = `pend-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const nextOrder: PendingPaperOrder = {
          id: pendingId,
          symbol: dataset.symbol,
          side,
          orderType,
          triggerPrice: refEntry,
          margin: effectiveMargin,
          leverage,
          tranches,
          qty,
          feeRate,
          sl,
          tp,
          tpTargets,
          trailingStopDist,
          createdAt: barTime,
        };
        setPendingOrders((prev) => [...prev, nextOrder]);
        setTradeErr(null);
        return;
      }

      const entryFee = notional * feeRate;
      const id = `paper-${Date.now()}`;

      setPosition({
        id,
        symbol: dataset.symbol,
        side,
        entryPrice: markPrice,
        entryTime: barTime,
        margin: effectiveMargin,
        leverage,
        tranches,
        qty,
        initialQty: qty,
        feeRate,
        entryFee,
        sl,
        tp,
        tpTargets,
        trailingStopDist,
      });
      setFills((prev) => [
        ...prev,
        {
          fill_id: `${id}-entry`,
          order_id: `${id}-entry`,
          symbol: dataset.symbol,
          side: side === 'long' ? 'BUY' : 'SELL',
          position_side: side === 'long' ? 'LONG' : 'SHORT',
          price: markPrice,
          qty,
          quote_qty: notional,
          commission: entryFee,
          commission_asset: 'USDT',
          realized_pnl: 0,
          time_ms: barTime * 1000,
          trade_id: `${id}-entry`,
        },
      ]);
      setTradeErr(null);
      setAddMarginText('');
    },
    [
      balance,
      buildConfiguredTpTargets,
      dataset,
      entryTriggerInput,
      feeRatePct,
      leverage,
      marginInput,
      markPrice,
      orderType,
      position,
      riskPct,
      riskUsd,
      selectedTranches,
      sizingMode,
      slInput,
      t,
      tpInput,
      trailingEnabled,
      trailingPctText,
      visible5mBars,
    ],
  );

  const addToPaperPosition = useCallback(
    (addMarginUsd: number) => {
      if (!dataset || !position || markPrice <= 0 || visible5mBars.length === 0) return;
      const freeMargin = Math.max(0, balance - position.margin);
      const merged = mergeSameSidePosition({
        existing: position,
        addMargin: addMarginUsd,
        addPrice: markPrice,
        totalCapital: balance,
        freeMargin,
      });
      if (!merged.ok && merged.errorKey) {
        setTradeErr(t(merged.errorKey));
        return;
      }
      const barTime = visible5mBars[visible5mBars.length - 1].time;
      const fillId = `${position.id}-add-${Date.now()}`;
      setPosition((prev) =>
        prev
          ? {
              ...prev,
              entryPrice: merged.nextEntryPrice,
              margin: merged.nextMargin,
              qty: merged.nextQty,
              entryFee: merged.nextEntryFee,
              tranches: merged.nextTranches,
            }
          : prev,
      );
      setFills((prev) => [
        ...prev,
        {
          fill_id: fillId,
          order_id: fillId,
          symbol: position.symbol,
          side: position.side === 'long' ? 'BUY' : 'SELL',
          position_side: position.side === 'long' ? 'LONG' : 'SHORT',
          price: markPrice,
          qty: merged.addQty,
          quote_qty: merged.addNotional,
          commission: merged.addFee,
          commission_asset: 'USDT',
          realized_pnl: 0,
          time_ms: barTime * 1000,
          trade_id: fillId,
        },
      ]);
      setAddMarginText('');
      setTradeErr(null);
    },
    [balance, dataset, markPrice, position, t, visible5mBars],
  );

  // Sync live SL/TP edits back onto open position
  const updateOpenSl = useCallback(
    (raw: string) => {
      setSlInput(raw);
      if (!position) return;
      const val = parsePositiveFloat(raw);
      const nextSl = Number.isFinite(val) ? val : 0;
      setPosition((prev) => (prev ? { ...prev, sl: nextSl } : prev));
    },
    [position],
  );

  const updateOpenTp = useCallback(
    (raw: string) => {
      setTpInput(raw);
      if (!position) return;
      const val = parsePositiveFloat(raw);
      const nextTp = Number.isFinite(val) ? val : 0;
      setPosition((prev) => (prev ? { ...prev, tp: nextTp } : prev));
    },
    [position],
  );

  const handleSetBreakevenSl = useCallback(() => {
    if (!position || position.entryPrice <= 0) return;
    const dec = inferPriceDecimals(markPrice || position.entryPrice);
    updateOpenSl(position.entryPrice.toFixed(dec));
    setTradeErr(null);
  }, [markPrice, position, updateOpenSl]);

  const handleSharedDrawModeChange = useCallback((mode: ChartDrawMode) => {
    setSharedDrawMode(mode);
    if (mode !== 'none') {
      setPickTarget('none');
    }
  }, []);

  const syncOpenMultiTp = useCallback(
    (
      nextEnabled: boolean,
      nextTp1: string,
      nextTp1Pct: number,
      nextAutoBe: boolean,
      nextTp2: string,
      nextTp2Pct: number,
    ) => {
      if (!position) return;
      if (!nextEnabled) {
        setPosition((prev) => (prev ? { ...prev, tpTargets: undefined } : prev));
        return;
      }
      const p1 = parsePositiveFloat(nextTp1);
      const p2 = parsePositiveFloat(nextTp2);
      const validSide = (px: number) =>
        Number.isFinite(px) &&
        px > 0 &&
        (position.side === 'long' ? px > position.entryPrice : px < position.entryPrice);
      const prevById = new Map((position.tpTargets ?? []).map((tgt) => [tgt.id, tgt]));
      const nextTargets: PaperTpTarget[] = [];
      if (validSide(p1) && nextTp1Pct > 0) {
        nextTargets.push({
          id: 'tp1',
          price: p1,
          closeRatio: Math.min(1, Math.max(0.05, nextTp1Pct / 100)),
          moveSlToBe: nextAutoBe,
          filled: prevById.get('tp1')?.filled ?? false,
        });
      }
      if (validSide(p2) && nextTp2Pct > 0) {
        nextTargets.push({
          id: 'tp2',
          price: p2,
          closeRatio: Math.min(1, Math.max(0.05, nextTp2Pct / 100)),
          moveSlToBe: false,
          filled: prevById.get('tp2')?.filled ?? false,
        });
      }
      setPosition((prev) =>
        prev ? { ...prev, tpTargets: nextTargets.length > 0 ? nextTargets : undefined } : prev,
      );
    },
    [position],
  );

  const handleToggleMultiTp = useCallback(() => {
    setMultiTpEnabled((prev) => {
      const next = !prev;
      syncOpenMultiTp(next, tp1Input, tp1RatioPct, tp1AutoBe, tp2Input, tp2RatioPct);
      return next;
    });
  }, [syncOpenMultiTp, tp1AutoBe, tp1Input, tp1RatioPct, tp2Input, tp2RatioPct]);

  const handleTp1InputChange = useCallback(
    (raw: string) => {
      setTp1Input(raw);
      syncOpenMultiTp(multiTpEnabled, raw, tp1RatioPct, tp1AutoBe, tp2Input, tp2RatioPct);
    },
    [multiTpEnabled, syncOpenMultiTp, tp1AutoBe, tp1RatioPct, tp2Input, tp2RatioPct],
  );

  const handleTp1RatioChange = useCallback(
    (pct: number) => {
      const safe = Number.isFinite(pct) ? Math.min(90, Math.max(10, Math.round(pct))) : 50;
      setTp1RatioPct(safe);
      syncOpenMultiTp(multiTpEnabled, tp1Input, safe, tp1AutoBe, tp2Input, tp2RatioPct);
    },
    [multiTpEnabled, syncOpenMultiTp, tp1AutoBe, tp1Input, tp2Input, tp2RatioPct],
  );

  const handleTp1AutoBeChange = useCallback(
    (enabled: boolean) => {
      setTp1AutoBe(enabled);
      syncOpenMultiTp(multiTpEnabled, tp1Input, tp1RatioPct, enabled, tp2Input, tp2RatioPct);
    },
    [multiTpEnabled, syncOpenMultiTp, tp1Input, tp1RatioPct, tp2Input, tp2RatioPct],
  );

  const handleTp2InputChange = useCallback(
    (raw: string) => {
      setTp2Input(raw);
      syncOpenMultiTp(multiTpEnabled, tp1Input, tp1RatioPct, tp1AutoBe, raw, tp2RatioPct);
    },
    [multiTpEnabled, syncOpenMultiTp, tp1AutoBe, tp1Input, tp1RatioPct, tp2RatioPct],
  );

  const handleTp2RatioChange = useCallback(
    (pct: number) => {
      const safe = Number.isFinite(pct) ? Math.min(100, Math.max(10, Math.round(pct))) : 50;
      setTp2RatioPct(safe);
      syncOpenMultiTp(multiTpEnabled, tp1Input, tp1RatioPct, tp1AutoBe, tp2Input, safe);
    },
    [multiTpEnabled, syncOpenMultiTp, tp1AutoBe, tp1Input, tp1RatioPct, tp2Input],
  );

  const handleApplySplitPreset = useCallback(() => {
    const refEntry = position
      ? position.entryPrice
      : orderType !== 'market' && Number.isFinite(parsePositiveFloat(entryTriggerInput))
        ? parsePositiveFloat(entryTriggerInput)
        : markPrice;
    const slVal = parsePositiveFloat(slInput);
    if (!Number.isFinite(refEntry) || refEntry <= 0 || !Number.isFinite(slVal) || slVal <= 0 || slVal === refEntry) {
      setMultiTpEnabled(true);
      return;
    }
    const oneR = Math.abs(refEntry - slVal);
    const dirSign = position ? (position.side === 'long' ? 1 : -1) : slVal < refEntry ? 1 : -1;
    const dec = inferPriceDecimals(refEntry);
    const p1 = (refEntry + dirSign * oneR).toFixed(dec);
    const p2 = (refEntry + dirSign * oneR * 2).toFixed(dec);
    setMultiTpEnabled(true);
    setTp1Input(p1);
    setTp1RatioPct(50);
    setTp1AutoBe(true);
    setTp2Input(p2);
    setTp2RatioPct(50);
    syncOpenMultiTp(true, p1, 50, true, p2, 50);
    setTradeErr(null);
  }, [entryTriggerInput, markPrice, orderType, position, slInput, syncOpenMultiTp]);

  const handleToggleTrailing = useCallback(() => {
    setTrailingEnabled((prev) => {
      const next = !prev;
      if (position) {
        const pct = parsePositiveFloat(trailingPctText);
        const dist =
          next && Number.isFinite(pct) && pct > 0 ? position.entryPrice * (pct / 100) : undefined;
        setPosition((p) => (p ? { ...p, trailingStopDist: dist } : p));
      }
      return next;
    });
  }, [position, trailingPctText]);

  const handleTrailingPctChange = useCallback(
    (raw: string) => {
      setTrailingPctText(raw);
      if (position && trailingEnabled) {
        const pct = parsePositiveFloat(raw);
        const dist = Number.isFinite(pct) && pct > 0 ? position.entryPrice * (pct / 100) : undefined;
        setPosition((p) => (p ? { ...p, trailingStopDist: dist } : p));
      }
    },
    [position, trailingEnabled],
  );

  const handleCancelPendingOrder = useCallback((id: string) => {
    setPendingOrders((prev) => prev.filter((ord) => ord.id !== id));
  }, []);

  const handleSizingModeChange = useCallback((mode: SizingMode) => {
    setSizingMode(mode);
    setTradeErr(null);
  }, []);

  const handleSelectRiskPctPreset = useCallback((preset: RiskPctPreset) => {
    setRiskPct(preset);
    setRiskPctText(String(preset));
    setTradeErr(null);
  }, []);

  const handleRiskPctChange = useCallback((raw: string) => {
    setRiskPctText(raw);
    const parsed = parsePositiveFloat(raw);
    setRiskPct(Number.isFinite(parsed) ? parsed : 0);
    setTradeErr(null);
  }, []);

  const handleRiskUsdChange = useCallback((raw: string) => {
    setRiskUsdText(raw);
    const parsed = parsePositiveFloat(raw);
    setRiskUsd(Number.isFinite(parsed) ? parsed : 0);
    setTradeErr(null);
  }, []);

  const handleOrderTypeChange = useCallback((nextType: PaperOrderType) => {
    setOrderType(nextType);
    if (nextType === 'market') {
      setPickTarget((prev) => (prev === 'entry' ? 'none' : prev));
    } else if (!entryTriggerInput && markPrice > 0) {
      const dec = inferPriceDecimals(markPrice);
      setEntryTriggerInput(markPrice.toFixed(dec));
    }
    setTradeErr(null);
  }, [entryTriggerInput, markPrice]);

  const togglePickMode = useCallback(
    (target: DockPickTarget) => {
      const nextTarget: 'none' | DockPickTarget = pickTarget === target ? 'none' : target;
      setSharedDrawMode('none');
      setPickTarget(nextTarget);
      if (nextTarget !== 'none') {
        setBlotterOpen((prev) => {
          if (prev) resumeBlotterAfterPickRef.current = true;
          return false;
        });
      } else {
        resumeBlotterAfterPickRef.current = false;
      }
    },
    [pickTarget],
  );

  const handleChartPricePick = useCallback(
    (px: number) => {
      if (
        sharedDrawMode !== 'none' ||
        pickTarget === 'none' ||
        markPrice <= 0 ||
        !Number.isFinite(px) ||
        px <= 0
      ) {
        return;
      }
      const dec = inferPriceDecimals(markPrice);
      const formatted = px.toFixed(dec);
      if (pickTarget === 'entry') {
        setEntryTriggerInput(formatted);
      } else if (pickTarget === 'tp') {
        if (position) updateOpenTp(formatted);
        else setTpInput(formatted);
      } else {
        if (position) updateOpenSl(formatted);
        else setSlInput(formatted);
      }
      setPickTarget('none');
      if (resumeBlotterAfterPickRef.current) {
        resumeBlotterAfterPickRef.current = false;
        setBlotterOpen(true);
      }
    },
    [markPrice, pickTarget, position, sharedDrawMode, updateOpenSl, updateOpenTp],
  );

  const activeSym = dataset?.symbol ?? selectedSymbol;

  const trainDrawings = useMemo<ChartDrawingItem[]>(
    () => drawingsBySymbol[activeSym] ?? EMPTY_DRAWINGS,
    [activeSym, drawingsBySymbol],
  );

  const handleCreateDrawing = useCallback(
    (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const now = Math.floor(Date.now() / 1000);
      const sym = dataset?.symbol ?? selectedSymbol;
      const id = drawingIdRef.current++;
      setDrawingsBySymbol((prev) => {
        const current = prev[sym] ?? [];
        const nextList = [
          ...current,
          {
            id,
            symbol: sym,
            kind,
            points,
            created_at: now,
            updated_at: now,
          },
        ].slice(-MAX_PERSISTED_DRAWINGS_PER_SYMBOL);
        return { ...prev, [sym]: nextList };
      });
    },
    [dataset?.symbol, selectedSymbol],
  );

  const handleUpdateDrawing = useCallback(
    (id: number, points: ChartDrawingPoint[]) => {
      const now = Math.floor(Date.now() / 1000);
      const sym = dataset?.symbol ?? selectedSymbol;
      setDrawingsBySymbol((prev) => {
        const current = prev[sym];
        if (!current) return prev;
        return {
          ...prev,
          [sym]: current.map((d) => (d.id === id ? { ...d, points, updated_at: now } : d)),
        };
      });
    },
    [dataset?.symbol, selectedSymbol],
  );

  const handleDeleteDrawing = useCallback(
    (id: number) => {
      const sym = dataset?.symbol ?? selectedSymbol;
      setDrawingsBySymbol((prev) => {
        const current = prev[sym];
        if (!current) return prev;
        const nextList = current.filter((d) => d.id !== id);
        if (nextList.length === 0) {
          const rest = { ...prev };
          delete rest[sym];
          return rest;
        }
        return { ...prev, [sym]: nextList };
      });
    },
    [dataset?.symbol, selectedSymbol],
  );

  const handleEraseDrawings = useCallback(() => {
    const sym = dataset?.symbol ?? selectedSymbol;
    setDrawingsBySymbol((prev) => {
      if (!(sym in prev)) return prev;
      const rest = { ...prev };
      delete rest[sym];
      return rest;
    });
  }, [dataset?.symbol, selectedSymbol]);

  const handleDragPriceLine = useCallback(
    (id: string, price: number) => {
      const dec = inferPriceDecimals(markPrice || price);
      const formatted = price.toFixed(dec);
      if (id === 'stop') {
        updateOpenSl(formatted);
      } else if (id === 'target') {
        if (multiTpEnabled) {
          const tp1AlreadyFilled = Boolean(position?.tpTargets?.find((tgt) => tgt.id === 'tp1')?.filled);
          if (tp1AlreadyFilled) handleTp2InputChange(formatted);
          else handleTp1InputChange(formatted);
        } else {
          updateOpenTp(formatted);
        }
      } else if (id === 'target-2') {
        handleTp2InputChange(formatted);
      } else if (id === 'entry' && !position && orderType !== 'market') {
        setEntryTriggerInput(formatted);
      } else if (id.startsWith('pending-')) {
        const orderId = id.slice('pending-'.length);
        setPendingOrders((prev) =>
          prev.map((ord) => (ord.id === orderId ? { ...ord, triggerPrice: price } : ord)),
        );
      }
    },
    [
      handleTp1InputChange,
      handleTp2InputChange,
      markPrice,
      multiTpEnabled,
      orderType,
      position,
      updateOpenSl,
      updateOpenTp,
    ],
  );

  // Keyboard shortcuts: Space / Right (+step), Left (-step), L (Long), S (Short), C (Close), R (Random), Escape (close popover)
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && pickTarget !== 'none') {
        e.preventDefault();
        resumeBlotterAfterPickRef.current = false;
        setPickTarget('none');
        return;
      }
      if (e.key === 'Escape' && blotterOpen) {
        e.preventDefault();
        resumeBlotterAfterPickRef.current = false;
        setBlotterOpen(false);
        return;
      }
      if (e.key === 'Escape' && traderPanelOpen) {
        e.preventDefault();
        setTraderPanelOpen(false);
        return;
      }
      if (e.key === 'Escape' && eventsPanelOpen) {
        e.preventDefault();
        setEventsPanelOpen(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === 'b') {
        e.preventDefault();
        resumeBlotterAfterPickRef.current = false;
        setBlotterOpen((v) => !v);
        return;
      }
      if (e.shiftKey || blotterOpen || traderPanelOpen || eventsPanelOpen) return;
      if (key === ' ') {
        e.preventDefault();
        void stepForward(1);
      } else if (key === 'arrowright') {
        e.preventDefault();
        void stepForward(stepBars);
      } else if (key === 'arrowleft') {
        e.preventDefault();
        void stepBackward(stepBars);
      } else if (key === 'p') {
        e.preventDefault();
        if (!loading) {
          ++playbackRevisionRef.current;
          setPlaying((v) => !v);
        }
      } else if (key === 'b') {
        e.preventDefault();
        setDockToggleSignal((v) => v + 1);
      } else if (key === 't') {
        e.preventDefault();
        setSharedDrawMode('none');
        setPickTarget((prev) => (prev === 'tp' ? 'none' : 'tp'));
      } else if ((key === '1' || key === '2' || key === '3') && !position) {
        e.preventDefault();
        handleSelectTrancheRef.current(Number(key) as TranchePreset);
      } else if (key === 'l' && !position) {
        e.preventDefault();
        openPaperPosition('long');
      } else if (key === 's' && !position) {
        e.preventDefault();
        openPaperPosition('short');
      } else if (key === 'h' && position && markPrice > 0 && cursorTs > 0) {
        e.preventDefault();
        closePartialPosition(0.5);
      } else if (key === 'e' && position) {
        e.preventDefault();
        handleSetBreakevenSl();
      } else if (
        key === 'f' &&
        position &&
        (position.sl > 0 ||
          position.tp > 0 ||
          Boolean(position.tpTargets?.some((tgt) => !tgt.filled && tgt.price > 0)))
      ) {
        e.preventDefault();
        void stepForward(0, true);
      } else if (key === 'c' && position && markPrice > 0 && cursorTs > 0) {
        e.preventDefault();
        const barTime = visible5mBars[visible5mBars.length - 1]?.time ?? cursorTs - 300;
        settleActivePosition(markPrice, barTime, 'manual', position);
      } else if (key === 'r') {
        e.preventDefault();
        handleRandomSession();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    active,
    blotterOpen,
    closePartialPosition,
    cursorTs,
    eventsPanelOpen,
    handleRandomSession,
    handleSetBreakevenSl,
    loading,
    markPrice,
    openPaperPosition,
    pickTarget,
    position,
    settleActivePosition,
    stepBackward,
    stepBars,
    stepForward,
    traderPanelOpen,
    visible5mBars,
  ]);

  const allKeyEvents = useMemo<TrainKeyEvent[]>(
    () => [...customEvents, ...BUILTIN_TRAIN_EVENTS].sort((a, b) => b.time - a.time),
    [customEvents],
  );

  const trainTimeAnnotations = useMemo<ChartTimeAnnotation[]>(() => {
    if (!showEventContext || cursorTs <= 0) return [];
    return allKeyEvents
      .filter((ev) => !ev.symbol || sameSymbol(ev.symbol, activeSym))
      .filter((ev) => ev.time <= cursorTs)
      .map((ev) => ({
        id: ev.id,
        time: ev.time,
        title: ev.title,
        note: ev.note,
        tone: ev.tone,
      }));
  }, [activeSym, allKeyEvents, cursorTs, showEventContext]);

  const handleAddEvent = useCallback((ev: TrainKeyEvent) => {
    setCustomEvents((prev) => {
      const next = [ev, ...prev];
      saveCustomTrainEvents(next);
      return next;
    });
  }, []);

  const handleDeleteEvent = useCallback((id: string) => {
    setCustomEvents((prev) => {
      const next = prev.filter((e) => e.id !== id);
      saveCustomTrainEvents(next);
      return next;
    });
  }, []);

  const handleJumpEvent = useCallback(
    (ev: TrainKeyEvent) => {
      setEventsPanelOpen(false);
      const targetSym = ev.symbol && symbolOptions.includes(ev.symbol) ? ev.symbol : selectedSymbol;
      void loadReplayAt(targetSym, ev.time, { exact: true, mode: 'event' });
    },
    [loadReplayAt, selectedSymbol, symbolOptions],
  );

  // Strict zero-lookahead trader delivery overlay in Train:
  // Only reveal deliveries opened at or before cursorTs, masking future closes until reached.
  const visibleTrainTraderDeliveries = useMemo<ChartTraderDelivery[]>(() => {
    if (!traderOverlay.enabled || cursorTs <= 0) return [];
    const out: ChartTraderDelivery[] = [];
    for (const sel of traderOverlay.selected) {
      const rec = traderOverlay.recordsByTrader[sel.id];
      if (!rec) continue;
      for (const d of rec.deliveries) {
        if (d.symbol !== activeSym) continue;
        if (d.open_time > cursorTs) continue;
        const closeVisible = d.close_time > 0 && d.close_time <= cursorTs;
        out.push({
          id: d.id,
          traderId: sel.id,
          traderName: d.trader_name || sel.nickname,
          source: d.source,
          color: sel.colorVar,
          side: d.side,
          openTime: d.open_time,
          closeTime: closeVisible ? d.close_time : 0,
          entryPrice: d.entry_price,
          exitPrice: closeVisible ? d.exit_price : 0,
          leverage: d.leverage,
          realizedPnl: closeVisible ? d.realized_pnl : 0,
          roiPct: closeVisible ? d.roi_pct : 0,
          status: closeVisible ? d.status : 'open',
        });
      }
    }
    return out;
  }, [activeSym, cursorTs, traderOverlay.enabled, traderOverlay.recordsByTrader, traderOverlay.selected]);

  const handleJumpTraderDelivery = useCallback(
    (sym: string, openTimeSec: number) => {
      setTraderPanelOpen(false);
      const targetTs = Math.max(1546300800, openTimeSec - 1800);
      void loadReplayAt(sym, targetTs, {
        exact: true,
        mode: 'jump',
      });
    },
    [loadReplayAt],
  );

  const activePendingOrders = useMemo(
    () => pendingOrders.filter((ord) => ord.symbol === activeSym),
    [activeSym, pendingOrders],
  );

  const entryRefPrice = useMemo(() => {
    if (position) return position.entryPrice;
    if (orderType !== 'market') {
      const trig = parsePositiveFloat(entryTriggerInput);
      if (Number.isFinite(trig) && trig > 0) return trig;
    }
    return markPrice;
  }, [entryTriggerInput, markPrice, orderType, position]);

  const chartDirection = useMemo<CycleDirection | undefined>(() => {
    if (position) return position.side === 'long' ? 'up' : 'down';
    const sl = parsePositiveFloat(slInput);
    if (Number.isFinite(sl) && sl > 0 && entryRefPrice > 0 && sl !== entryRefPrice) {
      return sl < entryRefPrice ? 'up' : 'down';
    }
    return undefined;
  }, [entryRefPrice, position, slInput]);

  const priceLines5m = useMemo<ChartPriceLineSpec[]>(() => {
    const lines: ChartPriceLineSpec[] = [];
    const sl = parsePositiveFloat(slInput);
    const tp = parsePositiveFloat(tpInput);
    const tp1 = parsePositiveFloat(tp1Input);
    const tp2 = parsePositiveFloat(tp2Input);
    const trig = parsePositiveFloat(entryTriggerInput);

    if (position) {
      lines.push({
        id: 'entry',
        price: position.entryPrice,
        title: position.side === 'long' ? 'Entry L' : 'Entry S',
        color: 'var(--accent-info)',
        dashed: false,
        draggable: false,
      });
    } else if (
      (Number.isFinite(sl) && sl > 0 && entryRefPrice > 0) ||
      (orderType !== 'market' && Number.isFinite(trig) && trig > 0)
    ) {
      lines.push({
        id: 'entry',
        price: entryRefPrice,
        title:
          orderType === 'market'
            ? 'Entry'
            : orderType === 'limit'
              ? 'Limit Entry'
              : 'Stop Entry',
        dragTitle: 'Entry',
        referencePrice: markPrice > 0 ? markPrice : undefined,
        color: 'var(--accent-info)',
        dashed: orderType !== 'market',
        draggable: orderType !== 'market',
      });
    }

    if (Number.isFinite(sl) && sl > 0) {
      const ref = entryRefPrice > 0 ? entryRefPrice : markPrice;
      const slPct = ref > 0 ? ((sl - ref) / ref) * 100 : null;
      lines.push({
        id: 'stop',
        price: sl,
        title: slPct != null ? `SL ${fmtPctPoints(slPct)}` : 'SL',
        dragTitle: 'SL',
        referencePrice: ref > 0 ? ref : undefined,
        color: 'var(--candle-bear)',
        dashed: true,
        draggable: true,
      });
    }

    const ref = entryRefPrice > 0 ? entryRefPrice : markPrice;
    if (multiTpEnabled) {
      const tp1Filled = Boolean(position?.tpTargets?.find((tgt) => tgt.id === 'tp1')?.filled);
      const tp2Filled = Boolean(position?.tpTargets?.find((tgt) => tgt.id === 'tp2')?.filled);
      if (!tp1Filled && Number.isFinite(tp1) && tp1 > 0) {
        const pct = ref > 0 ? ((tp1 - ref) / ref) * 100 : null;
        lines.push({
          id: 'target',
          price: tp1,
          title: pct != null ? `TP1 (${tp1RatioPct}%) ${fmtPctPoints(pct)}` : `TP1 (${tp1RatioPct}%)`,
          dragTitle: 'TP1',
          referencePrice: ref > 0 ? ref : undefined,
          color: 'var(--candle-bull)',
          dashed: true,
          draggable: true,
        });
        if (!tp2Filled && Number.isFinite(tp2) && tp2 > 0) {
          const pct2 = ref > 0 ? ((tp2 - ref) / ref) * 100 : null;
          lines.push({
            id: 'target-2',
            price: tp2,
            title: pct2 != null ? `TP2 (${tp2RatioPct}%) ${fmtPctPoints(pct2)}` : `TP2 (${tp2RatioPct}%)`,
            dragTitle: 'TP2',
            referencePrice: ref > 0 ? ref : undefined,
            color: 'var(--candle-bull)',
            dashed: true,
            draggable: true,
          });
        }
      } else if (!tp2Filled && Number.isFinite(tp2) && tp2 > 0) {
        const pct2 = ref > 0 ? ((tp2 - ref) / ref) * 100 : null;
        lines.push({
          id: 'target',
          price: tp2,
          title: pct2 != null ? `TP2 (${tp2RatioPct}%) ${fmtPctPoints(pct2)}` : `TP2 (${tp2RatioPct}%)`,
          dragTitle: 'TP2',
          referencePrice: ref > 0 ? ref : undefined,
          color: 'var(--candle-bull)',
          dashed: true,
          draggable: true,
        });
      }
    } else if (Number.isFinite(tp) && tp > 0) {
      const tpPct = ref > 0 ? ((tp - ref) / ref) * 100 : null;
      lines.push({
        id: 'target',
        price: tp,
        title: tpPct != null ? `TP ${fmtPctPoints(tpPct)}` : 'TP',
        dragTitle: 'TP',
        referencePrice: ref > 0 ? ref : undefined,
        color: 'var(--candle-bull)',
        dashed: true,
        draggable: true,
      });
    }

    for (const ord of activePendingOrders) {
      const tag = `${ord.side === 'long' ? 'L' : 'S'} ${ord.orderType === 'limit' ? 'Limit' : 'Stop'}`;
      lines.push({
        id: `pending-${ord.id}`,
        price: ord.triggerPrice,
        title: tag,
        dragTitle: tag,
        referencePrice: markPrice > 0 ? markPrice : undefined,
        color: ord.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
        dashed: true,
        draggable: true,
      });
    }

    return lines;
  }, [
    activePendingOrders,
    entryRefPrice,
    entryTriggerInput,
    markPrice,
    multiTpEnabled,
    orderType,
    position,
    slInput,
    tp1Input,
    tp1RatioPct,
    tp2Input,
    tp2RatioPct,
    tpInput,
  ]);

  const visibleFills5m = useMemo<TradeFillItem[]>(() => {
    if (!dataset) return [];
    return fills.filter(
      (f) => f.symbol === dataset.symbol && f.time_ms <= cursorTs * 1000,
    );
  }, [cursorTs, dataset, fills]);

  const activeUnrealized = useMemo(() => {
    if (!position || markPrice <= 0) {
      return { grossPnl: 0, feeUsd: 0, netPnl: 0, roePct: 0 };
    }
    return calcPositionPnl(position, markPrice);
  }, [markPrice, position]);

  const equity = balance + activeUnrealized.netPnl;
  const totalPnl = equity - INITIAL_BALANCE_USD;
  const totalRoePct = (totalPnl / INITIAL_BALANCE_USD) * 100;
  const tranchePlan = useMemo(() => calcTranchePlan(balance, leverage), [balance, leverage]);
  const lockedMargin = position ? position.margin : 0;
  const trancheUsage = useMemo(
    () => calcTrancheUsage(balance, lockedMargin),
    [balance, lockedMargin],
  );
  const orderValidation = useMemo(
    () =>
      validatePaperOrderSizing({
        margin: marginInput,
        leverage,
        availableMargin: trancheUsage.freeMargin,
        totalCapital: balance,
        symbol: activeSym,
      }),
    [activeSym, balance, leverage, marginInput, trancheUsage.freeMargin],
  );
  const riskPreview = useMemo(() => {
    if (sizingMode === 'tranches') return null;
    const slVal = parsePositiveFloat(slInput);
    return calcRiskBasedSizing({
      balance,
      availableMargin: trancheUsage.freeMargin,
      mode: sizingMode,
      riskPct,
      riskUsd,
      entryPrice: entryRefPrice,
      stopPrice: Number.isFinite(slVal) ? slVal : 0,
      leverage,
      feeRate: feeRatePct / 100,
      symbol: activeSym,
    });
  }, [
    activeSym,
    balance,
    entryRefPrice,
    feeRatePct,
    leverage,
    riskPct,
    riskUsd,
    sizingMode,
    slInput,
    trancheUsage.freeMargin,
  ]);
  const effectivePlannedNotional =
    sizingMode === 'tranches' ? orderValidation.notional : (riskPreview?.notional ?? 0);
  const plannedTranches =
    selectedTranches !== null
      ? selectedTranches
      : (calcEquivalentTranches(balance, marginInput) ?? 0);
  const activePosLiqPrice = useMemo(
    () => (position ? calcLiqPrice(position.entryPrice, position.side, position.leverage) : 0),
    [position],
  );
  const isPositionFull = Boolean(
    position &&
      (trancheUsage.freeMargin <= 0.005 || position.tranches >= DEFAULT_TOTAL_TRANCHES - 0.005),
  );
  const addOneMargin = useMemo(
    () => (position ? calcAddOnMarginForUnits(balance, trancheUsage.freeMargin, 1) : 0),
    [balance, position, trancheUsage.freeMargin],
  );
  const addAllMargin = useMemo(
    () => (position ? calcAddOnMarginForUnits(balance, trancheUsage.freeMargin, DEFAULT_TOTAL_TRANCHES) : 0),
    [balance, position, trancheUsage.freeMargin],
  );
  const parsedCustomAddMargin = parsePositiveFloat(addMarginText);
  const customAddValid =
    !isPositionFull &&
    Number.isFinite(parsedCustomAddMargin) &&
    parsedCustomAddMargin > 0 &&
    parsedCustomAddMargin <= trancheUsage.freeMargin + 1e-6;
  const slBeyondLiqWarn = useMemo(() => {
    const slVal = parsePositiveFloat(slInput);
    if (!Number.isFinite(slVal) || markPrice <= 0) return false;
    if (position) {
      return position.side === 'long'
        ? slVal <= activePosLiqPrice
        : slVal >= activePosLiqPrice;
    }
    const longLiq = calcLiqPrice(markPrice, 'long', leverage);
    const shortLiq = calcLiqPrice(markPrice, 'short', leverage);
    return slVal < markPrice ? slVal <= longLiq : slVal >= shortLiq;
  }, [activePosLiqPrice, leverage, markPrice, position, slInput]);

  const slTpDistance = useMemo(() => {
    const sl = parsePositiveFloat(slInput);
    const tp = parsePositiveFloat(tpInput);
    const refBase = position ? markPrice : entryRefPrice > 0 ? entryRefPrice : markPrice;
    const hasSl = Number.isFinite(sl) && sl > 0 && refBase > 0;
    const hasTp = Number.isFinite(tp) && tp > 0 && refBase > 0;
    const slDistPct = hasSl ? ((sl - refBase) / refBase) * 100 : null;
    const slEntryDistPct =
      hasSl && position && position.entryPrice > 0
        ? ((sl - position.entryPrice) / position.entryPrice) * 100
        : null;
    const slWideThreshold = isMajorPerpSymbol(activeSym) ? 1.5 : 3.0;
    const slIsWide = slDistPct != null && Math.abs(slDistPct) >= slWideThreshold;
    const slEstPnlUsd = hasSl
      ? position
        ? position.side === 'long'
          ? (sl - position.entryPrice) * position.qty
          : (position.entryPrice - sl) * position.qty
        : effectivePlannedNotional > 0 && refBase > 0
          ? -effectivePlannedNotional * (Math.abs(sl - refBase) / refBase)
          : null
      : null;
    const tpDistPct = hasTp ? ((tp - refBase) / refBase) * 100 : null;
    const tpRMultiple =
      slDistPct != null &&
      tpDistPct != null &&
      Math.abs(slDistPct) > 0.001 &&
      slDistPct * tpDistPct < 0
        ? Math.abs(tpDistPct) / Math.abs(slDistPct)
        : null;
    return { slDistPct, slEntryDistPct, slIsWide, slEstPnlUsd, tpDistPct, tpRMultiple };
  }, [activeSym, effectivePlannedNotional, entryRefPrice, markPrice, position, slInput, tpInput]);

  const handleSelectTranche = useCallback(
    (preset: TranchePreset) => {
      const nextMargin = calcTrancheMargin(balance, preset);
      setSelectedTranches(preset);
      setMarginInput(nextMargin);
      setMarginText(nextMargin > 0 ? nextMargin.toFixed(2) : '');
      setTradeErr(null);
    },
    [balance],
  );
  handleSelectTrancheRef.current = handleSelectTranche;

  const handleManualMarginChange = useCallback((raw: string) => {
    setMarginText(raw);
    setSelectedTranches(null);
    const parsed = parsePositiveFloat(raw);
    setMarginInput(Number.isFinite(parsed) ? parsed : 0);
    setTradeErr(null);
  }, []);

  const handleManualLeverageChange = useCallback((raw: string) => {
    const val = Number(raw);
    if (!Number.isFinite(val)) return;
    setLeverage(Math.max(1, Math.min(MAX_PAPER_LEVERAGE, Math.round(val))));
    setTradeErr(null);
  }, []);
  const { winCount, winRatePct } = useMemo(() => {
    let wins = 0;
    for (const tr of trades) {
      if (tr.netPnl > 0) wins += 1;
    }
    return {
      winCount: wins,
      winRatePct: trades.length > 0 ? (wins / trades.length) * 100 : null,
    };
  }, [trades]);
  const totalFeesPaid = cumulativeFees + (position ? position.entryFee : 0);

  const loadHeadline = useMemo(() => {
    if (!loading) return '';
    switch (loadingMeta?.mode) {
      case 'random':
        return t('train.loadingRandom');
      case 'symbol':
        return t('train.loadingSymbol');
      case 'jump':
        return t('train.loadingJump');
      case 'event':
        return t('train.loadingEvent');
      default:
        return t('train.loadingHistory');
    }
  }, [loading, loadingMeta?.mode, t]);

  const loadSubline = useMemo(() => {
    if (!loadingMeta) return undefined;
    const symLabel = stripQuoteSuffix(loadingMeta.symbol);
    if (loadingMeta.targetTs) {
      return `${symLabel} · ${fmtCursorClock(loadingMeta.targetTs)}`;
    }
    return symLabel;
  }, [loadingMeta]);

  const visibleTfs = useMemo<ReplayTf[]>(() => {
    if (focusedTf) return [focusedTf];
    return [...DEFAULT_REPLAY_TFS];
  }, [focusedTf]);

  const barsForTf = useCallback(
    (tf: ReplayTf): Bar[] => {
      if (tf === '1h') return visible1hBars;
      if (tf === '15m') return visible15mBars;
      return visible5mBars;
    },
    [visible15mBars, visible1hBars, visible5mBars],
  );

  const lastOpen = dataset?.bars5m.at(-1)?.time;
  const hasFutureBars = lastOpen !== undefined && lastOpen + 300 > cursorTs;
  const nextCloseMs = lastOpen === undefined ? 0 : (lastOpen + NEXT_5M_CLOSE_SEC) * 1000;
  const [reachedCloseMs, setReachedCloseMs] = useState(0);
  const canExtendForward = cursorTs > 0 && nextCloseMs > 0 &&
    nextCloseMs <= Math.max(reachedCloseMs, Date.now());
  useEffect(() => {
    if (hasFutureBars || nextCloseMs === 0 || canExtendForward) return;
    const timer = window.setTimeout(() => setReachedCloseMs(nextCloseMs), nextCloseMs - Date.now());
    return () => window.clearTimeout(timer);
  }, [canExtendForward, hasFutureBars, nextCloseMs]);

  const forwardLoading = forwardInFlight > 0;
  const canStep = hasFutureBars || canExtendForward;
  const canStepBack = cursorTs > 0 && dataset !== null && dataset.bars5m.length > 0;

  const isEntryPickActive = sharedDrawMode === 'none' && pickTarget === 'entry';
  const isSlPickActive = sharedDrawMode === 'none' && pickTarget === 'sl';
  const isTpPickActive = sharedDrawMode === 'none' && pickTarget === 'tp';

  const handleResetAccount = useCallback(() => {
    const resetMargin = calcTrancheMargin(INITIAL_BALANCE_USD, DEFAULT_TRANCHE_COUNT);
    setPlaying(false);
    setPosition(null);
    setPendingOrders([]);
    setOrderType('market');
    setEntryTriggerInput('');
    setSizingMode('tranches');
    setRiskPct(1);
    setRiskPctText('1');
    setRiskUsd(100);
    setRiskUsdText('100');
    setMultiTpEnabled(false);
    setTp1Input('');
    setTp2Input('');
    setTrailingEnabled(false);
    setTrailingPctText('1.0');
    setAddMarginText('');
    setSlInput('');
    setTpInput('');
    setPickTarget('none');
    setSharedDrawMode('none');
    setTrades([]);
    setFills([]);
    setBalance(INITIAL_BALANCE_USD);
    setCumulativeFees(0);
    setSelectedTranches(DEFAULT_TRANCHE_COUNT);
    setMarginInput(resetMargin);
    setMarginText(resetMargin.toFixed(2));
    setLeverage(DEFAULT_LEVERAGE);
    setTradeErr(null);
    try {
      window.localStorage.removeItem(PAPER_ACCOUNT_STORAGE_KEY);
    } catch {
      // Ignore storage error.
    }
  }, []);

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Single-Row TradingView-Style Training Toolbar */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-[11.5px]"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
      >
        {/* Left: Symbol + Time Jump + Random Drill */}
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label={t('train.symbolLabel')}
            value={selectedSymbol}
            onChange={(e) => handleSymbolChange(e.target.value)}
            className="cursor-pointer rounded-[5px] bg-transparent px-2 py-1 font-mono text-[12px] font-semibold outline-none transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            {symbolOptions.map((sym) => (
              <option
                key={sym}
                value={sym}
                style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
              >
                {stripQuoteSuffix(sym)}
              </option>
            ))}
          </select>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <input
            aria-label={t('train.timeLabel')}
            type="datetime-local"
            value={timeInput}
            onChange={(e) => setTimeInput(e.target.value)}
            className="rounded-[5px] bg-transparent px-1.5 py-0.5 font-mono text-[11px] tabular-nums outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-elevated)]"
            style={{ color: 'var(--text-secondary)' }}
          />
          <button
            type="button"
            disabled={loading}
            onClick={handleJumpTime}
            className="rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('train.jumpTime')}
          </button>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            disabled={loading}
            onClick={handleRandomSession}
            className="kairos-press flex items-center gap-1.5 rounded-[5px] border px-2.5 py-1 text-[11.5px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: 'var(--accent-brand-soft)',
              borderColor: 'var(--accent-brand)',
              color: 'var(--accent-brand-text)',
            }}
          >
            {loading && loadingMeta?.mode === 'random' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Shuffle className="h-3.5 w-3.5" />
            )}
            <span>{t('train.randomDrill')}</span>
          </button>

          <select
            aria-label={t('train.randomScope')}
            value={randomSymbolMode}
            onChange={(e) => setRandomSymbolMode(e.target.value === 'all' ? 'all' : 'current')}
            className="cursor-pointer rounded-[5px] bg-transparent px-1.5 py-1 text-[11px] outline-none transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <option value="current" style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>
              {t('train.randomScopeCurrent')}
            </option>
            <option value="all" style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>
              {t('train.randomScopeAll')}
            </option>
          </select>

          <select
            aria-label="Random Range"
            value={randomDays}
            onChange={(e) =>
              setRandomDays(
                Number(e.target.value) as 30 | 180 | 365 | 730 | 1095 | 1825 | 2555,
              )
            }
            className="cursor-pointer rounded-[5px] bg-transparent px-1.5 py-1 font-mono text-[11px] tabular-nums outline-none transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <option value={30} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range30d')}</option>
            <option value={180} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range180d')}</option>
            <option value={365} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range365d')}</option>
            <option value={730} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range730d')}</option>
            <option value={1095} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range1095d')}</option>
            <option value={1825} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range1825d')}</option>
            <option value={2555} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{t('train.range2555d')}</option>
          </select>
        </div>

        {/* Right: Multi-TF Switcher + Zoom/Overlay Dropdowns + Paper Account */}
        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setFocusedTf(null)}
              className="rounded-[5px] px-2 py-1 font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: focusedTf === null ? 'var(--bg-active)' : 'transparent',
                color: focusedTf === null ? 'var(--text-primary)' : 'var(--text-muted)',
              }}
            >
              {t('train.viewAll3')}
            </button>
            {DEFAULT_REPLAY_TFS.map((tf) => {
              const active = focusedTf === tf;
              return (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setFocusedTf(active ? null : tf)}
                  className="rounded-[5px] px-2 py-1 font-mono transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {tf}
                </button>
              );
            })}
          </div>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            disabled={loading}
            onClick={() => setEventsPanelOpen((v) => !v)}
            aria-pressed={eventsPanelOpen}
            className="flex items-center gap-1 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: eventsPanelOpen ? 'var(--bg-active)' : 'transparent',
              color: eventsPanelOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <Bookmark
              className="h-3.5 w-3.5"
              style={{ color: eventsPanelOpen || showEventContext ? 'var(--accent-brand)' : undefined }}
            />
            <span>{t('train.eventsBtn')}</span>
          </button>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <ToolbarDropdown
            label={locale === 'zh' ? '视图' : 'View'}
            icon={<Layers className="h-3.5 w-3.5" />}
            activeDot={traderOverlay.enabled || syncZoom}
            align="right"
            items={[
              {
                id: 'zoom-free',
                label: t('train.zoomFree'),
                active: !syncZoom,
                onSelect: () => setSyncZoom(false),
              },
              {
                id: 'zoom-sync',
                label: t('train.zoomSync'),
                active: syncZoom,
                onSelect: () => setSyncZoom(true),
              },
              {
                id: 'traders',
                label: t('train.tradersBtn'),
                icon: <Users className="h-3.5 w-3.5" />,
                active: traderOverlay.enabled,
                meta: traderOverlay.selected.length > 0 ? traderOverlay.selected.length : undefined,
                title: t('train.tradersTitle'),
                onSelect: () => {
                  traderOverlay.setEnabled(!traderOverlay.enabled);
                  setTraderPanelOpen(true);
                },
              },
            ]}
          />

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            onClick={() => {
              resumeBlotterAfterPickRef.current = false;
              setBlotterOpen((v) => !v);
            }}
            aria-pressed={blotterOpen}
            className="flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{
              backgroundColor: blotterOpen ? 'var(--bg-active)' : 'transparent',
              color: blotterOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <Wallet className="h-3.5 w-3.5" style={{ color: blotterOpen ? 'var(--accent-brand)' : undefined }} />
            <span>{t('train.panelBtn')}</span>
            <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-primary)' }}>
              {fmtUsd(equity)}
            </span>
            {position ? (
              <span
                className="inline-block h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor:
                    activeUnrealized.netPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                }}
              />
            ) : null}
          </button>
        </div>
      </div>

      {/* Pro Trader Delivery Overlay Drawer */}
      <div className="relative z-40 shrink-0">
        <KeyEventsPopover
          open={eventsPanelOpen}
          onClose={() => setEventsPanelOpen(false)}
          events={allKeyEvents}
          activeSymbol={activeSym}
          showOnChart={showEventContext}
          onToggleShowOnChart={setShowEventContext}
          defaultTimeSec={cursorTs > 0 ? cursorTs : undefined}
          onAddEvent={handleAddEvent}
          onDeleteEvent={handleDeleteEvent}
          onJumpEvent={handleJumpEvent}
          align="right"
        />
        <TraderOverlayPanel
          open={traderPanelOpen}
          onClose={() => setTraderPanelOpen(false)}
          client={client}
          activeSymbol={activeSym}
          mode="train"
          cursorTs={cursorTs}
          enabled={traderOverlay.enabled}
          onToggleEnabled={traderOverlay.toggleEnabled}
          selected={traderOverlay.selected}
          recordsByTrader={traderOverlay.recordsByTrader}
          loadingRecords={traderOverlay.loadingRecords}
          onToggleTrader={traderOverlay.toggleTrader}
          onSelectTraders={traderOverlay.selectTraders}
          onClearTraders={traderOverlay.clearTraders}
          onAddCustomTrader={traderOverlay.addCustomTrader}
          onRefreshRecords={traderOverlay.refreshSelectedRecords}
          onJumpToDelivery={handleJumpTraderDelivery}
          align="left"
        />
      </div>

      {/* Main Content: 3-TF Multi-Chart Grid + Clean Paper Trading Sidebar */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Chart Area */}
        <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          {loading ? (
            <div className="kairos-progress-track pointer-events-none absolute top-0 right-0 left-0 z-[25]">
              <div className="kairos-progress-bar" />
            </div>
          ) : null}
          {errorMsg ? (
            <div
              className="flex shrink-0 items-center justify-between border-b px-3 py-1.5 text-[11px]"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--candle-bear)',
                color: 'var(--pnl-neg)',
              }}
            >
              <span>{errorMsg}</span>
            </div>
          ) : null}
          {isEntryPickActive || isSlPickActive || isTpPickActive ? (
            <div
              role="status"
              aria-live="polite"
              data-testid="train-pick-armed-hint"
              className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-[11px]"
              style={{
                backgroundColor: isEntryPickActive
                  ? 'var(--accent-brand-soft)'
                  : isTpPickActive
                    ? 'var(--candle-bull-soft)'
                    : 'var(--candle-bear-soft)',
                borderColor: isEntryPickActive
                  ? 'var(--accent-info)'
                  : isTpPickActive
                    ? 'var(--candle-bull)'
                    : 'var(--candle-bear)',
                color: isEntryPickActive
                  ? 'var(--accent-brand-text)'
                  : isTpPickActive
                    ? 'var(--pnl-pos)'
                    : 'var(--pnl-neg)',
              }}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <Crosshair className="h-3 w-3 shrink-0" />
                <span>
                  {isEntryPickActive
                    ? t('train.pickArmedEntry')
                    : isTpPickActive
                      ? t('train.pickArmedTp')
                      : t('train.pickArmedSl')}
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  resumeBlotterAfterPickRef.current = false;
                  setPickTarget('none');
                }}
                className="rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'inherit' }}
              >
                {t('train.pickCancel')}
              </button>
            </div>
          ) : null}

          <div
            className={`grid min-h-0 flex-1 gap-px ${
              visibleTfs.length === 1 ? 'grid-cols-1' : 'grid-cols-2 grid-rows-[44fr_56fr]'
            }`}
            style={{ backgroundColor: 'var(--border-hairline)' }}
          >
            {visibleTfs.map((tf) => {
              const spanBottom = visibleTfs.length === 3 && tf === '5m';
              const bars = barsForTf(tf);
              return (
                <div
                  key={tf}
                  className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${spanBottom ? 'col-span-2' : ''}`}
                  style={{ backgroundColor: 'var(--bg-canvas)' }}
                >
                  <KairosChart
                    chartId={`naked-train-${tf}`}
                    symbol={dataset?.symbol ?? selectedSymbol}
                    sessionKey={dataset?.sessionKey ?? 0}
                    timeframe={tf as Timeframe}
                    availableTimeframes={TF_ONLY_ARRAY[tf]}
                    showTimeframeTabs={false}
                    bars={bars}
                    loading={loading}
                    hideInlineLoadingPill
                    loadingMore={Boolean(loadingMoreByTf[tf]) || forwardLoading}
                    priceLines={priceLines5m}
                    direction={chartDirection}
                    fills={tf === '5m' ? visibleFills5m : EMPTY_FILLS}
                    drawings={trainDrawings}
                    timeAnnotations={trainTimeAnnotations}
                    traderDeliveries={visibleTrainTraderDeliveries}
                    headerBadge={tf.toUpperCase()}
                    onStepCursor={handleStepCursor}
                    onLoadMoreHistory={loadMoreHandlers[tf]}
                    onChartPriceClick={
                      sharedDrawMode === 'none' && pickTarget !== 'none'
                        ? handleChartPricePick
                        : undefined
                    }
                    pricePickPreview={
                      sharedDrawMode === 'none' && pickTarget !== 'none' && markPrice > 0
                        ? isEntryPickActive
                          ? { label: 'Entry', color: 'var(--accent-info)', referencePrice: markPrice }
                          : isTpPickActive
                            ? { label: 'TP', color: 'var(--candle-bull)', referencePrice: markPrice }
                            : { label: 'SL', color: 'var(--candle-bear)', referencePrice: markPrice }
                        : null
                    }
                    onDragPriceLine={handleDragPriceLine}
                    drawMode={sharedDrawMode}
                    onDrawModeChange={handleSharedDrawModeChange}
                    onUserDrawing={handleCreateDrawing}
                    onUpdateDrawing={handleUpdateDrawing}
                    onDeleteDrawing={handleDeleteDrawing}
                    onEraseDrawings={handleEraseDrawings}
                    onChartReady={registerSync(`naked-train-${tf}`)}
                  />
                </div>
              );
            })}
          </div>

          <TrainQuickOrderDock
            markPrice={markPrice}
            sizingMode={sizingMode}
            riskPctText={riskPctText}
            riskUsdText={riskUsdText}
            riskPreview={riskPreview}
            orderType={orderType}
            entryTriggerInput={entryTriggerInput}
            pendingOrders={activePendingOrders}
            selectedTranches={selectedTranches}
            marginText={marginText}
            leverage={leverage}
            notional={effectivePlannedNotional}
            slInput={slInput}
            tpInput={tpInput}
            slDistPct={slTpDistance.slDistPct}
            slIsWide={slTpDistance.slIsWide}
            slEstPnlUsd={slTpDistance.slEstPnlUsd}
            tpDistPct={slTpDistance.tpDistPct}
            tpRMultiple={slTpDistance.tpRMultiple}
            multiTpEnabled={multiTpEnabled}
            tp1Input={tp1Input}
            tp1RatioPct={tp1RatioPct}
            tp1AutoBe={tp1AutoBe}
            tp2Input={tp2Input}
            tp2RatioPct={tp2RatioPct}
            trailingEnabled={trailingEnabled}
            trailingPctText={trailingPctText}
            pickTarget={pickTarget}
            drawModeActive={sharedDrawMode !== 'none'}
            tradeErr={tradeErr}
            canStep={canStep}
            collapsedSignal={dockToggleSignal}
            position={
              position
                ? {
                    side: position.side,
                    entryPrice: position.entryPrice,
                    leverage: position.leverage,
                    tranches: position.tranches,
                    margin: position.margin,
                    netPnl: activeUnrealized.netPnl,
                    roePct: activeUnrealized.roePct,
                    liqPrice: activePosLiqPrice,
                    hasSl: position.sl > 0,
                    hasTp:
                      position.tp > 0 ||
                      Boolean(position.tpTargets?.some((tgt) => !tgt.filled && tgt.price > 0)),
                    canAddOneTranche:
                      trancheUsage.remainingTranches >= 0.01 && trancheUsage.freeMargin > 0.005,
                  }
                : null
            }
            onSizingModeChange={handleSizingModeChange}
            onSelectRiskPctPreset={handleSelectRiskPctPreset}
            onRiskPctChange={handleRiskPctChange}
            onRiskUsdChange={handleRiskUsdChange}
            onOrderTypeChange={handleOrderTypeChange}
            onEntryTriggerChange={setEntryTriggerInput}
            onClearEntryTrigger={() => setEntryTriggerInput('')}
            onCancelPendingOrder={handleCancelPendingOrder}
            onToggleMultiTp={handleToggleMultiTp}
            onApplySplitPreset={handleApplySplitPreset}
            onTp1InputChange={handleTp1InputChange}
            onTp1RatioChange={handleTp1RatioChange}
            onTp1AutoBeChange={handleTp1AutoBeChange}
            onTp2InputChange={handleTp2InputChange}
            onTp2RatioChange={handleTp2RatioChange}
            onToggleTrailing={handleToggleTrailing}
            onTrailingPctChange={handleTrailingPctChange}
            onSelectTranche={handleSelectTranche}
            onMarginChange={handleManualMarginChange}
            onLeverageChange={handleManualLeverageChange}
            onOpenPosition={openPaperPosition}
            onCloseAll={() => {
              if (!position || markPrice <= 0 || cursorTs <= 0) return;
              const barTime = visible5mBars[visible5mBars.length - 1]?.time ?? cursorTs - 300;
              settleActivePosition(markPrice, barTime, 'manual', position);
            }}
            onCloseHalf={() => closePartialPosition(0.5)}
            onAddOneTranche={() => {
              if (!position) return;
              const addUsd = calcAddOnMarginForUnits(
                balance,
                trancheUsage.freeMargin,
                1,
              );
              if (addUsd > 0) addToPaperPosition(addUsd);
            }}
            onFastForward={() => {
              if (
                !position ||
                (position.sl <= 0 &&
                  position.tp <= 0 &&
                  !position.tpTargets?.some((tgt) => !tgt.filled && tgt.price > 0))
              ) {
                return;
              }
              void stepForward(0, true);
            }}
            onTogglePickTarget={togglePickMode}
            onClearSl={() => updateOpenSl('')}
            onClearTp={() => updateOpenTp('')}
            onSetBreakevenSl={handleSetBreakevenSl}
            onOpenBlotter={() => {
              resumeBlotterAfterPickRef.current = false;
              setBlotterOpen(true);
            }}
          />

          {loading ? (
            <div
              className="kairos-animate-backdrop pointer-events-none absolute inset-0 z-[20] flex items-center justify-center backdrop-blur-[2px]"
              style={{ backgroundColor: 'var(--bg-overlay)' }}
              role="status"
              aria-live="polite"
            >
              <div className="kairos-floating kairos-animate-popover rounded-[10px] px-6 py-4">
                <CandlestickLoader label={loadHeadline} sublabel={loadSubline} />
              </div>
            </div>
          ) : null}
        </div>

        {/* Paper Trading Blotter Modal — Wide 2-Column Split (No Scrollbar) */}
        {blotterOpen ? (
          <ModalShell
            onClose={() => {
              resumeBlotterAfterPickRef.current = false;
              setBlotterOpen(false);
            }}
            title={t('train.panelTitle')}
            icon={<Wallet className="h-3.5 w-3.5" />}
            size="xl"
            closeAriaLabel={t('train.panelCloseAria')}
            bodyClassName="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[1.08fr_1fr]"
            bodyStyle={{ backgroundColor: 'var(--bg-canvas)' }}
          >
          {/* Left Column: Account KPI + Order / Position Ticket */}
          <div
            className="flex min-h-0 flex-col space-y-2 overflow-y-auto px-5 py-2.5 md:border-r"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
          {/* Account & 3-Tranche Position Management HUD */}
          <div
            className="space-y-2 border-b pb-2.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex items-center justify-between text-[10.5px]">
              <span className="font-medium tracking-[0.02em]" style={{ color: 'var(--text-secondary)' }}>
                {t('train.equity')}
              </span>
              <button
                type="button"
                onClick={handleResetAccount}
                className="kairos-btn flex items-center gap-1 rounded-[4px] border border-transparent px-1.5 py-0.5 text-[10px]"
                style={{ color: 'var(--text-muted)' }}
                title={t('train.resetAccount')}
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>{t('train.resetAccount')}</span>
              </button>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="editorial-figure text-[24px] leading-tight font-normal">
                {fmtUsd(equity)}
              </span>
              <span
                className="font-mono text-[11px] font-medium tabular-nums whitespace-nowrap"
                style={{
                  color:
                    totalPnl > 0
                      ? 'var(--pnl-pos)'
                      : totalPnl < 0
                        ? 'var(--pnl-neg)'
                        : 'var(--text-secondary)',
                }}
              >
                {fmtUsd(totalPnl, true)} ({fmtPctPoints(totalRoePct, 1)})
              </span>
            </div>

            {/* 3-Tranche Sizing Summary (unboxed hairline ledger) */}
            <div
              className="space-y-2 border-t pt-2.5"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex items-center justify-between gap-1 text-[10px]">
                <span className="shrink-0 whitespace-nowrap font-medium" style={{ color: 'var(--accent-brand-text)' }}>
                  {t('train.trancheRuleTitle')}
                </span>
                <span className="shrink-0 whitespace-nowrap font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                  {t('train.trancheStatus', {
                    used: formatTrancheCount(trancheUsage.usedTranches),
                    rem: formatTrancheCount(trancheUsage.remainingTranches),
                  })}
                </span>
              </div>

              {/* 3-Slot Editorial Capsule Meter */}
              <div className="grid grid-cols-3 gap-1.5" aria-hidden="true">
                {Array.from({ length: DEFAULT_TOTAL_TRANCHES }, (_, idx) => {
                  const slot = idx + 1;
                  const usedFill = Math.max(0, Math.min(1, trancheUsage.usedTranches - idx));
                  const isFullSlot = usedFill >= 0.99;
                  const isPartialSlot = usedFill > 0 && !isFullSlot;
                  const pendingSelected = !position && plannedTranches >= slot - 0.03;
                  return (
                    <div
                      key={slot}
                      className="relative flex h-5 items-center justify-center overflow-hidden rounded-full border font-mono text-[9.5px] font-medium whitespace-nowrap tabular-nums transition-[background-color,border-color,color] duration-150"
                      style={{
                        backgroundColor: isFullSlot
                          ? 'var(--accent-brand)'
                          : pendingSelected
                            ? 'var(--accent-brand-soft)'
                            : isPartialSlot
                              ? 'transparent'
                              : 'var(--bg-elevated)',
                        borderColor:
                          isFullSlot || isPartialSlot || pendingSelected
                            ? 'var(--accent-brand)'
                            : 'var(--border-hairline)',
                        color: isFullSlot
                          ? 'var(--bg-canvas)'
                          : isPartialSlot || pendingSelected
                            ? 'var(--accent-brand-text)'
                            : 'var(--text-muted)',
                      }}
                    >
                      {isPartialSlot ? (
                        <div
                          className="absolute bottom-0 left-0 h-[3px] rounded-full transition-[width] duration-200"
                          style={{
                            width: `${Math.round(usedFill * 100)}%`,
                            backgroundColor: 'var(--accent-brand)',
                          }}
                        />
                      ) : null}
                      <span className="relative z-[1] whitespace-nowrap">{slot}/3</span>
                    </div>
                  );
                })}
              </div>

              <div className="grid grid-cols-3 gap-2 pt-0.5 font-mono text-[10px] tabular-nums">
                <div>
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.totalCapital')}
                  </div>
                  <div className="mt-0.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                    {fmtUsd(tranchePlan.totalCapital)}
                  </div>
                </div>
                <div>
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.unitMargin')}
                  </div>
                  <div className="mt-0.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                    {fmtUsd(tranchePlan.unitMargin)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.unitNotional5x')}
                  </div>
                  <div className="mt-0.5 font-medium" style={{ color: 'var(--accent-brand-text)' }}>
                    {fmtUsd(tranchePlan.unitNotional5x)}
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-1 pt-0.5 font-mono text-[10px] tabular-nums">
              <div
                className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>
                  {t('train.balance')}: {fmtUsd(trancheUsage.freeMargin)}
                </span>
                <span>
                  {t('train.winRate')}: {winRatePct != null ? `${winRatePct.toFixed(0)}% (${winCount}/${trades.length})` : '--'}
                </span>
              </div>
              <div
                className="flex items-center justify-between"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>{t('train.totalFees')}</span>
                <span style={{ color: totalFeesPaid > 0 ? 'var(--pnl-neg)' : 'var(--text-muted)' }}>
                  {totalFeesPaid > 0 ? fmtUsd(-totalFeesPaid, true) : '$0.00'}
                </span>
              </div>
            </div>
          </div>

          {tradeErr ? (
            <div
              className="rounded-[4px] border px-2.5 py-1.5 text-[10.5px]"
              style={{
                backgroundColor: 'var(--candle-bear-soft)',
                borderColor: 'var(--candle-bear)',
                color: 'var(--pnl-neg)',
              }}
            >
              {tradeErr}
            </div>
          ) : null}

          {/* Current Mark Price */}
          <div
            className="flex items-baseline justify-between border-b pb-1.5 text-[11px]"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <span className="font-medium tracking-[0.02em]" style={{ color: 'var(--text-secondary)' }}>
              {t('train.markPrice')}
            </span>
            <span className="font-mono text-[13px] font-medium tabular-nums" style={{ color: 'var(--accent-info)' }}>
              {markPrice > 0 ? fmtPrice(markPrice) : '--'}
            </span>
          </div>

          {/* Open Position Blotter OR Flat 3-Tranche Ticket */}
          {position ? (
            <div
              className="space-y-3 border-b pb-4"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className="inline-flex items-center gap-1.5 rounded-[4px] px-2 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums"
                  style={{
                    backgroundColor:
                      position.side === 'long'
                        ? 'var(--candle-bull-soft)'
                        : 'var(--candle-bear-soft)',
                    color: position.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                  }}
                >
                  <span>
                    {position.side === 'long' ? t('train.dirLong') : t('train.dirShort')}{' '}
                    {position.leverage}x
                  </span>
                  <span className="font-medium opacity-80">
                    {t('train.trancheBadge', { count: formatTrancheCount(position.tranches) })}
                  </span>
                </span>
                <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                  {fmtUsd(position.margin * position.leverage)}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 font-mono text-[10.5px] tabular-nums">
                <div>
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.entryPrice')}
                  </div>
                  <div className="mt-0.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                    {fmtPrice(position.entryPrice)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.unrealizedPnl')}
                  </div>
                  <div
                    className="mt-0.5 font-semibold"
                    style={{
                      color:
                        activeUnrealized.netPnl > 0
                          ? 'var(--pnl-pos)'
                          : activeUnrealized.netPnl < 0
                            ? 'var(--pnl-neg)'
                            : 'var(--text-primary)',
                    }}
                  >
                    {fmtUsd(activeUnrealized.netPnl, true)} ({fmtPctPoints(activeUnrealized.roePct, 1)})
                  </div>
                </div>
                <div>
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.usedMargin')}
                  </div>
                  <div className="mt-0.5" style={{ color: 'var(--text-primary)' }}>
                    {fmtUsd(position.margin)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    {t('train.liqEst')}
                  </div>
                  <div className="mt-0.5" style={{ color: 'var(--state-warn)' }}>
                    {fmtPrice(activePosLiqPrice)}
                  </div>
                </div>
              </div>
              <div
                className="flex items-center justify-between font-mono text-[10px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>
                  {t('train.feePaid')} ({(position.feeRate * 100).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}%)
                </span>
                <span style={{ color: 'var(--pnl-neg)' }}>
                  {fmtUsd(-activeUnrealized.feeUsd, true)}
                </span>
              </div>

              {/* Same-Direction Scale-In Controls */}
              <div
                className="space-y-2 border-t pt-3"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="flex items-center justify-between gap-1 text-[10px]">
                  <span className="shrink-0 whitespace-nowrap font-medium" style={{ color: 'var(--text-primary)' }}>
                    {t('train.addOnTitle')}
                  </span>
                  <span
                    className="shrink-0 whitespace-nowrap font-mono tabular-nums"
                    style={{ color: isPositionFull ? 'var(--text-muted)' : 'var(--accent-brand-text)' }}
                  >
                    {isPositionFull
                      ? t('train.addOnFull')
                      : t('train.addOnRemain', {
                          rem: formatTrancheCount(trancheUsage.remainingTranches),
                          free: fmtUsd(trancheUsage.freeMargin),
                        })}
                  </span>
                </div>

                {isPositionFull ? (
                  <div className="space-y-1">
                    <button
                      type="button"
                      disabled
                      className="w-full rounded-[5px] border py-1.5 font-mono text-[10px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                      style={{
                        backgroundColor: 'transparent',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      {t('train.addOnOne')}
                    </button>
                    <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      {trancheUsage.freeMargin <= 0.005 && position.tranches < DEFAULT_TOTAL_TRANCHES - 0.005
                        ? t('train.addOnBlockedBalance')
                        : t('train.addOnBlockedFull')}
                    </div>
                  </div>
                ) : (
                  <>
                    <div
                      className={`grid gap-1.5 ${
                        trancheUsage.remainingTranches >= 1.97 ? 'grid-cols-2' : 'grid-cols-1'
                      }`}
                    >
                      {trancheUsage.remainingTranches >= 0.97 ? (
                        <button
                          type="button"
                          disabled={loading || markPrice <= 0 || addOneMargin <= 0}
                          onClick={() => addToPaperPosition(addOneMargin)}
                          className="kairos-press flex flex-col items-center rounded-[5px] border px-2 py-2 font-mono tabular-nums disabled:cursor-not-allowed disabled:opacity-45"
                          style={{
                            backgroundColor:
                              position.side === 'long'
                                ? 'var(--candle-bull-soft)'
                                : 'var(--candle-bear-soft)',
                            borderColor:
                              position.side === 'long'
                                ? 'var(--candle-bull)'
                                : 'var(--candle-bear)',
                            color: position.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                          }}
                        >
                          <span className="text-[10px] font-semibold whitespace-nowrap">
                            {trancheUsage.remainingTranches < 1.97
                              ? t('train.addOnOneFull')
                              : t('train.addOnOne')}
                          </span>
                          <span className="mt-0.5 text-[9.5px] opacity-85">
                            +{fmtUsd(addOneMargin * position.leverage)}
                          </span>
                        </button>
                      ) : null}

                      {trancheUsage.remainingTranches >= 1.97 ||
                      trancheUsage.remainingTranches < 0.97 ? (
                        <button
                          type="button"
                          disabled={loading || markPrice <= 0 || addAllMargin <= 0}
                          onClick={() => addToPaperPosition(addAllMargin)}
                          className="kairos-press flex flex-col items-center rounded-[5px] border px-2 py-2 font-mono tabular-nums disabled:cursor-not-allowed disabled:opacity-45"
                          style={{
                            backgroundColor: 'transparent',
                            borderColor: 'var(--border-hover)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <span className="text-[10px] font-semibold whitespace-nowrap">
                            {t('train.addOnFillAll', {
                              rem: formatTrancheCount(trancheUsage.remainingTranches),
                            })}
                          </span>
                          <span className="mt-0.5 text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                            +{fmtUsd(addAllMargin * position.leverage)}
                          </span>
                        </button>
                      ) : null}
                    </div>

                    {/* Manual Fine-Tune Scale-In Input */}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        aria-label={t('train.addOnCustomPlaceholder')}
                        min={0}
                        step="50"
                        value={addMarginText}
                        onChange={(e) => {
                          setAddMarginText(e.target.value);
                          setTradeErr(null);
                        }}
                        placeholder={t('train.addOnCustomPlaceholder')}
                        className="min-w-0 flex-1 rounded-[4px] border px-2 py-1 font-mono text-[10.5px] tabular-nums outline-none focus:border-[var(--accent-brand)]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor:
                            addMarginText.trim() !== '' && !customAddValid
                              ? 'var(--candle-bear)'
                              : 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      <button
                        type="button"
                        disabled={loading || markPrice <= 0 || !customAddValid}
                        onClick={() => addToPaperPosition(parsedCustomAddMargin)}
                        className="kairos-press shrink-0 rounded-[4px] border px-2.5 py-1 text-[10px] font-medium whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45"
                        style={{
                          backgroundColor: 'var(--accent-brand-soft)',
                          borderColor: 'var(--accent-brand)',
                          color: 'var(--accent-brand-text)',
                        }}
                      >
                        {t('train.addOnBtn')}
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div
                className="grid grid-cols-2 gap-2 border-t pt-3"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--pnl-neg)' }}>{t('train.stopLoss')}</span>
                    <button
                      type="button"
                      aria-pressed={isSlPickActive}
                      onClick={() => togglePickMode('sl')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isSlPickActive ? 'var(--candle-bear-soft)' : 'transparent',
                        color: isSlPickActive ? 'var(--pnl-neg)' : 'var(--text-muted)',
                      }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('train.pickOnChart')}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    value={slInput}
                    onChange={(e) => updateOpenSl(e.target.value)}
                    placeholder={isSlPickActive ? t('train.pickingPrice') : '--'}
                    className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isSlPickActive ? 'var(--candle-bear)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  {slTpDistance.slDistPct != null ? (
                    <div
                      className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
                      style={{ color: slTpDistance.slIsWide ? 'var(--state-warn)' : 'var(--text-muted)' }}
                      title={
                        slTpDistance.slEntryDistPct != null
                          ? t('train.distFromEntry', { pct: fmtPctPoints(slTpDistance.slEntryDistPct) })
                          : undefined
                      }
                    >
                      <span>{t('train.distFromMark', { pct: fmtPctPoints(slTpDistance.slDistPct) })}</span>
                      {slTpDistance.slEstPnlUsd != null ? (
                        <span>· {t('train.slEstLoss', { pnl: fmtUsd(slTpDistance.slEstPnlUsd, true) })}</span>
                      ) : null}
                      {slTpDistance.slIsWide ? (
                        <span className="font-sans font-medium">{t('train.slWideHint')}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--pnl-pos)' }}>{t('train.takeProfit')}</span>
                    <button
                      type="button"
                      aria-pressed={isTpPickActive}
                      onClick={() => togglePickMode('tp')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isTpPickActive ? 'var(--candle-bull-soft)' : 'transparent',
                        color: isTpPickActive ? 'var(--pnl-pos)' : 'var(--text-muted)',
                      }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('train.pickOnChart')}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    value={tpInput}
                    onChange={(e) => updateOpenTp(e.target.value)}
                    placeholder={isTpPickActive ? t('train.pickingPrice') : '--'}
                    className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isTpPickActive ? 'var(--candle-bull)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  {slTpDistance.tpDistPct != null ? (
                    <div
                      className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>{t('train.distFromMark', { pct: fmtPctPoints(slTpDistance.tpDistPct) })}</span>
                      {slTpDistance.tpRMultiple != null ? (
                        <span style={{ color: 'var(--pnl-pos)' }}>
                          · {t('train.tpRMultiple', { r: slTpDistance.tpRMultiple.toFixed(2) })}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              {slBeyondLiqWarn ? (
                <div
                  className="rounded-[4px] border px-2 py-1 text-[10px]"
                  style={{
                    backgroundColor: 'var(--state-warn-soft)',
                    borderColor: 'var(--state-warn)',
                    color: 'var(--state-warn)',
                  }}
                >
                  {t('train.slBeyondLiq')}
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    const barTime = visible5mBars[visible5mBars.length - 1]?.time ?? cursorTs - 300;
                    settleActivePosition(markPrice, barTime, 'manual', position);
                  }}
                  className="kairos-press rounded-[5px] py-2 text-[11px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-brand)',
                    color: 'var(--bg-canvas)',
                  }}
                >
                  {t('train.closePos')}
                </button>
                <button
                  type="button"
                  disabled={!canStep}
                  onClick={() => {
                    if (
                      position.sl <= 0 &&
                      position.tp <= 0 &&
                      !position.tpTargets?.some((tgt) => !tgt.filled && tgt.price > 0)
                    ) {
                      setTradeErr(t('train.needSlTp'));
                      return;
                    }
                    void stepForward(0, true);
                  }}
                  className="kairos-press flex items-center justify-center gap-1 rounded-[5px] border py-2 text-[10.5px] font-medium"
                  style={{
                    backgroundColor: 'transparent',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <FastForward className="h-3 w-3" />
                  <span>{t('train.fastForward')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div
              className="space-y-3 border-b pb-4"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              {/* Order Type (Market / Limit / Stop) + Sizing Mode (Tranches / % Risk / $ Risk) */}
              <div className="grid grid-cols-2 gap-1.5">
                <div
                  className="grid grid-cols-3 gap-0.5 rounded-[5px] p-0.5"
                  style={{ backgroundColor: 'var(--bg-surface)' }}
                >
                  {(['market', 'limit', 'stop'] as const).map((ot) => {
                    const active = orderType === ot;
                    const labelKey =
                      ot === 'market'
                        ? 'train.orderType.market'
                        : ot === 'limit'
                          ? 'train.orderType.limit'
                          : 'train.orderType.stop';
                    return (
                      <button
                        key={ot}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleOrderTypeChange(ot)}
                        className="rounded-[4px] py-1 text-[10px] font-semibold transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                          color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        {t(labelKey)}
                      </button>
                    );
                  })}
                </div>
                <div
                  className="grid grid-cols-3 gap-0.5 rounded-[5px] p-0.5"
                  style={{ backgroundColor: 'var(--bg-surface)' }}
                >
                  {(
                    [
                      { id: 'tranches', key: 'train.sizing.tranches' },
                      { id: 'risk_pct', key: 'train.sizing.riskPct' },
                      { id: 'risk_usd', key: 'train.sizing.riskUsd' },
                    ] as const
                  ).map((item) => {
                    const active = sizingMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleSizingModeChange(item.id)}
                        className="rounded-[4px] py-1 text-[10px] font-semibold transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                          color: active ? 'var(--accent-brand-text)' : 'var(--text-muted)',
                        }}
                      >
                        {t(item.key)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {orderType !== 'market' ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--accent-info)' }}>{t('train.pending.entryTrigger')}</span>
                    <button
                      type="button"
                      onClick={() => togglePickMode('entry')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor: isEntryPickActive ? 'var(--accent-brand-soft)' : 'transparent',
                        color: isEntryPickActive ? 'var(--accent-brand-text)' : 'var(--text-muted)',
                      }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('train.pickOnChart')}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={t('train.pending.entryTrigger')}
                    value={entryTriggerInput}
                    onChange={(e) => setEntryTriggerInput(e.target.value)}
                    placeholder={t('train.pending.clickToSetEntry')}
                    className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: isEntryPickActive ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              ) : null}

              {sizingMode === 'tranches' ? (
                <>
                  {/* Fixed 1/2/3 Tranche Quick Sizing */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="whitespace-nowrap font-medium tracking-[0.02em]" style={{ color: 'var(--text-secondary)' }}>
                        {t('train.quickSizeLabel')}
                      </span>
                      <span
                        className="whitespace-nowrap font-mono font-medium tabular-nums"
                        style={{ color: 'var(--accent-brand-text)' }}
                      >
                        {selectedTranches !== null
                          ? `${t('train.tranchePreset', { count: selectedTranches })} ${leverage}x`
                          : t('train.trancheCustom', { count: formatTrancheCount(plannedTranches) })}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {TRANCHE_PRESETS.map((units) => {
                        const active = selectedTranches === units;
                        const presetMargin = calcTrancheMargin(balance, units);
                        const presetNotional = presetMargin * leverage;
                        return (
                          <button
                            key={units}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectTranche(units)}
                            className="kairos-press flex flex-col items-center justify-center rounded-[5px] border px-1.5 py-2 text-center font-mono tabular-nums transition-[background-color,border-color,color,transform] duration-150"
                            style={{
                              backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                              borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                              color: active ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                            }}
                          >
                            <span className="whitespace-nowrap text-[11px] font-semibold leading-tight">
                              {t('train.tranchePreset', { count: units })}
                            </span>
                            <span
                              className="mt-0.5 whitespace-nowrap text-[10px] leading-tight"
                              style={{ color: active ? 'var(--accent-brand-text)' : 'var(--text-muted)' }}
                            >
                              {fmtUsd(presetNotional)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Manual Margin Fine-Tune + Live Notional */}
                  <div
                    className="space-y-1.5 border-t pt-3"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <label
                        htmlFor="train-margin-input"
                        className="whitespace-nowrap"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {t('train.manualFineTune')}
                      </label>
                      <span
                        className="whitespace-nowrap font-mono tabular-nums"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {t('train.notional')} {fmtUsd(orderValidation.notional)}
                      </span>
                    </div>
                    <input
                      id="train-margin-input"
                      type="number"
                      min={0}
                      step="50"
                      value={marginText}
                      onChange={(e) => handleManualMarginChange(e.target.value)}
                      className="w-full rounded-[4px] border px-2.5 py-1.5 font-mono text-[11px] tabular-nums transition-colors duration-150 focus-visible:border-[var(--accent-brand)]"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor:
                          orderValidation.errorKey === 'train.err.badMargin'
                            ? 'var(--candle-bear)'
                            : 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    {orderValidation.errorKey === 'train.err.badMargin' ? (
                      <div className="text-[10px]" style={{ color: 'var(--pnl-neg)' }}>
                        {t('train.err.badMargin')}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="space-y-2">
                  {sizingMode === 'risk_pct' ? (
                    <div className="grid grid-cols-3 gap-1.5">
                      {RISK_PCT_PRESETS.map((preset) => {
                        const active = Math.abs(riskPct - preset) < 1e-6;
                        return (
                          <button
                            key={preset}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectRiskPctPreset(preset)}
                            className="kairos-press rounded-[5px] border py-1.5 font-mono text-[11px] font-semibold tabular-nums transition-colors"
                            style={{
                              backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                              borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                              color: active ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                            }}
                          >
                            {preset}%
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {sizingMode === 'risk_pct' ? t('train.sizing.riskPct') : t('train.sizing.riskUsd')}
                      </span>
                      <span className="font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                        {t('train.notional')} {fmtUsd(effectivePlannedNotional)}
                      </span>
                    </div>
                    <input
                      type="number"
                      min={0}
                      step={sizingMode === 'risk_pct' ? '0.25' : '25'}
                      value={sizingMode === 'risk_pct' ? riskPctText : riskUsdText}
                      onChange={(e) =>
                        sizingMode === 'risk_pct'
                          ? handleRiskPctChange(e.target.value)
                          : handleRiskUsdChange(e.target.value)
                      }
                      className="w-full rounded-[4px] border px-2.5 py-1.5 font-mono text-[11px] tabular-nums"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>
                  <div
                    className="grid grid-cols-3 gap-2 rounded-[5px] border px-2.5 py-1.5 font-mono text-[10px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <div>
                      <div className="text-[9px]">{t('train.sizing.riskAmount')}</div>
                      <div style={{ color: 'var(--pnl-neg)' }}>
                        {riskPreview && riskPreview.riskUsd > 0 ? fmtUsd(riskPreview.riskUsd) : '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[9px]">{t('train.sizing.impliedLev')}</div>
                      <div style={{ color: 'var(--text-primary)' }}>
                        {riskPreview && riskPreview.notional > 0
                          ? `${riskPreview.impliedLeverage.toFixed(2)}x`
                          : '--'}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[9px]">{t('train.sizing.feeR')}</div>
                      <div style={{ color: 'var(--text-secondary)' }}>
                        {riskPreview && riskPreview.notional > 0
                          ? `${riskPreview.feeInR.toFixed(2)}R`
                          : '--'}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Leverage Presets (Default 5x) + Manual Fine-Tune */}
              <div className="space-y-1 text-[10px]">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                    {t('train.leverage')}
                  </span>
                  <div className="flex items-center gap-1">
                    {LEVERAGE_PRESETS.map((lv) => (
                      <button
                        key={lv}
                        type="button"
                        aria-pressed={leverage === lv}
                        onClick={() => {
                          setLeverage(lv);
                          setTradeErr(null);
                        }}
                        className="rounded-[4px] border px-1.5 py-0.5 font-mono tabular-nums transition-colors duration-150"
                        style={{
                          backgroundColor:
                            leverage === lv ? 'var(--accent-brand-soft)' : 'transparent',
                          borderColor:
                            leverage === lv ? 'var(--accent-brand)' : 'var(--border-hairline)',
                          color:
                            leverage === lv ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                        }}
                      >
                        {lv}x
                      </button>
                    ))}
                    <input
                      type="number"
                      aria-label={t('train.leverage')}
                      min={1}
                      max={MAX_PAPER_LEVERAGE}
                      step={1}
                      value={leverage}
                      onChange={(e) => handleManualLeverageChange(e.target.value)}
                      className="w-11 rounded-[4px] border px-1 py-0.5 text-center font-mono text-[10px] tabular-nums transition-colors duration-150 focus-visible:border-[var(--accent-brand)]"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>
                </div>
                {orderValidation.exceedsRecommendedLev ? (
                  <div className="text-right text-[10px]" style={{ color: 'var(--state-warn)' }}>
                    {t('train.levWarn', { max: orderValidation.recommendedMaxLev })}
                  </div>
                ) : null}
              </div>

              {/* Per-Side Fee Rate & Estimated Round-Trip Cost */}
              <div className="space-y-1 text-[10px]">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                    {t('train.feeRate')}
                  </span>
                  <div className="flex gap-1">
                    {FEE_RATE_OPTIONS.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        aria-pressed={feeRatePct === rate}
                        onClick={() => setFeeRatePct(rate)}
                        className="rounded-[4px] border px-1.5 py-0.5 font-mono tabular-nums transition-colors duration-150"
                        style={{
                          backgroundColor:
                            feeRatePct === rate ? 'var(--accent-brand-soft)' : 'transparent',
                          borderColor:
                            feeRatePct === rate ? 'var(--accent-brand)' : 'var(--border-hairline)',
                          color:
                            feeRatePct === rate ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                        }}
                      >
                        {rate}%
                      </button>
                    ))}
                  </div>
                </div>
                <div
                  className="flex items-center justify-between font-mono tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{t('train.estFee')}</span>
                  <span style={{ color: 'var(--pnl-neg)' }}>
                    {fmtUsd(-(effectivePlannedNotional * (feeRatePct / 100) * 2), true)}
                  </span>
                </div>
              </div>

              {/* Optional SL & TP (Opt-in chart pick) */}
              <div
                className="grid grid-cols-2 gap-2 border-t pt-3"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--pnl-neg)' }}>{t('train.stopLoss')}</span>
                    <button
                      type="button"
                      aria-pressed={isSlPickActive}
                      onClick={() => togglePickMode('sl')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isSlPickActive ? 'var(--candle-bear-soft)' : 'transparent',
                        color: isSlPickActive ? 'var(--pnl-neg)' : 'var(--text-muted)',
                      }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('train.pickOnChart')}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={t('train.stopLoss')}
                    value={slInput}
                    onChange={(e) => setSlInput(e.target.value)}
                    placeholder={isSlPickActive ? t('train.pickingPrice') : '--'}
                    className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isSlPickActive ? 'var(--candle-bear)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  {slTpDistance.slDistPct != null ? (
                    <div
                      className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
                      style={{ color: slTpDistance.slIsWide ? 'var(--state-warn)' : 'var(--text-muted)' }}
                    >
                      <span>{t('train.distFromMark', { pct: fmtPctPoints(slTpDistance.slDistPct) })}</span>
                      {slTpDistance.slEstPnlUsd != null ? (
                        <span>· {t('train.slEstLoss', { pnl: fmtUsd(slTpDistance.slEstPnlUsd, true) })}</span>
                      ) : null}
                      {slTpDistance.slIsWide ? (
                        <span className="font-sans font-medium">{t('train.slWideHint')}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--pnl-pos)' }}>{t('train.takeProfit')}</span>
                    <button
                      type="button"
                      aria-pressed={isTpPickActive}
                      onClick={() => togglePickMode('tp')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isTpPickActive ? 'var(--candle-bull-soft)' : 'transparent',
                        color: isTpPickActive ? 'var(--pnl-pos)' : 'var(--text-muted)',
                      }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('train.pickOnChart')}</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={t('train.takeProfit')}
                    value={tpInput}
                    onChange={(e) => setTpInput(e.target.value)}
                    placeholder={isTpPickActive ? t('train.pickingPrice') : '--'}
                    className="w-full rounded-[4px] border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isTpPickActive ? 'var(--candle-bull)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  {slTpDistance.tpDistPct != null ? (
                    <div
                      className="flex flex-wrap items-center gap-x-1 font-mono text-[10px] tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>{t('train.distFromMark', { pct: fmtPctPoints(slTpDistance.tpDistPct) })}</span>
                      {slTpDistance.tpRMultiple != null ? (
                        <span style={{ color: 'var(--pnl-pos)' }}>
                          · {t('train.tpRMultiple', { r: slTpDistance.tpRMultiple.toFixed(2) })}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              {slBeyondLiqWarn ? (
                <div
                  className="rounded-[4px] border px-2 py-1 text-[10px]"
                  style={{
                    backgroundColor: 'var(--state-warn-soft)',
                    borderColor: 'var(--state-warn)',
                    color: 'var(--state-warn)',
                  }}
                >
                  {t('train.slBeyondLiq')}
                </div>
              ) : null}

              <div className="text-[10px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                {t('train.chartClickHint')}
              </div>

              {activePendingOrders.length > 0 ? (
                <div className="space-y-1 border-t pt-2" style={{ borderColor: 'var(--border-hairline)' }}>
                  <div className="text-[10px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('train.pending.title')} ({activePendingOrders.length})
                  </div>
                  {activePendingOrders.map((ord) => (
                    <div
                      key={ord.id}
                      className="flex items-center justify-between gap-2 rounded-[4px] border px-2 py-1 font-mono text-[10px] tabular-nums"
                      style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
                    >
                      <span style={{ color: ord.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}>
                        {ord.side === 'long' ? 'L' : 'S'}{' '}
                        {ord.orderType === 'limit' ? t('train.orderType.limit') : t('train.orderType.stop')}{' '}
                        @ {fmtPrice(ord.triggerPrice)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCancelPendingOrder(ord.id)}
                        aria-label={t('train.pending.cancel')}
                        className="grid h-4 w-4 place-items-center rounded hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              {/* Long & Short Entry CTAs */}
              <div className="grid grid-cols-2 gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={loading || markPrice <= 0 || (sizingMode === 'tranches' && !orderValidation.ok)}
                  onClick={() => openPaperPosition('long')}
                  className="kairos-press flex items-center justify-center gap-1 rounded-[5px] border py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--candle-bull-soft)',
                    borderColor: 'var(--candle-bull)',
                    color: 'var(--pnl-pos)',
                  }}
                >
                  <TrendingUp className="h-3.5 w-3.5" />
                  <span>{orderType === 'market' ? t('train.openLong') : t('train.pending.queueLong')}</span>
                </button>
                <button
                  type="button"
                  disabled={loading || markPrice <= 0 || (sizingMode === 'tranches' && !orderValidation.ok)}
                  onClick={() => openPaperPosition('short')}
                  className="kairos-press flex items-center justify-center gap-1 rounded-[5px] border py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--candle-bear-soft)',
                    borderColor: 'var(--candle-bear)',
                    color: 'var(--pnl-neg)',
                  }}
                >
                  <TrendingDown className="h-3.5 w-3.5" />
                  <span>{orderType === 'market' ? t('train.openShort') : t('train.pending.queueShort')}</span>
                </button>
              </div>
            </div>
          )}

          </div>

          {/* Right Column: Paginated Trade History Ledger */}
          <div className="flex min-h-0 flex-col overflow-hidden">
            <div
              className="flex shrink-0 items-center justify-between border-b px-5 py-3 text-[11px]"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <span className="font-medium tracking-[0.02em]" style={{ color: 'var(--text-secondary)' }}>
                {t('train.tradeLog')} ({trades.length})
              </span>
              {trades.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setTrades([]);
                    setFills([]);
                    setTradeLogPage(1);
                  }}
                  className="kairos-btn rounded-[4px] border border-transparent px-1.5 py-0.5 text-[10px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('train.clearLog')}
                </button>
              ) : null}
            </div>

            {trades.length === 0 ? (
              <div
                className="flex flex-1 items-center justify-center px-6 py-10 text-center text-[11px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('train.noTrades')}
              </div>
            ) : (
              (() => {
                const pageSize = 7;
                const totalPages = Math.max(1, Math.ceil(trades.length / pageSize));
                const safePage = Math.min(Math.max(1, tradeLogPage), totalPages);
                const visibleTrades = trades.slice((safePage - 1) * pageSize, safePage * pageSize);
                return (
                  <>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      {visibleTrades.map((tr) => {
                        const trUnits =
                          tr.tranches && tr.tranches > 0
                            ? tr.tranches
                            : calcEquivalentTranches(INITIAL_BALANCE_USD, tr.margin);
                        return (
                          <div
                            key={tr.id}
                            role={onDrillDownReview ? 'button' : undefined}
                            tabIndex={onDrillDownReview ? 0 : undefined}
                            onClick={
                              onDrillDownReview
                                ? () => {
                                    setBlotterOpen(false);
                                    onDrillDownReview(tr.symbol, tr.exitTime);
                                  }
                                : undefined
                            }
                            onKeyDown={
                              onDrillDownReview
                                ? (e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      setBlotterOpen(false);
                                      onDrillDownReview(tr.symbol, tr.exitTime);
                                    }
                                  }
                                : undefined
                            }
                            className={`kairos-list-item border-b px-5 py-2.5 font-mono text-[10.5px] tabular-nums last:border-b-0 ${
                              onDrillDownReview ? 'cursor-pointer transition-colors hover:bg-[var(--bg-hover)]' : ''
                            }`}
                            style={{ borderColor: 'var(--border-hairline)' }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5">
                                <strong
                                  style={{
                                    color: tr.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                                  }}
                                >
                                  {tr.side === 'long' ? 'L' : 'S'} {tr.leverage}x
                                </strong>
                                {trUnits != null ? (
                                  <span style={{ color: 'var(--accent-brand-text)' }}>
                                    {t('train.trancheBadge', { count: formatTrancheCount(trUnits) })}
                                  </span>
                                ) : null}
                                <span style={{ color: 'var(--text-secondary)' }}>
                                  {stripQuoteSuffix(tr.symbol)}
                                </span>
                              </span>
                              <span
                                className="font-semibold whitespace-nowrap"
                                style={{
                                  color:
                                    tr.netPnl > 0
                                      ? 'var(--pnl-pos)'
                                      : tr.netPnl < 0
                                        ? 'var(--pnl-neg)'
                                        : 'var(--text-secondary)',
                                }}
                              >
                                {fmtUsd(tr.netPnl, true)} ({fmtPctPoints(tr.roePct, 1)})
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                              <span className="whitespace-nowrap">
                                {fmtPrice(tr.entryPrice)} → {fmtPrice(tr.exitPrice)}
                              </span>
                              <span className="inline-flex items-center gap-2 whitespace-nowrap">
                                <span>
                                  {t('train.feePaid')} {fmtUsd(-tr.feeUsd, true)}
                                </span>
                                <span>{t(`train.reason.${tr.reason}` as Parameters<typeof t>[0])}</span>
                                {onDrillDownReview ? (
                                  <span
                                    className="inline-flex items-center gap-0.5 font-sans font-medium"
                                    style={{ color: 'var(--accent-info)' }}
                                  >
                                    <span>{t('train.reviewTrade')}</span>
                                    <ExternalLink className="h-2.5 w-2.5" />
                                  </span>
                                ) : null}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <PaginationBar
                      page={safePage}
                      pageSize={pageSize}
                      totalItems={trades.length}
                      onChangePage={setTradeLogPage}
                    />
                  </>
                );
              })()
            )}
          </div>
          </ModalShell>
        ) : null}
      </div>

      {/* Bottom TradingView-Style Bar Replay Dock */}
      <div
        className="flex h-[38px] shrink-0 items-center justify-between gap-2 border-t px-3 text-[11px]"
        style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={loading || (!playing && !canStep)}
            onClick={() => {
              ++playbackRevisionRef.current;
              setPlaying((p) => !p);
            }}
            className="kairos-press flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: playing ? 'var(--state-warn)' : 'var(--accent-brand)',
              color: 'var(--bg-canvas)',
            }}
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            <span>{playing ? t('train.pause') : t('train.play')}</span>
          </button>

          <span aria-hidden="true" className="mx-1 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            disabled={loading || !canStepBack}
            onClick={() => {
              void stepBackward(12);
            }}
            className="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('train.stepBack12')}
          </button>
          <button
            type="button"
            disabled={loading || !canStepBack}
            onClick={() => {
              void stepBackward(3);
            }}
            className="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('train.stepBack3')}
          </button>
          <button
            type="button"
            disabled={loading || !canStepBack}
            onClick={() => {
              void stepBackward(1);
            }}
            className="flex items-center gap-0.5 rounded-[5px] px-2 py-1 font-mono text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-primary)' }}
          >
            <ChevronLeft className="h-3 w-3" />
            <span>{t('train.stepBack1')}</span>
          </button>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            disabled={loading || !canStep}
            onClick={() => {
              void stepForward(1);
            }}
            className="flex items-center gap-0.5 rounded-[5px] px-2 py-1 font-mono text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-primary)' }}
          >
            <span>{t('train.step1')}</span>
            <ChevronRight className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={loading || !canStep}
            onClick={() => {
              void stepForward(3);
            }}
            className="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('train.step3')}
          </button>
          <button
            type="button"
            disabled={loading || !canStep}
            onClick={() => {
              void stepForward(12);
            }}
            className="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('train.step12')}
          </button>

          <span aria-hidden="true" className="mx-1 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <select
            aria-label={t('chart.stepSizeAria')}
            value={stepBars}
            onChange={(e) => handleChangeStepBars(Number(e.target.value))}
            className="cursor-pointer rounded-[5px] bg-transparent px-1.5 py-0.5 font-mono text-[11px] tabular-nums outline-none transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {STEP_BAR_OPTIONS.map((n) => (
              <option key={n} value={n} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>
                {t('chart.stepBarsOption', { count: n })}
              </option>
            ))}
          </select>

          <select
            aria-label="Speed"
            value={playSpeed}
            onChange={(e) => setPlaySpeed(Number(e.target.value) as 1 | 2 | 5)}
            className="cursor-pointer rounded-[5px] bg-transparent px-1.5 py-0.5 font-mono text-[11px] tabular-nums outline-none transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <option value={1} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>1x</option>
            <option value={2} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>2x</option>
            <option value={5} style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>5x</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          {forwardLoading ? (
            <span
              className="flex shrink-0 items-center gap-1 text-[10.5px]"
              style={{ color: 'var(--accent-info)' }}
              role="status"
              aria-live="polite"
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{t('train.loadingForward')}</span>
            </span>
          ) : replayNotice ? (
            <span
              className="flex shrink-0 items-center gap-1 text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
              role="status"
              aria-live="polite"
            >
              {replayNotice}
            </span>
          ) : null}
          <span
            className="font-mono text-[11px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {fmtCursorClock(cursorTs)}
          </span>
        </div>
      </div>
    </div>
  );
};

function areTrainPropsEqual(prev: TrainWorkspaceProps, next: TrainWorkspaceProps): boolean {
  return (
    prev.client === next.client &&
    prev.active === next.active &&
    prev.onDrillDownReview === next.onDrillDownReview &&
    prev.bootstrap.status.available_symbols === next.bootstrap.status.available_symbols &&
    prev.bootstrap.status.symbols === next.bootstrap.status.symbols &&
    prev.bootstrap.status.symbol_catalog === next.bootstrap.status.symbol_catalog
  );
}

export const TrainWorkspace = memo(TrainWorkspaceInner, areTrainPropsEqual);
