import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  ChevronRight,
  Crosshair,
  FastForward,
  Layers,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Shuffle,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import KairosChart, {
  type ChartDrawMode,
  type ChartPriceLineSpec,
  type ChartTimeAnnotation,
} from '../chart/KairosChart';
import { syncChartGroup, type SyncChartHandle } from '../chart/syncCharts';
import { CandlestickLoader } from '../components/Skeleton';
import { useI18n } from '../i18n';
import type {
  Bar,
  ChartDrawingItem,
  ChartDrawingPoint,
  DrawingKind,
  Timeframe,
  TradeFillItem,
  TrainWorkspaceProps,
} from '../types/kairos';
import { fmtPctPoints, fmtPrice, fmtUsd } from '../utils/format';
import {
  BUILTIN_TRAIN_EVENTS,
  loadCustomTrainEvents,
  saveCustomTrainEvents,
  type TrainEventTone,
  type TrainKeyEvent,
} from '../utils/trainEvents';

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
  qty: number;
  feeRate: number;
  entryFee: number;
  sl: number;
  tp: number;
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
  grossPnl: number;
  feeUsd: number;
  netPnl: number;
  roePct: number;
  reason: 'manual' | 'sl' | 'tp' | 'liq';
}

interface ReplayDataset {
  sessionKey: number;
  symbol: string;
  initialCursorTs: number;
  bars5m: Bar[];
  bars15m: Bar[];
  bars1h: Bar[];
}

const DEFAULT_REPLAY_TFS: readonly ReplayTf[] = ['1h', '15m', '5m'];
const INITIAL_BALANCE_USD = 10000;
const PAPER_ACCOUNT_STORAGE_KEY = 'kairos.train.paperAccount.v1';
const MAX_PERSISTED_TRADES = 200;
const FEE_RATE_OPTIONS: readonly number[] = [0.02, 0.04, 0.05, 0.055];
const MAX_BARS_PER_TF = 60000;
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

function upperBoundClosed5m(bars: readonly Bar[], cursorTs: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time + 300 <= cursorTs) lo = mid + 1;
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

function evalBarExit(
  pos: PaperPosition,
  bar: Bar,
): { price: number; reason: 'sl' | 'tp' | 'liq' } | null {
  const liqPrice = calcLiqPrice(pos.entryPrice, pos.side, pos.leverage);
  if (pos.side === 'long') {
    if (bar.low <= liqPrice) return { price: liqPrice, reason: 'liq' };
    if (pos.sl > 0 && bar.low <= pos.sl) return { price: Math.min(bar.open, pos.sl), reason: 'sl' };
    if (pos.tp > 0 && bar.high >= pos.tp) return { price: Math.max(bar.open, pos.tp), reason: 'tp' };
  } else {
    if (bar.high >= liqPrice) return { price: liqPrice, reason: 'liq' };
    if (pos.sl > 0 && bar.high >= pos.sl) return { price: Math.max(bar.open, pos.sl), reason: 'sl' };
    if (pos.tp > 0 && bar.low <= pos.tp) return { price: Math.min(bar.open, pos.tp), reason: 'tp' };
  }
  return null;
}

