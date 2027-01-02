import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  Bell,
  Bookmark,
  ChevronDown,
  Columns2,
  Grid2x2,
  GripHorizontal,
  Layers,
  LayoutGrid,
  Link2,
  Maximize2,
  Radar,
  Search,
  Star,
  Users,
  X,
} from 'lucide-react';
import type { Time } from 'lightweight-charts';
import KairosChart, {
  type ChartPriceLineSpec,
  type ChartTimeAnnotation,
  type ChartTraderDelivery,
} from '../chart/KairosChart';
import { syncChartGroup, type SyncChartHandle } from '../chart/syncCharts';
import { KeyEventsPopover } from '../components/KeyEventsPopover';
import { DrawingObjectTreeDrawer } from '../components/DrawingObjectTreeDrawer';
import { PriceAlertsDrawer } from '../components/PriceAlertsDrawer';
import { ModalShell } from '../components/ModalShell';
import { PaginationBar } from '../components/PaginationBar';
import { SegmentedControl, type SegmentedOption } from '../components/SegmentedControl';
import { ToolbarDropdown } from '../components/ToolbarDropdown';
import { useToast } from '../components/ToastViewport';
import { TraderOverlayPanel } from '../components/TraderOverlayPanel';
import { WatchMultiSymbolGrid } from '../components/WatchMultiSymbolGrid';
import { WatchScreenerPanel } from '../components/WatchScreenerPanel';
import { WatchSymbolTabs, type SymbolLeaderBadge, type SymbolTabMeta } from '../components/WatchSymbolTabs';
import {
  TIMEFRAMES,
  type AnomalyItem,
  type Bar,
  type ChartDrawingItem,
  type ChartDrawingPoint,
  type ChartDrawingStyle,
  type CreatePriceAlertRequest,
  type CycleMap,
  type CycleNode,
  type DrawingKind,
  type MetricsPoint,
  type Notice,
  type PriceAlertItem,
  type ScreenerItem,
  type SymbolCatalogItem,
  type Timeframe,
  type WatchWorkspaceProps,
  type WatchlistItem,
} from '../types/kairos';
import { useI18n } from '../i18n';
import { createLatestRequestGuard } from '../utils/asyncGuards';
import { normalizeSymbolKey, PHASE_LABEL, sameSymbol } from '../utils/doctrine';
import { TIMEFRAME_SECONDS, fmtDateTimeSec, fmtIsoUtc8, fmtPctPoints } from '../utils/format';
import {
  BUILTIN_TRAIN_EVENTS,
  KEY_EVENTS_CHANGED_EVENT,
  loadCustomTrainEvents,
  saveCustomTrainEvents,
  type TrainKeyEvent,
} from '../utils/trainEvents';
import { useTraderOverlay } from '../utils/traderOverlayStore';

type WatchTranslate = ReturnType<typeof useI18n>['t'];

const HOTKEY_TFS: readonly Timeframe[] = ['1m', '5m', '15m', '1h', '4h'];
const ALL_WATCH_TFS: readonly Timeframe[] = TIMEFRAMES;
const EMPTY_ANOMALIES: AnomalyItem[] = [];
const EMPTY_NOTICES: Notice[] = [];
const FRESH_CACHE_MS = 90_000;
const FAST_PAINT_LIMIT = 240;
const BACKFILL_LIMIT = 560;
const MULTI_BACKFILL_LIMIT = 260;
const FULL_BARS_THRESHOLD = 500;
const PREFETCH_TFS: readonly Timeframe[] = ['15m', '5m', '1h', '4h', '1m', '1d'];
const PREFETCH_FRESH_MS = 180_000;
const PREFETCH_DELAY_MS = 300;
const DEFAULT_MULTI_TFS: readonly [Timeframe, Timeframe, Timeframe, Timeframe] = [
  '4h',
  '1h',
  '15m',
  '5m',
];
const MULTI_TFS_STORAGE_KEY = 'kairos.desk.watch.multiTfs';
const MULTI_SYNC_STORAGE_KEY = 'kairos.desk.watch.multiSync';
const SYMBOL_TABS_STORAGE_KEY = 'kairos.desk.watch.symbolTabs';
const PINNED_TABS_STORAGE_KEY = 'kairos.desk.watch.pinnedTabs';
const MULTI_SYM_MODE_STORAGE_KEY = 'kairos.desk.watch.multiSymbolMode';
const MULTI_SYMS_STORAGE_KEY = 'kairos.desk.watch.multiSymbols';
const MULTI_SYM_TFS_STORAGE_KEY = 'kairos.desk.watch.multiSymbolTfs';
const DEFAULT_MULTI_SYMBOLS: readonly [string, string, string, string] = [
  'BTC/USDT:USDT',
  'ETH/USDT:USDT',
  'SOL/USDT:USDT',
  'BNB/USDT:USDT',
];
const MAX_SYMBOL_TABS = 12;

function readInitialSymbolTabs(activeSymbol: string): string[] {
  try {
    const raw = localStorage.getItem(SYMBOL_TABS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const clean = parsed
          .filter((x): x is string => typeof x === 'string' && x.includes('/') && x.toUpperCase() !== 'MARKET')
          .slice(0, MAX_SYMBOL_TABS);
        if (clean.length > 0) {
          if (!clean.some((s) => sameSymbol(s, activeSymbol))) {
            return [...clean.slice(-(MAX_SYMBOL_TABS - 1)), activeSymbol];
          }
          return clean;
        }
      }
    }
  } catch {
    // ignore
  }
  const seed = [activeSymbol];
  for (const fallback of DEFAULT_MULTI_SYMBOLS) {
    if (!seed.some((s) => sameSymbol(s, fallback)) && seed.length < 3) {
      seed.push(fallback);
    }
  }
  return seed;
}

function readInitialMultiSymbols(activeSymbol: string): [string, string, string, string] {
  try {
    const raw = localStorage.getItem(MULTI_SYMS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (
        Array.isArray(parsed) &&
        parsed.length === 4 &&
        parsed.every((x) => typeof x === 'string' && x.includes('/'))
      ) {
        return [parsed[0], parsed[1], parsed[2], parsed[3]];
      }
    }
  } catch {
    // ignore
  }
  const list = [activeSymbol];
  for (const fallback of DEFAULT_MULTI_SYMBOLS) {
    if (!list.some((s) => sameSymbol(s, fallback)) && list.length < 4) {
      list.push(fallback);
    }
  }
  return [list[0], list[1] ?? 'ETH/USDT:USDT', list[2] ?? 'SOL/USDT:USDT', list[3] ?? 'BNB/USDT:USDT'];
}

function readInitialMultiSymbolTfs(): [Timeframe, Timeframe, Timeframe, Timeframe] {
  try {
    const raw = localStorage.getItem(MULTI_SYM_TFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length === 4 && parsed.every(isValidTimeframe)) {
        return [parsed[0], parsed[1], parsed[2], parsed[3]];
      }
    }
  } catch {
    // ignore
  }
  return ['15m', '15m', '15m', '15m'];
}

interface MultiTfPreset {
  id: 'doctrine' | 'trend' | 'scalp';
  labelKey: 'watch.multi.presetDoctrine' | 'watch.multi.presetTrend' | 'watch.multi.presetScalp';
  tfs: readonly [Timeframe, Timeframe, Timeframe, Timeframe];
}

const MULTI_TF_PRESETS: readonly MultiTfPreset[] = [
  { id: 'doctrine', labelKey: 'watch.multi.presetDoctrine', tfs: ['4h', '1h', '15m', '5m'] },
  { id: 'trend', labelKey: 'watch.multi.presetTrend', tfs: ['1d', '4h', '1h', '15m'] },
  { id: 'scalp', labelKey: 'watch.multi.presetScalp', tfs: ['1h', '15m', '5m', '1m'] },
];

function isValidTimeframe(raw: unknown): raw is Timeframe {
  return typeof raw === 'string' && (TIMEFRAMES as readonly string[]).includes(raw);
}

function readInitialMultiTfs(): [Timeframe, Timeframe, Timeframe, Timeframe] {
  try {
    const raw = localStorage.getItem(MULTI_TFS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_MULTI_TFS];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length === 4 && parsed.every(isValidTimeframe)) {
      return [parsed[0], parsed[1], parsed[2], parsed[3]];
    }
  } catch {
    // ignore storage errors
  }
  return [...DEFAULT_MULTI_TFS];
}

function readInitialMultiSync(): boolean {
  try {
    return localStorage.getItem(MULTI_SYNC_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function tfRoleLabel(tf: Timeframe, t: WatchTranslate): string {
  if (tf === '1d' || tf === '4h') return t('watch.multi.roleContext');
  if (tf === '1h' || tf === '15m') return t('watch.multi.roleSetup');
  return t('watch.multi.roleTrigger');
}

type QueueTab = 'all' | 'pulse' | 'major';

type QueueItem =
  | { kind: 'notice'; id: string; symbol: string; ts: number; notice: Notice }
  | { kind: 'anomaly'; id: string; symbol: string; ts: number; anomaly: AnomalyItem };

interface MoverChip {
  symbol: string;
  returnPct: number | null;
}

function anomalyTypeLabel(eventType: string, t: WatchTranslate): string {
  switch (eventType) {
    case 'price_velocity':
      return t('watch.anomaly.priceVelocity');
    case 'volume_spike':
      return t('watch.anomaly.volumeSpike');
    case 'open_interest_change':
      return t('watch.anomaly.oiChange');
    case 'funding_rate_anomaly':
      return t('watch.anomaly.fundingAnomaly');
    case 'resonance':
      return t('watch.anomaly.resonance');
    case 'in_play_breakout':
      return t('watch.anomaly.inPlayBreakout');
    case 'in_play_watch':
      return t('watch.anomaly.inPlayWatch');
    default:
      return eventType;
  }
}

function extractInPlayTags(
  data: Record<string, unknown> | undefined,
  t: WatchTranslate,
): { dir: string | null; tags: string[] } {
  if (!data) return { dir: null, tags: [] };
  const dirRaw = typeof data.direction === 'string' ? data.direction.toLowerCase() : '';
  const dir = dirRaw === 'long' || dirRaw === 'short' ? dirRaw : null;
  const tags: string[] = [];
  const rvol = asFiniteNumber(data.rvol);
  if (rvol != null && rvol > 0) tags.push(`RVOL ${rvol.toFixed(1)}x`);
  const rs1h = asFiniteNumber(data.rs_vs_btc_1h_pct);
  const rs15m = asFiniteNumber(data.rs_vs_btc_15m_pct);
  const rs = rs1h != null && Math.abs(rs1h) >= Math.abs(rs15m ?? 0) ? rs1h : rs15m;
  if (rs != null) tags.push(`RS ${fmtPctPoints(rs, 1, true)}`);
  if (data.box_breakout === true) tags.push(t('watch.anomaly.factorBreakout'));
  const oiDelta = asFiniteNumber(data.oi_delta_pct);
  if (data.oi_ready !== false && oiDelta != null && Math.abs(oiDelta) >= 0.1) {
    tags.push(`OI ${fmtPctPoints(oiDelta, 1, true)}`);
  }
  return { dir, tags };
}

interface ChartSliceState {
  bars: Bar[];
  metrics: MetricsPoint[];
  marketCycle: CycleMap | null;
  symbolCycle: CycleMap | null;
  loading: boolean;
  loadingMore?: boolean;
  error: string | null;
  errorKey?: 'watch.error.loadBars' | 'watch.error.loadCompareBars' | null;
}

const EMPTY_SLICE: ChartSliceState = {
  bars: [],
  metrics: [],
  marketCycle: null,
  symbolCycle: null,
  loading: false,
  loadingMore: false,
  error: null,
  errorKey: null,
};

function barsEqual(a: Bar[], b: Bar[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.time !== y.time ||
      x.open !== y.open ||
      x.high !== y.high ||
      x.low !== y.low ||
      x.close !== y.close ||
      x.volume !== y.volume
    ) {
      return false;
    }
  }
  return true;
}

function mergeBarsAscending(older: Bar[], current: Bar[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const b of older) byTime.set(b.time, b);
  for (const b of current) byTime.set(b.time, b);
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

function mergeLatestBars(
  prev: Bar[] | undefined,
  loaded: Bar[],
  tfSec: number,
): Bar[] {
  if (!prev || prev.length === 0 || loaded.length === 0) return loaded;
  const prevLast = prev[prev.length - 1];
  if (tfSec > 0 && loaded[0].time - prevLast.time > tfSec * 1.5) {
    return loaded;
  }
  return mergeBarsAscending(prev, loaded);
}

interface HistoryLoadGuard {
  key: string;
  inFlight: boolean;
  exhausted: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function cleanSymbol(sym: string, marketLabel: string): string {
  if (sym.trim().toUpperCase() === 'MARKET') return marketLabel;
  return sym.replace(/:USDT$/, '');
}

function shortTicker(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isMarketAnomaly(a: AnomalyItem): boolean {
  return a.event_type.startsWith('market_');
}

function extractMoverChips(
  data: Record<string, unknown> | undefined,
  isDown: boolean,
  limit = 3,
): MoverChip[] {
  if (!data) return [];
  const detailKeys = isDown
    ? ['laggards_detail', 'laggard_detail']
    : ['leaders_detail', 'leader_detail'];
  const listKey = isDown ? 'laggards' : 'leaders';

  const out: MoverChip[] = [];
  const seen = new Set<string>();

  for (const key of detailKeys) {
    const arr = data[key];
    if (!Array.isArray(arr)) continue;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const sym = typeof rec.symbol === 'string' ? rec.symbol.trim() : '';
      if (!sym || sym.toUpperCase() === 'MARKET' || seen.has(sym)) continue;
      seen.add(sym);
      out.push({
        symbol: sym,
        returnPct: asFiniteNumber(rec.return_pct),
      });
      if (out.length >= limit) return out;
    }
  }

  const symArr = data[listKey];
  if (Array.isArray(symArr)) {
    for (const raw of symArr) {
      const sym = typeof raw === 'string' ? raw.trim() : '';
      if (!sym || sym.toUpperCase() === 'MARKET' || seen.has(sym)) continue;
      seen.add(sym);
      out.push({ symbol: sym, returnPct: null });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function marketAnomalyMeta(a: AnomalyItem, t: WatchTranslate): {
  title: string;
  tone: 'bull' | 'bear' | 'warn' | 'muted';
  med60: number | null;
  breadthRatio: number | null;
  chips: MoverChip[];
} {
  const data = a.data ?? {};
  const stateTo = typeof data.state_to === 'string' ? data.state_to : '';
  const dir = typeof data.direction === 'string' ? data.direction : '';
  const isDown = stateTo.includes('DOWN') || dir === 'down';
  const isUp = stateTo.includes('UP') || dir === 'up';

  let title = t('watch.pulse.defaultResonance');
  let tone: 'bull' | 'bear' | 'warn' | 'muted' = 'muted';
  switch (a.event_type) {
    case 'market_stress':
      title = isDown ? t('watch.pulse.stressDown') : t('watch.pulse.stressUp');
      tone = isDown ? 'bear' : 'warn';
      break;
    case 'market_trend':
      title = isDown ? t('watch.pulse.trendDown') : t('watch.pulse.trendUp');
      tone = isDown ? 'bear' : 'bull';
      break;
    case 'market_impulse':
      title = isDown ? t('watch.pulse.impulseDown') : t('watch.pulse.impulseUp');
      tone = isDown ? 'bear' : 'bull';
      break;
    case 'market_decay':
      title = t('watch.pulse.decay');
      tone = 'muted';
      break;
    case 'market_data_stale':
      title = t('watch.pulse.dataStale');
      tone = 'warn';
      break;
    case 'market_data_recovered':
      title = t('watch.pulse.dataRecovered');
      tone = 'muted';
      break;
    default:
      title = isUp
        ? t('watch.pulse.defaultUp')
        : isDown
          ? t('watch.pulse.defaultDown')
          : t('watch.pulse.defaultResonance');
      tone = isDown ? 'bear' : isUp ? 'bull' : 'muted';
      break;
  }

  const med60 =
    asFiniteNumber(data.median_return_60s_pct) ??
    asFiniteNumber(data.median_return_60s);
  const breadthRatio =
    asFiniteNumber(data.breadth) ??
    (isDown ? asFiniteNumber(data.down_breadth) : asFiniteNumber(data.up_breadth));
  const chips =
    a.event_type === 'market_data_stale' || a.event_type === 'market_data_recovered'
      ? []
      : extractMoverChips(data, isDown, 3);

  return { title, tone, med60, breadthRatio, chips };
}

function upsertBar(
  list: Bar[],
  incoming: Bar,
  tfSec: number,
  allowGap = false,
): Bar[] {
  if (list.length === 0) return [incoming];
  const last = list[list.length - 1];
  if (incoming.time === last.time) {
    if (
      incoming.open === last.open &&
      incoming.high === last.high &&
      incoming.low === last.low &&
      incoming.close === last.close &&
      incoming.volume === last.volume
    ) {
      return list;
    }
    const next = list.slice();
    next[next.length - 1] = incoming;
    return next;
  }
  if (incoming.time > last.time) {
    // Reject cross-gap live bars until REST backfill runs; if REST cannot
    // heal the gap (e.g. geo-blocked REST), allowGap lets live WS continue.
    if (!allowGap && tfSec > 0 && incoming.time - last.time > tfSec * 1.5) {
      return list;
    }
    const next = [...list, incoming];
    return next.length > 10000 ? next.slice(next.length - 10000) : next;
  }
  return list;
}

function pickNode(cycle: CycleMap | null | undefined, tfs: string[]): CycleNode | null {
  if (!cycle?.nodes) return null;
  for (const tf of tfs) {
    if (cycle.nodes[tf]) return cycle.nodes[tf];
  }
  return null;
}

function shortNodeHint(
  label: string,
  node: CycleNode | null,
  t: WatchTranslate,
): string | null {
  if (!node) return null;
  if (node.direction !== 'up' && node.direction !== 'down') {
    return t('watch.cycle.nodeNeutral', { tf: label });
  }
  const dir = node.direction === 'up' ? t('watch.dir.long') : t('watch.dir.short');
  return t('watch.cycle.nodeDirectional', {
    tf: label,
    dir,
    phase: PHASE_LABEL[node.phase],
  });
}

export function WatchWorkspace({
  client,
  bootstrap,
  activeSymbol,
  onSelectSymbol,
  splitMode,
  onToggleSplit,
  multiTfMode,
  onToggleMultiTf,
  activeTf,
  onSelectTf,
}: WatchWorkspaceProps) {
  const { t, locale } = useI18n();
  const { pushToast } = useToast();

  // Queue drawer closed by default for 100% chart breathing room
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [queueTab, setQueueTab] = useState<QueueTab>('all');
  const [queuePage, setQueuePage] = useState(1);
  const [selectedQueueId, setSelectedQueueId] = useState<string>('');
  const queueToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const queueCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const queueDrawerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (drawerOpen) {
      const timer = window.setTimeout(() => queueCloseBtnRef.current?.focus(), 10);
      return () => window.clearTimeout(timer);
    }
    if (
      queueDrawerRef.current &&
      document.activeElement &&
      queueDrawerRef.current.contains(document.activeElement)
    ) {
      queueToggleBtnRef.current?.focus();
    }
    return undefined;
  }, [drawerOpen]);

  // Right slide-over Watchlist & Screener Radar drawer (closed by default)
  const [screenerOpen, setScreenerOpen] = useState(false);
  const [screenerItems, setScreenerItems] = useState<ScreenerItem[]>([]);
  const [watchlistItems, setWatchlistItems] = useState<WatchlistItem[]>([]);
  const [watchlistPending, setWatchlistPending] = useState<Set<string>>(() => new Set());
  const watchlistPendingRef = useRef<Set<string>>(new Set());
  const watchlistItemsRef = useRef<WatchlistItem[]>(watchlistItems);
  watchlistItemsRef.current = watchlistItems;
  const watchlistLoadGenRef = useRef(0);
  const screenerToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const screenerCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const screenerDrawerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (screenerOpen) {
      const timer = window.setTimeout(() => screenerCloseBtnRef.current?.focus(), 10);
      return () => window.clearTimeout(timer);
    }
    if (
      screenerDrawerRef.current &&
      document.activeElement &&
      screenerDrawerRef.current.contains(document.activeElement)
    ) {
      screenerToggleBtnRef.current?.focus();
    }
    return undefined;
  }, [screenerOpen]);

  const marketExchange = bootstrap.status.exchange;
  useEffect(() => {
    const ac = new AbortController();
    void client
      .getScreener(false, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted && res.items?.length) {
          setScreenerItems(res.items);
        }
      })
      .catch(() => {
        // Non-blocking background leader badge seed.
      });
    return () => ac.abort();
  }, [client, marketExchange]);

  const leaderBadges = useMemo(() => {
    const map = new Map<string, SymbolLeaderBadge>();
    for (const item of screenerItems) {
      map.set(normalizeSymbolKey(item.symbol), {
        tier: item.leader_tier ?? 'follower',
        sector: item.sector,
        isNew: Boolean(item.is_new_listing),
        isSectorLeader: Boolean(item.is_sector_leader),
      });
    }
    return map;
  }, [screenerItems]);

  const tabMetaMap = useMemo(() => {
    const map = new Map<string, SymbolTabMeta>();
    for (const item of screenerItems) {
      map.set(normalizeSymbolKey(item.symbol), {
        price: item.price,
        change24hPct: item.change_24h_pct,
        rsVsBtc24hPct: item.rs_vs_btc_24h_pct,
        recTier: item.rec_tier,
        fitScore: item.fit_score,
        sector: item.sector,
      });
    }
    return map;
  }, [screenerItems]);

  const watchlistKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchlistItems) {
      set.add(normalizeSymbolKey(item.symbol));
    }
    return set;
  }, [watchlistItems]);

  const activeLeaderBadge = useMemo(
    () => leaderBadges.get(normalizeSymbolKey(activeSymbol)) ?? null,
    [activeSymbol, leaderBadges],
  );

  useEffect(() => {
    const ac = new AbortController();
    const loadGen = watchlistLoadGenRef.current;
    void client
      .listWatchlist(ac.signal)
      .then((items) => {
        if (ac.signal.aborted || loadGen !== watchlistLoadGenRef.current) return;
        setWatchlistItems(items);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        console.warn('加载自选失败', err);
      });
    return () => ac.abort();
  }, [client, marketExchange]);

  const activeSymbolNorm = normalizeSymbolKey(activeSymbol);
  const activeIsMarket = activeSymbolNorm === 'MARKET' || !activeSymbolNorm;
  const activeWatchlisted = useMemo(
    () => !activeIsMarket && watchlistItems.some((item) => sameSymbol(item.symbol, activeSymbol)),
    [activeIsMarket, activeSymbol, watchlistItems],
  );
  const activeWatchBusy = watchlistPending.has(activeSymbolNorm);

  const handleToggleWatchlist = useCallback(
    async (rawSymbol: string) => {
      const normKey = normalizeSymbolKey(rawSymbol);
      if (!normKey || normKey === 'MARKET' || watchlistPendingRef.current.has(normKey)) return;

      watchlistLoadGenRef.current += 1;
      watchlistPendingRef.current.add(normKey);
      setWatchlistPending(new Set(watchlistPendingRef.current));

      const existing = watchlistItemsRef.current.find((it) => sameSymbol(it.symbol, rawSymbol));
      const label = shortTicker(existing?.symbol ?? rawSymbol);

      try {
        if (existing) {
          setWatchlistItems((prev) => prev.filter((it) => !sameSymbol(it.symbol, existing.symbol)));
          await client.deleteWatchlistItem(existing.symbol);
          pushToast({
            tone: 'info',
            title: t('watch.watchlist.removed', { symbol: label }),
            durationMs: 2200,
          });
        } else {
          const optimistic: WatchlistItem = {
            symbol: rawSymbol,
            tier: 1,
            note: '',
            added_at: Math.floor(Date.now() / 1000),
          };
          setWatchlistItems((prev) =>
            prev.some((it) => sameSymbol(it.symbol, rawSymbol)) ? prev : [optimistic, ...prev],
          );
          const saved = await client.upsertWatchlistItem({
            symbol: rawSymbol,
            tier: 1,
            note: '',
          });
          setWatchlistItems((prev) =>
            prev.map((it) => (sameSymbol(it.symbol, rawSymbol) ? saved : it)),
          );
          pushToast({
            tone: 'info',
            title: t('watch.watchlist.added', { symbol: shortTicker(saved.symbol || rawSymbol) }),
            durationMs: 2200,
          });
        }
      } catch (err) {
        if (existing) {
          setWatchlistItems((prev) =>
            prev.some((it) => sameSymbol(it.symbol, existing.symbol)) ? prev : [existing, ...prev],
          );
        } else {
          setWatchlistItems((prev) => prev.filter((it) => !sameSymbol(it.symbol, rawSymbol)));
        }
        pushToast({
          tone: 'error',
          title: t('watch.watchlist.updateFailed'),
          description: err instanceof Error ? err.message : undefined,
          durationMs: 3000,
        });
      } finally {
        watchlistPendingRef.current.delete(normKey);
        setWatchlistPending(new Set(watchlistPendingRef.current));
      }
    },
    [client, pushToast, t],
  );

  // Resizable split ratio (primary pane fraction, persisted on drag end / key adjust)
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const splitRatioRef = useRef<number>(0.55);
  const [splitRatio, setSplitRatio] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('kairos.desk.splitRatio'));
      if (Number.isFinite(raw) && raw >= 0.25 && raw <= 0.75) {
        splitRatioRef.current = raw;
        return raw;
      }
    } catch {
      // ignore storage errors
    }
    return 0.55;
  });
  splitRatioRef.current = splitRatio;
  const [draggingSplit, setDraggingSplit] = useState(false);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);

  const persistSplitRatio = useCallback((ratio: number) => {
    try {
      localStorage.setItem('kairos.desk.splitRatio', String(ratio));
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    if (!splitMode) {
      splitDragCleanupRef.current?.();
      splitDragCleanupRef.current = null;
    }
  }, [splitMode]);

  useEffect(() => {
    return () => {
      splitDragCleanupRef.current?.();
      splitDragCleanupRef.current = null;
    };
  }, []);

  const handleSplitDividerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const container = splitContainerRef.current;
      if (!container) return;
      e.preventDefault();

      splitDragCleanupRef.current?.();
      const handleEl = e.currentTarget;
      const pointerId = e.pointerId;
      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer capture is unsupported.
      }
      setDraggingSplit(true);

      let rafId = 0;
      let pendingRatio: number | null = null;
      const rect = container.getBoundingClientRect();

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId || rect.height <= 0) return;
        pendingRatio = Math.min(0.75, Math.max(0.25, (ev.clientY - rect.top) / rect.height));
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (pendingRatio != null) {
              setSplitRatio(pendingRatio);
            }
          });
        }
      };

      const finish = (ev?: PointerEvent) => {
        if (ev && ev.pointerId !== pointerId) return;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (pendingRatio != null) {
          setSplitRatio(pendingRatio);
          persistSplitRatio(pendingRatio);
          pendingRatio = null;
        } else {
          persistSplitRatio(splitRatioRef.current);
        }
        setDraggingSplit(false);
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release errors.
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        window.removeEventListener('blur', onBlur);
        handleEl.removeEventListener('lostpointercapture', onLostCapture);
        splitDragCleanupRef.current = null;
      };

      const onBlur = () => finish();
      const onLostCapture = () => finish();

      splitDragCleanupRef.current = () => finish();
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      window.addEventListener('blur', onBlur);
      handleEl.addEventListener('lostpointercapture', onLostCapture);
    },
    [persistSplitRatio],
  );

  const queueTabOptions = useMemo<ReadonlyArray<SegmentedOption<QueueTab>>>(
    () => [
      { value: 'all', label: t('watch.queue.tabAll'), activeColor: 'var(--accent-brand)' },
      { value: 'pulse', label: t('watch.queue.tabPulse'), activeColor: 'var(--accent-brand)' },
      { value: 'major', label: t('watch.queue.tabMajor'), activeColor: 'var(--accent-brand)' },
    ],
    [t],
  );

  // Bottom comparison chart independent symbol & timeframe
  const [compareSymbol, setCompareSymbol] = useState<string>(() =>
    sameSymbol(activeSymbol, 'ETH/USDT:USDT') ? 'BTC/USDT:USDT' : 'ETH/USDT:USDT',
  );
  const [compareTf, setCompareTf] = useState<Timeframe>(activeTf);

  // 4-pane multi-timeframe layout & time-axis sync
  const [multiTfs, setMultiTfs] = useState<[Timeframe, Timeframe, Timeframe, Timeframe]>(
    readInitialMultiTfs,
  );
  const [timeSync, setTimeSync] = useState<boolean>(readInitialMultiSync);
  useEffect(() => {
    try {
      localStorage.setItem(MULTI_TFS_STORAGE_KEY, JSON.stringify(multiTfs));
    } catch {
      // ignore storage errors
    }
  }, [multiTfs]);
  useEffect(() => {
    try {
      localStorage.setItem(MULTI_SYNC_STORAGE_KEY, String(timeSync));
    } catch {
      // ignore storage errors
    }
  }, [timeSync]);

  // Multi-symbol tabs & 4-pair side-by-side grid
  const [symbolTabs, setSymbolTabs] = useState<string[]>(() => readInitialSymbolTabs(activeSymbol));
  const [pinnedTabKeys, setPinnedTabKeys] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(PINNED_TABS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      }
    } catch {
      // ignore storage errors
    }
    return [];
  });
  const [recentlyClosedTabs, setRecentlyClosedTabs] = useState<string[]>([]);
  const [multiSymbolMode, setMultiSymbolMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MULTI_SYM_MODE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [multiSymbols, setMultiSymbols] = useState<[string, string, string, string]>(() =>
    readInitialMultiSymbols(activeSymbol),
  );
  const [multiSymbolTfs, setMultiSymbolTfs] = useState<[Timeframe, Timeframe, Timeframe, Timeframe]>(
    readInitialMultiSymbolTfs,
  );
  const multiSymbolsKey = multiSymbols.join('|');
  const multiSymbolTfsKey = multiSymbolTfs.join('|');

  useEffect(() => {
    try {
      localStorage.setItem(SYMBOL_TABS_STORAGE_KEY, JSON.stringify(symbolTabs));
    } catch {
      // ignore
    }
  }, [symbolTabs]);
  useEffect(() => {
    try {
      localStorage.setItem(PINNED_TABS_STORAGE_KEY, JSON.stringify(pinnedTabKeys));
    } catch {
      // ignore
    }
  }, [pinnedTabKeys]);
  useEffect(() => {
    try {
      localStorage.setItem(MULTI_SYM_MODE_STORAGE_KEY, String(multiSymbolMode));
    } catch {
      // ignore
    }
  }, [multiSymbolMode]);
  useEffect(() => {
    try {
      localStorage.setItem(MULTI_SYMS_STORAGE_KEY, JSON.stringify(multiSymbols));
    } catch {
      // ignore
    }
  }, [multiSymbols]);
  useEffect(() => {
    try {
      localStorage.setItem(MULTI_SYM_TFS_STORAGE_KEY, JSON.stringify(multiSymbolTfs));
    } catch {
      // ignore
    }
  }, [multiSymbolTfs]);
  useEffect(() => {
    if (!activeSymbol || activeSymbol.toUpperCase() === 'MARKET') return;
    setSymbolTabs((prev) => {
      if (prev.some((s) => sameSymbol(s, activeSymbol))) return prev;
      return [...prev.slice(-(MAX_SYMBOL_TABS - 1)), activeSymbol];
    });
  }, [activeSymbol]);

  const handleSelectSymbolTab = useCallback(
    (sym: string) => {
      setMultiSymbolMode(false);
      onSelectSymbol(sym);
    },
    [onSelectSymbol],
  );
  const handleAddSymbolTab = useCallback(
    (sym: string) => {
      setMultiSymbolMode(false);
      setSymbolTabs((prev) => {
        if (prev.some((s) => sameSymbol(s, sym))) return prev;
        return [...prev.slice(-(MAX_SYMBOL_TABS - 1)), sym];
      });
      onSelectSymbol(sym);
    },
    [onSelectSymbol],
  );
  const handleCloseSymbolTab = useCallback(
    (sym: string) => {
      const norm = normalizeSymbolKey(sym);
      if (pinnedTabKeys.includes(norm) || symbolTabs.length <= 1) return;
      const idx = symbolTabs.findIndex((s) => sameSymbol(s, sym));
      if (idx < 0) return;
      const next = symbolTabs.filter((_, i) => i !== idx);
      setSymbolTabs(next);
      setRecentlyClosedTabs((hist) =>
        [sym, ...hist.filter((h) => !sameSymbol(h, sym))].slice(0, 8),
      );
      if (sameSymbol(sym, activeSymbol)) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? next[0];
        if (fallback) onSelectSymbol(fallback);
      }
    },
    [symbolTabs, activeSymbol, onSelectSymbol, pinnedTabKeys],
  );
  const handleCloseOtherTabs = useCallback(
    (keepSym: string) => {
      const pinnedSet = new Set(pinnedTabKeys);
      const closed = symbolTabs.filter(
        (s) => !sameSymbol(s, keepSym) && !pinnedSet.has(normalizeSymbolKey(s)),
      );
      const next = symbolTabs.filter(
        (s) => sameSymbol(s, keepSym) || pinnedSet.has(normalizeSymbolKey(s)),
      );
      const finalNext = next.length > 0 ? next : [keepSym];
      setSymbolTabs(finalNext);
      if (closed.length > 0) {
        const rev = closed.slice().reverse();
        setRecentlyClosedTabs((hist) =>
          [...rev, ...hist.filter((h) => !closed.some((c) => sameSymbol(c, h)))].slice(0, 8),
        );
      }
      if (!finalNext.some((s) => sameSymbol(s, activeSymbol))) {
        onSelectSymbol(keepSym);
      }
    },
    [symbolTabs, activeSymbol, onSelectSymbol, pinnedTabKeys],
  );
  const handleCloseRightTabs = useCallback(
    (pivotSym: string) => {
      const idx = symbolTabs.findIndex((s) => sameSymbol(s, pivotSym));
      if (idx < 0) return;
      const pinnedSet = new Set(pinnedTabKeys);
      const closed: string[] = [];
      const next = symbolTabs.filter((s, i) => {
        if (i <= idx || pinnedSet.has(normalizeSymbolKey(s))) return true;
        closed.push(s);
        return false;
      });
      setSymbolTabs(next);
      if (closed.length > 0) {
        const rev = closed.slice().reverse();
        setRecentlyClosedTabs((hist) =>
          [...rev, ...hist.filter((h) => !closed.some((c) => sameSymbol(c, h)))].slice(0, 8),
        );
      }
      if (!next.some((s) => sameSymbol(s, activeSymbol))) {
        onSelectSymbol(pivotSym);
      }
    },
    [symbolTabs, activeSymbol, onSelectSymbol, pinnedTabKeys],
  );
  const handleTogglePinTab = useCallback(
    (sym: string) => {
      const norm = normalizeSymbolKey(sym);
      const has = pinnedTabKeys.includes(norm);
      const nextPins = has ? pinnedTabKeys.filter((k) => k !== norm) : [...pinnedTabKeys, norm];
      const nextSet = new Set(nextPins);
      setPinnedTabKeys(nextPins);
      setSymbolTabs((tabs) => {
        const pinned = tabs.filter((s) => nextSet.has(normalizeSymbolKey(s)));
        const unpinned = tabs.filter((s) => !nextSet.has(normalizeSymbolKey(s)));
        return [...pinned, ...unpinned];
      });
    },
    [pinnedTabKeys],
  );
  const handleReorderTabs = useCallback(
    (fromSym: string, toSym: string) => {
      const pinnedSet = new Set(pinnedTabKeys);
      if (
        pinnedSet.has(normalizeSymbolKey(fromSym)) !==
        pinnedSet.has(normalizeSymbolKey(toSym))
      ) {
        return;
      }
      setSymbolTabs((prev) => {
        const fromIdx = prev.findIndex((s) => sameSymbol(s, fromSym));
        const toIdx = prev.findIndex((s) => sameSymbol(s, toSym));
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
        const copy = prev.slice();
        const [moved] = copy.splice(fromIdx, 1);
        copy.splice(toIdx, 0, moved);
        return copy;
      });
    },
    [pinnedTabKeys],
  );
  const handleReopenClosedTab = useCallback(
    (specific?: string) => {
      const target = specific ?? recentlyClosedTabs[0];
      if (!target) return;
      setRecentlyClosedTabs((hist) => hist.filter((h) => !sameSymbol(h, target)));
      handleAddSymbolTab(target);
    },
    [recentlyClosedTabs, handleAddSymbolTab],
  );
  const handleSendTabToGrid = useCallback((sym: string) => {
    setMultiSymbols((prev) => {
      if (prev.some((s) => sameSymbol(s, sym))) return prev;
      return [prev[0], prev[1], prev[2], sym];
    });
    setMultiSymbolMode(true);
  }, []);
  const handleCopyTabSymbol = useCallback(
    (sym: string) => {
      const clean = sym.replace(/:USDT$/i, '');
      void navigator.clipboard
        ?.writeText(clean)
        .then(() => {
          pushToast({
            tone: 'info',
            title: t('watch.tabs.copied', { symbol: clean }),
            durationMs: 1800,
          });
        })
        .catch(() => {});
    },
    [pushToast, t],
  );

  const uniqueMultiTfs = useMemo(() => Array.from(new Set(multiTfs)), [multiTfs]);
  const uniqueMultiTfsKey = uniqueMultiTfs.join(',');

  // Chart data slices (paired with live refs so WS events never read stale React state)
  const [primarySlice, setPrimarySlice] = useState<ChartSliceState>(EMPTY_SLICE);
  const primarySliceRef = useRef<ChartSliceState>(primarySlice);
  primarySliceRef.current = primarySlice;
  const [compareSlice, setCompareSlice] = useState<ChartSliceState>(EMPTY_SLICE);
  const compareSliceRef = useRef<ChartSliceState>(compareSlice);
  compareSliceRef.current = compareSlice;
  const [multiSlices, setMultiSlices] = useState<Partial<Record<Timeframe, ChartSliceState>>>({});
  const multiSlicesRef = useRef<Partial<Record<Timeframe, ChartSliceState>>>(multiSlices);
  multiSlicesRef.current = multiSlices;
  const pendingJumpRef = useRef<{ symbol: string; tf: Timeframe } | null>(null);
  const jumpGuardRef = useRef(createLatestRequestGuard());
  const [drawings, setDrawings] = useState<ChartDrawingItem[]>([]);
  const drawingsRef = useRef<ChartDrawingItem[]>(drawings);
  drawingsRef.current = drawings;
  const [compareDrawings, setCompareDrawings] = useState<ChartDrawingItem[]>([]);
  const [objectTreeOpen, setObjectTreeOpen] = useState(false);
  const [priceAlertsOpen, setPriceAlertsOpen] = useState(false);
  const [priceAlerts, setPriceAlerts] = useState<PriceAlertItem[]>([]);

  useEffect(() => {
    const ctrl = new AbortController();
    void client
      .listPriceAlerts(undefined, ctrl.signal)
      .then((list) => setPriceAlerts(list))
      .catch(() => {});
    const unsub = client.onWsEvent((evt) => {
      if (evt.type === 'price_alert_triggered') {
        setPriceAlerts((prev) =>
          prev.map((a) =>
            a.id === evt.alert.alert_id
              ? {
                  ...a,
                  active: evt.alert.active,
                  last_triggered_at: evt.alert.triggered_at,
                  trigger_count: evt.alert.trigger_count,
                }
              : a,
          ),
        );
      }
    });
    return () => {
      ctrl.abort();
      unsub();
    };
  }, [client]);

  const handleCreatePriceAlert = useCallback(
    async (req: CreatePriceAlertRequest) => {
      const created = await client.createPriceAlert(req);
      setPriceAlerts((prev) => [created, ...prev]);
      pushToast({
        tone: 'info',
        title: locale === 'zh' ? '价格预警已创建' : 'Price alert created',
        description: `${created.symbol.replace(/:USDT$/, '')} ${created.condition === 'cross_above' ? '≥' : '≤'} ${created.target_price}`,
        durationMs: 2600,
      });
    },
    [client, locale, pushToast],
  );

  const handleTogglePriceAlert = useCallback(
    async (id: number, active: boolean) => {
      setPriceAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, active } : a)));
      try {
        const updated = await client.updatePriceAlert(id, { active });
        setPriceAlerts((prev) => prev.map((a) => (a.id === id ? updated : a)));
      } catch (err) {
        console.warn('更新价格预警失败', err);
      }
    },
    [client],
  );

  const handleDeletePriceAlert = useCallback(
    async (id: number) => {
      setPriceAlerts((prev) => prev.filter((a) => a.id !== id));
      try {
        await client.deletePriceAlert(id);
      } catch (err) {
        console.warn('删除价格预警失败', err);
      }
    },
    [client],
  );

  const activePriceAlertsCount = useMemo(
    () => priceAlerts.filter((a) => a.active).length,
    [priceAlerts],
  );

  type DrawingUndoAction =
    | { type: 'create'; drawing: ChartDrawingItem }
    | { type: 'delete'; drawing: ChartDrawingItem }
    | { type: 'update'; id: number; before: ChartDrawingItem; after: ChartDrawingItem }
    | { type: 'clear'; drawings: ChartDrawingItem[] };

  const drawingHistoryRef = useRef<
    Map<string, { past: DrawingUndoAction[]; future: DrawingUndoAction[] }>
  >(new Map());
  const [historyRev, setHistoryRev] = useState(0);

  const getHistoryBucket = useCallback((sym: string) => {
    const key = sym.toUpperCase();
    let bucket = drawingHistoryRef.current.get(key);
    if (!bucket) {
      bucket = { past: [], future: [] };
      drawingHistoryRef.current.set(key, bucket);
    }
    return bucket;
  }, []);

  const pushHistoryAction = useCallback(
    (sym: string, action: DrawingUndoAction) => {
      const bucket = getHistoryBucket(sym);
      bucket.past.push(action);
      if (bucket.past.length > 50) bucket.past.shift();
      bucket.future = [];
      setHistoryRev((v) => v + 1);
    },
    [getHistoryBucket],
  );

  const remapHistoryDrawingId = useCallback(
    (sym: string, oldId: number, newId: number) => {
      const bucket = getHistoryBucket(sym);
      const patchList = (list: DrawingUndoAction[]) => {
        for (const a of list) {
          if (a.type === 'create' || a.type === 'delete') {
            if (a.drawing.id === oldId) a.drawing = { ...a.drawing, id: newId };
          } else if (a.type === 'update') {
            if (a.id === oldId) a.id = newId;
            if (a.before.id === oldId) a.before = { ...a.before, id: newId };
            if (a.after.id === oldId) a.after = { ...a.after, id: newId };
          } else if (a.type === 'clear') {
            a.drawings = a.drawings.map((d) => (d.id === oldId ? { ...d, id: newId } : d));
          }
        }
      };
      patchList(bucket.past);
      patchList(bucket.future);
    },
    [getHistoryBucket],
  );

  // Per-pane infinite scroll guards & in-memory K-line slice cache
  const primaryHistoryRef = useRef<HistoryLoadGuard>({ key: '', inFlight: false, exhausted: false });
  const compareHistoryRef = useRef<HistoryLoadGuard>({ key: '', inFlight: false, exhausted: false });
  const multiHistoryMapRef = useRef<Map<string, HistoryLoadGuard>>(new Map());
  const primaryLastTimeRef = useRef<number>(0);
  primaryLastTimeRef.current = primarySlice.bars[primarySlice.bars.length - 1]?.time ?? 0;
  const compareLastTimeRef = useRef<number>(0);
  compareLastTimeRef.current = compareSlice.bars[compareSlice.bars.length - 1]?.time ?? 0;
  const multiLastTimeRef = useRef<Partial<Record<Timeframe, number>>>({});
  for (const tf of uniqueMultiTfs) {
    const bars = multiSlices[tf]?.bars;
    multiLastTimeRef.current[tf] = bars && bars.length > 0 ? bars[bars.length - 1].time : 0;
  }
  const refreshGuardRef = useRef<Map<string, { inFlight: boolean; lastAt: number }>>(new Map());
  const pendingGapBarRef = useRef<
    Map<
      string,
      {
        bar: Bar;
        setter: (updater: (prev: ChartSliceState) => ChartSliceState) => void;
        isCurrent: () => boolean;
      }
    >
  >(new Map());
  const gapFallbackAnchorRef = useRef<Map<string, number>>(new Map());
  const paneRef = useRef({
    activeSymbol,
    activeTf,
    splitMode,
    compareSymbol,
    compareTf,
    multiTfMode,
    uniqueMultiTfs,
  });
  paneRef.current = {
    activeSymbol,
    activeTf,
    splitMode,
    compareSymbol,
    compareTf,
    multiTfMode,
    uniqueMultiTfs,
  };
  const getCachedSlice = useCallback(
    (sym: string, tf: Timeframe) => client.getCachedBars(sym, tf),
    [client],
  );

  const setCachedSlice = useCallback(
    (
      sym: string,
      tf: Timeframe,
      entry: {
        bars: Bar[];
        marketCycle: CycleMap | null;
        symbolCycle: CycleMap | null;
        fullLoaded?: boolean;
        updatedAt?: number;
      },
    ) => {
      client.setCachedBars(sym, tf, entry);
    },
    [client],
  );

  // Sync handles for Top/Bottom dual chart and 4-pane multi-TF grid
  const [primaryHandle, setPrimaryHandle] = useState<SyncChartHandle | null>(null);
  const [compareHandle, setCompareHandle] = useState<SyncChartHandle | null>(null);

  // Live pro trader delivery overlay & shared key market events
  const traderOverlay = useTraderOverlay(client);
  const [traderPanelOpen, setTraderPanelOpen] = useState(false);
  const [eventsPanelOpen, setEventsPanelOpen] = useState(false);
  const [customEvents, setCustomEvents] = useState<TrainKeyEvent[]>(() => loadCustomTrainEvents());
  const [showEventContext, setShowEventContext] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('kairos.train.showEvents') !== '0';
    } catch {
      return true;
    }
  });
  const [watchVisibleRange, setWatchVisibleRange] = useState<{ from: Time; to: Time } | null>(null);
  const [pinnedWatchEvent, setPinnedWatchEvent] = useState<TrainKeyEvent | null>(null);

  useEffect(() => {
    const syncEvents = () => setCustomEvents(loadCustomTrainEvents());
    window.addEventListener(KEY_EVENTS_CHANGED_EVENT, syncEvents);
    window.addEventListener('storage', syncEvents);
    return () => {
      window.removeEventListener(KEY_EVENTS_CHANGED_EVENT, syncEvents);
      window.removeEventListener('storage', syncEvents);
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem('kairos.train.showEvents', showEventContext ? '1' : '0');
    } catch {
      // Ignore storage error.
    }
  }, [showEventContext]);

  useEffect(() => {
    setPinnedWatchEvent(null);
  }, [activeSymbol, activeTf]);
  const multiHandlesRef = useRef<Map<number, SyncChartHandle>>(new Map());
  const multiSyncCallbacksRef = useRef<Map<number, (handle: SyncChartHandle | null) => void>>(
    new Map(),
  );
  const [multiHandleRev, setMultiHandleRev] = useState(0);
  const getMultiChartReady = useCallback((slotIdx: number) => {
    let cb = multiSyncCallbacksRef.current.get(slotIdx);
    if (!cb) {
      cb = (handle: SyncChartHandle | null) => {
        if (handle) {
          multiHandlesRef.current.set(slotIdx, handle);
        } else {
          multiHandlesRef.current.delete(slotIdx);
        }
        setMultiHandleRev((v) => v + 1);
      };
      multiSyncCallbacksRef.current.set(slotIdx, cb);
    }
    return cb;
  }, []);

  // Queue items (All | Pulse | Major)
  const queueItems = useMemo<QueueItem[]>(() => {
    const out: QueueItem[] = [];
    if (queueTab === 'all' || queueTab === 'major') {
      for (const n of bootstrap.notices ?? []) {
        if (n.delivery_status === 'suppressed') continue;
        const tsSec = Math.floor((Date.parse(n.ts) || 0) / 1000);
        out.push({
          kind: 'notice',
          id: `n:${n.notice_id}`,
          symbol: n.symbol,
          ts: tsSec,
          notice: n,
        });
      }
    }
    for (const a of bootstrap.anomalies ?? []) {
      const marketEvt = isMarketAnomaly(a);
      if (queueTab === 'pulse' && !marketEvt) continue;
      if (queueTab === 'major' && marketEvt) continue;
      out.push({
        kind: 'anomaly',
        id: `a:${a.event_id ?? `${a.symbol}-${a.timestamp}-${a.event_type}`}`,
        symbol: a.symbol,
        ts: a.timestamp,
        anomaly: a,
      });
    }
    out.sort((a, b) => b.ts - a.ts);
    return out;
  }, [queueTab, bootstrap.notices, bootstrap.anomalies]);

  // Load primary chart bars whenever activeSymbol or activeTf changes (0ms instant from shared cache)
  useEffect(() => {
    if (multiTfMode) return;
    const pendingJump = pendingJumpRef.current;
    if (
      pendingJump &&
      sameSymbol(pendingJump.symbol, activeSymbol) &&
      pendingJump.tf === activeTf
    ) {
      pendingJumpRef.current = null;
      return;
    }
    let cancelled = false;
    const ac = new AbortController();
    const key = `${activeSymbol}|${activeTf}`;
    primaryHistoryRef.current = { key, inFlight: false, exhausted: false };

    const cached = getCachedSlice(activeSymbol, activeTf);
    const hasCached = Boolean(cached && cached.bars.length > 0);
    if (cached && cached.bars.length > 0) {
      const nextSlice: ChartSliceState = {
        bars: cached.bars,
        metrics: [],
        marketCycle: cached.marketCycle,
        symbolCycle: cached.symbolCycle,
        loading: false,
        loadingMore: false,
        error: null,
        errorKey: null,
      };
      primarySliceRef.current = nextSlice;
      setPrimarySlice(nextSlice);
    } else {
      const nextSlice: ChartSliceState = { ...EMPTY_SLICE, loading: true };
      primarySliceRef.current = nextSlice;
      setPrimarySlice(nextSlice);
    }

    const isFreshFull = Boolean(
      cached &&
        hasCached &&
        Date.now() - cached.updatedAt < FRESH_CACHE_MS &&
        (cached.fullLoaded || cached.bars.length >= FULL_BARS_THRESHOLD),
    );
    if (isFreshFull) {
      return () => {
        cancelled = true;
        ac.abort();
      };
    }

    const tfSec = TIMEFRAME_SECONDS[activeTf] ?? 300;
    const silentBackfill = (sym: string, oldestTime: number) => {
      if (oldestTime <= 0 || primaryHistoryRef.current.exhausted) return;
      client
        .getMarketBars({
          symbol: sym,
          tf: activeTf,
          limit: BACKFILL_LIMIT,
          beforeTs: oldestTime,
          includeCycle: false,
          signal: ac.signal,
        })
        .then((histRes) => {
          if (cancelled) return;
          const older = (histRes.bars ?? []).filter((b) => b.time < oldestTime);
          if (older.length < 2) {
            primaryHistoryRef.current.exhausted = true;
          }
          const latestCached = getCachedSlice(sym, activeTf) ?? getCachedSlice(activeSymbol, activeTf);
          const mergedAll =
            older.length > 0 && latestCached
              ? mergeBarsAscending(older, latestCached.bars)
              : latestCached?.bars ?? older;
          if (mergedAll.length === 0) return;
          const nextEntry = {
            bars: mergedAll,
            marketCycle: latestCached?.marketCycle ?? null,
            symbolCycle: latestCached?.symbolCycle ?? null,
            fullLoaded: true,
          };
          setCachedSlice(activeSymbol, activeTf, nextEntry);
          if (!sameSymbol(sym, activeSymbol)) {
            setCachedSlice(sym, activeTf, nextEntry);
          }
          const nextBackfillSlice: ChartSliceState = {
            ...primarySliceRef.current,
            bars: mergedAll,
          };
          primarySliceRef.current = nextBackfillSlice;
          setPrimarySlice(nextBackfillSlice);
        })
        .catch(() => {
          // Non-fatal: first-paint bars remain visible.
        });
    };

    client
      .getMarketBars({
        symbol: activeSymbol,
        tf: activeTf,
        limit: FAST_PAINT_LIMIT,
        signal: ac.signal,
      })
      .then((res) => {
        if (cancelled) return;
        const loaded = res.bars ?? [];
        const resolvedSym = res.symbol?.trim();
        const canonicalChanged = Boolean(resolvedSym && !sameSymbol(resolvedSym, activeSymbol));
        const targetSym = canonicalChanged && resolvedSym ? resolvedSym : activeSymbol;
        if (loaded.length < 2) {
          primaryHistoryRef.current.exhausted = true;
        }
        const prevCached = getCachedSlice(activeSymbol, activeTf);
        const mergedBars = mergeLatestBars(prevCached?.bars, loaded, tfSec);
        const marketCycle = res.market_cycle ?? prevCached?.marketCycle ?? null;
        const symbolCycle = res.symbol_cycle ?? prevCached?.symbolCycle ?? null;
        const needBackfill =
          loaded.length >= FAST_PAINT_LIMIT - 2 &&
          !primaryHistoryRef.current.exhausted &&
          !prevCached?.fullLoaded &&
          mergedBars.length < FULL_BARS_THRESHOLD;

        const cacheEntry = {
          bars: mergedBars,
          marketCycle,
          symbolCycle,
          fullLoaded:
            prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD || !needBackfill,
        };
        setCachedSlice(activeSymbol, activeTf, cacheEntry);
        if (canonicalChanged && resolvedSym) {
          setCachedSlice(resolvedSym, activeTf, cacheEntry);
          onSelectSymbol(resolvedSym);
        }
        const nextSlice: ChartSliceState = {
          bars: mergedBars,
          metrics: res.metrics ?? [],
          marketCycle,
          symbolCycle,
          loading: false,
          loadingMore: false,
          error: null,
          errorKey: null,
        };
        primarySliceRef.current = nextSlice;
        setPrimarySlice(nextSlice);
        if (needBackfill && loaded.length > 0) {
          silentBackfill(targetSym, loaded[0].time);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const nextSlice: ChartSliceState = {
          ...primarySliceRef.current,
          loading: false,
          error: err instanceof Error ? err.message : null,
          errorKey: err instanceof Error ? null : 'watch.error.loadBars',
        };
        primarySliceRef.current = nextSlice;
        setPrimarySlice(nextSlice);
      });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, activeSymbol, activeTf, multiTfMode, getCachedSlice, setCachedSlice, onSelectSymbol]);

  const hasPrimaryBars = primarySlice.bars.length > 0;
  // Silently warm up to 4 inactive open symbol tabs so switching tabs is 0ms instant.
  useEffect(() => {
    if (symbolTabs.length <= 1 || !hasPrimaryBars) return;
    let cancelled = false;
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      const inactive = symbolTabs
        .filter((sym) => !sameSymbol(sym, activeSymbol))
        .slice(0, 4);
      for (const sym of inactive) {
        const existing = getCachedSlice(sym, activeTf);
        if (existing && existing.bars.length > 0 && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) {
          continue;
        }
        void client
          .getMarketBars({
            symbol: sym,
            tf: activeTf,
            limit: FAST_PAINT_LIMIT,
            includeCycle: false,
            useWindowCache: true,
            signal: ac.signal,
          })
          .then((res) => {
            if (cancelled || !res.bars || res.bars.length === 0) return;
            const prev = getCachedSlice(sym, activeTf);
            setCachedSlice(sym, activeTf, {
              bars: res.bars,
              marketCycle: prev?.marketCycle ?? null,
              symbolCycle: prev?.symbolCycle ?? null,
              fullLoaded: prev?.fullLoaded ?? false,
            });
          })
          .catch(() => {
            // Non-blocking background warm-up.
          });
      }
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [client, symbolTabs, activeSymbol, activeTf, hasPrimaryBars, getCachedSlice, setCachedSlice]);

  // Load all unique multi-timeframe slices when multiTfMode is active
  useEffect(() => {
    if (!multiTfMode) return;
    let cancelled = false;
    let canonicalNotified = false;
    const ac = new AbortController();

    const initial: Partial<Record<Timeframe, ChartSliceState>> = {};
    const skipFetch = new Set<Timeframe>();
    uniqueMultiTfs.forEach((tf, idx) => {
      const key = `${activeSymbol}|${tf}`;
      multiHistoryMapRef.current.set(key, { key, inFlight: false, exhausted: false });
      const cached = getCachedSlice(activeSymbol, tf);
      if (cached && cached.bars.length > 0) {
        initial[tf] = {
          bars: cached.bars,
          metrics: [],
          marketCycle: cached.marketCycle,
          symbolCycle: cached.symbolCycle,
          loading: false,
          loadingMore: false,
          error: null,
          errorKey: null,
        };
        const hasCycle = idx > 0 || Boolean(cached.marketCycle || cached.symbolCycle);
        if (
          hasCycle &&
          Date.now() - cached.updatedAt < FRESH_CACHE_MS &&
          (cached.fullLoaded || cached.bars.length >= FULL_BARS_THRESHOLD)
        ) {
          skipFetch.add(tf);
        }
      } else {
        initial[tf] = { ...EMPTY_SLICE, loading: true };
      }
    });
    multiSlicesRef.current = { ...multiSlicesRef.current, ...initial };
    setMultiSlices((prev) => ({ ...prev, ...initial }));

    const silentBackfillMulti = (sym: string, tf: Timeframe, oldestTime: number) => {
      const key = `${activeSymbol}|${tf}`;
      const guard = multiHistoryMapRef.current.get(key);
      if (oldestTime <= 0 || guard?.exhausted) return;
      client
        .getMarketBars({
          symbol: sym,
          tf,
          limit: MULTI_BACKFILL_LIMIT,
          beforeTs: oldestTime,
          includeCycle: false,
          signal: ac.signal,
        })
        .then((histRes) => {
          if (cancelled) return;
          const older = (histRes.bars ?? []).filter((b) => b.time < oldestTime);
          if (guard && older.length < 2) {
            guard.exhausted = true;
          }
          const latestCached = getCachedSlice(sym, tf) ?? getCachedSlice(activeSymbol, tf);
          const mergedAll =
            older.length > 0 && latestCached
              ? mergeBarsAscending(older, latestCached.bars)
              : latestCached?.bars ?? older;
          if (mergedAll.length === 0) return;
          const nextEntry = {
            bars: mergedAll,
            marketCycle: latestCached?.marketCycle ?? null,
            symbolCycle: latestCached?.symbolCycle ?? null,
            fullLoaded: true,
          };
          setCachedSlice(activeSymbol, tf, nextEntry);
          if (!sameSymbol(sym, activeSymbol)) {
            setCachedSlice(sym, tf, nextEntry);
          }
          const nextMultiSlice: ChartSliceState = {
            ...(multiSlicesRef.current[tf] ?? EMPTY_SLICE),
            bars: mergedAll,
          };
          multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: nextMultiSlice };
          setMultiSlices((prev) => ({
            ...prev,
            [tf]: nextMultiSlice,
          }));
        })
        .catch(() => {
          // Non-fatal: first-paint bars remain visible.
        });
    };

    uniqueMultiTfs.forEach((tf, idx) => {
      if (skipFetch.has(tf)) return;
      const key = `${activeSymbol}|${tf}`;
      client
        .getMarketBars({
          symbol: activeSymbol,
          tf,
          limit: FAST_PAINT_LIMIT,
          includeCycle: idx === 0,
          signal: ac.signal,
        })
        .then((res) => {
          if (cancelled) return;
          const loaded = res.bars ?? [];
          const resolvedSym = res.symbol?.trim();
          const canonicalChanged = Boolean(resolvedSym && !sameSymbol(resolvedSym, activeSymbol));
          const targetSym = canonicalChanged && resolvedSym ? resolvedSym : activeSymbol;
          const guard = multiHistoryMapRef.current.get(key);
          if (guard && loaded.length < 2) {
            guard.exhausted = true;
          }
          const prevCached = getCachedSlice(activeSymbol, tf);
          const mergedBars = mergeLatestBars(
            prevCached?.bars,
            loaded,
            TIMEFRAME_SECONDS[tf] ?? 300,
          );
          const marketCycle = res.market_cycle ?? prevCached?.marketCycle ?? null;
          const symbolCycle = res.symbol_cycle ?? prevCached?.symbolCycle ?? null;
          const needBackfill =
            loaded.length >= FAST_PAINT_LIMIT - 2 &&
            !guard?.exhausted &&
            !prevCached?.fullLoaded &&
            mergedBars.length < FULL_BARS_THRESHOLD;
          const cacheEntry = {
            bars: mergedBars,
            marketCycle,
            symbolCycle,
            fullLoaded:
              prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD || !needBackfill,
          };
          setCachedSlice(activeSymbol, tf, cacheEntry);
          if (canonicalChanged && resolvedSym) {
            setCachedSlice(resolvedSym, tf, cacheEntry);
            if (!canonicalNotified) {
              canonicalNotified = true;
              onSelectSymbol(resolvedSym);
            }
          }
          const nextSlice: ChartSliceState = {
            bars: mergedBars,
            metrics: res.metrics ?? [],
            marketCycle,
            symbolCycle,
            loading: false,
            loadingMore: false,
            error: null,
            errorKey: null,
          };
          multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: nextSlice };
          setMultiSlices((prev) => ({ ...prev, [tf]: nextSlice }));
          if (needBackfill && loaded.length > 0) {
            silentBackfillMulti(targetSym, tf, loaded[0].time);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          const nextSlice: ChartSliceState = {
            ...(multiSlicesRef.current[tf] ?? EMPTY_SLICE),
            loading: false,
            error: err instanceof Error ? err.message : null,
            errorKey: err instanceof Error ? null : 'watch.error.loadBars',
          };
          multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: nextSlice };
          setMultiSlices((prev) => ({ ...prev, [tf]: nextSlice }));
        });
    });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, activeSymbol, multiTfMode, uniqueMultiTfsKey, getCachedSlice, setCachedSlice, onSelectSymbol]);

  // Load primary symbol drawings only when activeSymbol changes (never on timeframe switch)
  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    client
      .getDrawings(activeSymbol, ac.signal)
      .then((list) => {
        if (!cancelled) setDrawings(list);
      })
      .catch(() => {
        if (!cancelled) setDrawings([]);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, activeSymbol]);

  // Load bottom comparison chart bars when splitMode is ON (0ms instant from shared cache)
  useEffect(() => {
    if (!splitMode) return;
    let cancelled = false;
    const ac = new AbortController();
    const key = `${compareSymbol}|${compareTf}`;
    compareHistoryRef.current = { key, inFlight: false, exhausted: false };

    const cached = getCachedSlice(compareSymbol, compareTf);
    const hasCached = Boolean(cached && cached.bars.length > 0);
    if (cached && cached.bars.length > 0) {
      const nextSlice: ChartSliceState = {
        bars: cached.bars,
        metrics: [],
        marketCycle: cached.marketCycle,
        symbolCycle: cached.symbolCycle,
        loading: false,
        loadingMore: false,
        error: null,
        errorKey: null,
      };
      compareSliceRef.current = nextSlice;
      setCompareSlice(nextSlice);
    } else {
      const nextSlice: ChartSliceState = { ...EMPTY_SLICE, loading: true };
      compareSliceRef.current = nextSlice;
      setCompareSlice(nextSlice);
    }

    const isFreshFull = Boolean(
      cached &&
        hasCached &&
        Date.now() - cached.updatedAt < FRESH_CACHE_MS &&
        (cached.fullLoaded || cached.bars.length >= FULL_BARS_THRESHOLD),
    );
    if (isFreshFull) {
      return () => {
        cancelled = true;
        ac.abort();
      };
    }

    const silentBackfillCompare = (sym: string, oldestTime: number) => {
      if (oldestTime <= 0 || compareHistoryRef.current.exhausted) return;
      client
        .getMarketBars({
          symbol: sym,
          tf: compareTf,
          limit: BACKFILL_LIMIT,
          beforeTs: oldestTime,
          includeCycle: false,
          signal: ac.signal,
        })
        .then((histRes) => {
          if (cancelled) return;
          const older = (histRes.bars ?? []).filter((b) => b.time < oldestTime);
          if (older.length < 2) {
            compareHistoryRef.current.exhausted = true;
          }
          const latestCached = getCachedSlice(sym, compareTf) ?? getCachedSlice(compareSymbol, compareTf);
          const mergedAll =
            older.length > 0 && latestCached
              ? mergeBarsAscending(older, latestCached.bars)
              : latestCached?.bars ?? older;
          if (mergedAll.length === 0) return;
          const nextEntry = {
            bars: mergedAll,
            marketCycle: latestCached?.marketCycle ?? null,
            symbolCycle: latestCached?.symbolCycle ?? null,
            fullLoaded: true,
          };
          setCachedSlice(compareSymbol, compareTf, nextEntry);
          if (!sameSymbol(sym, compareSymbol)) {
            setCachedSlice(sym, compareTf, nextEntry);
          }
          const nextBackfillSlice: ChartSliceState = {
            ...compareSliceRef.current,
            bars: mergedAll,
          };
          compareSliceRef.current = nextBackfillSlice;
          setCompareSlice(nextBackfillSlice);
        })
        .catch(() => {
          // Non-fatal: first-paint bars remain visible.
        });
    };

    client
      .getMarketBars({
        symbol: compareSymbol,
        tf: compareTf,
        limit: FAST_PAINT_LIMIT,
        includeCycle: false,
        signal: ac.signal,
      })
      .then((res) => {
        if (cancelled) return;
        const loaded = res.bars ?? [];
        const resolvedSym = res.symbol?.trim();
        const canonicalChanged = Boolean(resolvedSym && !sameSymbol(resolvedSym, compareSymbol));
        const targetSym = canonicalChanged && resolvedSym ? resolvedSym : compareSymbol;
        if (loaded.length < 2) {
          compareHistoryRef.current.exhausted = true;
        }
        const prevCached = getCachedSlice(compareSymbol, compareTf);
        const mergedBars = mergeLatestBars(
          prevCached?.bars,
          loaded,
          TIMEFRAME_SECONDS[compareTf] ?? 300,
        );
        const marketCycle = res.market_cycle ?? prevCached?.marketCycle ?? null;
        const symbolCycle = res.symbol_cycle ?? prevCached?.symbolCycle ?? null;
        const needBackfill =
          loaded.length >= FAST_PAINT_LIMIT - 2 &&
          !compareHistoryRef.current.exhausted &&
          !prevCached?.fullLoaded &&
          mergedBars.length < FULL_BARS_THRESHOLD;
        const cacheEntry = {
          bars: mergedBars,
          marketCycle,
          symbolCycle,
          fullLoaded:
            prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD || !needBackfill,
        };
        setCachedSlice(compareSymbol, compareTf, cacheEntry);
        if (canonicalChanged && resolvedSym) {
          setCachedSlice(resolvedSym, compareTf, cacheEntry);
          setCompareSymbol(resolvedSym);
        }
        const nextSlice: ChartSliceState = {
          bars: mergedBars,
          metrics: res.metrics ?? [],
          marketCycle,
          symbolCycle,
          loading: false,
          loadingMore: false,
          error: null,
          errorKey: null,
        };
        compareSliceRef.current = nextSlice;
        setCompareSlice(nextSlice);
        if (needBackfill && loaded.length > 0) {
          silentBackfillCompare(targetSym, loaded[0].time);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const nextSlice: ChartSliceState = {
          ...compareSliceRef.current,
          loading: false,
          error: err instanceof Error ? err.message : null,
          errorKey: err instanceof Error ? null : 'watch.error.loadCompareBars',
        };
        compareSliceRef.current = nextSlice;
        setCompareSlice(nextSlice);
      });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, splitMode, compareSymbol, compareTf, getCachedSlice, setCachedSlice]);

  // Load comparison symbol drawings only when compareSymbol changes
  useEffect(() => {
    if (!splitMode) return;
    let cancelled = false;
    const ac = new AbortController();
    client
      .getDrawings(compareSymbol, ac.signal)
      .then((list) => {
        if (!cancelled) setCompareDrawings(list);
      })
      .catch(() => {
        if (!cancelled) setCompareDrawings([]);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, splitMode, compareSymbol]);

  type SliceUpdater = (updater: (prev: ChartSliceState) => ChartSliceState) => void;

  const updatePrimarySlice = useCallback<SliceUpdater>((updater) => {
    const next = updater(primarySliceRef.current);
    primarySliceRef.current = next;
    setPrimarySlice(next);
  }, []);

  const updateCompareSlice = useCallback<SliceUpdater>((updater) => {
    const next = updater(compareSliceRef.current);
    compareSliceRef.current = next;
    setCompareSlice(next);
  }, []);

  const makeMultiSetter = useCallback(
    (tf: Timeframe): SliceUpdater =>
      (updater) => {
        const next = updater(multiSlicesRef.current[tf] ?? EMPTY_SLICE);
        multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: next };
        setMultiSlices((prev) => ({
          ...prev,
          [tf]: next,
        }));
      },
    [],
  );

  const loadOlderWithGuard = useCallback(
    (
      sym: string,
      tf: Timeframe,
      oldestTimeSec: number,
      getGuard: () => HistoryLoadGuard,
      setGuard: (next: HistoryLoadGuard) => void,
      setter: SliceUpdater,
      isCurrent: () => boolean,
      limit = 800,
    ) => {
      const key = `${sym}|${tf}`;
      let guard = getGuard();
      if (guard.key !== key) {
        guard = { key, inFlight: false, exhausted: false };
        setGuard(guard);
      }
      if (guard.inFlight || guard.exhausted || oldestTimeSec <= 0) {
        return;
      }
      guard.inFlight = true;
      setter((prev) => ({ ...prev, loadingMore: true }));

      client
        .getMarketBars({ symbol: sym, tf, limit, beforeTs: oldestTimeSec, includeCycle: false })
        .then((res) => {
          if (getGuard() !== guard) return;
          const older = (res.bars ?? []).filter((b) => b.time < oldestTimeSec);
          if (older.length < 2) {
            guard.exhausted = true;
          }
          if (!isCurrent()) return;
          const prevCached = getCachedSlice(sym, tf);
          setter((prev) => {
            const nextBars = older.length > 0 ? mergeBarsAscending(older, prev.bars) : prev.bars;
            setCachedSlice(sym, tf, {
              bars: nextBars,
              marketCycle: prev.marketCycle,
              symbolCycle: prev.symbolCycle,
              fullLoaded: prevCached?.fullLoaded || nextBars.length >= FULL_BARS_THRESHOLD,
              updatedAt: prevCached?.updatedAt,
            });
            return {
              ...prev,
              bars: nextBars,
              loadingMore: false,
            };
          });
        })
        .catch(() => {
          if (getGuard() !== guard || !isCurrent()) return;
          setter((prev) => ({ ...prev, loadingMore: false }));
        })
        .finally(() => {
          if (getGuard() === guard) {
            guard.inFlight = false;
          }
        });
    },
    [client, getCachedSlice, setCachedSlice],
  );

  const loadMorePrimary = useCallback(
    (oldestTimeSec: number) => {
      loadOlderWithGuard(
        activeSymbol,
        activeTf,
        oldestTimeSec,
        () => primaryHistoryRef.current,
        (next) => {
          primaryHistoryRef.current = next;
        },
        updatePrimarySlice,
        () =>
          !paneRef.current.multiTfMode &&
          sameSymbol(paneRef.current.activeSymbol, activeSymbol) &&
          paneRef.current.activeTf === activeTf,
      );
    },
    [loadOlderWithGuard, activeSymbol, activeTf, updatePrimarySlice],
  );

  const loadMoreCompare = useCallback(
    (oldestTimeSec: number) => {
      if (!splitMode) return;
      loadOlderWithGuard(
        compareSymbol,
        compareTf,
        oldestTimeSec,
        () => compareHistoryRef.current,
        (next) => {
          compareHistoryRef.current = next;
        },
        updateCompareSlice,
        () =>
          !paneRef.current.multiTfMode &&
          paneRef.current.splitMode &&
          sameSymbol(paneRef.current.compareSymbol, compareSymbol) &&
          paneRef.current.compareTf === compareTf,
      );
    },
    [loadOlderWithGuard, splitMode, compareSymbol, compareTf, updateCompareSlice],
  );

  const loadMoreMultiTf = useCallback(
    (tf: Timeframe, oldestTimeSec: number) => {
      const key = `${activeSymbol}|${tf}`;
      loadOlderWithGuard(
        activeSymbol,
        tf,
        oldestTimeSec,
        () => multiHistoryMapRef.current.get(key) ?? { key, inFlight: false, exhausted: false },
        (next) => {
          multiHistoryMapRef.current.set(key, next);
        },
        makeMultiSetter(tf),
        () =>
          paneRef.current.multiTfMode &&
          sameSymbol(paneRef.current.activeSymbol, activeSymbol) &&
          paneRef.current.uniqueMultiTfs.includes(tf),
        500,
      );
    },
    [loadOlderWithGuard, activeSymbol, makeMultiSetter],
  );

  const refreshLatestFor = useCallback(
    (
      sym: string,
      tf: Timeframe,
      setter: SliceUpdater,
      isCurrentPane: () => boolean,
      force = false,
      limit = 800,
    ): 'started' | 'in_flight' | 'throttled' => {
      const key = `${sym}|${tf}`;
      const guard = refreshGuardRef.current.get(key);
      const now = Date.now();
      if (guard?.inFlight) return 'in_flight';
      if (!force && guard && now - guard.lastAt < 3000) return 'throttled';

      refreshGuardRef.current.set(key, { inFlight: true, lastAt: now });
      let refreshedLastTime = 0;
      client
        .getMarketBars({ symbol: sym, tf, limit })
        .then((res) => {
          const loaded = res.bars ?? [];
          if (loaded.length === 0) return;
          const tfSec = TIMEFRAME_SECONDS[tf] ?? 300;
          const prevCached = getCachedSlice(sym, tf);
          const mergedBars = mergeLatestBars(prevCached?.bars, loaded, tfSec);
          refreshedLastTime = mergedBars[mergedBars.length - 1]?.time ?? 0;
          if (refreshedLastTime > 0 && gapFallbackAnchorRef.current.get(key) !== refreshedLastTime) {
            gapFallbackAnchorRef.current.delete(key);
          }
          const marketCycle = res.market_cycle ?? prevCached?.marketCycle ?? null;
          const symbolCycle = res.symbol_cycle ?? prevCached?.symbolCycle ?? null;
          setCachedSlice(sym, tf, {
            bars: mergedBars,
            marketCycle,
            symbolCycle,
            fullLoaded: prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD,
          });
          if (!isCurrentPane()) return;
          setter((prev) => ({
            ...prev,
            bars: mergedBars,
            metrics: res.metrics ?? prev.metrics,
            marketCycle,
            symbolCycle,
            loading: false,
            error: null,
            errorKey: null,
          }));
        })
        .catch(() => {
          // Keep existing bars if backfill fails; do not permanently bridge the gap below.
        })
        .finally(() => {
          const cur = refreshGuardRef.current.get(key);
          if (cur) {
            cur.inFlight = false;
          }
          const pending = pendingGapBarRef.current.get(key);
          if (!pending) return;
          pendingGapBarRef.current.delete(key);
          if (!pending.isCurrent()) return;
          const tfSec = TIMEFRAME_SECONDS[tf] ?? 300;
          const prevCached = getCachedSlice(sym, tf);
          pending.setter((prev) => {
            if (prev.loading && prev.bars.length === 0) return prev;
            const curAnchor = prev.bars[prev.bars.length - 1]?.time ?? 0;
            const isGap = curAnchor > 0 && pending.bar.time - curAnchor > tfSec * 1.5;
            let allowGap = false;
            if (isGap) {
              // Only bridge a gap when REST actually returned bars and still had none
              // before pending.bar (e.g. a real trading halt). Never hide holes on error/empty.
              if (refreshedLastTime <= 0) return prev;
              if (pending.bar.time - refreshedLastTime > tfSec * 1.5) {
                gapFallbackAnchorRef.current.set(key, refreshedLastTime);
                allowGap = true;
              }
            }
            const nextBars = upsertBar(prev.bars, pending.bar, tfSec, allowGap);
            if (nextBars === prev.bars) return prev;
            setCachedSlice(sym, tf, {
              bars: nextBars,
              marketCycle: prev.marketCycle,
              symbolCycle: prev.symbolCycle,
              fullLoaded: prevCached?.fullLoaded || nextBars.length >= FULL_BARS_THRESHOLD,
              updatedAt: prevCached?.updatedAt,
            });
            return { ...prev, bars: nextBars };
          });
        });
      return 'started';
    },
    [client, getCachedSlice, setCachedSlice],
  );

  // Subscribe WebSocket to primary (+ optional compare, 4-pane multi-TF, or 4-pair multi-symbol)
  useEffect(() => {
    const subs: Array<{ symbol: string; tfs: Timeframe[] }> = multiSymbolMode
      ? (() => {
          const bySym = new Map<string, Timeframe[]>();
          for (let i = 0; i < 4; i += 1) {
            const sym = multiSymbols[i];
            const tf = multiSymbolTfs[i];
            const existing = bySym.get(sym);
            if (existing) {
              if (!existing.includes(tf)) existing.push(tf);
            } else {
              bySym.set(sym, [tf]);
            }
          }
          return Array.from(bySym.entries()).map(([symbol, tfs]) => ({ symbol, tfs }));
        })()
      : multiTfMode
        ? [{ symbol: activeSymbol, tfs: uniqueMultiTfs }]
        : [{ symbol: activeSymbol, tfs: [activeTf] }];
    if (!multiSymbolMode && !multiTfMode && splitMode && compareSymbol) {
      if (sameSymbol(compareSymbol, activeSymbol)) {
        if (compareTf !== activeTf) {
          subs[0].tfs.push(compareTf);
        }
      } else {
        subs.push({ symbol: compareSymbol, tfs: [compareTf] });
      }
    }
    client.subscribeMany(subs);

    const primaryTfSec = TIMEFRAME_SECONDS[activeTf] ?? 300;
    const compareTfSec = TIMEFRAME_SECONDS[compareTf] ?? 300;
    const isPrimaryCurrent = () =>
      !paneRef.current.multiTfMode &&
      sameSymbol(paneRef.current.activeSymbol, activeSymbol) &&
      paneRef.current.activeTf === activeTf;
    const isCompareCurrent = () =>
      !paneRef.current.multiTfMode &&
      paneRef.current.splitMode &&
      sameSymbol(paneRef.current.compareSymbol, compareSymbol) &&
      paneRef.current.compareTf === compareTf;
    const isMultiCurrent = (tf: Timeframe) =>
      paneRef.current.multiTfMode &&
      sameSymbol(paneRef.current.activeSymbol, activeSymbol) &&
      paneRef.current.uniqueMultiTfs.includes(tf);

    const applyWsKline = (
      sym: string,
      tf: Timeframe,
      tfSec: number,
      lastTime: number,
      bar: Bar,
      setter: SliceUpdater,
      isCurrent: () => boolean,
    ) => {
      const key = `${sym}|${tf}`;
      let allowGap = false;
      if (lastTime > 0 && bar.time - lastTime > tfSec * 1.5) {
        if (gapFallbackAnchorRef.current.get(key) === lastTime) {
          allowGap = true;
        } else {
          pendingGapBarRef.current.set(key, { bar, setter, isCurrent });
          const status = refreshLatestFor(sym, tf, setter, isCurrent, false, multiTfMode ? 500 : 800);
          if (status !== 'throttled') {
            return;
          }
          pendingGapBarRef.current.delete(key);
          return;
        }
      }
      const prevCached = getCachedSlice(sym, tf);
      setter((prev) => {
        if (prev.loading && prev.bars.length === 0) return prev;
        const nextBars = upsertBar(prev.bars, bar, tfSec, allowGap);
        if (nextBars === prev.bars) return prev;
        setCachedSlice(sym, tf, {
          bars: nextBars,
          marketCycle: prev.marketCycle,
          symbolCycle: prev.symbolCycle,
          fullLoaded: prevCached?.fullLoaded || nextBars.length >= FULL_BARS_THRESHOLD,
          updatedAt: prevCached?.updatedAt,
        });
        return { ...prev, bars: nextBars };
      });
    };

    const unsub = client.onWsEvent((evt) => {
      if (evt.type === 'bars_updated') {
        const tfSec = TIMEFRAME_SECONDS[evt.tf] ?? 300;
        const incoming = evt.bars ?? [];
        if (incoming.length === 0) return;
        const prevCached = getCachedSlice(evt.symbol, evt.tf);
        if (prevCached) {
          const nextCachedBars = mergeLatestBars(prevCached.bars, incoming, tfSec);
          if (!barsEqual(prevCached.bars, nextCachedBars)) {
            setCachedSlice(evt.symbol, evt.tf, {
              bars: nextCachedBars,
              marketCycle: prevCached.marketCycle,
              symbolCycle: prevCached.symbolCycle,
              fullLoaded: prevCached.fullLoaded || nextCachedBars.length >= FULL_BARS_THRESHOLD,
            });
          }
        }
        const applyBarsUpdate = (symKey: string, setter: SliceUpdater) => {
          setter((prev) => {
            const nextBars = mergeLatestBars(prev.bars, incoming, tfSec);
            const sameBars = barsEqual(prev.bars, nextBars);
            if (sameBars && !prev.loading && !prev.error && !prev.errorKey) return prev;
            if (!sameBars) {
              setCachedSlice(symKey, evt.tf, {
                bars: nextBars,
                marketCycle: prev.marketCycle,
                symbolCycle: prev.symbolCycle,
                fullLoaded: nextBars.length >= FULL_BARS_THRESHOLD,
              });
            }
            return {
              ...prev,
              bars: nextBars,
              loading: false,
              error: null,
              errorKey: null,
            };
          });
        };
        if (multiTfMode) {
          if (sameSymbol(evt.symbol, activeSymbol) && uniqueMultiTfs.includes(evt.tf)) {
            applyBarsUpdate(activeSymbol, makeMultiSetter(evt.tf));
          }
          return;
        }
        if (sameSymbol(evt.symbol, activeSymbol) && evt.tf === activeTf) {
          applyBarsUpdate(activeSymbol, updatePrimarySlice);
        }
        if (splitMode && sameSymbol(evt.symbol, compareSymbol) && evt.tf === compareTf) {
          applyBarsUpdate(compareSymbol, updateCompareSlice);
        }
        return;
      }
      if (evt.type !== 'kline') return;
      if (multiTfMode) {
        if (sameSymbol(evt.symbol, activeSymbol) && uniqueMultiTfs.includes(evt.tf)) {
          applyWsKline(
            activeSymbol,
            evt.tf,
            TIMEFRAME_SECONDS[evt.tf] ?? 300,
            multiLastTimeRef.current[evt.tf] ?? 0,
            evt.bar,
            makeMultiSetter(evt.tf),
            () => isMultiCurrent(evt.tf),
          );
        }
        return;
      }
      if (sameSymbol(evt.symbol, activeSymbol) && evt.tf === activeTf) {
        applyWsKline(
          activeSymbol,
          activeTf,
          primaryTfSec,
          primaryLastTimeRef.current,
          evt.bar,
          updatePrimarySlice,
          isPrimaryCurrent,
        );
      }
      if (splitMode && sameSymbol(evt.symbol, compareSymbol) && evt.tf === compareTf) {
        applyWsKline(
          compareSymbol,
          compareTf,
          compareTfSec,
          compareLastTimeRef.current,
          evt.bar,
          updateCompareSlice,
          isCompareCurrent,
        );
      }
    });

    let wasDisconnected = !client.isWsConnected();
    const unsubConn = client.onConnectionChange((connected) => {
      if (!connected) {
        wasDisconnected = true;
        return;
      }
      if (!wasDisconnected) return;
      wasDisconnected = false;
      if (multiTfMode) {
        for (const tf of uniqueMultiTfs) {
          gapFallbackAnchorRef.current.delete(`${activeSymbol}|${tf}`);
          refreshLatestFor(activeSymbol, tf, makeMultiSetter(tf), () => isMultiCurrent(tf), true, 500);
        }
        return;
      }
      gapFallbackAnchorRef.current.delete(`${activeSymbol}|${activeTf}`);
      refreshLatestFor(activeSymbol, activeTf, updatePrimarySlice, isPrimaryCurrent, true);
      if (splitMode && compareSymbol) {
        gapFallbackAnchorRef.current.delete(`${compareSymbol}|${compareTf}`);
        refreshLatestFor(compareSymbol, compareTf, updateCompareSlice, isCompareCurrent, true);
      }
    });

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const nowSec = Math.floor(Date.now() / 1000);
      if (multiTfMode) {
        for (const tf of uniqueMultiTfs) {
          const tfSec = TIMEFRAME_SECONDS[tf] ?? 300;
          const lastT = multiLastTimeRef.current[tf] ?? 0;
          if (lastT > 0 && nowSec - lastT >= tfSec) {
            gapFallbackAnchorRef.current.delete(`${activeSymbol}|${tf}`);
            refreshLatestFor(activeSymbol, tf, makeMultiSetter(tf), () => isMultiCurrent(tf), false, 500);
          }
        }
        return;
      }
      if (primaryLastTimeRef.current > 0 && nowSec - primaryLastTimeRef.current >= primaryTfSec) {
        gapFallbackAnchorRef.current.delete(`${activeSymbol}|${activeTf}`);
        refreshLatestFor(activeSymbol, activeTf, updatePrimarySlice, isPrimaryCurrent);
      }
      if (
        splitMode &&
        compareSymbol &&
        compareLastTimeRef.current > 0 &&
        nowSec - compareLastTimeRef.current >= compareTfSec
      ) {
        gapFallbackAnchorRef.current.delete(`${compareSymbol}|${compareTf}`);
        refreshLatestFor(compareSymbol, compareTf, updateCompareSlice, isCompareCurrent);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      unsub();
      unsubConn();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    client,
    activeSymbol,
    activeTf,
    splitMode,
    compareSymbol,
    compareTf,
    multiTfMode,
    multiSymbolMode,
    multiSymbolsKey,
    multiSymbolTfsKey,
    uniqueMultiTfsKey,
    getCachedSlice,
    setCachedSlice,
    refreshLatestFor,
    updatePrimarySlice,
    updateCompareSlice,
    makeMultiSetter,
  ]);

  // Idle sequential prefetch of peer timeframes for the active symbol
  useEffect(() => {
    const excluded = new Set<Timeframe>(multiTfMode ? uniqueMultiTfs : [activeTf]);
    const queue = PREFETCH_TFS.filter((tf) => !excluded.has(tf));
    if (queue.length === 0) return;

    let cancelled = false;
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        for (const tf of queue) {
          if (cancelled || ac.signal.aborted) break;
          const cached = getCachedSlice(activeSymbol, tf);
          if (
            cached &&
            cached.bars.length > 0 &&
            Date.now() - cached.updatedAt < PREFETCH_FRESH_MS
          ) {
            continue;
          }
          try {
            const res = await client.getMarketBars({
              symbol: activeSymbol,
              tf,
              limit: FAST_PAINT_LIMIT,
              includeCycle: false,
              signal: ac.signal,
            });
            if (cancelled) break;
            const loaded = res.bars ?? [];
            if (loaded.length === 0) continue;
            const tfSec = TIMEFRAME_SECONDS[tf] ?? 300;
            const prevCached = getCachedSlice(activeSymbol, tf);
            const mergedBars = mergeLatestBars(prevCached?.bars, loaded, tfSec);
            const resolvedSym = res.symbol?.trim();
            const cacheEntry = {
              bars: mergedBars,
              marketCycle: prevCached?.marketCycle ?? null,
              symbolCycle: prevCached?.symbolCycle ?? null,
              fullLoaded: prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD,
            };
            setCachedSlice(activeSymbol, tf, cacheEntry);
            if (resolvedSym && !sameSymbol(resolvedSym, activeSymbol)) {
              setCachedSlice(resolvedSym, tf, cacheEntry);
            }
          } catch {
            if (cancelled || ac.signal.aborted) break;
          }
        }
      })();
    }, PREFETCH_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [client, activeSymbol, activeTf, multiTfMode, uniqueMultiTfsKey, getCachedSlice, setCachedSlice]);

  // Clear WS kline subscriptions when WatchWorkspace unmounts (switching to Review/Stats/Train).
  useEffect(() => {
    return () => {
      client.subscribeMany([]);
    };
  }, [client]);

  // Refresh active panes immediately when proxy_url setting changes
  const prevProxyUrlRef = useRef<string | undefined>(bootstrap.status.proxy_url);
  useEffect(() => {
    const nextProxy = bootstrap.status.proxy_url;
    if (prevProxyUrlRef.current === nextProxy) return;
    prevProxyUrlRef.current = nextProxy;
    gapFallbackAnchorRef.current.clear();
    client.clearBarCache();
    const p = paneRef.current;
    if (p.multiTfMode) {
      for (const tf of p.uniqueMultiTfs) {
        refreshLatestFor(
          p.activeSymbol,
          tf,
          makeMultiSetter(tf),
          () =>
            paneRef.current.multiTfMode &&
            sameSymbol(paneRef.current.activeSymbol, p.activeSymbol) &&
            paneRef.current.uniqueMultiTfs.includes(tf),
          true,
          500,
        );
      }
      return;
    }
    refreshLatestFor(
      p.activeSymbol,
      p.activeTf,
      updatePrimarySlice,
      () =>
        !paneRef.current.multiTfMode &&
        sameSymbol(paneRef.current.activeSymbol, p.activeSymbol) &&
        paneRef.current.activeTf === p.activeTf,
      true,
    );
    if (p.splitMode && p.compareSymbol) {
      refreshLatestFor(
        p.compareSymbol,
        p.compareTf,
        updateCompareSlice,
        () =>
          !paneRef.current.multiTfMode &&
          paneRef.current.splitMode &&
          sameSymbol(paneRef.current.compareSymbol, p.compareSymbol) &&
          paneRef.current.compareTf === p.compareTf,
        true,
      );
    }
  }, [client, bootstrap.status.proxy_url, refreshLatestFor, updatePrimarySlice, updateCompareSlice, makeMultiSetter]);

  // Synchronize Top/Bottom dual charts (re-attaches cleanly once both have bars)
  useEffect(() => {
    if (multiTfMode || !splitMode || !primaryHandle || !compareHandle) return;
    if (primarySlice.bars.length === 0 || compareSlice.bars.length === 0) return;
    return syncChartGroup([primaryHandle, compareHandle]);
  }, [
    multiTfMode,
    splitMode,
    primaryHandle,
    compareHandle,
    primarySlice.bars.length > 0,
    compareSlice.bars.length > 0,
  ]);

  // Synchronize visible time range + crosshair across the 4-pane multi-timeframe charts
  const multiHasBarsKey = multiTfs
    .map((tf) => ((multiSlices[tf]?.bars.length ?? 0) > 0 ? '1' : '0'))
    .join('');
  useEffect(() => {
    if (!multiTfMode || !timeSync) return;
    const handles: SyncChartHandle[] = [];
    for (let i = 0; i < 4; i++) {
      const h = multiHandlesRef.current.get(i);
      if (h && h.getBars().length > 0) {
        handles.push(h);
      }
    }
    if (handles.length < 2) return;
    return syncChartGroup(handles, { syncRange: true, syncRangeMode: 'exact' });
  }, [multiTfMode, timeSync, multiHandleRev, uniqueMultiTfsKey, multiHasBarsKey]);

  // Drawing persistence handlers (0ms optimistic updates + per-symbol undo/redo)
  const handleUserDrawing = useCallback(
    async (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const tempId = -Date.now() - Math.floor(Math.random() * 1000);
      const optimistic: ChartDrawingItem = {
        id: tempId,
        symbol: activeSymbol,
        kind,
        points,
        created_at: nowSec,
        updated_at: nowSec,
      };
      setDrawings((prev) => [...prev, optimistic]);
      pushHistoryAction(activeSymbol, { type: 'create', drawing: optimistic });
      try {
        const created = await client.createDrawing({
          symbol: activeSymbol,
          kind,
          points,
        });
        remapHistoryDrawingId(activeSymbol, tempId, created.id);
        setDrawings((prev) =>
          prev.map((d) => (d.id === tempId ? { ...created, points: d.points } : d)),
        );
      } catch (err) {
        console.warn('保存画线失败', err);
      }
    },
    [client, activeSymbol, pushHistoryAction, remapHistoryDrawingId],
  );

  const handleDeleteDrawing = useCallback(
    async (id: number) => {
      const existing = drawingsRef.current.find((d) => d.id === id);
      if (existing?.locked) return;
      if (existing) {
        pushHistoryAction(activeSymbol, { type: 'delete', drawing: existing });
      }
      setDrawings((prev) => prev.filter((d) => d.id !== id));
      if (id <= 0) return;
      try {
        await client.deleteDrawing(id);
      } catch (err) {
        console.warn('删除画线失败', err);
      }
    },
    [client, activeSymbol, pushHistoryAction],
  );

  const handleUpdateDrawing = useCallback(
    async (id: number, points: ChartDrawingPoint[]) => {
      const before = drawingsRef.current.find((d) => d.id === id);
      if (before?.locked) return;
      if (before) {
        const after: ChartDrawingItem = { ...before, points };
        pushHistoryAction(activeSymbol, { type: 'update', id, before, after });
      }
      setDrawings((prev) => prev.map((d) => (d.id === id ? { ...d, points } : d)));
      if (id <= 0) return;
      try {
        const updated = await client.updateDrawing(id, { points });
        setDrawings((prev) => prev.map((d) => (d.id === id ? updated : d)));
      } catch (err) {
        console.warn('更新画线失败', err);
      }
    },
    [client, activeSymbol, pushHistoryAction],
  );

  const handleUpdateDrawingMeta = useCallback(
    async (
      id: number,
      patch: {
        label?: string;
        style?: ChartDrawingStyle;
        hidden?: boolean;
        locked?: boolean;
      },
    ) => {
      const before = drawingsRef.current.find((d) => d.id === id);
      if (before) {
        const after: ChartDrawingItem = {
          ...before,
          ...(patch.label !== undefined ? { label: patch.label } : {}),
          ...(patch.style !== undefined ? { style: patch.style } : {}),
          ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
          ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
        };
        pushHistoryAction(activeSymbol, { type: 'update', id, before, after });
      }
      setDrawings((prev) =>
        prev.map((d) =>
          d.id === id
            ? {
                ...d,
                ...(patch.label !== undefined ? { label: patch.label } : {}),
                ...(patch.style !== undefined ? { style: patch.style } : {}),
                ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
                ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
              }
            : d,
        ),
      );
      if (id <= 0) return;
      try {
        const updated = await client.updateDrawing(id, patch);
        setDrawings((prev) => prev.map((d) => (d.id === id ? updated : d)));
      } catch (err) {
        console.warn('更新画线属性失败', err);
      }
    },
    [client, activeSymbol, pushHistoryAction],
  );

  const handleEraseDrawings = useCallback(async () => {
    const snapshot = drawingsRef.current.slice();
    if (snapshot.length > 0) {
      pushHistoryAction(activeSymbol, { type: 'clear', drawings: snapshot });
    }
    setDrawings([]);
    try {
      await client.deleteDrawingsForSymbol(activeSymbol);
      pushToast({ tone: 'info', title: t('toast.drawingsCleared'), durationMs: 2200 });
    } catch (err) {
      console.warn('清空画线失败', err);
    }
  }, [client, activeSymbol, pushToast, t, pushHistoryAction]);

  const handleUndoDrawing = useCallback(async () => {
    const bucket = getHistoryBucket(activeSymbol);
    const action = bucket.past.pop();
    if (!action) return;
    bucket.future.push(action);
    setHistoryRev((v) => v + 1);

    if (action.type === 'create') {
      const targetId = action.drawing.id;
      setDrawings((prev) => prev.filter((d) => d.id !== targetId));
      if (targetId > 0) {
        try {
          await client.deleteDrawing(targetId);
        } catch (err) {
          console.warn('撤销画线失败', err);
        }
      }
    } else if (action.type === 'delete') {
      const d = action.drawing;
      setDrawings((prev) => [...prev, d]);
      try {
        const created = await client.createDrawing({
          symbol: activeSymbol,
          kind: d.kind,
          points: d.points,
          label: d.label,
          style: d.style,
          hidden: d.hidden,
          locked: d.locked,
        });
        remapHistoryDrawingId(activeSymbol, d.id, created.id);
        setDrawings((prev) => prev.map((item) => (item.id === d.id ? created : item)));
      } catch (err) {
        console.warn('撤销删除画线失败', err);
      }
    } else if (action.type === 'update') {
      const target = action.before;
      setDrawings((prev) => prev.map((d) => (d.id === action.id ? target : d)));
      if (action.id > 0) {
        try {
          const updated = await client.updateDrawing(action.id, {
            points: target.points,
            label: target.label ?? '',
            style: target.style,
            hidden: Boolean(target.hidden),
            locked: Boolean(target.locked),
          });
          setDrawings((prev) => prev.map((d) => (d.id === action.id ? updated : d)));
        } catch (err) {
          console.warn('撤销更新画线失败', err);
        }
      }
    } else if (action.type === 'clear') {
      const restored: ChartDrawingItem[] = [];
      setDrawings(action.drawings);
      for (const d of action.drawings) {
        try {
          const created = await client.createDrawing({
            symbol: activeSymbol,
            kind: d.kind,
            points: d.points,
            label: d.label,
            style: d.style,
            hidden: d.hidden,
            locked: d.locked,
          });
          remapHistoryDrawingId(activeSymbol, d.id, created.id);
          restored.push(created);
        } catch (err) {
          console.warn('恢复画线失败', err);
        }
      }
      if (restored.length > 0) {
        setDrawings(restored);
      }
    }
  }, [activeSymbol, client, getHistoryBucket, remapHistoryDrawingId]);

  const handleRedoDrawing = useCallback(async () => {
    const bucket = getHistoryBucket(activeSymbol);
    const action = bucket.future.pop();
    if (!action) return;
    bucket.past.push(action);
    setHistoryRev((v) => v + 1);

    if (action.type === 'create') {
      const d = action.drawing;
      setDrawings((prev) => [...prev, d]);
      try {
        const created = await client.createDrawing({
          symbol: activeSymbol,
          kind: d.kind,
          points: d.points,
          label: d.label,
          style: d.style,
          hidden: d.hidden,
          locked: d.locked,
        });
        remapHistoryDrawingId(activeSymbol, d.id, created.id);
        setDrawings((prev) => prev.map((item) => (item.id === d.id ? created : item)));
      } catch (err) {
        console.warn('重做画线失败', err);
      }
    } else if (action.type === 'delete') {
      const targetId = action.drawing.id;
      setDrawings((prev) => prev.filter((d) => d.id !== targetId));
      if (targetId > 0) {
        try {
          await client.deleteDrawing(targetId);
        } catch (err) {
          console.warn('重做删除画线失败', err);
        }
      }
    } else if (action.type === 'update') {
      const target = action.after;
      setDrawings((prev) => prev.map((d) => (d.id === action.id ? target : d)));
      if (action.id > 0) {
        try {
          const updated = await client.updateDrawing(action.id, {
            points: target.points,
            label: target.label ?? '',
            style: target.style,
            hidden: Boolean(target.hidden),
            locked: Boolean(target.locked),
          });
          setDrawings((prev) => prev.map((d) => (d.id === action.id ? updated : d)));
        } catch (err) {
          console.warn('重做更新画线失败', err);
        }
      }
    } else if (action.type === 'clear') {
      setDrawings([]);
      try {
        await client.deleteDrawingsForSymbol(activeSymbol);
      } catch (err) {
        console.warn('重做清空画线失败', err);
      }
    }
  }, [activeSymbol, client, getHistoryBucket, remapHistoryDrawingId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        void handleUndoDrawing();
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault();
        void handleRedoDrawing();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndoDrawing, handleRedoDrawing]);

  const activeHistoryBucket = useMemo(
    () => {
      void historyRev;
      return getHistoryBucket(activeSymbol);
    },
    [activeSymbol, getHistoryBucket, historyRev],
  );

  const handleCompareDrawing = useCallback(
    async (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const tempId = -Date.now() - Math.floor(Math.random() * 1000);
      const optimistic: ChartDrawingItem = {
        id: tempId,
        symbol: compareSymbol,
        kind,
        points,
        created_at: nowSec,
        updated_at: nowSec,
      };
      setCompareDrawings((prev) => [...prev, optimistic]);
      try {
        const created = await client.createDrawing({
          symbol: compareSymbol,
          kind,
          points,
        });
        setCompareDrawings((prev) =>
          prev.map((d) => (d.id === tempId ? { ...created, points: d.points } : d)),
        );
      } catch (err) {
        console.warn('保存画线失败', err);
      }
    },
    [client, compareSymbol],
  );

  const handleDeleteCompareDrawing = useCallback(
    async (id: number) => {
      setCompareDrawings((prev) => prev.filter((d) => d.id !== id));
      if (id <= 0) return;
      try {
        await client.deleteDrawing(id);
      } catch (err) {
        console.warn('删除画线失败', err);
      }
    },
    [client],
  );

  const handleUpdateCompareDrawing = useCallback(
    async (id: number, points: ChartDrawingPoint[]) => {
      setCompareDrawings((prev) => prev.map((d) => (d.id === id ? { ...d, points } : d)));
      if (id <= 0) return;
      try {
        const updated = await client.updateDrawing(id, { points });
        setCompareDrawings((prev) => prev.map((d) => (d.id === id ? updated : d)));
      } catch (err) {
        console.warn('更新画线失败', err);
      }
    },
    [client],
  );

  const handleEraseCompareDrawings = useCallback(async () => {
    setCompareDrawings([]);
    try {
      await client.deleteDrawingsForSymbol(compareSymbol);
      pushToast({ tone: 'info', title: t('toast.drawingsCleared'), durationMs: 2200 });
    } catch (err) {
      console.warn('清空画线失败', err);
    }
  }, [client, compareSymbol, pushToast, t]);

  const selectQueueItem = useCallback(
    (item: QueueItem) => {
      setSelectedQueueId(item.id);
      if (
        item.symbol &&
        item.symbol.toUpperCase() !== 'MARKET' &&
        !sameSymbol(item.symbol, activeSymbol)
      ) {
        onSelectSymbol(item.symbol);
      }
    },
    [activeSymbol, onSelectSymbol],
  );

  // Keep latest handlers in ref for keyboard shortcuts
  const hotkeyRef = useRef({
    queueItems,
    selectedQueueId,
    selectQueueItem,
    onSelectTf,
    onToggleSplit,
    onToggleMultiTf,
    splitMode,
    multiTfMode,
    drawerOpen,
    screenerOpen,
  });
  hotkeyRef.current = {
    queueItems,
    selectedQueueId,
    selectQueueItem,
    onSelectTf,
    onToggleSplit,
    onToggleMultiTf,
    splitMode,
    multiTfMode,
    drawerOpen,
    screenerOpen,
  };

  // Keyboard shortcuts (1-5 TFs, s split, m multi-TF, j/k nav, Esc close drawers)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && hotkeyRef.current.screenerOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setScreenerOpen(false);
        return;
      }
      if (e.key === 'Escape' && hotkeyRef.current.drawerOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setDrawerOpen(false);
        return;
      }
      if (isEditableTarget(e.target) || e.shiftKey) return;

      const h = hotkeyRef.current;

      if (e.key >= '1' && e.key <= '5') {
        if (h.multiTfMode) return;
        const tf = HOTKEY_TFS[Number(e.key) - 1];
        if (tf) {
          e.preventDefault();
          h.onSelectTf(tf);
        }
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 's') {
        e.preventDefault();
        h.onToggleSplit();
        return;
      }
      if (lower === 'm') {
        e.preventDefault();
        h.onToggleMultiTf();
        return;
      }
      if ((lower === 'j' || lower === 'k') && h.drawerOpen && h.queueItems.length > 0) {
        e.preventDefault();
        const idx = h.queueItems.findIndex((q) => q.id === h.selectedQueueId);
        const nextIdx =
          lower === 'j'
            ? idx < 0
              ? 0
              : Math.min(h.queueItems.length - 1, idx + 1)
            : idx < 0
              ? 0
              : Math.max(0, idx - 1);
        h.selectQueueItem(h.queueItems[nextIdx]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Filtered overlays for activeSymbol (only drawn when 异动 drawer is open)
  const symbolAnomalies = useMemo(
    () => bootstrap.anomalies.filter((a) => sameSymbol(a.symbol, activeSymbol)),
    [bootstrap.anomalies, activeSymbol],
  );
  const visibleSymbolNotices = useMemo(
    () =>
      bootstrap.notices.filter(
        (n) =>
          n.delivery_status !== 'suppressed' && sameSymbol(n.symbol, activeSymbol),
      ),
    [bootstrap.notices, activeSymbol],
  );

  // Quiet inline CycleMap hint text
  const multiSymbolCycle = useMemo(() => {
    for (const tf of multiTfs) {
      const cyc = multiSlices[tf]?.symbolCycle;
      if (cyc) return cyc;
    }
    return null;
  }, [multiTfs, multiSlices]);
  const symbolCycle =
    (multiTfMode ? multiSymbolCycle : primarySlice.symbolCycle) ??
    bootstrap.status.market_cycle ??
    null;
  const cycleHintText = useMemo(() => {
    const contextHint = shortNodeHint('4h', pickNode(symbolCycle, ['4h', '1d']), t);
    const setupHint = shortNodeHint('15m', pickNode(symbolCycle, ['15m', '1h']), t);
    return [contextHint, setupHint].filter(Boolean).join(' · ');
  }, [symbolCycle, t, locale]);

  const updateMultiSlotTf = useCallback((slotIdx: number, nextTf: Timeframe) => {
    setMultiTfs((prev) => {
      const copy: [Timeframe, Timeframe, Timeframe, Timeframe] = [...prev];
      copy[slotIdx] = nextTf;
      return copy;
    });
  }, []);

  const marketAllLabel = t('watch.marketAll');
  const primaryError =
    primarySlice.error ?? (primarySlice.errorKey ? t(primarySlice.errorKey) : null);
  const compareError =
    compareSlice.error ?? (compareSlice.errorKey ? t(compareSlice.errorKey) : null);

  const cryptoSymbols = useMemo(() => {
    const raw =
      bootstrap.status.available_symbols && bootstrap.status.available_symbols.length > 0
        ? bootstrap.status.available_symbols
        : bootstrap.status.symbols ?? [];
    return Array.from(
      new Set(raw.filter((s) => Boolean(s) && s.toUpperCase() !== 'MARKET')),
    );
  }, [bootstrap.status.available_symbols, bootstrap.status.symbols]);

  const tabCandidateSymbols = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (sym: string | undefined) => {
      if (!sym) return;
      const norm = normalizeSymbolKey(sym);
      if (!norm || norm === 'MARKET' || seen.has(norm)) return;
      seen.add(norm);
      out.push(sym);
    };
    for (const item of watchlistItems) push(item.symbol);
    for (const item of screenerItems) push(item.symbol);
    for (const sym of cryptoSymbols) push(sym);
    for (const sym of symbolTabs) push(sym);
    return out;
  }, [watchlistItems, screenerItems, cryptoSymbols, symbolTabs]);

  // Shared key events & chart annotations for Watch
  const allKeyEvents = useMemo<TrainKeyEvent[]>(
    () => [...customEvents, ...BUILTIN_TRAIN_EVENTS].sort((a, b) => b.time - a.time),
    [customEvents],
  );

  const watchTimeAnnotations = useMemo<ChartTimeAnnotation[]>(() => {
    if (!showEventContext) return [];
    return allKeyEvents
      .filter((ev) => !ev.symbol || sameSymbol(ev.symbol, activeSymbol))
      .map((ev) => ({
        id: ev.id,
        time: ev.time,
        title: ev.title,
        note: ev.note,
        tone: ev.tone,
      }));
  }, [activeSymbol, allKeyEvents, showEventContext]);

  const watchActiveContextEvent = useMemo<TrainKeyEvent | null>(() => {
    if (!showEventContext) return null;
    if (pinnedWatchEvent) return pinnedWatchEvent;
    const latestTs =
      primarySlice.bars.length > 0 ? primarySlice.bars[primarySlice.bars.length - 1].time : 0;
    const earliestTs = primarySlice.bars.length > 0 ? primarySlice.bars[0].time : 0;
    if (latestTs <= 0) return null;
    return (
      allKeyEvents.find(
        (ev) =>
          (!ev.symbol || sameSymbol(ev.symbol, activeSymbol)) &&
          ev.time >= earliestTs &&
          ev.time <= latestTs &&
          latestTs - ev.time <= 14 * 86400,
      ) ?? null
    );
  }, [activeSymbol, allKeyEvents, pinnedWatchEvent, primarySlice.bars, showEventContext]);

  const handleAddWatchEvent = useCallback((ev: TrainKeyEvent) => {
    setCustomEvents((prev) => {
      const next = [ev, ...prev];
      saveCustomTrainEvents(next);
      return next;
    });
  }, []);

  const handleDeleteWatchEvent = useCallback((id: string) => {
    setCustomEvents((prev) => {
      const next = prev.filter((e) => e.id !== id);
      saveCustomTrainEvents(next);
      return next;
    });
  }, []);

  const handleJumpWatchEvent = useCallback(
    async (ev: TrainKeyEvent) => {
      const token = jumpGuardRef.current.begin();
      setEventsPanelOpen(false);
      setShowEventContext(true);
      setPinnedWatchEvent(ev);
      const targetSym = ev.symbol || activeSymbol;
      const tfSec = TIMEFRAME_SECONDS[activeTf] ?? 300;
      const switchedSymbol = !sameSymbol(targetSym, activeSymbol);
      if (switchedSymbol) {
        pendingJumpRef.current = { symbol: targetSym, tf: activeTf };
        // Clear previous symbol's bars immediately so targetSym never shows old candles.
        updatePrimarySlice(() => ({ ...EMPTY_SLICE, loading: true }));
        onSelectSymbol(targetSym);
      }
      try {
        const res = await client.getMarketBars({
          symbol: targetSym,
          tf: activeTf,
          limit: 600,
          beforeTs: ev.time + tfSec * 120,
        });
        if (!token.isCurrent()) return;
        const bars = res.bars ?? [];
        if (bars.length > 0) {
          updatePrimarySlice((prev) => ({
            ...prev,
            bars,
            loading: false,
            error: null,
            errorKey: null,
          }));
          setWatchVisibleRange({
            from: (ev.time - tfSec * 80) as Time,
            to: (ev.time + tfSec * 80) as Time,
          });
        } else if (switchedSymbol) {
          updatePrimarySlice(() => ({
            ...EMPTY_SLICE,
            loading: false,
            error: null,
            errorKey: 'watch.error.loadBars',
          }));
        }
      } catch (err) {
        if (!token.isCurrent()) return;
        if (switchedSymbol) {
          updatePrimarySlice(() => ({
            ...EMPTY_SLICE,
            loading: false,
            error: err instanceof Error ? err.message : null,
            errorKey: err instanceof Error ? null : 'watch.error.loadBars',
          }));
        }
      }
    },
    [activeSymbol, activeTf, client, onSelectSymbol, updatePrimarySlice],
  );

  // Live trader delivery markers & open position price lines for Watch
  const buildTraderDeliveriesFor = useCallback(
    (sym: string): ChartTraderDelivery[] => {
      if (!traderOverlay.enabled) return [];
      const out: ChartTraderDelivery[] = [];
      for (const sel of traderOverlay.selected) {
        const rec = traderOverlay.recordsByTrader[sel.id];
        if (!rec) continue;
        for (const d of rec.deliveries) {
          if (!sameSymbol(d.symbol, sym)) continue;
          out.push({
            id: d.id,
            traderId: sel.id,
            traderName: d.trader_name || sel.nickname,
            source: d.source,
            color: sel.colorVar,
            side: d.side,
            openTime: d.open_time,
            closeTime: d.close_time,
            entryPrice: d.entry_price,
            exitPrice: d.exit_price,
            leverage: d.leverage,
            realizedPnl: d.realized_pnl,
            roiPct: d.roi_pct,
            status: d.status,
          });
        }
      }
      return out;
    },
    [traderOverlay.enabled, traderOverlay.recordsByTrader, traderOverlay.selected],
  );

  const primaryTraderDeliveries = useMemo(
    () => buildTraderDeliveriesFor(activeSymbol),
    [activeSymbol, buildTraderDeliveriesFor],
  );

  const compareTraderDeliveries = useMemo(
    () => buildTraderDeliveriesFor(compareSymbol),
    [buildTraderDeliveriesFor, compareSymbol],
  );

  const primaryTraderPriceLines = useMemo<ChartPriceLineSpec[]>(() => {
    if (!traderOverlay.enabled) return [];
    const lines: ChartPriceLineSpec[] = [];
    for (const sel of traderOverlay.selected) {
      const rec = traderOverlay.recordsByTrader[sel.id];
      if (!rec) continue;
      for (const p of rec.positions) {
        if (!sameSymbol(p.symbol, activeSymbol) || p.entry_price <= 0) continue;
        const sideLabel = p.side === 'long' ? 'L' : 'S';
        const levLabel = p.leverage > 0 ? ` ${Math.round(p.leverage)}x` : '';
        lines.push({
          id: `trader-live-${sel.id}-${p.symbol}`,
          price: p.entry_price,
          title: `${p.trader_name || sel.nickname} ${sideLabel}${levLabel}`,
          color: sel.colorVar,
          dashed: true,
          draggable: false,
        });
      }
    }
    return lines;
  }, [activeSymbol, traderOverlay.enabled, traderOverlay.recordsByTrader, traderOverlay.selected]);

  // Inline KISS controls inside KairosChart toolbar
  const traderOverlayEnabled = traderOverlay.enabled;
  const traderOverlayCount = traderOverlay.selected.length;
  const setTraderOverlayEnabled = traderOverlay.setEnabled;
  const activeLayoutMode: 'single' | 'split' | 'multiTf' | 'multiSym' = multiSymbolMode
    ? 'multiSym'
    : multiTfMode
      ? 'multiTf'
      : splitMode
        ? 'split'
        : 'single';

  const setLayoutMode = useCallback(
    (next: 'single' | 'split' | 'multiTf' | 'multiSym') => {
      if (next === 'multiSym') {
        setMultiSymbolMode(true);
        if (splitMode) onToggleSplit();
        if (multiTfMode) onToggleMultiTf();
        return;
      }
      setMultiSymbolMode(false);
      if (next === 'single') {
        if (splitMode) onToggleSplit();
        if (multiTfMode) onToggleMultiTf();
      } else if (next === 'split') {
        if (multiTfMode) onToggleMultiTf();
        if (!splitMode) onToggleSplit();
      } else if (next === 'multiTf') {
        if (splitMode) onToggleSplit();
        if (!multiTfMode) onToggleMultiTf();
      }
    },
    [multiTfMode, onToggleMultiTf, onToggleSplit, splitMode],
  );

  const chartControls = useMemo(() => {
    const layoutMeta =
      activeLayoutMode === 'split'
        ? { label: t('watch.split.label'), icon: <Columns2 className="h-3.5 w-3.5" /> }
        : activeLayoutMode === 'multiTf'
          ? { label: t('watch.multi.label'), icon: <LayoutGrid className="h-3.5 w-3.5" /> }
          : activeLayoutMode === 'multiSym'
            ? { label: t('watch.multiSym.label'), icon: <Grid2x2 className="h-3.5 w-3.5" /> }
            : { label: t('watch.layout.single'), icon: <Maximize2 className="h-3.5 w-3.5" /> };

    return (
      <div className="flex shrink-0 items-center gap-1">
        {activeLeaderBadge &&
        (activeLeaderBadge.tier === 'true_leader' ||
          activeLeaderBadge.tier === 'emerging' ||
          activeLeaderBadge.isNew) ? (
          <span
            className="hidden px-1.5 text-[11px] font-medium sm:inline"
            style={{
              color:
                activeLeaderBadge.tier === 'true_leader'
                  ? 'var(--accent-brand-text)'
                  : activeLeaderBadge.tier === 'emerging'
                    ? 'var(--pnl-pos)'
                    : 'var(--accent-info)',
            }}
          >
            {[
              activeLeaderBadge.tier === 'true_leader'
                ? t('watch.screener.leaderTrue')
                : activeLeaderBadge.tier === 'emerging'
                  ? t('watch.screener.leaderEmerging')
                  : null,
              activeLeaderBadge.sector && activeLeaderBadge.sector !== 'Major'
                ? activeLeaderBadge.sector
                : null,
              activeLeaderBadge.isNew ? t('watch.screener.newListing') : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        ) : null}

        {cycleHintText ? (
          <span
            className="hidden px-1 text-[11px] lg:inline"
            style={{ color: 'var(--text-muted)' }}
            title={t('watch.cycle.hintTitle')}
          >
            {cycleHintText}
          </span>
        ) : null}

        <button
          type="button"
          disabled={activeIsMarket || activeWatchBusy}
          aria-pressed={activeWatchlisted}
          aria-label={
            activeIsMarket
              ? t('watch.watchlist.pinUnavailable')
              : activeWatchlisted
                ? t('watch.watchlist.unpin')
                : t('watch.watchlist.pin')
          }
          title={
            activeIsMarket
              ? t('watch.watchlist.pinUnavailable')
              : activeWatchlisted
                ? t('watch.watchlist.unpin')
                : t('watch.watchlist.pin')
          }
          onClick={() => void handleToggleWatchlist(activeSymbol)}
          className="grid h-7 w-7 place-items-center rounded-[5px] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
          style={{
            color: activeWatchlisted ? 'var(--accent-brand)' : 'var(--text-muted)',
          }}
        >
          <Star className="h-3.5 w-3.5" fill={activeWatchlisted ? 'currentColor' : 'none'} />
        </button>

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-[1px]" style={{ backgroundColor: 'var(--border-hairline)' }} />

        <ToolbarDropdown
          label={layoutMeta.label}
          icon={layoutMeta.icon}
          title={t('watch.layout.singleTooltip')}
          items={[
            {
              id: 'single',
              label: t('watch.layout.single'),
              icon: <Maximize2 className="h-3.5 w-3.5" />,
              active: activeLayoutMode === 'single',
              onSelect: () => setLayoutMode('single'),
            },
            {
              id: 'split',
              label: t('watch.split.label'),
              icon: <Columns2 className="h-3.5 w-3.5" />,
              active: activeLayoutMode === 'split',
              title: t('watch.split.tooltip'),
              onSelect: () => setLayoutMode('split'),
            },
            {
              id: 'multiTf',
              label: t('watch.multi.label'),
              icon: <LayoutGrid className="h-3.5 w-3.5" />,
              active: activeLayoutMode === 'multiTf',
              title: t('watch.multi.tooltip'),
              onSelect: () => setLayoutMode('multiTf'),
            },
            {
              id: 'multiSym',
              label: t('watch.multiSym.label'),
              icon: <Grid2x2 className="h-3.5 w-3.5" />,
              active: activeLayoutMode === 'multiSym',
              title: t('watch.multiSym.tooltip'),
              onSelect: () => setLayoutMode('multiSym'),
            },
          ]}
        />

        <ToolbarDropdown
          label={locale === 'zh' ? '叠加' : 'Layers'}
          icon={<Layers className="h-3.5 w-3.5" />}
          activeDot={traderOverlayEnabled || eventsPanelOpen}
          items={[
            {
              id: 'traders',
              label: t('watch.traders.btn'),
              icon: <Users className="h-3.5 w-3.5" />,
              active: traderOverlayEnabled,
              meta: traderOverlayCount > 0 ? traderOverlayCount : undefined,
              title: t('watch.traders.btnTitle'),
              onSelect: () => {
                const next = !traderOverlayEnabled;
                setTraderOverlayEnabled(next);
                setTraderPanelOpen(next);
                if (next) {
                  setEventsPanelOpen(false);
                  setScreenerOpen(false);
                }
              },
            },
            {
              id: 'events',
              label: t('watch.events.btn'),
              icon: <Bookmark className="h-3.5 w-3.5" />,
              active: eventsPanelOpen,
              title: t('watch.events.btnTitle'),
              onSelect: () => {
                setEventsPanelOpen((v) => !v);
                setTraderPanelOpen(false);
                setScreenerOpen(false);
                setObjectTreeOpen(false);
              },
            },
            {
              id: 'object-tree',
              label: locale === 'zh' ? '对象树' : 'Object Tree',
              icon: <Layers className="h-3.5 w-3.5" />,
              active: objectTreeOpen,
              meta: drawings.length > 0 ? drawings.length : undefined,
              title: locale === 'zh' ? '管理画线样式、隐藏、锁定与撤销重做' : 'Manage drawing styles, visibility, locks & undo/redo',
              onSelect: () => {
                setObjectTreeOpen((v) => !v);
                setTraderPanelOpen(false);
                setEventsPanelOpen(false);
                setScreenerOpen(false);
              },
            },
          ]}
        />

        <button
          ref={screenerToggleBtnRef}
          type="button"
          onClick={() => {
            setScreenerOpen((prev) => {
              const next = !prev;
              if (next) {
                setDrawerOpen(false);
                setTraderPanelOpen(false);
                setEventsPanelOpen(false);
              }
              return next;
            });
          }}
          title={t('watch.screener.toggleTooltip')}
          aria-pressed={screenerOpen}
          className="flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{
            backgroundColor: screenerOpen ? 'var(--bg-active)' : 'transparent',
            color: screenerOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
          }}
        >
          <Radar className="h-3.5 w-3.5" style={{ color: screenerOpen ? 'var(--accent-brand)' : undefined }} />
          <span>{t('watch.screener.toggleLabel')}</span>
          {watchlistItems.length > 0 ? (
            <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {watchlistItems.length}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          onClick={() => {
            setPriceAlertsOpen((prev) => {
              const next = !prev;
              if (next) {
                setScreenerOpen(false);
                setDrawerOpen(false);
                setTraderPanelOpen(false);
                setEventsPanelOpen(false);
                setObjectTreeOpen(false);
              }
              return next;
            });
          }}
          title={locale === 'zh' ? '价格预警（服务端实时监控并推送提醒）' : 'Price Alerts (server-side live crossing alerts)'}
          aria-pressed={priceAlertsOpen}
          className="flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{
            backgroundColor: priceAlertsOpen ? 'var(--bg-active)' : 'transparent',
            color: priceAlertsOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
          }}
        >
          <Bell className="h-3.5 w-3.5" style={{ color: priceAlertsOpen ? 'var(--accent-brand)' : undefined }} />
          <span>{locale === 'zh' ? '预警' : 'Price'}</span>
          {activePriceAlertsCount > 0 ? (
            <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--accent-brand)' }}>
              {activePriceAlertsCount}
            </span>
          ) : null}
        </button>

        <button
          ref={queueToggleBtnRef}
          type="button"
          onClick={() => {
            setDrawerOpen((prev) => {
              const next = !prev;
              if (next) {
                setScreenerOpen(false);
                setTraderPanelOpen(false);
                setEventsPanelOpen(false);
              }
              return next;
            });
          }}
          title={t('watch.queue.toggleTooltip')}
          className="flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{
            backgroundColor: drawerOpen ? 'var(--bg-active)' : 'transparent',
            color: drawerOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
          }}
        >
          <span>{t('watch.queue.toggleLabel')}</span>
          {queueItems.length > 0 ? (
            <span
              className="inline-flex h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--accent-brand)' }}
            />
          ) : null}
        </button>
      </div>
    );
  }, [
      activeIsMarket,
      activeLayoutMode,
      activeLeaderBadge,
      activePriceAlertsCount,
      activeSymbol,
      activeWatchBusy,
      activeWatchlisted,
      cycleHintText,
      drawerOpen,
      drawings.length,
      eventsPanelOpen,
      handleToggleWatchlist,
      locale,
      objectTreeOpen,
      priceAlertsOpen,
      queueItems.length,
      screenerOpen,
      setLayoutMode,
      setTraderOverlayEnabled,
      t,
      traderOverlayCount,
      traderOverlayEnabled,
      watchlistItems.length,
    ],
  );

  const multiSlotTfHandlers = useMemo(
    () => [0, 1, 2, 3].map((slotIdx) => (nextTf: Timeframe) => updateMultiSlotTf(slotIdx, nextTf)),
    [updateMultiSlotTf],
  );

  const multiSlotLoadMoreHandlers = useMemo(
    () => multiTfs.map((tf) => (oldestTs: number) => loadMoreMultiTf(tf, oldestTs)),
    [loadMoreMultiTf, multiTfs],
  );

  const multiSlotMaxButtons = useMemo(
    () =>
      multiTfs.map((tf) => (
        <button
          type="button"
          onClick={() => {
            onSelectTf(tf);
            onToggleMultiTf();
          }}
          title={t('watch.multi.maximizeTitle')}
          aria-label={t('watch.multi.maximizeTitle')}
          className="kairos-btn flex items-center justify-center rounded-[5px] border p-1"
          style={{
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <Maximize2 className="h-3 w-3" />
        </button>
      )),
    [multiTfs, onSelectTf, onToggleMultiTf, t],
  );

  return (
    <div
      className="relative flex h-full min-h-0 w-full overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Queue Modal Popup (keeps chart 100% unobstructed, paginated) */}
      {drawerOpen ? (() => {
        const queuePageSize = 7;
        const queueTotalPages = Math.max(1, Math.ceil(queueItems.length / queuePageSize));
        const safeQueuePage = Math.min(Math.max(1, queuePage), queueTotalPages);
        const visibleQueueItems = queueItems.slice(
          (safeQueuePage - 1) * queuePageSize,
          safeQueuePage * queuePageSize,
        );
        return (
        <ModalShell
          onClose={() => setDrawerOpen(false)}
          title={t('watch.queue.modalTitle')}
          icon={<Activity className="h-3.5 w-3.5" />}
          size="md"
          maxHeightClass="max-h-[82dvh]"
          panelRef={queueDrawerRef as React.Ref<HTMLDivElement>}
          closeBtnRef={queueCloseBtnRef}
          closeAriaLabel={t('watch.queue.closeAria')}
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
          subHeader={
            <div
              className="shrink-0 border-b px-4 py-2.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <SegmentedControl<QueueTab>
                options={queueTabOptions}
                value={queueTab}
                onChange={(next) => {
                  setQueueTab(next);
                  setQueuePage(1);
                }}
                size="xs"
                fullWidth
              />
            </div>
          }
          footer={
            queueItems.length > queuePageSize ? (
              <PaginationBar
                page={safeQueuePage}
                pageSize={queuePageSize}
                totalItems={queueItems.length}
                onChangePage={setQueuePage}
                className="w-full border-t-0 px-0 py-0"
              />
            ) : undefined
          }
        >
          {!drawerOpen ? null : queueItems.length === 0 ? (
            <div
              className="px-3 py-10 text-center text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('watch.queue.empty')}
            </div>
          ) : (
            visibleQueueItems.map((item) => {
              const isSelected = item.id === selectedQueueId;
              const marketMeta =
                item.kind === 'anomaly' && isMarketAnomaly(item.anomaly)
                  ? marketAnomalyMeta(item.anomaly, t)
                  : null;
              const stripeColor =
                item.kind === 'notice'
                  ? 'var(--accent-brand)'
                  : marketMeta
                    ? marketMeta.tone === 'bear'
                      ? 'var(--pnl-neg)'
                      : marketMeta.tone === 'bull'
                        ? 'var(--pnl-pos)'
                        : marketMeta.tone === 'warn'
                          ? 'var(--state-warn)'
                          : 'var(--border-strong)'
                    : item.anomaly.severity === 'HIGH'
                      ? 'var(--pnl-neg)'
                      : 'var(--state-warn)';

              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    selectQueueItem(item);
                    setDrawerOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      selectQueueItem(item);
                      setDrawerOpen(false);
                    }
                  }}
                  className="kairos-list-item relative w-full cursor-pointer border-b py-3 pr-4 pl-5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: isSelected ? 'var(--bg-active)' : 'transparent',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="absolute top-2.5 bottom-2.5 left-0 w-[2px] rounded-r-full"
                    style={{ backgroundColor: stripeColor }}
                  />
                  {item.kind === 'notice' ? (
                    <>
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className="font-mono text-xs font-medium tabular-nums"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {cleanSymbol(item.notice.symbol, marketAllLabel)}
                        </span>
                        <span
                          className="rounded px-1 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: 'var(--accent-brand-soft)',
                            color: 'var(--accent-brand-text)',
                          }}
                        >
                          {t('watch.queue.noticeBadge')}
                        </span>
                      </div>
                      <div
                        className="mt-1 line-clamp-2 text-[11px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {item.notice.trigger_facts.fact_summary ||
                          anomalyTypeLabel(item.notice.trigger_facts.event_type, t)}
                      </div>
                      <div
                        className="mt-1 font-mono text-[10px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {fmtIsoUtc8(item.notice.ts)}
                      </div>
                    </>
                  ) : marketMeta ? (
                    (() => {
                      const titleColor =
                        marketMeta.tone === 'bear'
                          ? 'var(--pnl-neg)'
                          : marketMeta.tone === 'bull'
                            ? 'var(--pnl-pos)'
                            : marketMeta.tone === 'warn'
                              ? 'var(--state-warn)'
                              : 'var(--text-primary)';
                      return (
                        <>
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-medium" style={{ color: titleColor }}>
                              {marketMeta.title}
                            </span>
                            <span
                              className="font-mono text-[10px] tabular-nums"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {fmtDateTimeSec(item.anomaly.timestamp)}
                            </span>
                          </div>
                          {item.anomaly.event_type === 'market_data_stale' ||
                          item.anomaly.event_type === 'market_data_recovered' ? (
                            <div
                              className="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span>
                                {t('watch.queue.coverage')}{' '}
                                {(() => {
                                  const cov = asFiniteNumber(item.anomaly.data?.coverage);
                                  return cov != null ? `${Math.round(cov * 100)}%` : '—';
                                })()}
                              </span>
                              <span>
                                {t('watch.queue.validSymbols')}{' '}
                                {asFiniteNumber(item.anomaly.data?.valid_symbols) ?? '—'}
                              </span>
                            </div>
                          ) : (
                            <div
                              className="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span>
                                {t('watch.queue.median60s')}{' '}
                                <span
                                  style={{
                                    color:
                                      marketMeta.med60 == null
                                        ? 'var(--text-muted)'
                                        : marketMeta.med60 >= 0
                                          ? 'var(--pnl-pos)'
                                          : 'var(--pnl-neg)',
                                  }}
                                >
                                  {marketMeta.med60 != null ? fmtPctPoints(marketMeta.med60, 2, true) : '—'}
                                </span>
                              </span>
                              <span>
                                {t('watch.queue.breadth')}{' '}
                                {marketMeta.breadthRatio != null
                                  ? `${Math.round(marketMeta.breadthRatio * 100)}%`
                                  : '—'}
                              </span>
                            </div>
                          )}
                          {marketMeta.chips.length > 0 ? (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {marketMeta.chips.map((chip) => (
                                <button
                                  key={chip.symbol}
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedQueueId(item.id);
                                    onSelectSymbol(chip.symbol);
                                  }}
                                  className="kairos-btn tabular-nums flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[10px]"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    borderColor: 'var(--border-hairline)',
                                    color: 'var(--text-primary)',
                                  }}
                                  title={t('watch.queue.switchSymbolTitle', {
                                    symbol: cleanSymbol(chip.symbol, marketAllLabel),
                                  })}
                                >
                                  <span className="font-medium">{shortTicker(chip.symbol)}</span>
                                  {chip.returnPct != null ? (
                                    <span
                                      style={{
                                        color:
                                          chip.returnPct >= 0
                                            ? 'var(--pnl-pos)'
                                            : 'var(--pnl-neg)',
                                      }}
                                    >
                                      {fmtPctPoints(chip.returnPct, 2, true)}
                                    </span>
                                  ) : null}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </>
                      );
                    })()
                  ) : (
                    (() => {
                      const changePct = asFiniteNumber(item.anomaly.data?.change_pct);
                      const winSec = asFiniteNumber(item.anomaly.data?.window_seconds);
                      const label = anomalyTypeLabel(item.anomaly.event_type, t);
                      const isInPlay =
                        item.anomaly.event_type === 'in_play_breakout' ||
                        item.anomaly.event_type === 'in_play_watch';
                      const inPlayMeta = isInPlay
                        ? extractInPlayTags(item.anomaly.data, t)
                        : null;
                      return (
                        <>
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className="flex items-center gap-1 font-mono text-xs font-medium tabular-nums"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              <span>{cleanSymbol(item.anomaly.symbol, marketAllLabel)}</span>
                              {inPlayMeta?.dir ? (
                                <span
                                  className="rounded px-1 py-0.5 text-[9px] font-semibold"
                                  style={{
                                    backgroundColor:
                                      inPlayMeta.dir === 'short'
                                        ? 'var(--candle-bear-soft)'
                                        : 'var(--candle-bull-soft)',
                                    color:
                                      inPlayMeta.dir === 'short'
                                        ? 'var(--pnl-neg)'
                                        : 'var(--pnl-pos)',
                                  }}
                                >
                                  {inPlayMeta.dir === 'short'
                                    ? t('watch.dir.short')
                                    : t('watch.dir.long')}
                                </span>
                              ) : null}
                            </span>
                            {changePct != null ? (
                              <span
                                className="font-mono text-[11px] font-medium tabular-nums"
                                style={{
                                  color: changePct >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                                }}
                              >
                                {fmtPctPoints(changePct, 2, true)}
                              </span>
                            ) : (
                              <span
                                className="font-mono text-[10px]"
                                style={{
                                  color:
                                    item.anomaly.severity === 'HIGH'
                                      ? 'var(--pnl-neg)'
                                      : item.anomaly.severity === 'MEDIUM'
                                        ? 'var(--state-warn)'
                                        : 'var(--text-muted)',
                                }}
                              >
                                {item.anomaly.severity}
                              </span>
                            )}
                          </div>
                          {inPlayMeta && inPlayMeta.tags.length > 0 ? (
                            <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9.5px] tabular-nums">
                              {inPlayMeta.tags.map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded border px-1 py-0.5"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    borderColor: 'var(--border-hairline)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {tag}
                                </span>
                              ))}
                            </div>
                          ) : null}
                          <div
                            className="mt-0.5 flex items-center justify-between font-mono text-[10px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <span>{winSec != null ? `${label} · ${Math.round(winSec)}s` : label}</span>
                            <span>{fmtDateTimeSec(item.anomaly.timestamp)}</span>
                          </div>
                        </>
                      );
                    })()
                  )}
                </div>
              );
            })
          )}
        </ModalShell>
        );
      })() : null}

      {/* Main 100% Full-Bleed Chart Stage */}
      <section className="relative flex min-w-0 flex-1 flex-col">
        <WatchSymbolTabs
          tabs={symbolTabs}
          pinnedKeys={pinnedTabKeys}
          recentlyClosed={recentlyClosedTabs}
          activeSymbol={activeSymbol}
          availableSymbols={tabCandidateSymbols}
          symbolCatalog={bootstrap.status.symbol_catalog}
          leaderBadges={leaderBadges}
          tabMeta={tabMetaMap}
          watchlistKeys={watchlistKeySet}
          onSelectTab={handleSelectSymbolTab}
          onAddTab={handleAddSymbolTab}
          onCloseTab={handleCloseSymbolTab}
          onCloseOtherTabs={handleCloseOtherTabs}
          onCloseRightTabs={handleCloseRightTabs}
          onTogglePinTab={handleTogglePinTab}
          onReorderTabs={handleReorderTabs}
          onReopenClosed={handleReopenClosedTab}
          onToggleWatchlist={(sym) => {
            void handleToggleWatchlist(sym);
          }}
          onSendToGrid={handleSendTabToGrid}
          onCopySymbol={handleCopyTabSymbol}
        />
        {watchActiveContextEvent ? (
          <div
            className="kairos-animate-view flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-[11px]"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{
                  backgroundColor:
                    watchActiveContextEvent.tone === 'bear'
                      ? 'var(--candle-bear)'
                      : watchActiveContextEvent.tone === 'bull'
                        ? 'var(--candle-bull)'
                        : watchActiveContextEvent.tone === 'warn'
                          ? 'var(--state-warn)'
                          : 'var(--accent-info)',
                }}
              />
              <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {fmtDateTimeSec(watchActiveContextEvent.time)}
              </span>
              <span className="shrink-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
                {watchActiveContextEvent.title}
              </span>
              {watchActiveContextEvent.note ? (
                <span className="truncate text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  {watchActiveContextEvent.note}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => {
                setPinnedWatchEvent(null);
                setWatchVisibleRange(null);
              }}
              className="kairos-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border border-transparent"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        <div className="relative z-40 shrink-0">
          <TraderOverlayPanel
            open={traderPanelOpen}
            onClose={() => setTraderPanelOpen(false)}
            client={client}
            activeSymbol={activeSymbol}
            mode="watch"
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
            onSwitchSymbol={onSelectSymbol}
            align="right"
          />
          <KeyEventsPopover
            open={eventsPanelOpen}
            onClose={() => setEventsPanelOpen(false)}
            events={allKeyEvents}
            activeSymbol={activeSymbol}
            showOnChart={showEventContext}
            onToggleShowOnChart={setShowEventContext}
            onAddEvent={handleAddWatchEvent}
            onDeleteEvent={handleDeleteWatchEvent}
            onJumpEvent={(ev) => void handleJumpWatchEvent(ev)}
            align="right"
          />
        </div>
        {multiSymbolMode ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-2.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <span
                className="truncate text-[11px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('watch.multiSym.tooltip')}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">{chartControls}</div>
            </div>
            <WatchMultiSymbolGrid
              client={client}
              symbols={multiSymbols}
              tfs={multiSymbolTfs}
              availableSymbols={cryptoSymbols}
              symbolCatalog={bootstrap.status.symbol_catalog}
              leaderBadges={leaderBadges}
              onChangeSlotSymbol={(slotIdx, nextSym) => {
                setMultiSymbols((prev) => {
                  const copy: [string, string, string, string] = [...prev];
                  copy[slotIdx] = nextSym;
                  return copy;
                });
              }}
              onChangeSlotTf={(slotIdx, nextTf) => {
                setMultiSymbolTfs((prev) => {
                  const copy: [Timeframe, Timeframe, Timeframe, Timeframe] = [...prev];
                  copy[slotIdx] = nextTf;
                  return copy;
                });
              }}
              onMaximizeSlot={(sym, tf) => {
                setMultiSymbolMode(false);
                if (multiTfMode) onToggleMultiTf();
                if (splitMode) onToggleSplit();
                onSelectSymbol(sym);
                onSelectTf(tf);
              }}
            />
          </div>
        ) : multiTfMode ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-2.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="shrink-0 font-mono text-xs font-semibold tabular-nums"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {cleanSymbol(activeSymbol, marketAllLabel)}
                </span>
                <div className="flex items-center gap-1">
                  {MULTI_TF_PRESETS.map((preset) => {
                    const active = preset.tfs.every((tf, idx) => multiTfs[idx] === tf);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setMultiTfs([...preset.tfs])}
                        className="kairos-btn whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                          borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                          color: active ? 'var(--accent-brand)' : 'var(--text-secondary)',
                        }}
                      >
                        {t(preset.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setTimeSync((v) => !v)}
                  title={t('watch.multi.timeSyncTitle')}
                  aria-pressed={timeSync}
                  className="kairos-btn flex items-center gap-1 whitespace-nowrap rounded-[5px] border px-1.5 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: timeSync ? 'var(--accent-brand-soft)' : 'transparent',
                    borderColor: timeSync ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: timeSync ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                  }}
                >
                  <Link2 className="h-3 w-3" />
                  <span>{t('watch.multi.timeSync')}</span>
                </button>
                {chartControls}
              </div>
            </div>

            <div
              className="grid min-h-0 flex-1 grid-cols-1 gap-px overflow-y-auto md:grid-cols-2 md:grid-rows-2 md:overflow-hidden"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            >
              {multiTfs.map((tf, slotIdx) => {
                const slice = multiSlices[tf] ?? EMPTY_SLICE;
                const slotError =
                  slice.error ?? (slice.errorKey ? t(slice.errorKey) : null);
                return (
                  <div
                    key={`multi-slot-${slotIdx}`}
                    className="flex min-h-[260px] min-w-0 flex-col overflow-hidden md:min-h-0"
                    style={{ backgroundColor: 'var(--bg-canvas)' }}
                  >
                    <KairosChart
                      chartId={`watch-multi-${slotIdx}`}
                      symbol={activeSymbol}
                      timeframe={tf}
                      availableTimeframes={ALL_WATCH_TFS}
                      onTimeframeChange={multiSlotTfHandlers[slotIdx]}
                      headerBadge={tfRoleLabel(tf, t)}
                      statusSlot={multiSlotMaxButtons[slotIdx]}
                      bars={slice.bars}
                      metrics={slice.metrics}
                      anomalies={drawerOpen ? symbolAnomalies : EMPTY_ANOMALIES}
                      notices={drawerOpen ? visibleSymbolNotices : EMPTY_NOTICES}
                      drawings={drawings}
                      priceLines={primaryTraderPriceLines}
                      timeAnnotations={watchTimeAnnotations}
                      traderDeliveries={primaryTraderDeliveries}
                      visibleRange={watchVisibleRange}
                      loading={slice.loading}
                      loadingMore={Boolean(slice.loadingMore)}
                      error={slotError}
                      followLatest={!watchVisibleRange}
                      onLoadMoreHistory={multiSlotLoadMoreHandlers[slotIdx]}
                      onUserDrawing={handleUserDrawing}
                      onUpdateDrawing={handleUpdateDrawing}
                      onDeleteDrawing={handleDeleteDrawing}
                      onEraseDrawings={handleEraseDrawings}
                      onChartReady={getMultiChartReady(slotIdx)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ) : splitMode ? (
          <div
            ref={splitContainerRef}
            className={`flex min-h-0 flex-1 flex-col ${draggingSplit ? 'select-none' : ''}`}
          >
            <div
              className="flex min-h-0 flex-col overflow-hidden"
              style={{ flex: `${splitRatio} 1 0%` }}
            >
              <KairosChart
                chartId="watch-primary"
                symbol={activeSymbol}
                timeframe={activeTf}
                availableTimeframes={ALL_WATCH_TFS}
                onTimeframeChange={onSelectTf}
                headerBadge={t('watch.split.primaryBadge')}
                statusSlot={chartControls}
                bars={primarySlice.bars}
                metrics={primarySlice.metrics}
                anomalies={drawerOpen ? symbolAnomalies : EMPTY_ANOMALIES}
                notices={drawerOpen ? visibleSymbolNotices : EMPTY_NOTICES}
                drawings={drawings}
                priceLines={primaryTraderPriceLines}
                timeAnnotations={watchTimeAnnotations}
                traderDeliveries={primaryTraderDeliveries}
                visibleRange={watchVisibleRange}
                loading={primarySlice.loading}
                loadingMore={Boolean(primarySlice.loadingMore)}
                error={primaryError}
                followLatest={!watchVisibleRange}
                onLoadMoreHistory={loadMorePrimary}
                onUserDrawing={handleUserDrawing}
                onUpdateDrawing={handleUpdateDrawing}
                onDeleteDrawing={handleDeleteDrawing}
                onEraseDrawings={handleEraseDrawings}
                onChartReady={setPrimaryHandle}
              />
            </div>

            {/* Interactive Split Resize Handle */}
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="horizontal"
              aria-label={t('watch.split.resizeAria')}
              aria-valuemin={25}
              aria-valuemax={75}
              aria-valuenow={Math.round(splitRatio * 100)}
              title={t('watch.split.resizeTitle')}
              onPointerDown={handleSplitDividerPointerDown}
              onDoubleClick={() => {
                setSplitRatio(0.5);
                persistSplitRatio(0.5);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  const next = Math.max(0.25, Number((splitRatioRef.current - 0.05).toFixed(2)));
                  setSplitRatio(next);
                  persistSplitRatio(next);
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  const next = Math.min(0.75, Number((splitRatioRef.current + 0.05).toFixed(2)));
                  setSplitRatio(next);
                  persistSplitRatio(next);
                } else if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setSplitRatio(0.5);
                  persistSplitRatio(0.5);
                }
              }}
              className="group relative flex h-[7px] shrink-0 cursor-row-resize items-center justify-center border-y transition-colors"
              style={{
                backgroundColor: draggingSplit
                  ? 'var(--accent-brand-soft)'
                  : 'var(--bg-surface)',
                borderColor: draggingSplit
                  ? 'var(--accent-brand)'
                  : 'var(--border-hairline)',
              }}
            >
              <GripHorizontal
                className="h-3 w-3 transition-colors group-hover:text-[var(--accent-brand)]"
                style={{
                  color: draggingSplit ? 'var(--accent-brand)' : 'var(--text-muted)',
                }}
              />
            </div>

            <div
              className="flex min-h-0 flex-col overflow-hidden"
              style={{ flex: `${1 - splitRatio} 1 0%` }}
            >
              <KairosChart
                chartId="watch-compare"
                symbol={compareSymbol}
                timeframe={compareTf}
                availableTimeframes={ALL_WATCH_TFS}
                onTimeframeChange={setCompareTf}
                symbolSlot={
                  <CompareSymbolPicker
                    symbol={compareSymbol}
                    symbols={cryptoSymbols}
                    symbolCatalog={bootstrap.status.symbol_catalog}
                    onSelect={(nextSym) => {
                      if (sameSymbol(nextSym, compareSymbol)) return;
                      setCompareSymbol(nextSym);
                    }}
                  />
                }
                headerBadge={t('watch.split.compareBadge')}
                onClosePane={onToggleSplit}
                bars={compareSlice.bars}
                metrics={compareSlice.metrics}
                drawings={compareDrawings}
                traderDeliveries={compareTraderDeliveries}
                loading={compareSlice.loading}
                loadingMore={Boolean(compareSlice.loadingMore)}
                error={compareError}
                followLatest
                onLoadMoreHistory={loadMoreCompare}
                onUserDrawing={handleCompareDrawing}
                onUpdateDrawing={handleUpdateCompareDrawing}
                onDeleteDrawing={handleDeleteCompareDrawing}
                onEraseDrawings={handleEraseCompareDrawings}
                onChartReady={setCompareHandle}
              />
            </div>
          </div>
        ) : (
          <KairosChart
            chartId="watch-single"
            symbol={activeSymbol}
            timeframe={activeTf}
            availableTimeframes={ALL_WATCH_TFS}
            onTimeframeChange={onSelectTf}
            statusSlot={chartControls}
            bars={primarySlice.bars}
            metrics={primarySlice.metrics}
            anomalies={drawerOpen ? symbolAnomalies : EMPTY_ANOMALIES}
            notices={drawerOpen ? visibleSymbolNotices : EMPTY_NOTICES}
            drawings={drawings}
            priceLines={primaryTraderPriceLines}
            timeAnnotations={watchTimeAnnotations}
            traderDeliveries={primaryTraderDeliveries}
            visibleRange={watchVisibleRange}
            loading={primarySlice.loading}
            loadingMore={Boolean(primarySlice.loadingMore)}
            error={primaryError}
            followLatest={!watchVisibleRange}
            onLoadMoreHistory={loadMorePrimary}
            onUserDrawing={handleUserDrawing}
            onUpdateDrawing={handleUpdateDrawing}
            onDeleteDrawing={handleDeleteDrawing}
            onEraseDrawings={handleEraseDrawings}
          />
        )}
      </section>

      <DrawingObjectTreeDrawer
        open={objectTreeOpen}
        onClose={() => setObjectTreeOpen(false)}
        symbol={activeSymbol}
        drawings={drawings}
        canUndo={activeHistoryBucket.past.length > 0}
        canRedo={activeHistoryBucket.future.length > 0}
        onUndo={() => void handleUndoDrawing()}
        onRedo={() => void handleRedoDrawing()}
        onUpdateMeta={(id, patch) => void handleUpdateDrawingMeta(id, patch)}
        onDelete={(id) => void handleDeleteDrawing(id)}
        onEraseAll={() => void handleEraseDrawings()}
      />

      <PriceAlertsDrawer
        open={priceAlertsOpen}
        onClose={() => setPriceAlertsOpen(false)}
        activeSymbol={activeSymbol}
        latestPrice={
          primarySlice.bars.length > 0
            ? primarySlice.bars[primarySlice.bars.length - 1].close
            : null
        }
        alerts={priceAlerts}
        onCreate={handleCreatePriceAlert}
        onToggleActive={handleTogglePriceAlert}
        onDelete={handleDeletePriceAlert}
      />

      <WatchScreenerPanel
        open={screenerOpen}
        onClose={() => setScreenerOpen(false)}
        client={client}
        exchange={marketExchange}
        activeSymbol={activeSymbol}
        watchlist={watchlistItems}
        pendingSymbols={watchlistPending}
        onToggleWatchlist={(sym) => void handleToggleWatchlist(sym)}
        onSelectSymbol={onSelectSymbol}
        onScreenerItemsLoaded={setScreenerItems}
        drawerRef={screenerDrawerRef}
        closeBtnRef={screenerCloseBtnRef}
      />
    </div>
  );
}