interface PersistedPaperAccount {
  balance: number;
  cumulativeFees: number;
  trades: PaperTradeRecord[];
  marginInput: number;
  leverage: number;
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

function loadPersistedPaperAccount(): PersistedPaperAccount {
  const defaults: PersistedPaperAccount = {
    balance: INITIAL_BALANCE_USD,
    cumulativeFees: 0,
    trades: [],
    marginInput: 500,
    leverage: 5,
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
    const marginInput =
      typeof parsed.marginInput === 'number' &&
      Number.isFinite(parsed.marginInput) &&
      parsed.marginInput > 0
        ? parsed.marginInput
        : 500;
    const leverage =
      typeof parsed.leverage === 'number' && Number.isFinite(parsed.leverage) && parsed.leverage > 0
        ? parsed.leverage
        : 5;
    const trades = Array.isArray(parsed.trades)
      ? parsed.trades.filter(isValidTradeRecord).slice(0, MAX_PERSISTED_TRADES)
      : [];
    return { balance, cumulativeFees, trades, marginInput, leverage };
  } catch {
    return defaults;
  }
}

const TrainWorkspaceInner: React.FC<TrainWorkspaceProps> = ({ client, bootstrap }) => {
  const { t } = useI18n();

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

  const initialSymbol = useMemo(
    () => (symbolOptions.includes('BTC/USDT:USDT') ? 'BTC/USDT:USDT' : symbolOptions[0]),
    [symbolOptions],
  );

  // Replay session state
  const [selectedSymbol, setSelectedSymbol] = useState<string>(initialSymbol);
  const [timeInput, setTimeInput] = useState<string>(() =>
    toDateTimeLocalValue(Math.floor(Date.now() / 1000) - 7 * 86400),
  );
  const [dataset, setDataset] = useState<ReplayDataset | null>(null);
  const [cursorTs, setCursorTs] = useState<number>(0);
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
    eventTitle?: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [playing, setPlaying] = useState<boolean>(false);
  const [playSpeed, setPlaySpeed] = useState<1 | 2 | 5>(1);
  const [loadingMoreByTf, setLoadingMoreByTf] = useState<Record<ReplayTf, boolean>>({
    '1h': false,
    '15m': false,
    '5m': false,
  });

  const [randomSymbolMode, setRandomSymbolMode] = useState<'current' | 'all'>(() => {
    try {
      return window.localStorage.getItem('kairos.train.randomSymbolMode') === 'all'
        ? 'all'
        : 'current';
    } catch {
      return 'current';
    }
  });
  const [customEvents, setCustomEvents] = useState<TrainKeyEvent[]>(() => loadCustomTrainEvents());
  const [eventsPanelOpen, setEventsPanelOpen] = useState<boolean>(false);
  const [showEventContext, setShowEventContext] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('kairos.train.showEvents') !== '0';
    } catch {
      return true;
    }
  });
  const [newEventTime, setNewEventTime] = useState<string>(() =>
    toDateTimeLocalValue(Math.floor(Date.now() / 1000)),
  );
  const [newEventTitle, setNewEventTitle] = useState<string>('');
  const [newEventNote, setNewEventNote] = useState<string>('');
  const [newEventScope, setNewEventScope] = useState<'all' | 'symbol'>('all');
  const [newEventTone, setNewEventTone] = useState<TrainEventTone>('info');

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.randomSymbolMode', randomSymbolMode);
    } catch {
      // Ignore storage error.
    }
  }, [randomSymbolMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.showEvents', showEventContext ? '1' : '0');
    } catch {
      // Ignore storage error.
    }
  }, [showEventContext]);

  useEffect(() => {
    saveCustomTrainEvents(customEvents);
  }, [customEvents]);

  // Paper trading simulator state (persisted across tab switches & restarts until manual reset)
  const initialAccount = useMemo(() => loadPersistedPaperAccount(), []);
  const [balance, setBalance] = useState<number>(() => initialAccount.balance);
  const [cumulativeFees, setCumulativeFees] = useState<number>(() => initialAccount.cumulativeFees);
  const [marginInput, setMarginInput] = useState<number>(() => initialAccount.marginInput);
  const [leverage, setLeverage] = useState<number>(() => initialAccount.leverage);
  const [slInput, setSlInput] = useState<string>('');
  const [tpInput, setTpInput] = useState<string>('');
  const [pickTarget, setPickTarget] = useState<'sl' | 'tp'>('sl');
  const [sharedDrawMode, setSharedDrawMode] = useState<ChartDrawMode>('none');
  const [tradeErr, setTradeErr] = useState<string | null>(null);
  const [position, setPosition] = useState<PaperPosition | null>(null);
  const [trades, setTrades] = useState<PaperTradeRecord[]>(() => initialAccount.trades);
  const [fills, setFills] = useState<TradeFillItem[]>([]);
  const [trainDrawings, setTrainDrawings] = useState<ChartDrawingItem[]>([]);
  const drawingIdRef = useRef<number>(1);

  useEffect(() => {
    try {
      const payload: PersistedPaperAccount = {
        balance,
        cumulativeFees,
        trades: trades.slice(0, MAX_PERSISTED_TRADES),
        marginInput,
        leverage,
      };
      window.localStorage.setItem(PAPER_ACCOUNT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage error.
    }
  }, [balance, cumulativeFees, leverage, marginInput, trades]);

  // Refs for race-free async operations and chart sync
  const loadReqIdRef = useRef<number>(0);
  const sessionKeyRef = useRef<number>(0);
  const historyFetchRef = useRef<Map<string, { inFlight: boolean; exhausted: boolean }>>(new Map());
  const forwardFetchRef = useRef<{ inFlight: boolean; exhausted: boolean }>({
    inFlight: false,
    exhausted: false,
  });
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
    return () => {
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

  // Pre-filter closed HTF history once per dataset / left-scroll append, then aggregate incrementally.
  const baseClosed15m = useMemo<Bar[]>(() => {
    if (!dataset) return [];
    return dataset.bars15m.filter((b) => b.time + 900 <= dataset.initialCursorTs);
  }, [dataset]);

  const baseClosed1h = useMemo<Bar[]>(() => {
    if (!dataset) return [];
    return dataset.bars1h.filter((b) => b.time + 3600 <= dataset.initialCursorTs);
  }, [dataset]);

  // Visible bars strictly at or before cursorTs (binary search slice avoids scanning tail)
  const visible5mBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0 || dataset.bars5m.length === 0) return [];
    const endIdx = upperBoundClosed5m(dataset.bars5m, cursorTs);
    return dataset.bars5m.slice(0, endIdx);
  }, [cursorTs, dataset]);

  const visible15mBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0) return [];
    return buildVisibleHigherTfBars(baseClosed15m, visible5mBars, 900);
  }, [baseClosed15m, cursorTs, dataset, visible5mBars]);

  const visible1hBars = useMemo<Bar[]>(() => {
    if (!dataset || cursorTs <= 0) return [];
    return buildVisibleHigherTfBars(baseClosed1h, visible5mBars, 3600);
  }, [baseClosed1h, cursorTs, dataset, visible5mBars]);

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
          grossPnl,
          feeUsd,
          netPnl: realizedPnl,
          roePct: targetPos.margin > 0 ? (realizedPnl / targetPos.margin) * 100 : roePct,
          reason,
        },
        ...prev,
      ]);
      setPosition(null);
      setSlInput('');
      setTpInput('');
      setTradeErr(null);
    },
    [position],
  );

  const loadReplayAt = useCallback(
    async (
      symbol: string,
      rawTargetTs: number,
      opts?: { exact?: boolean; mode?: TrainLoadMode; eventTitle?: string },
    ) => {
      const reqId = ++loadReqIdRef.current;
      setPlaying(false);
      setLoading(true);
      setLoadingMeta({
        mode: opts?.mode ?? 'jump',
        symbol,
        targetTs: rawTargetTs,
        eventTitle: opts?.eventTitle,
      });
      setErrorMsg(null);
      setTradeErr(null);

      // Settle any unclosed simulated position on the old chart cleanly before switching.
      if (position && markPrice > 0 && cursorTs > 0) {
        settleActivePosition(markPrice, cursorTs - 300, 'manual', position);
      } else {
        setPosition(null);
        setSlInput('');
        setTpInput('');
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const targetTs = Math.min(nowSec - 300, Math.max(1546300800, Math.floor(rawTargetTs / 300) * 300));
      const fetchBefore5m = Math.min(nowSec, targetTs + 400 * 300);

      try {
        let res5m = await client.getMarketBars({
          symbol,
          tf: '5m',
          limit: 1000,
          beforeTs: fetchBefore5m,
        });
        if (loadReqIdRef.current !== reqId) return;

        if (res5m.bars.length === 0 && fetchBefore5m < nowSec - 600) {
          // Progressively fall back (730d -> 365d -> 180d -> 90d -> now) when date precedes listing.
          for (const fallbackDays of [730, 365, 180, 90]) {
            if (targetTs < nowSec - (fallbackDays + 5) * 86400) {
              const fallbackBefore = Math.min(nowSec, nowSec - fallbackDays * 86400 + 400 * 300);
              res5m = await client.getMarketBars({
                symbol,
                tf: '5m',
                limit: 1000,
                beforeTs: fallbackBefore,
              });
              if (loadReqIdRef.current !== reqId) return;
              if (res5m.bars.length > 0) break;
            }
          }
          if (res5m.bars.length === 0) {
            res5m = await client.getMarketBars({
              symbol,
              tf: '5m',
              limit: 1000,
              beforeTs: nowSec,
            });
            if (loadReqIdRef.current !== reqId) return;
          }
        }

        const bars5m = mergeBarsSorted(res5m.bars, []);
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

        // Fetch strictly closed 15m and 1h bars up to effectiveCursorTs (zero lookahead)
        const [res15m, res1h] = await Promise.all([
          client.getMarketBars({
            symbol,
            tf: '15m',
            limit: 1000,
            beforeTs: effectiveCursorTs - 900 + 1,
          }),
          client.getMarketBars({
            symbol,
            tf: '1h',
            limit: 1000,
            beforeTs: effectiveCursorTs - 3600 + 1,
          }),
        ]);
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
        forwardFetchRef.current = { inFlight: false, exhausted: false };
        setLoadingMoreByTf({ '1h': false, '15m': false, '5m': false });
        setTrainDrawings([]);
        setPickTarget('sl');
        setSharedDrawMode('none');
        setSelectedSymbol(symbol);
        setTimeInput(toDateTimeLocalValue(effectiveCursorTs));
        setCursorTs(effectiveCursorTs);
        setDataset({
          sessionKey: nextKey,
          symbol,
          initialCursorTs: effectiveCursorTs,
          bars5m,
          bars15m,
          bars1h,
        });

        // Silently warm an extra page of 5m history behind cursor so users can zoom out smoothly.
        if (bars5m.length >= 200 && bars5m[0].time > 0) {
          const oldest5m = bars5m[0].time;
          const warmKey = `${nextKey}|5m`;
          historyFetchRef.current.set(warmKey, { inFlight: true, exhausted: false });
          void client
            .getMarketBars({ symbol, tf: '5m', limit: 800, beforeTs: oldest5m })
            .then((extra) => {
              if (sessionKeyRef.current !== nextKey) return;
              const older = extra.bars.filter((b) => b.time < oldest5m);
              historyFetchRef.current.set(warmKey, {
                inFlight: false,
                exhausted: older.length === 0,
              });
              if (older.length > 0) {
                setDataset((prev) =>
                  prev && prev.sessionKey === nextKey
                    ? { ...prev, bars5m: mergeBarsSorted(older, prev.bars5m) }
                    : prev,
                );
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
    [client, cursorTs, markPrice, position, settleActivePosition, t],
  );

  // Launch immediately into a naked 3-TF chart replay on mount.
  useEffect(() => {
    if (didBootRef.current) return;
    didBootRef.current = true;
    const defaultTs = Math.floor(Date.now() / 1000) - 7 * 86400;
    void loadReplayAt(initialSymbol, defaultTs, { exact: false, mode: 'boot' });
  }, [initialSymbol, loadReplayAt]);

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
          if (tf === '5m') return { ...prev, bars5m: mergeBarsSorted(older, prev.bars5m) };
          if (tf === '15m') return { ...prev, bars15m: mergeBarsSorted(older, prev.bars15m) };
          return { ...prev, bars1h: mergeBarsSorted(older, prev.bars1h) };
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
    [client, dataset],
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

  // Background forward prefetch when user steps close to right edge of cached buffer
  const prefetchForwardIfNeeded = useCallback(
    async (ds: ReplayDataset, nextCursorTs: number) => {
      const guard = forwardFetchRef.current;
      if (guard.inFlight || guard.exhausted || ds.bars5m.length === 0) return;
      const lastOpen = ds.bars5m[ds.bars5m.length - 1].time;
      const remainingBars = Math.floor((lastOpen + 300 - nextCursorTs) / 300);
      const nowSec = Math.floor(Date.now() / 1000);
      if (remainingBars > 60 || lastOpen + 600 >= nowSec) return;

      forwardFetchRef.current.inFlight = true;
      const capturedSession = ds.sessionKey;
      try {
        const nextBefore = Math.min(nowSec, lastOpen + 600 * 300);
        const res = await client.getMarketBars({
          symbol: ds.symbol,
          tf: '5m',
          limit: 650,
          beforeTs: nextBefore,
        });
        if (sessionKeyRef.current !== capturedSession) return;
        const newer = res.bars.filter((b) => b.time > lastOpen);
        if (newer.length === 0) {
          forwardFetchRef.current = { inFlight: false, exhausted: true };
          return;
        }
        forwardFetchRef.current = { inFlight: false, exhausted: false };
        setDataset((prev) => {
          if (!prev || prev.sessionKey !== capturedSession) return prev;
          let merged = mergeBarsSorted(prev.bars5m, newer);
          if (merged.length > MAX_BARS_PER_TF) {
            const cIdx = upperBoundClosed5m(merged, nextCursorTs);
            if (cIdx > 800) {
              merged = merged.slice(merged.length - MAX_BARS_PER_TF);
            }
          }
          return { ...prev, bars5m: merged };
        });
      } catch {
        if (sessionKeyRef.current === capturedSession) {
          forwardFetchRef.current.inFlight = false;
        }
      }
    },
    [client],
  );

  const stepForward = useCallback(
    (barsCount: number, runUntilExit = false) => {
      if (!dataset || dataset.bars5m.length === 0 || cursorTs <= 0) return;
      const futureBars = dataset.bars5m.filter((b) => b.time + 300 > cursorTs);
      if (futureBars.length === 0) {
        setPlaying(false);
        setTradeErr(t('train.noFutureBars'));
        return;
      }

      const slice = runUntilExit ? futureBars : futureBars.slice(0, barsCount);
      let nextCursorTs = cursorTs;
      let hitExit: { price: number; time: number; reason: 'sl' | 'tp' | 'liq' } | null = null;

      for (const bar of slice) {
        nextCursorTs = bar.time + 300;
        if (position) {
          const hit = evalBarExit(position, bar);
          if (hit) {
            hitExit = { price: hit.price, time: bar.time, reason: hit.reason };
            break;
          }
        }
      }

      setCursorTs(nextCursorTs);
      setTimeInput(toDateTimeLocalValue(nextCursorTs));
      if (hitExit && position) {
        settleActivePosition(hitExit.price, hitExit.time, hitExit.reason, position);
      }
      if (nextCursorTs >= dataset.bars5m[dataset.bars5m.length - 1].time + 300) {
        setPlaying(false);
      }
      void prefetchForwardIfNeeded(dataset, nextCursorTs);
    },
    [cursorTs, dataset, position, prefetchForwardIfNeeded, settleActivePosition, t],
  );

  // Playback timer
  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      stepForward(1);
    }, SPEED_MS[playSpeed]);
    return () => window.clearInterval(id);
  }, [playSpeed, playing, stepForward]);

  const openPaperPosition = useCallback(
    (side: 'long' | 'short') => {
      if (!dataset || markPrice <= 0 || visible5mBars.length === 0 || position) return;
      if (!Number.isFinite(marginInput) || marginInput <= 0 || marginInput > balance) {
        setTradeErr(t('train.err.badMargin'));
        return;
      }
      const slVal = parsePositiveFloat(slInput);
      const tpVal = parsePositiveFloat(tpInput);
      const sl = Number.isFinite(slVal) ? slVal : 0;
      const tp = Number.isFinite(tpVal) ? tpVal : 0;

      if (sl > 0) {
        if (side === 'long' && sl >= markPrice) {
          setTradeErr(t('train.err.invalidSlLong'));
          return;
        }
        if (side === 'short' && sl <= markPrice) {
          setTradeErr(t('train.err.invalidSlShort'));
          return;
        }
      }
      if (tp > 0) {
        if (side === 'long' && tp <= markPrice) {
          setTradeErr(t('train.err.invalidTpLong'));
          return;
        }
        if (side === 'short' && tp >= markPrice) {
          setTradeErr(t('train.err.invalidTpShort'));
          return;
        }
      }

      const notional = marginInput * leverage;
      const qty = notional / markPrice;
      const feeRate = feeRatePct / 100;
      const entryFee = notional * feeRate;
      const barTime = visible5mBars[visible5mBars.length - 1].time;
      const id = `paper-${Date.now()}`;

      setPosition({
        id,
        symbol: dataset.symbol,
        side,
        entryPrice: markPrice,
        entryTime: barTime,
        margin: marginInput,
        leverage,
        qty,
        feeRate,
        entryFee,
        sl,
        tp,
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
    },
    [balance, dataset, feeRatePct, leverage, marginInput, markPrice, position, slInput, t, tpInput, visible5mBars],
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

  const handleSharedDrawModeChange = useCallback((mode: ChartDrawMode) => {
    setSharedDrawMode(mode);
    if (mode !== 'none') {
      setPickTarget('sl');
    }
  }, []);

  const togglePickMode = useCallback((target: 'sl' | 'tp') => {
    setSharedDrawMode('none');
    if (target === 'tp') {
      setPickTarget((prev) => (prev === 'tp' ? 'sl' : 'tp'));
    } else {
      setPickTarget('sl');
    }
  }, []);

  const handleChartPricePick = useCallback(
    (px: number) => {
      if (sharedDrawMode !== 'none' || markPrice <= 0 || !Number.isFinite(px) || px <= 0) return;
      const dec = inferPriceDecimals(markPrice);
      const formatted = px.toFixed(dec);
      if (pickTarget === 'tp') {
        if (position) updateOpenTp(formatted);
        else setTpInput(formatted);
        setPickTarget('sl');
      } else {
        if (position) updateOpenSl(formatted);
        else setSlInput(formatted);
      }
    },
    [markPrice, pickTarget, position, sharedDrawMode, updateOpenSl, updateOpenTp],
  );

  const handleCreateDrawing = useCallback(
    (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const now = Math.floor(Date.now() / 1000);
      const sym = dataset?.symbol ?? selectedSymbol;
      const id = drawingIdRef.current++;
      setTrainDrawings((prev) => [
        ...prev,
        {
          id,
          symbol: sym,
          kind,
          points,
          created_at: now,
          updated_at: now,
        },
      ]);
    },
    [dataset?.symbol, selectedSymbol],
  );

  const handleUpdateDrawing = useCallback((id: number, points: ChartDrawingPoint[]) => {
    const now = Math.floor(Date.now() / 1000);
    setTrainDrawings((prev) =>
      prev.map((d) => (d.id === id ? { ...d, points, updated_at: now } : d)),
    );
  }, []);

  const handleDeleteDrawing = useCallback((id: number) => {
    setTrainDrawings((prev) => prev.filter((d) => d.id !== id));
  }, []);

  const handleEraseDrawings = useCallback(() => {
    setTrainDrawings([]);
  }, []);

  const handleDragPriceLine = useCallback(
    (id: string, price: number) => {
      const dec = inferPriceDecimals(markPrice || price);
      const formatted = price.toFixed(dec);
      if (id === 'paper-sl') updateOpenSl(formatted);
      if (id === 'paper-tp') updateOpenTp(formatted);
    },
    [markPrice, updateOpenSl, updateOpenTp],
  );

  // Keyboard shortcuts: Space / Right (+1), L (Long), S (Short), C (Close), R (Random), Escape (close popover)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && eventsPanelOpen) {
        e.preventDefault();
        setEventsPanelOpen(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === ' ' || key === 'arrowright') {
        e.preventDefault();
        stepForward(1);
      } else if (key === 'l' && !position) {
        e.preventDefault();
        openPaperPosition('long');
      } else if (key === 's' && !position) {
        e.preventDefault();
        openPaperPosition('short');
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
    cursorTs,
    eventsPanelOpen,
    handleRandomSession,
    markPrice,
    openPaperPosition,
    position,
    settleActivePosition,
    stepForward,
    visible5mBars,
  ]);

  const activeSym = dataset?.symbol ?? selectedSymbol;

  const allKeyEvents = useMemo<TrainKeyEvent[]>(
    () => [...customEvents, ...BUILTIN_TRAIN_EVENTS].sort((a, b) => b.time - a.time),
    [customEvents],
  );

  const relevantEvents = useMemo<TrainKeyEvent[]>(
    () => allKeyEvents.filter((ev) => !ev.symbol || ev.symbol === activeSym),
    [activeSym, allKeyEvents],
  );

  // Strict zero-lookahead: charts and active context strip only reveal events up to cursorTs.
  const visibleChartAnnotations = useMemo<ChartTimeAnnotation[]>(() => {
    if (!showEventContext || cursorTs <= 0) return [];
    return relevantEvents
      .filter((ev) => ev.time <= cursorTs)
      .map((ev) => ({
        id: ev.id,
        time: ev.time,
        title: ev.title,
        note: ev.note,
        tone: ev.tone,
      }));
  }, [cursorTs, relevantEvents, showEventContext]);

  const activeContextEvent = useMemo<TrainKeyEvent | null>(() => {
    if (!showEventContext || cursorTs <= 0) return null;
    const windowSec = 72 * 3600;
    return (
      relevantEvents.find(
        (ev) => ev.time <= cursorTs && cursorTs - ev.time <= windowSec,
      ) ?? null
    );
  }, [cursorTs, relevantEvents, showEventContext]);

  const openEventsPanel = useCallback(
    (prefillNow = false) => {
      if (prefillNow || !newEventTime) {
        const ts = cursorTs > 0 ? cursorTs : Math.floor(Date.now() / 1000);
        setNewEventTime(toDateTimeLocalValue(ts));
      }
      setEventsPanelOpen(true);
    },
    [cursorTs, newEventTime],
  );

  const handleAddCustomEvent = useCallback(() => {
    const trimmedTitle = newEventTitle.trim();
    const ts = fromDateTimeLocalValue(newEventTime) ?? (cursorTs > 0 ? cursorTs : Math.floor(Date.now() / 1000));
    if (!trimmedTitle || ts <= 0) return;
    const next: TrainKeyEvent = {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: ts,
      title: trimmedTitle,
      note: newEventNote.trim(),
      symbol: newEventScope === 'symbol' ? activeSym : undefined,
      tone: newEventTone,
      builtin: false,
    };
    setCustomEvents((prev) => [next, ...prev]);
    setNewEventTitle('');
    setNewEventNote('');
  }, [activeSym, cursorTs, newEventNote, newEventScope, newEventTime, newEventTitle, newEventTone]);

  const handleDeleteCustomEvent = useCallback((id: string) => {
    setCustomEvents((prev) => prev.filter((ev) => ev.id !== id));
  }, []);

  const handleJumpEvent = useCallback(
    (ev: TrainKeyEvent) => {
      const targetSym = ev.symbol || selectedSymbol;
      setEventsPanelOpen(false);
      void loadReplayAt(targetSym, ev.time, {
        exact: true,
        mode: 'event',
        eventTitle: ev.title,
      });
    },
    [loadReplayAt, selectedSymbol],
  );

  const priceLines5m = useMemo<ChartPriceLineSpec[]>(() => {
    const lines: ChartPriceLineSpec[] = [];
    if (position) {
      lines.push({
        id: 'paper-entry',
        price: position.entryPrice,
        title: position.side === 'long' ? 'Entry L' : 'Entry S',
        color: 'var(--accent-info)',
        dashed: false,
        draggable: false,
      });
    }
    const sl = parsePositiveFloat(slInput);
    if (Number.isFinite(sl)) {
      lines.push({
        id: 'paper-sl',
        price: sl,
        title: 'SL',
        color: 'var(--candle-bear)',
        dashed: true,
        draggable: true,
      });
    }
    const tp = parsePositiveFloat(tpInput);
    if (Number.isFinite(tp)) {
      lines.push({
        id: 'paper-tp',
        price: tp,
        title: 'TP',
        color: 'var(--candle-bull)',
        dashed: true,
        draggable: true,
      });
    }
    return lines;
  }, [position, slInput, tpInput]);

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
      case 'event':
        return t('train.loadingEvent');
      case 'symbol':
        return t('train.loadingSymbol');
      case 'jump':
        return t('train.loadingJump');
      default:
        return t('train.loadingHistory');
    }
  }, [loading, loadingMeta?.mode, t]);

  const loadSubline = useMemo(() => {
    if (!loadingMeta) return undefined;
    const symLabel = stripQuoteSuffix(loadingMeta.symbol);
    if (loadingMeta.eventTitle) {
      return `${symLabel} · ${loadingMeta.eventTitle}`;
    }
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

  const hasFutureBars = useMemo(() => {
    if (!dataset || dataset.bars5m.length === 0) return false;
    return dataset.bars5m[dataset.bars5m.length - 1].time + 300 > cursorTs;
  }, [cursorTs, dataset]);

  const isSlPickActive = sharedDrawMode === 'none' && pickTarget === 'sl';
  const isTpPickActive = sharedDrawMode === 'none' && pickTarget === 'tp';

  const handleResetAccount = useCallback(() => {
    setPlaying(false);
    setPosition(null);
    setSlInput('');
    setTpInput('');
    setPickTarget('sl');
    setSharedDrawMode('none');
    setTrades([]);
    setFills([]);
    setBalance(INITIAL_BALANCE_USD);
    setCumulativeFees(0);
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
      {/* Compact Single Top Toolbar (~42px) */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
      >
        {/* Left: Symbol + Time Picker + Random */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5">
            <span className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              {t('train.symbolLabel')}
            </span>
            <select
              aria-label={t('train.symbolLabel')}
              value={selectedSymbol}
              onChange={(e) => handleSymbolChange(e.target.value)}
              className="rounded border px-2 py-0.5 font-mono text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              {symbolOptions.map((sym) => (
                <option key={sym} value={sym}>
                  {stripQuoteSuffix(sym)}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1">
            <span className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              {t('train.timeLabel')}
            </span>
            <input
              aria-label={t('train.timeLabel')}
              type="datetime-local"
              value={timeInput}
              onChange={(e) => setTimeInput(e.target.value)}
              className="rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </label>
          <button
            type="button"
            disabled={loading}
            onClick={handleJumpTime}
            className="kairos-btn rounded-[6px] border px-2 py-0.5 text-[10px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            {t('train.jumpTime')}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={handleRandomSession}
            className="kairos-press flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[10px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: loading && loadingMeta?.mode === 'random' ? 'var(--accent-brand-soft)' : 'var(--bg-elevated)',
              borderColor: 'var(--accent-brand)',
              color: 'var(--accent-brand)',
            }}
          >
            {loading && loadingMeta?.mode === 'random' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Shuffle className="h-3 w-3" />
            )}
            <span>{t('train.randomDrill')}</span>
          </button>

          <select
            aria-label={t('train.randomScope')}
            value={randomSymbolMode}
            onChange={(e) => setRandomSymbolMode(e.target.value === 'all' ? 'all' : 'current')}
            className="rounded-[6px] border px-1.5 py-0.5 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="current">{t('train.randomScopeCurrent')}</option>
            <option value="all">{t('train.randomScopeAll')}</option>
          </select>

          <select
            aria-label="Random Range"
            value={randomDays}
            onChange={(e) =>
              setRandomDays(
                Number(e.target.value) as 30 | 180 | 365 | 730 | 1095 | 1825 | 2555,
              )
            }
            className="rounded-[6px] border px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value={30}>{t('train.range30d')}</option>
            <option value={180}>{t('train.range180d')}</option>
            <option value={365}>{t('train.range365d')}</option>
            <option value={730}>{t('train.range730d')}</option>
            <option value={1095}>{t('train.range1095d')}</option>
            <option value={1825}>{t('train.range1825d')}</option>
            <option value={2555}>{t('train.range2555d')}</option>
          </select>

          <button
            type="button"
            onClick={() => {
              if (eventsPanelOpen) setEventsPanelOpen(false);
              else openEventsPanel(true);
            }}
            className="kairos-btn flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[10px] font-medium"
            style={{
              backgroundColor: eventsPanelOpen ? 'var(--accent-brand-soft)' : 'var(--bg-elevated)',
              borderColor: eventsPanelOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
              color: eventsPanelOpen ? 'var(--accent-brand)' : 'var(--text-secondary)',
            }}
          >
            <Bookmark className="h-3 w-3" />
            <span>{t('train.eventsBtn')}</span>
            {customEvents.length > 0 ? (
              <span className="font-mono text-[9px] tabular-nums opacity-80">
                ({customEvents.length})
              </span>
            ) : null}
          </button>
        </div>

        {/* Center: 3-Pane / Single-TF switcher */}
        <div className="flex items-center gap-1 text-[10px]">
          <Layers className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <button
            type="button"
            onClick={() => setFocusedTf(null)}
            className="rounded px-2 py-0.5 font-mono"
            style={{
              backgroundColor: focusedTf === null ? 'var(--bg-elevated)' : 'transparent',
              color: focusedTf === null ? 'var(--accent-brand)' : 'var(--text-muted)',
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
                className="rounded px-1.5 py-0.5 font-mono"
                style={{
                  backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                  color: active ? 'var(--accent-brand)' : 'var(--text-secondary)',
                }}
              >
                {tf}
              </button>
            );
          })}

          {/* Free Zoom / Sync Zoom Mode Toggle */}
          <div
            className="ml-1.5 inline-flex items-center rounded border p-0.5"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <button
              type="button"
              onClick={() => setSyncZoom(false)}
              className="rounded px-1.5 py-0.5 text-[10px]"
              style={{
                backgroundColor: !syncZoom ? 'var(--bg-elevated)' : 'transparent',
                color: !syncZoom ? 'var(--accent-brand)' : 'var(--text-secondary)',
              }}
            >
              {t('train.zoomFree')}
            </button>
            <button
              type="button"
              onClick={() => setSyncZoom(true)}
              className="rounded px-1.5 py-0.5 text-[10px]"
              style={{
                backgroundColor: syncZoom ? 'var(--bg-elevated)' : 'transparent',
                color: syncZoom ? 'var(--accent-brand)' : 'var(--text-secondary)',
              }}
            >
              {t('train.zoomSync')}
            </button>
          </div>
        </div>

        {/* Right: Replay Stepping & Cursor Time */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={loading || !hasFutureBars}
            onClick={() => stepForward(1)}
            className="kairos-btn flex items-center gap-0.5 rounded-[6px] border px-2 py-0.5 font-mono text-[10px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            <span>{t('train.step1')}</span>
            <ChevronRight className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={loading || !hasFutureBars}
            onClick={() => stepForward(3)}
            className="kairos-btn rounded-[6px] border px-2 py-0.5 font-mono text-[10px] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('train.step3')}
          </button>
          <button
            type="button"
            disabled={loading || !hasFutureBars}
            onClick={() => stepForward(12)}
            className="kairos-btn rounded-[6px] border px-2 py-0.5 font-mono text-[10px] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('train.step12')}
          </button>

          <button
            type="button"
            disabled={loading || (!playing && !hasFutureBars)}
            onClick={() => setPlaying((p) => !p)}
            className="kairos-press flex items-center gap-1 rounded-[6px] px-2.5 py-0.5 text-[10px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              backgroundColor: playing ? 'var(--state-warn)' : 'var(--accent-brand)',
              color: 'var(--bg-canvas)',
            }}
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            <span>{playing ? t('train.pause') : t('train.play')}</span>
          </button>

          <select
            aria-label="Speed"
            value={playSpeed}
            onChange={(e) => setPlaySpeed(Number(e.target.value) as 1 | 2 | 5)}
            className="rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value={1}>1x</option>
            <option value={2}>2x</option>
            <option value={5}>5x</option>
          </select>

          <span
            className="ml-1 rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--accent-info)' }}
          >
            {fmtCursorClock(cursorTs)}
          </span>
        </div>
      </div>

      {/* Collapsible Active Historical Context Strip */}
      {activeContextEvent ? (
        <div
          className="kairos-animate-view flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-[11px]"
          style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  activeContextEvent.tone === 'bear'
                    ? 'var(--candle-bear)'
                    : activeContextEvent.tone === 'bull'
                      ? 'var(--candle-bull)'
                      : activeContextEvent.tone === 'warn'
                        ? 'var(--state-warn)'
                        : 'var(--accent-info)',
              }}
            />
            <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {fmtCursorClock(activeContextEvent.time)}
            </span>
            <span className="shrink-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
              {activeContextEvent.title}
            </span>
            {activeContextEvent.note ? (
              <span className="truncate text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                {activeContextEvent.note}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[10px]">
            <button
              type="button"
              onClick={() => openEventsPanel(true)}
              className="rounded border px-1.5 py-0.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              + {t('train.eventsPinNow')}
            </button>
            <button
              type="button"
              onClick={() => setShowEventContext(false)}
              className="rounded p-0.5"
              style={{ color: 'var(--text-muted)' }}
              title={t('train.eventsHideStrip')}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Historical Key Timestamps Popover Drawer */}
      {eventsPanelOpen ? (
        <div className="relative z-40 shrink-0">
          <div className="kairos-floating kairos-animate-popover absolute left-3 top-1 w-[560px] max-w-[calc(100vw-24px)] rounded-[8px]">
            <div
              className="flex items-center justify-between border-b px-3 py-2 text-[11px]"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="flex items-center gap-2 font-semibold">
                <Bookmark className="h-3.5 w-3.5" style={{ color: 'var(--accent-brand)' }} />
                <span>{t('train.eventsTitle')}</span>
              </div>
              <div className="flex items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1 text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={showEventContext}
                    onChange={(e) => setShowEventContext(e.target.checked)}
                  />
                  <span>{t('train.eventsShowOnChart')}</span>
                </label>
                <button
                  type="button"
                  aria-label="Close"
                  onClick={() => setEventsPanelOpen(false)}
                  className="rounded p-0.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Add Custom Key Event Form */}
            <div
              className="space-y-1.5 border-b p-2.5 text-[10px]"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
            >
              <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {t('train.eventsAddSection')}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="datetime-local"
                  aria-label={t('train.timeLabel')}
                  value={newEventTime}
                  onChange={(e) => setNewEventTime(e.target.value)}
                  className="rounded border px-1.5 py-1 font-mono text-[10px] tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
                <select
                  aria-label="Scope"
                  value={newEventScope}
                  onChange={(e) => setNewEventScope(e.target.value === 'symbol' ? 'symbol' : 'all')}
                  className="rounded border px-1.5 py-1 text-[10px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <option value="all">{t('train.eventsScopeAll')}</option>
                  <option value="symbol">
                    {t('train.eventsScopeSymbol')} ({stripQuoteSuffix(activeSym)})
                  </option>
                </select>
                <select
                  aria-label="Tone"
                  value={newEventTone}
                  onChange={(e) => setNewEventTone(e.target.value as TrainEventTone)}
                  className="rounded border px-1.5 py-1 text-[10px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <option value="info">{t('train.eventsToneInfo')}</option>
                  <option value="warn">{t('train.eventsToneWarn')}</option>
                  <option value="bear">{t('train.eventsToneBear')}</option>
                  <option value="bull">{t('train.eventsToneBull')}</option>
                </select>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={newEventTitle}
                  onChange={(e) => setNewEventTitle(e.target.value)}
                  placeholder={t('train.eventsTitlePlaceholder')}
                  className="min-w-0 flex-1 rounded border px-2 py-1 text-[11px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
                <button
                  type="button"
                  disabled={!newEventTitle.trim()}
                  onClick={handleAddCustomEvent}
                  className="kairos-press flex shrink-0 items-center gap-1 rounded px-2.5 py-1 text-[10px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-brand)',
                    color: 'var(--bg-canvas)',
                  }}
                >
                  <Plus className="h-3 w-3" />
                  <span>{t('train.eventsAddBtn')}</span>
                </button>
              </div>
              <input
                type="text"
                value={newEventNote}
                onChange={(e) => setNewEventNote(e.target.value)}
                placeholder={t('train.eventsNotePlaceholder')}
                className="w-full rounded border px-2 py-1 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              />
            </div>

            {/* Event List */}
            <div className="max-h-[300px] divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
              {allKeyEvents.map((ev) => {
                const toneColor =
                  ev.tone === 'bear'
                    ? 'var(--candle-bear)'
                    : ev.tone === 'bull'
                      ? 'var(--candle-bull)'
                      : ev.tone === 'warn'
                        ? 'var(--state-warn)'
                        : 'var(--accent-info)';
                return (
                  <div
                    key={ev.id}
                    className="kairos-list-item kairos-row flex items-start justify-between gap-2 px-3 py-2 text-[10px]"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="inline-block h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: toneColor }}
                        />
                        <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          {fmtCursorClock(ev.time)}
                        </span>
                        <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {ev.title}
                        </span>
                        {ev.symbol ? (
                          <span
                            className="rounded px-1 py-0.5 font-mono text-[9px]"
                            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                          >
                            {stripQuoteSuffix(ev.symbol)}
                          </span>
                        ) : null}
                        <span
                          className="rounded px-1 py-0.5 text-[9px]"
                          style={{
                            backgroundColor: ev.builtin ? 'var(--bg-canvas)' : 'var(--accent-brand-soft)',
                            color: ev.builtin ? 'var(--text-muted)' : 'var(--accent-brand)',
                          }}
                        >
                          {ev.builtin ? t('train.eventsBuiltinBadge') : t('train.eventsCustomBadge')}
                        </span>
                      </div>
                      {ev.note ? (
                        <div className="leading-snug" style={{ color: 'var(--text-secondary)' }}>
                          {ev.note}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleJumpEvent(ev)}
                        className="kairos-press rounded border px-2 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--accent-info)',
                        }}
                      >
                        {t('train.eventsJump')}
                      </button>
                      {!ev.builtin ? (
                        <button
                          type="button"
                          aria-label="Delete"
                          onClick={() => handleDeleteCustomEvent(ev.id)}
                          className="rounded p-1"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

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
                    loadingMore={Boolean(loadingMoreByTf[tf])}
                    priceLines={priceLines5m}
                    fills={tf === '5m' ? visibleFills5m : EMPTY_FILLS}
                    drawings={trainDrawings}
                    timeAnnotations={visibleChartAnnotations}
                    headerBadge={tf.toUpperCase()}
                    onLoadMoreHistory={loadMoreHandlers[tf]}
                    onChartPriceClick={sharedDrawMode === 'none' ? handleChartPricePick : undefined}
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

        {/* Right Paper Trading Sidebar */}
        <aside
          className="kairos-contain-panel flex w-[264px] shrink-0 flex-col overflow-y-auto border-l p-2.5 space-y-2.5"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
        >
          {/* Account HUD */}
          <div className="kairos-card rounded-[8px] p-2 space-y-1.5">
            <div className="flex items-center justify-between text-[10px]">
              <span style={{ color: 'var(--text-secondary)' }}>{t('train.equity')}</span>
              <button
                type="button"
                onClick={handleResetAccount}
                className="kairos-btn flex items-center gap-0.5 rounded-[5px] border border-transparent px-1.5 py-0.5 text-[10px]"
                style={{ color: 'var(--text-muted)' }}
                title={t('train.resetAccount')}
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>{t('train.resetAccount')}</span>
              </button>
            </div>
            <div className="flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-base font-bold">{fmtUsd(equity)}</span>
              <span
                className="text-[11px] font-semibold"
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
            <div
              className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-t pt-1 font-mono text-[10px] tabular-nums"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
            >
              <span>
                {t('train.balance')}: {fmtUsd(balance)}
              </span>
              <span>
                {t('train.winRate')}: {winRatePct != null ? `${winRatePct.toFixed(0)}% (${winCount}/${trades.length})` : '--'}
              </span>
            </div>
            <div
              className="flex items-center justify-between font-mono text-[10px] tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>{t('train.totalFees')}</span>
              <span style={{ color: totalFeesPaid > 0 ? 'var(--pnl-neg)' : 'var(--text-muted)' }}>
                {totalFeesPaid > 0 ? fmtUsd(-totalFeesPaid, true) : '$0.00'}
              </span>
            </div>
          </div>

          {tradeErr ? (
            <div
              className="rounded border px-2 py-1 text-[10px]"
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
            className="flex items-center justify-between rounded border px-2.5 py-1.5 text-[11px]"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            <span style={{ color: 'var(--text-secondary)' }}>{t('train.markPrice')}</span>
            <span className="font-mono font-semibold tabular-nums" style={{ color: 'var(--accent-info)' }}>
              {markPrice > 0 ? fmtPrice(markPrice) : '--'}
            </span>
          </div>

          {/* Open Position Card OR Flat Ticket Panel */}
          {position ? (
            <div
              className="kairos-card rounded-[8px] p-2.5 space-y-2"
              style={{
                borderColor: position.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
              }}
            >
              <div className="flex items-center justify-between">
                <span
                  className="rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
                  style={{
                    backgroundColor:
                      position.side === 'long'
                        ? 'var(--candle-bull-soft)'
                        : 'var(--candle-bear-soft)',
                    color: position.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                  }}
                >
                  {position.side === 'long' ? t('train.dirLong') : t('train.dirShort')}{' '}
                  {position.leverage}x
                </span>
                <span className="font-mono text-[10px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                  {fmtUsd(position.margin * position.leverage)}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-1 font-mono text-[10px] tabular-nums">
                <div>
                  <div style={{ color: 'var(--text-muted)' }}>{t('train.entryPrice')}</div>
                  <div className="font-semibold">{fmtPrice(position.entryPrice)}</div>
                </div>
                <div className="text-right">
                  <div style={{ color: 'var(--text-muted)' }}>{t('train.unrealizedPnl')}</div>
                  <div
                    className="font-bold"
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

              <div className="grid grid-cols-2 gap-1.5">
                <div className="space-y-0.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--candle-bear)' }}>{t('train.stopLoss')}</span>
                    <button
                      type="button"
                      onClick={() => togglePickMode('sl')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isSlPickActive ? 'var(--candle-bear-soft)' : 'var(--bg-elevated)',
                        color: isSlPickActive ? 'var(--candle-bear)' : 'var(--text-secondary)',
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
                    className="w-full rounded border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isSlPickActive ? 'var(--candle-bear)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
                <div className="space-y-0.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--candle-bull)' }}>{t('train.takeProfit')}</span>
                    <button
                      type="button"
                      onClick={() => togglePickMode('tp')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isTpPickActive ? 'var(--candle-bull-soft)' : 'var(--bg-elevated)',
                        color: isTpPickActive ? 'var(--candle-bull)' : 'var(--text-secondary)',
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
                    className="w-full rounded border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isTpPickActive ? 'var(--candle-bull)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const barTime = visible5mBars[visible5mBars.length - 1]?.time ?? cursorTs - 300;
                    settleActivePosition(markPrice, barTime, 'manual', position);
                  }}
                  className="kairos-press rounded-md py-2 text-[11px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-brand)',
                    color: 'var(--bg-canvas)',
                  }}
                >
                  {t('train.closePos')}
                </button>
                <button
                  type="button"
                  disabled={!hasFutureBars}
                  onClick={() => {
                    if (position.sl <= 0 && position.tp <= 0) {
                      setTradeErr(t('train.needSlTp'));
                      return;
                    }
                    stepForward(0, true);
                  }}
                  className="kairos-press flex items-center justify-center gap-1 rounded-md border py-2 text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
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
            <div className="kairos-card rounded-[8px] p-2.5 space-y-2">
              {/* Margin & Presets */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('train.margin')}</span>
                  <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {t('train.notional')}: {fmtUsd(marginInput * leverage)}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {[200, 500, 1000, 2000].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setMarginInput(amt)}
                      className="rounded border py-1 font-mono text-[10px] tabular-nums"
                      style={{
                        backgroundColor:
                          marginInput === amt ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                        borderColor:
                          marginInput === amt ? 'var(--accent-brand)' : 'var(--border-hairline)',
                        color:
                          marginInput === amt ? 'var(--accent-brand)' : 'var(--text-secondary)',
                      }}
                    >
                      ${amt}
                    </button>
                  ))}
                </div>
              </div>

              {/* Leverage */}
              <div className="flex items-center justify-between text-[10px]">
                <span style={{ color: 'var(--text-secondary)' }}>{t('train.leverage')}</span>
                <div className="flex gap-1">
                  {[1, 3, 5, 10].map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      onClick={() => setLeverage(lv)}
                      className="rounded border px-2 py-0.5 font-mono tabular-nums"
                      style={{
                        backgroundColor:
                          leverage === lv ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                        borderColor:
                          leverage === lv ? 'var(--accent-brand)' : 'var(--border-hairline)',
                        color: leverage === lv ? 'var(--accent-brand)' : 'var(--text-secondary)',
                      }}
                    >
                      {lv}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Per-Side Fee Rate & Estimated Round-Trip Cost */}
              <div className="space-y-1 text-[10px]">
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('train.feeRate')}</span>
                  <div className="flex gap-1">
                    {FEE_RATE_OPTIONS.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        onClick={() => setFeeRatePct(rate)}
                        className="rounded border px-1.5 py-0.5 font-mono tabular-nums"
                        style={{
                          backgroundColor:
                            feeRatePct === rate ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                          borderColor:
                            feeRatePct === rate ? 'var(--accent-brand)' : 'var(--border-hairline)',
                          color: feeRatePct === rate ? 'var(--accent-brand)' : 'var(--text-secondary)',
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
                    {fmtUsd(-(marginInput * leverage * (feeRatePct / 100) * 2), true)}
                  </span>
                </div>
              </div>

              {/* Optional SL & TP (Opt-in chart pick) */}
              <div className="grid grid-cols-2 gap-1.5">
                <div className="space-y-0.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--candle-bear)' }}>{t('train.stopLoss')}</span>
                    <button
                      type="button"
                      onClick={() => togglePickMode('sl')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isSlPickActive ? 'var(--candle-bear-soft)' : 'var(--bg-elevated)',
                        color: isSlPickActive ? 'var(--candle-bear)' : 'var(--text-secondary)',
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
                    className="w-full rounded border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isSlPickActive ? 'var(--candle-bear)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
                <div className="space-y-0.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span style={{ color: 'var(--candle-bull)' }}>{t('train.takeProfit')}</span>
                    <button
                      type="button"
                      onClick={() => togglePickMode('tp')}
                      className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px]"
                      style={{
                        backgroundColor:
                          isTpPickActive ? 'var(--candle-bull-soft)' : 'var(--bg-elevated)',
                        color: isTpPickActive ? 'var(--candle-bull)' : 'var(--text-secondary)',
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
                    className="w-full rounded border px-2 py-1 font-mono text-[11px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor:
                        isTpPickActive ? 'var(--candle-bull)' : 'var(--border-hairline)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              </div>

              <div className="text-[10px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                {t('train.chartClickHint')}
              </div>

              {/* Long & Short Entry CTAs */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={loading || markPrice <= 0}
                  onClick={() => openPaperPosition('long')}
                  className="kairos-press flex items-center justify-center gap-1 rounded-[6px] border py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--candle-bull-soft)',
                    borderColor: 'var(--candle-bull)',
                    color: 'var(--candle-bull)',
                  }}
                >
                  <TrendingUp className="h-3.5 w-3.5" />
                  <span>{t('train.openLong')}</span>
                </button>
                <button
                  type="button"
                  disabled={loading || markPrice <= 0}
                  onClick={() => openPaperPosition('short')}
                  className="kairos-press flex items-center justify-center gap-1 rounded-[6px] border py-2 text-[11px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--candle-bear-soft)',
                    borderColor: 'var(--candle-bear)',
                    color: 'var(--candle-bear)',
                  }}
                >
                  <TrendingDown className="h-3.5 w-3.5" />
                  <span>{t('train.openShort')}</span>
                </button>
              </div>
            </div>
          )}

          {/* Compact Trade History */}
          <div className="flex min-h-0 flex-1 flex-col space-y-1.5 pt-1">
            <div className="flex items-center justify-between text-[10px]">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {t('train.tradeLog')} ({trades.length})
              </span>
              {trades.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setTrades([]);
                    setFills([]);
                  }}
                  className="kairos-btn rounded-[5px] border border-transparent px-1.5 py-0.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('train.clearLog')}
                </button>
              ) : null}
            </div>

            {trades.length === 0 ? (
              <div
                className="rounded border border-dashed p-2.5 text-[10px] leading-relaxed"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
              >
                {t('train.noTrades')}
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
                {trades.map((tr) => (
                  <div
                    key={tr.id}
                    className="kairos-list-item kairos-row rounded-[6px] border px-2 py-1.5 font-mono text-[10px] tabular-nums"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <span>
                        <strong
                          style={{
                            color: tr.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                          }}
                        >
                          {tr.side === 'long' ? 'L' : 'S'} {tr.leverage}x
                        </strong>{' '}
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {stripQuoteSuffix(tr.symbol)}
                        </span>
                      </span>
                      <span
                        className="font-semibold"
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
                    <div className="mt-0.5 flex items-center justify-between" style={{ color: 'var(--text-muted)' }}>
                      <span>
                        {fmtPrice(tr.entryPrice)} → {fmtPrice(tr.exitPrice)}
                      </span>
                      <span>
                        {t('train.feePaid')} {fmtUsd(-tr.feeUsd, true)} · {t(`train.reason.${tr.reason}` as Parameters<typeof t>[0])}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};

function areTrainPropsEqual(prev: TrainWorkspaceProps, next: TrainWorkspaceProps): boolean {
  return (
    prev.client === next.client &&
    prev.bootstrap.status.available_symbols === next.bootstrap.status.available_symbols &&
    prev.bootstrap.status.symbols === next.bootstrap.status.symbols &&
    prev.bootstrap.status.symbol_catalog === next.bootstrap.status.symbol_catalog
  );
}

export const TrainWorkspace = memo(TrainWorkspaceInner, areTrainPropsEqual);