function CompareSymbolPicker({
  symbol,
  symbols,
  symbolCatalog,
  onSelect,
}: {
  symbol: string;
  symbols: string[];
  symbolCatalog?: SymbolCatalogItem[];
  onSelect: (sym: string) => void;
}) {
  const { t } = useI18n();
  const marketAllLabel = t('watch.marketAll');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [popupPos, setPopupPos] = useState<{
    top: number;
    left: number;
    maxListHeight: number;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const catalogBySymbol = useMemo(() => {
    const map = new Map<string, SymbolCatalogItem>();
    for (const item of symbolCatalog ?? []) {
      if (item?.symbol) {
        map.set(item.symbol.toUpperCase(), item);
      }
    }
    return map;
  }, [symbolCatalog]);

  const updatePopupPos = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = 264;
    const margin = 8;
    const headerHeight = 36;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const available = Math.max(120, Math.min(280, (openUp ? spaceAbove : spaceBelow) - 6));
    const maxListHeight = Math.max(84, available - headerHeight);
    const top = openUp
      ? Math.max(margin, rect.top - available - 6)
      : Math.min(window.innerHeight - margin - available, rect.bottom + 6);
    const left = Math.max(
      margin,
      Math.min(window.innerWidth - width - margin, rect.left),
    );
    setPopupPos({ top, left, maxListHeight });
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    updatePopupPos();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (popupRef.current && target && popupRef.current.contains(target)) ||
        (triggerRef.current && target && triggerRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };
    const onViewport = () => updatePopupPos();
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey, { capture: true });
    window.addEventListener('resize', onViewport);
    window.addEventListener('scroll', onViewport, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey, { capture: true });
      window.removeEventListener('resize', onViewport);
      window.removeEventListener('scroll', onViewport, true);
    };
  }, [open, updatePopupPos]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return symbols.slice(0, 60);
    const scoreOf = (s: string): number => {
      const meta = catalogBySymbol.get(s.toUpperCase());
      const base = shortTicker(s).toLowerCase();
      const underlying = (meta?.underlying_ticker ?? '').toLowerCase();
      const fullName = (meta?.full_name ?? '').toLowerCase();
      if (base === q || underlying === q) return 0;
      if (fullName === q) return 1;
      if (base.startsWith(q) || underlying.startsWith(q)) return 2;
      if (fullName.startsWith(q)) return 3;
      return 4;
    };
    const list = symbols.filter((s) => {
      const meta = catalogBySymbol.get(s.toUpperCase());
      const st = (meta?.symbol_type ?? '').toLowerCase();
      const catAliases =
        st === 'stock'
          ? 'stock stocks 美股 股票'
          : st === 'etf'
            ? 'etf 美股 基金'
            : st === 'commodity'
              ? 'commodity 大宗 商品 黄金'
              : st === 'forex'
                ? 'forex 外汇'
                : st;
      const hay = [
        cleanSymbol(s, marketAllLabel),
        meta?.full_name ?? '',
        meta?.underlying_ticker ?? '',
        catAliases,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    list.sort((a, b) => scoreOf(a) - scoreOf(b));
    return list.slice(0, 60);
  }, [symbols, catalogBySymbol, query, marketAllLabel]);

  return (
    <div className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((v) => !v)}
        className="kairos-btn flex items-center gap-1 rounded-[5px] border px-2 py-0.5 font-mono text-xs font-semibold tabular-nums"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: open ? 'var(--accent-brand)' : 'var(--border-hairline)',
          color: 'var(--text-primary)',
        }}
        title={t('watch.comparePicker.tooltip')}
      >
        <span>{cleanSymbol(symbol, marketAllLabel)}</span>
        <ChevronDown className="h-3 w-3" style={{ color: 'var(--text-muted)' }} />
      </button>

      {open && popupPos && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popupRef}
              className="kairos-floating kairos-animate-popover fixed z-[70] w-66 overflow-hidden rounded-[8px]"
              style={{
                top: `${popupPos.top}px`,
                left: `${popupPos.left}px`,
              }}
            >
              <div
                className="flex items-center gap-1.5 border-b px-2 py-1.5"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Search className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && filtered.length > 0) {
                      e.preventDefault();
                      onSelect(filtered[0]);
                      setOpen(false);
                    }
                  }}
                  placeholder={t('watch.comparePicker.searchPlaceholder')}
                  className="w-full bg-transparent font-mono text-xs outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
              <div
                role="listbox"
                className="overflow-y-auto p-1"
                style={{ maxHeight: `${popupPos.maxListHeight}px` }}
              >
                {filtered.length === 0 ? (
                  <div
                    className="px-2 py-3 text-center text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {t('watch.comparePicker.empty')}
                  </div>
                ) : (
                  filtered.map((s) => {
                    const active = sameSymbol(s, symbol);
                    const meta = catalogBySymbol.get(s.toUpperCase());
                    return (
                      <button
                        key={s}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => {
                          onSelect(s);
                          setOpen(false);
                        }}
                        className="kairos-press flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left font-mono text-xs tabular-nums transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                          color: active ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                        }}
                      >
                        <span className="min-w-0 truncate">
                          <span>{cleanSymbol(s, marketAllLabel)}</span>
                          {meta?.full_name ? (
                            <span
                              className="ml-1.5 font-sans text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {meta.full_name}
                            </span>
                          ) : null}
                        </span>
                        {active ? (
                          <span className="shrink-0 text-[10px]">{t('watch.comparePicker.current')}</span>
                        ) : meta?.symbol_type && meta.symbol_type !== 'crypto' ? (
                          <span
                            className="shrink-0 rounded px-1 py-0.5 font-sans text-[9px]"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {meta.symbol_type.toUpperCase()}
                          </span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
