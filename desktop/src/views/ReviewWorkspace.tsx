import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Time } from 'lightweight-charts';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  Layers,
  PanelLeftOpen,
  Pause,
  Play,
  RefreshCw,
  SkipBack,
  SkipForward,
  Zap,
} from 'lucide-react';
import KairosChart, {
  type ChartBackgroundTradeInput,
  type ChartPriceLineSpec,
  type ChartTimeAnnotation,
  type ChartTradeSegmentInput,
  type ChartTraderDelivery,
  type ChartVisibleRangeRequest,
} from '../chart/KairosChart';
import { KeyEventsPopover } from '../components/KeyEventsPopover';
import {
  ReviewTapeRail,
  buildDeliveryWindowParams,
  pickDeliveryTimeframe,
  resolveDeliveryMarketExchange,
  toEpochSec,
  type ReviewSelectorTab,
  type ReviewSourceMode,
  type ReviewTapeSubject,
} from '../components/ReviewTapeRail';
import { ReviewCampaignModal } from '../components/ReviewCampaignModal';
import { ReviewFloatingHud } from '../components/ReviewFloatingHud';
import { ReviewJournalDrawer } from '../components/ReviewJournalDrawer';
import { ToolbarDropdown } from '../components/ToolbarDropdown';
import { TraderImportModal } from '../components/TraderImportModal';
import { useToast } from '../components/ToastViewport';
import { filterBlindReviewDrawings } from '../utils/blindReviewDrawings';
import { isShortPosition } from '../utils/positionDirection';
import {
  buildDensityBuckets,
  buildReviewCampaigns,
  classifyBtcMarketCycle,
  computeDailyAnchor,
  computeGrayZoneStats,
  defaultStartCapital,
  filterDeliveriesByPhase,
  snapshotAccountAtCursor,
  type ReviewCampaign,
  type ReviewDensityBucket,
  type ReviewPhaseFilter,
} from '../utils/reviewCampaigns';
import {
  computeDeliveryMetrics,
  computeDeliveryPositionSize,
  isDeliveryOutcomeMasked,
  resolveEffectiveStoryboardAct,
  type StoryboardAct,
} from '../utils/deliveryStudy';
import {
  BUILTIN_TRAIN_EVENTS,
  KEY_EVENTS_CHANGED_EVENT,
  loadCustomTrainEvents,
  saveCustomTrainEvents,
  type TrainKeyEvent,
} from '../utils/trainEvents';
import { useTraderOverlay } from '../utils/traderOverlayStore';
import {
  type Bar,
  type BootstrapPayload,
  type ChartDrawingItem,
  type ChartDrawingPoint,
  type DrawingKind,
  type ImportPersonalTradesResponse,
  type ImportTraderResponse,
  type MetricsPoint,
  type PositionSnapshot,
  type ReviewWorkspaceProps,
  type SyncedTrade,
  type Timeframe,
  type TradeFillItem,
  type TradeJournalEntry,
  type TradeJournalSubjectKind,
  type TraderDelivery,
  type TraderProfile,
  type TraderSource,
  type UpsertTradeJournalRequest,
} from '../types/kairos';
import { useI18n } from '../i18n';
import { sameSymbol } from '../utils/doctrine';
import {
  TIMEFRAME_SECONDS,
  fmtCompactUsd,
  fmtDateTimeSec,
  fmtDateTimeWithSec,
  fmtDurationSec,
  fmtPctPoints,
  fmtPrice,
  fmtR,
  fmtUsd,
  fmtUsdSizing,
} from '../utils/format';
import {
  calcEquivalentTranches,
  formatTrancheCount,
  resolveReferenceCapital,
} from '../utils/positionSizing';
import {
  REPLAY_SPEED_OPTIONS,
  STEP_BAR_OPTIONS,
  computeFloatingPnl,
  loadReplayStepBars,
  saveReplayStepBars,
  type StepBarOption,
} from '../utils/replayPrefs';

const REVIEW_TIMEFRAMES: readonly Timeframe[] = ['1m', '5m', '15m', '1h', '4h'];
const MAX_REVIEW_BAR_CACHE = 24;
const REVIEW_LATEST_TTL_MS = 60_000;
const MAX_BTC_ANCHOR_CACHE = 64;
const REVIEW_SOURCE_MODE_KEY = 'kairos.review.sourceMode.v1';
const REVIEW_ACTIVE_TRADER_KEY = 'kairos.review.activeTraderId.v1';
const REVIEW_PLOT_MODE_KEY = 'kairos.review.plotMode.v1';

interface ReviewBarCacheEntry {
  bars: Bar[];
  updatedAt: number;
  source?: string;
  fallbackFrom?: string;
}

function getReviewCachedBars(
  cache: Map<string, ReviewBarCacheEntry>,
  key: string,
  maxAgeMs?: number,
): ReviewBarCacheEntry | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (maxAgeMs !== undefined && Date.now() - hit.updatedAt >= maxAgeMs) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setReviewCachedBars(
  cache: Map<string, ReviewBarCacheEntry>,
  key: string,
  bars: Bar[],
  updatedAt = Date.now(),
  source?: string,
  fallbackFrom?: string,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, { bars, updatedAt, source, fallbackFrom });
  while (cache.size > MAX_REVIEW_BAR_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

interface BtcAnchorData {
  ret1hPct: number;
  ret4hPct: number | null;
}

type ReviewPlotMode = 'single' | 'all';

function loadSavedReviewPlotMode(): ReviewPlotMode {
  try {
    const raw = window.localStorage.getItem(REVIEW_PLOT_MODE_KEY);
    if (raw === 'single' || raw === 'all') return raw;
  } catch {
    // Ignore storage read failure.
  }
  return 'single';
}

function saveReviewPlotMode(mode: ReviewPlotMode): void {
  try {
    window.localStorage.setItem(REVIEW_PLOT_MODE_KEY, mode);
  } catch {
    // Ignore storage write failure.
  }
}

function loadSavedReviewSourceMode(hasDrilldown: boolean): ReviewSourceMode {
  if (hasDrilldown) return 'mine';
  try {
    const raw = window.localStorage.getItem(REVIEW_SOURCE_MODE_KEY);
    if (raw === 'mine' || raw === 'traders') return raw;
  } catch {
    // Ignore storage read failure.
  }
  return 'traders';
}

function saveReviewSourceMode(mode: ReviewSourceMode): void {
  try {
    window.localStorage.setItem(REVIEW_SOURCE_MODE_KEY, mode);
  } catch {
    // Ignore storage write failure.
  }
}

function loadSavedReviewTraderId(): string | null {
  try {
    const raw = window.localStorage.getItem(REVIEW_ACTIVE_TRADER_KEY);
    const trimmed = raw?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function saveReviewTraderId(id: string | null): void {
  try {
    if (!id) {
      window.localStorage.removeItem(REVIEW_ACTIVE_TRADER_KEY);
    } else {
      window.localStorage.setItem(REVIEW_ACTIVE_TRADER_KEY, id);
    }
  } catch {
    // Ignore storage write failure.
  }
}

interface LoadTimingBadge {
  key: string;
  ms: number;
  fromCache: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function cleanSymbol(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function baseCoin(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/USDT$/i, '');
}

function fmtCompactQty(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs === 0) return '0';
  const decimals = abs >= 1000 ? 1 : abs >= 10 ? 2 : abs >= 1 ? 3 : 4;
  return Number(abs.toFixed(decimals)).toString();
}

function fmtLev(lev: number | null | undefined): string {
  if (lev == null || !Number.isFinite(lev) || lev <= 0) return '1x';
  return `${Number(lev.toFixed(2))}x`;
}

function findMatchingOpenTrade(
  bootstrap: BootstrapPayload,
  pos: PositionSnapshot,
): SyncedTrade | null {
  return (
    (bootstrap.unplanned_trades ?? []).find(
      (tr) =>
        tr.status === 'open' &&
        sameSymbol(tr.symbol, pos.symbol) &&
        (!pos.position_side ||
          !tr.position_side ||
          tr.position_side === pos.position_side),
    ) ?? null
  );
}

function buildReviewSubjects(bootstrap: BootstrapPayload): ReviewTapeSubject[] {
  const items: Array<{ ts: number; priority: number; subj: ReviewTapeSubject }> = [];
  const openPosKeys = new Set<string>();
  for (const pos of bootstrap.open_positions ?? []) {
    openPosKeys.add(`${pos.symbol}|${pos.position_side}`);
    const linkedOpen = findMatchingOpenTrade(bootstrap, pos);
    const ts =
      (linkedOpen && linkedOpen.entry_time_ms > 0
        ? Math.floor(linkedOpen.entry_time_ms / 1000)
        : 0) ||
      pos.updated_at ||
      Math.floor(Date.now() / 1000);
    items.push({
      ts,
      priority: 1,
      subj: {
        kind: 'position',
        id: `${pos.symbol}:${pos.position_side}`,
        position: pos,
      },
    });
  }
  for (const b of bootstrap.tickets ?? []) {
    items.push({
      ts: b.ticket.signal_at || b.ticket.created_at,
      priority: 0,
      subj: { kind: 'ticket', id: b.ticket.id, bundle: b },
    });
  }
  for (const tr of bootstrap.unplanned_trades ?? []) {
    if (tr.status === 'open' && openPosKeys.has(`${tr.symbol}|${tr.position_side}`)) {
      continue;
    }
    items.push({
      ts: Math.floor((tr.exit_time_ms || tr.entry_time_ms) / 1000),
      priority: 0,
      subj: { kind: 'trade', id: tr.id, trade: tr },
    });
  }
  items.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return b.ts - a.ts;
  });
  return items.map((x) => x.subj);
}

function subjectSymbol(subj: ReviewTapeSubject): string {
  if (subj.kind === 'ticket') return subj.bundle.ticket.symbol;
  if (subj.kind === 'trade') return subj.trade.symbol;
  if (subj.kind === 'delivery') return subj.delivery.symbol;
  return subj.position.symbol;
}

function subjectTimeBounds(
  subj: ReviewTapeSubject,
  bootstrap?: BootstrapPayload,
): { entrySec: number; exitSec: number } {
  if (subj.kind === 'delivery') {
    const entrySec = toEpochSec(subj.delivery.open_time);
    const closeSec = toEpochSec(subj.delivery.close_time);
    return { entrySec, exitSec: closeSec > entrySec ? closeSec : entrySec };
  }
  if (subj.kind === 'ticket') {
    const entrySec =
      subj.bundle.ticket.entry_triggered_at ||
      subj.bundle.ticket.signal_at ||
      subj.bundle.ticket.created_at ||
      0;
    const exitSec =
      subj.bundle.ticket.closed_at ||
      (subj.bundle.linked_trade?.exit_time_ms
        ? Math.floor(subj.bundle.linked_trade.exit_time_ms / 1000)
        : entrySec);
    return { entrySec, exitSec };
  }
  if (subj.kind === 'trade') {
    const entrySec = Math.floor(subj.trade.entry_time_ms / 1000);
    const exitSec =
      subj.trade.exit_time_ms > 0 ? Math.floor(subj.trade.exit_time_ms / 1000) : entrySec;
    return { entrySec, exitSec };
  }
  const matched = bootstrap ? findMatchingOpenTrade(bootstrap, subj.position) : null;
  const entrySec =
    matched && matched.entry_time_ms > 0
      ? Math.floor(matched.entry_time_ms / 1000)
      : subj.position.updated_at || 0;
  const exitSec = subj.position.updated_at || entrySec;
  return { entrySec, exitSec };
}

function resolveInitialReviewTarget(
  bootstrap: BootstrapPayload,
  initialSymbol?: string,
  initialTicketId?: string,
  initialSubjectKind?: 'ticket' | 'trade' | 'position',
  initialSubjectId?: string,
): { symbol: string; selectedKey: string; anchorSec: number | null } {
  const subjects = buildReviewSubjects(bootstrap);
  if (initialSubjectKind && initialSubjectId) {
    const exact = subjects.find(
      (s) => s.kind === initialSubjectKind && s.id === initialSubjectId,
    );
    if (exact) {
      const bounds = subjectTimeBounds(exact, bootstrap);
      return {
        symbol: subjectSymbol(exact),
        selectedKey: `${exact.kind}:${exact.id}`,
        anchorSec: bounds.entrySec > 0 ? bounds.entrySec : null,
      };
    }
    if (initialSubjectKind === 'trade') {
      const rawTrade = (bootstrap.unplanned_trades ?? []).find(
        (tr) => tr.id === initialSubjectId,
      );
      if (rawTrade) {
        return {
          symbol: rawTrade.symbol,
          selectedKey: `trade:${rawTrade.id}`,
          anchorSec:
            rawTrade.entry_time_ms > 0 ? Math.floor(rawTrade.entry_time_ms / 1000) : null,
        };
      }
    }
  }
  if (initialTicketId) {
    const match = subjects.find((s) => s.kind === 'ticket' && s.id === initialTicketId);
    if (match) {
      const bounds = subjectTimeBounds(match, bootstrap);
      return {
        symbol: subjectSymbol(match),
        selectedKey: `ticket:${match.id}`,
        anchorSec: bounds.entrySec > 0 ? bounds.entrySec : null,
      };
    }
  }
  if (initialSymbol) {
    const sameSymSubj = subjects.find((s) => sameSymbol(subjectSymbol(s), initialSymbol));
    if (sameSymSubj) {
      const bounds = subjectTimeBounds(sameSymSubj, bootstrap);
      return {
        symbol: subjectSymbol(sameSymSubj),
        selectedKey: `${sameSymSubj.kind}:${sameSymSubj.id}`,
        anchorSec: bounds.entrySec > 0 ? bounds.entrySec : null,
      };
    }
  }
  if (subjects.length > 0) {
    const first = subjects[0];
    const bounds = subjectTimeBounds(first, bootstrap);
    return {
      symbol: subjectSymbol(first),
      selectedKey: `${first.kind}:${first.id}`,
      anchorSec: bounds.entrySec > 0 ? bounds.entrySec : null,
    };
  }
  return {
    symbol: initialSymbol || bootstrap.status.symbols[0] || 'BTC/USDT:USDT',
    selectedKey: '',
    anchorSec: null,
  };
}

function sourceShort(src: TraderSource, importedLabel: string, snapshotLabel: string): string {
  if (src === 'binance') return 'BN';
  if (src === 'okx') return 'OKX';
  if (src === 'imported') return importedLabel;
  if (src === 'snapshot') return snapshotLabel;
  return 'HL';
}

export function ReviewWorkspace({
  client,
  bootstrap,
  initialSymbol,
  initialCursorTs,
  initialTicketId,
  initialSubjectKind,
  initialSubjectId,
  onSelectSymbol,
  onActiveSymbolChange,
  onRefreshBootstrap,
  syncingAccount = false,
}: ReviewWorkspaceProps) {
  const { t, locale } = useI18n();
  const { pushToast } = useToast();
  const traderOverlay = useTraderOverlay(client);

  const [railOpen, setRailOpen] = useState(false);
  const [sourceMode, setSourceMode] = useState<ReviewSourceMode>(() =>
    loadSavedReviewSourceMode(
      Boolean(initialTicketId || (initialSubjectKind && initialSubjectId)),
    ),
  );
  const [selectorTab, setSelectorTab] = useState<ReviewSelectorTab>('all');
  const [detailExpanded, setDetailExpanded] = useState(false);

  // Public trader board & delivery records state (real backend endpoints only)
  const [traderSourceFilter, setTraderSourceFilter] = useState<TraderSource | 'all'>('all');
  const [traderSearch, setTraderSearch] = useState('');
  const [traders, setTraders] = useState<TraderProfile[]>([]);
  const [tradersLoading, setTradersLoading] = useState(false);
  const [tradersError, setTradersError] = useState<string | null>(null);
  const [activeTrader, setActiveTrader] = useState<TraderProfile | null>(null);
  const [deliveries, setDeliveries] = useState<TraderDelivery[]>([]);
  const [filteredDeliveries, setFilteredDeliveries] = useState<TraderDelivery[]>([]);
  const [displayedMySubjects, setDisplayedMySubjects] = useState<ReviewTapeSubject[] | null>(null);
  const [journalOpen, setJournalOpen] = useState(false);
  const [journalEntries, setJournalEntries] = useState<Record<string, TradeJournalEntry>>({});
  const [journalSaving, setJournalSaving] = useState(false);
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [deliveriesHidden, setDeliveriesHidden] = useState(false);
  const [deliveriesRefreshNonce, setDeliveriesRefreshNonce] = useState(0);
  const [tradersRefreshNonce, setTradersRefreshNonce] = useState(0);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [cacheRev, setCacheRev] = useState(0);
  const [loadTiming, setLoadTiming] = useState<LoadTimingBadge | null>(null);

  const initialResolved = useMemo(
    () =>
      resolveInitialReviewTarget(
        bootstrap,
        initialSymbol,
        initialTicketId,
        initialSubjectKind,
        initialSubjectId,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [symbol, setSymbol] = useState<string>(initialResolved.symbol);
  const [activeTf, setActiveTf] = useState<Timeframe>('15m');
  const [selectedKey, setSelectedKey] = useState<string>(initialResolved.selectedKey);

  const selectedKeyRef = useRef<string>(initialResolved.selectedKey);
  selectedKeyRef.current = selectedKey;
  const [barsSlice, setBarsSlice] = useState<{ key: string; bars: Bar[] }>({
    key: '',
    bars: [],
  });
  const [fullMetrics, setFullMetrics] = useState<MetricsPoint[]>([]);
  const [fullDrawings, setFullDrawings] = useState<ChartDrawingItem[]>([]);
  const [sessionDrawingIds, setSessionDrawingIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [barsLoading, setBarsLoading] = useState(false);
  const [loadingMoreBars, setLoadingMoreBars] = useState(false);
  const [barsErrorState, setBarsErrorState] = useState<{ raw: string | null } | null>(null);
  const reviewHistoryRef = useRef<{ key: string; inFlight: boolean; exhausted: boolean }>({
    key: '',
    inFlight: false,
    exhausted: false,
  });
  const reviewBarCacheRef = useRef<Map<string, ReviewBarCacheEntry>>(new Map());
  const prevProxyUrlRef = useRef<string | undefined>(bootstrap.status.proxy_url);
  const [barsSourceInfo, setBarsSourceInfo] = useState<{
    key: string;
    source?: string;
    fallbackFrom?: string;
  } | null>(null);
  const btcAnchorCacheRef = useRef<Map<string, BtcAnchorData | null>>(new Map());
  const [btcAnchorState, setBtcAnchorState] = useState<{
    key: string;
    data: BtcAnchorData;
  } | null>(null);

  // Zero-lookahead Bar-Replay state
  const [hideFuture, setHideFuture] = useState<boolean>(false);
  const [cursorTs, setCursorTs] = useState<number>(() =>
    initialCursorTs && initialCursorTs > 0
      ? initialCursorTs
      : (initialResolved.anchorSec ?? Math.floor(Date.now() / 1000)),
  );
  const [playing, setPlaying] = useState(false);
  const [playSpeed, setPlaySpeed] = useState<number>(5);
  const [stepBars, setStepBars] = useState<StepBarOption>(() => loadReplayStepBars());
  const [lifecycleActive, setLifecycleActive] = useState(false);
  const [storyboardAct, setStoryboardAct] = useState<StoryboardAct>('before');
  const [plotMode, setPlotMode] = useState<ReviewPlotMode>(() => loadSavedReviewPlotMode());
  const [visibleBgTradeCount, setVisibleBgTradeCount] = useState<number>(0);
  const [hudOpen, setHudOpen] = useState<boolean>(true);
  const [campaignModalOpen, setCampaignModalOpen] = useState<boolean>(false);
  const [phaseFilter, setPhaseFilter] = useState<ReviewPhaseFilter>('all');
  const [startCapitalOverride, setStartCapitalOverride] = useState<{
    traderId: string;
    amount: number;
  } | null>(null);
  const [dailyAnchorBarsState, setDailyAnchorBarsState] = useState<{
    key: string;
    bars: Bar[];
  } | null>(null);
  const [btcDailyState, setBtcDailyState] = useState<{
    key: string;
    bars: Bar[];
  } | null>(null);
  const [frameAnchorTs, setFrameAnchorTs] = useState<number>(() =>
    initialCursorTs && initialCursorTs > 0
      ? initialCursorTs
      : (initialResolved.anchorSec ?? Math.floor(Date.now() / 1000)),
  );
  const [resetRangeNonce, setResetRangeNonce] = useState<number>(1);
  const handleChangePlotMode = useCallback((next: ReviewPlotMode) => {
    setPlotMode(next);
    saveReviewPlotMode(next);
  }, []);
  const handleChangeTimeframe = useCallback((nextTf: Timeframe) => {
    setActiveTf(nextTf);
    setResetRangeNonce((n) => n + 1);
  }, []);
  const hideFutureRef = useRef<boolean>(false);
  hideFutureRef.current = hideFuture;
  const cursorTsRef = useRef<number>(cursorTs);
  cursorTsRef.current = cursorTs;

  // Sync TopStatusBar symbol while reviewing without mutating Watch's persisted symbol
  useEffect(() => {
    if (!onActiveSymbolChange) return;
    onActiveSymbolChange(symbol);
  }, [symbol, onActiveSymbolChange]);
  useEffect(() => {
    if (!onActiveSymbolChange) return;
    return () => {
      onActiveSymbolChange(null);
    };
  }, [onActiveSymbolChange]);
  const lifecycleRef = useRef<{
    active: boolean;
    entrySec: number;
    exitSec: number;
    endTs: number;
    pausedEntry: boolean;
    pausedExit: boolean;
  }>({
    active: false,
    entrySec: 0,
    exitSec: 0,
    endTs: 0,
    pausedEntry: false,
    pausedExit: false,
  });
  const lifecyclePauseTimerRef = useRef<number | null>(null);

  const stopLifecyclePlayback = useCallback(() => {
    if (lifecyclePauseTimerRef.current != null) {
      window.clearTimeout(lifecyclePauseTimerRef.current);
      lifecyclePauseTimerRef.current = null;
    }
    lifecycleRef.current.active = false;
    setLifecycleActive(false);
  }, []);

  const handleChangeStepBars = useCallback((raw: number) => {
    const saved = saveReplayStepBars(raw);
    setStepBars(saved);
  }, []);

  useEffect(() => {
    return () => {
      if (lifecyclePauseTimerRef.current != null) {
        window.clearTimeout(lifecyclePauseTimerRef.current);
        lifecyclePauseTimerRef.current = null;
      }
    };
  }, []);

  // Historical key-event nodes
  const [eventsPanelOpen, setEventsPanelOpen] = useState(false);
  const [customEvents, setCustomEvents] = useState<TrainKeyEvent[]>(() => loadCustomTrainEvents());
  const [showEventContext, setShowEventContext] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('kairos.review.showEvents') !== '0';
    } catch {
      return true;
    }
  });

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
      window.localStorage.setItem('kairos.review.showEvents', showEventContext ? '1' : '0');
    } catch {
      // Ignore storage error.
    }
  }, [showEventContext]);

  const barsError = barsErrorState
    ? barsErrorState.raw !== null
      ? barsErrorState.raw
      : t('review.loadBarsFailed')
    : null;

  // Build unified list of user reviewable subjects sorted by time descending
  const allMySubjects = useMemo<ReviewTapeSubject[]>(
    () => buildReviewSubjects(bootstrap),
    [bootstrap],
  );

  const filteredMySubjects = useMemo(() => {
    if (selectorTab === 'all') return allMySubjects;
    if (selectorTab === 'positions') {
      return allMySubjects.filter(
        (s) => s.kind === 'position' || (s.kind === 'trade' && s.trade.status === 'open'),
      );
    }
    if (selectorTab === 'closed') {
      return allMySubjects.filter(
        (s) => s.kind === 'trade' && s.trade.status !== 'open',
      );
    }
    return allMySubjects.filter((s) => s.kind === 'ticket');
  }, [allMySubjects, selectorTab]);

  // Fetch public trader leaderboard when in traders mode
  useEffect(() => {
    if (sourceMode !== 'traders') return;
    const ac = new AbortController();
    const timer = window.setTimeout(async () => {
      setTradersLoading(true);
      setTradersError(null);
      try {
        const res = await client.getPublicTraders({
          source: traderSourceFilter,
          sort: 'roi',
          q: traderSearch,
          limit: 60,
          signal: ac.signal,
        });
        if (ac.signal.aborted) return;
        setTraders(res.traders);
        if (res.traders.length === 0 && res.warnings && res.warnings.length > 0) {
          setTradersError(res.warnings[0]);
        }
        setActiveTrader((prev) => {
          const matchesFilter = (tr: TraderProfile) =>
            traderSourceFilter === 'all' ||
            tr.source === traderSourceFilter ||
            (tr.snapshot && tr.venue === traderSourceFilter);
          if (prev && matchesFilter(prev)) {
            const refreshed = res.traders.find((tr) => tr.id === prev.id);
            if (refreshed) return refreshed;
            if (traderSearch.trim()) return prev;
          }
          if (!traderSearch.trim()) {
            const savedId = loadSavedReviewTraderId();
            if (savedId) {
              const savedMatch = res.traders.find((tr) => tr.id === savedId);
              if (savedMatch) return savedMatch;
              // Clear invalid/deleted trader IDs when viewing the full board so we cleanly fall back to default #1.
              if (traderSourceFilter === 'all') {
                saveReviewTraderId(null);
              }
            }
          }
          return res.traders[0] ?? null;
        });
      } catch (err) {
        if (!ac.signal.aborted) {
          setTradersError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!ac.signal.aborted) setTradersLoading(false);
      }
    }, traderSearch.trim() ? 240 : 0);

    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [client, sourceMode, traderSourceFilter, traderSearch, tradersRefreshNonce]);

  // Fetch completed deliveries for active trader (clear stale rows when filter yields no trader)
  useEffect(() => {
    if (sourceMode !== 'traders') return;
    if (!activeTrader) {
      setDeliveries([]);
      setFilteredDeliveries([]);
      setDeliveriesHidden(false);
      setDeliveriesError(null);
      setDeliveriesLoading(false);
      setSelectedKey('');
      return;
    }
    const ac = new AbortController();
    const force = deliveriesRefreshNonce > 0;
    setDeliveriesLoading(true);
    setDeliveriesError(null);
    setDeliveriesHidden(false);
    setDeliveries([]);
    setFilteredDeliveries([]);

    (async () => {
      try {
        const isFullPack =
          activeTrader.source === 'snapshot' || activeTrader.source === 'imported';
        const res = await client.getPublicTraderRecords({
          source: activeTrader.source,
          id: activeTrader.external_id,
          name: activeTrader.nickname,
          limit: isFullPack ? 10000 : 80,
          force,
          signal: ac.signal,
        });
        if (ac.signal.aborted) return;
        const sorted = [...(res.deliveries ?? [])].sort(
          (a, b) => toEpochSec(b.open_time) - toEpochSec(a.open_time),
        );
        setDeliveries(sorted);
        setFilteredDeliveries(sorted);
        setDeliveriesHidden(Boolean(res.hidden));
        if (sorted.length > 0) {
          const prevKey = selectedKeyRef.current;
          const stillExists =
            prevKey.startsWith('delivery:') &&
            sorted.some((d) => `delivery:${d.id}` === prevKey);
          if (!stillExists) {
            const first = sorted[0];
            const firstAnchor = toEpochSec(first.open_time) || Math.floor(Date.now() / 1000);
            setSelectedKey(`delivery:${first.id}`);
            setSymbol(first.symbol);
            setActiveTf(pickDeliveryTimeframe(first));
            setCursorTs(firstAnchor);
            setFrameAnchorTs(firstAnchor);
            setResetRangeNonce((n) => n + 1);
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          setDeliveries([]);
          setDeliveriesError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!ac.signal.aborted) setDeliveriesLoading(false);
      }
    })();

    return () => {
      ac.abort();
    };
  }, [client, sourceMode, activeTrader, deliveriesRefreshNonce]);

  const isTraderPinned = useMemo(
    () => Boolean(activeTrader && traderOverlay.selected.some((s) => s.id === activeTrader.id)),
    [activeTrader, traderOverlay.selected],
  );

  const handleTogglePinTrader = useCallback(() => {
    if (!activeTrader) return;
    traderOverlay.toggleTrader(activeTrader);
  }, [activeTrader, traderOverlay]);

  const handleSelectTrader = useCallback((trader: TraderProfile) => {
    stopLifecyclePlayback();
    setPlaying(false);
    setDeliveriesRefreshNonce(0);
    setActiveTrader(trader);
    saveReviewTraderId(trader.id);
    setSelectedKey('');
  }, [stopLifecyclePlayback]);

  const handleRefreshDeliveries = useCallback(() => {
    setDeliveriesRefreshNonce((n) => n + 1);
  }, []);

  const handleTraderImported = useCallback(
    (res: ImportTraderResponse) => {
      setImportModalOpen(false);
      stopLifecyclePlayback();
      setPlaying(false);
      setSourceMode('traders');
      saveReviewSourceMode('traders');
      setTraderSourceFilter((prev) => (prev === 'all' || prev === 'imported' ? prev : 'all'));
      setActiveTrader(res.trader);
      saveReviewTraderId(res.trader.id);
      setSelectedKey('');
      setDeliveriesRefreshNonce((n) => n + 1);
      setTradersRefreshNonce((n) => n + 1);
      pushToast({
        tone: 'success',
        title: t('review.import.toastSuccess', {
          name: res.trader.nickname,
          count: res.count,
        }),
        durationMs: 3200,
      });
    },
    [pushToast, stopLifecyclePlayback, t],
  );

  const handlePersonalImported = useCallback(
    (res: ImportPersonalTradesResponse) => {
      setImportModalOpen(false);
      stopLifecyclePlayback();
      setPlaying(false);
      setSourceMode('mine');
      saveReviewSourceMode('mine');
      setSelectorTab('all');
      setSelectedKey('');
      void onRefreshBootstrap?.();
      pushToast({
        tone: 'success',
        title: t('review.import.personalToastSuccess', {
          inserted: res.inserted,
          duplicates: res.duplicates,
        }),
        durationMs: 3600,
      });
    },
    [onRefreshBootstrap, pushToast, stopLifecyclePlayback, t],
  );

  // Load durable trade journal entries from SQLite on mount
  useEffect(() => {
    const ac = new AbortController();
    client
      .listJournalEntries({ signal: ac.signal })
      .then((entries) => {
        if (ac.signal.aborted) return;
        const next: Record<string, TradeJournalEntry> = {};
        for (const e of entries) {
          next[`${e.subject_kind}:${e.subject_id}`] = e;
        }
        setJournalEntries(next);
      })
      .catch(() => {
        // Ignore transient fetch errors; user can still save new entries.
      });
    return () => ac.abort();
  }, [client]);

  const handleSaveJournal = useCallback(
    async (req: UpsertTradeJournalRequest) => {
      setJournalSaving(true);
      try {
        const saved = await client.upsertJournalEntry(req);
        setJournalEntries((prev) => ({
          ...prev,
          [`${saved.subject_kind}:${saved.subject_id}`]: saved,
        }));
      } catch (err) {
        pushToast({
          tone: 'error',
          title: t('review.journal.saveFailed'),
          description: err instanceof Error ? err.message : String(err),
          durationMs: 3200,
        });
      } finally {
        setJournalSaving(false);
      }
    },
    [client, pushToast, t],
  );

  const handleDeleteJournal = useCallback(
    async (kind: TradeJournalSubjectKind, id: string) => {
      setJournalSaving(true);
      try {
        await client.deleteJournalEntry(kind, id);
        setJournalEntries((prev) => {
          const next = { ...prev };
          delete next[`${kind}:${id}`];
          return next;
        });
        pushToast({
          tone: 'info',
          title: t('review.journal.deleteSuccess'),
          durationMs: 2200,
        });
      } catch (err) {
        pushToast({
          tone: 'error',
          title: t('review.journal.saveFailed'),
          description: err instanceof Error ? err.message : String(err),
          durationMs: 3200,
        });
      } finally {
        setJournalSaving(false);
      }
    },
    [client, pushToast, t],
  );

  const handleExportJournal = useCallback(
    async (format: 'json' | 'csv') => {
      try {
        const { content, filename, mimeType } = await client.exportJournal(format);
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        pushToast({
          tone: 'success',
          title: t('review.journal.exportSuccess', { filename }),
          durationMs: 2600,
        });
      } catch (err) {
        pushToast({
          tone: 'error',
          title: t('review.journal.saveFailed'),
          description: err instanceof Error ? err.message : String(err),
          durationMs: 3200,
        });
      }
    },
    [client, pushToast, t],
  );

  const handleDeleteImportedTrader = useCallback(
    async (trader: TraderProfile) => {
      try {
        await client.deleteImportedTrader(trader.id);
        if (traderOverlay.selected.some((s) => s.id === trader.id)) {
          traderOverlay.toggleTrader(trader);
        }
        if (activeTrader?.id === trader.id) {
          stopLifecyclePlayback();
          setPlaying(false);
          setActiveTrader(null);
          setDeliveries([]);
          setSelectedKey('');
        }
        if (loadSavedReviewTraderId() === trader.id) {
          saveReviewTraderId(null);
        }
        setTraders((prev) => prev.filter((item) => item.id !== trader.id));
        setTradersRefreshNonce((n) => n + 1);
        pushToast({
          tone: 'info',
          title: t('review.import.toastDeleted', { name: trader.nickname }),
          durationMs: 2600,
        });
      } catch (err) {
        pushToast({
          tone: 'error',
          title: t('review.import.toastDeleteFailed'),
          description: err instanceof Error ? err.message : String(err),
          durationMs: 3600,
        });
      }
    },
    [activeTrader, client, pushToast, stopLifecyclePlayback, t, traderOverlay],
  );

  // Resolve current SelectedSubject
  const selectedSubject = useMemo<ReviewTapeSubject | null>(() => {
    if (selectedKey.startsWith('delivery:')) {
      const id = selectedKey.slice('delivery:'.length);
      const d = deliveries.find((x) => x.id === id);
      if (d) return { kind: 'delivery', id, delivery: d };
    } else if (selectedKey.startsWith('ticket:')) {
      const id = selectedKey.slice('ticket:'.length);
      const b = bootstrap.tickets.find((x) => x.ticket.id === id);
      if (b) return { kind: 'ticket', id, bundle: b };
    } else if (selectedKey.startsWith('trade:')) {
      const id = selectedKey.slice('trade:'.length);
      const tr = bootstrap.unplanned_trades.find((x) => x.id === id);
      if (tr) return { kind: 'trade', id, trade: tr };
    } else if (selectedKey.startsWith('position:')) {
      const id = selectedKey.slice('position:'.length);
      const p = bootstrap.open_positions.find(
        (x) => `${x.symbol}:${x.position_side}` === id,
      );
      if (p) return { kind: 'position', id, position: p };
    }

    if (sourceMode === 'traders') {
      return deliveries[0]
        ? { kind: 'delivery', id: deliveries[0].id, delivery: deliveries[0] }
        : null;
    }

    if (initialTicketId) {
      const b = bootstrap.tickets.find((x) => x.ticket.id === initialTicketId);
      if (b) return { kind: 'ticket', id: b.ticket.id, bundle: b };
    }
    return allMySubjects[0] ?? null;
  }, [
    selectedKey,
    sourceMode,
    deliveries,
    bootstrap.tickets,
    bootstrap.unplanned_trades,
    bootstrap.open_positions,
    initialTicketId,
    allMySubjects,
  ]);

  const isDeliverySubject = selectedSubject?.kind === 'delivery';
  const activeDelivery = selectedSubject?.kind === 'delivery' ? selectedSubject.delivery : null;

  // Handle drilldown from StatsWorkspace
  const prevDrilldownRef = useRef<string>('');
  useEffect(() => {
    const sig = `${initialSubjectKind ?? ''}|${initialSubjectId ?? ''}|${initialTicketId ?? ''}|${initialCursorTs ?? ''}|${initialSymbol ?? ''}`;
    if (sig === prevDrilldownRef.current) return;
    prevDrilldownRef.current = sig;

    if (initialSubjectKind && initialSubjectId) {
      setSourceMode('mine');
      const exact = allMySubjects.find(
        (s) => s.kind === initialSubjectKind && s.id === initialSubjectId,
      );
      setSelectedKey(`${initialSubjectKind}:${initialSubjectId}`);
      if (exact) {
        setSymbol(subjectSymbol(exact));
        const bounds = subjectTimeBounds(exact, bootstrap);
        const anchor =
          initialCursorTs && Number.isFinite(initialCursorTs) && initialCursorTs > 0
            ? initialCursorTs
            : bounds.entrySec;
        if (anchor > 0) setCursorTs(anchor);
        return;
      }
      if (initialSubjectKind === 'trade') {
        const rawTrade = (bootstrap.unplanned_trades ?? []).find(
          (tr) => tr.id === initialSubjectId,
        );
        if (rawTrade) {
          setSymbol(rawTrade.symbol);
          const anchor =
            (initialCursorTs && Number.isFinite(initialCursorTs) && initialCursorTs > 0
              ? initialCursorTs
              : 0) || Math.floor(rawTrade.entry_time_ms / 1000);
          if (anchor > 0) setCursorTs(anchor);
          return;
        }
      }
    }

    if (initialTicketId) {
      setSourceMode('mine');
      setSelectedKey(`ticket:${initialTicketId}`);
      const match = bootstrap.tickets.find((b) => b.ticket.id === initialTicketId);
      if (match) {
        setSymbol(match.ticket.symbol);
        const anchor =
          (initialCursorTs && Number.isFinite(initialCursorTs) && initialCursorTs > 0
            ? initialCursorTs
            : 0) ||
          match.ticket.entry_triggered_at ||
          match.ticket.signal_at ||
          match.ticket.created_at;
        if (anchor > 0) setCursorTs(anchor);
      } else if (initialCursorTs && Number.isFinite(initialCursorTs) && initialCursorTs > 0) {
        setCursorTs(initialCursorTs);
      }
    } else if (initialCursorTs && Number.isFinite(initialCursorTs) && initialCursorTs > 0) {
      if (initialSymbol) setSymbol(initialSymbol);
      setCursorTs(initialCursorTs);
    }
  }, [
    initialSymbol,
    initialCursorTs,
    initialTicketId,
    initialSubjectKind,
    initialSubjectId,
    bootstrap,
    allMySubjects,
  ]);

  // Auto-bind to first synced record if Review opened before auto-sync finished
  useEffect(() => {
    if (sourceMode !== 'mine' || selectedKey !== '' || allMySubjects.length === 0) return;
    const first = allMySubjects[0];
    const nextSym = subjectSymbol(first);
    const bounds = subjectTimeBounds(first, bootstrap);
    setSelectedKey(`${first.kind}:${first.id}`);
    setSymbol(nextSym);
    if (bounds.entrySec > 0) {
      setCursorTs(bounds.entrySec);
    }
  }, [sourceMode, selectedKey, allMySubjects, bootstrap]);

  const anchorTimestampFor = useCallback(
    (subj: ReviewTapeSubject): number => {
      return subjectTimeBounds(subj, bootstrap).entrySec || Math.floor(Date.now() / 1000);
    },
    [bootstrap],
  );

  const handleSelectSubject = useCallback(
    (subj: ReviewTapeSubject) => {
      stopLifecyclePlayback();
      setPlaying(false);
      const nextSym = subjectSymbol(subj);
      setSelectedKey(`${subj.kind}:${subj.id}`);
      setSymbol(nextSym);
      if (subj.kind === 'delivery') {
        setActiveTf(pickDeliveryTimeframe(subj.delivery));
        if (hideFutureRef.current) setStoryboardAct('before');
      } else {
        onSelectSymbol(nextSym);
      }
      const anchor = anchorTimestampFor(subj);
      setCursorTs(anchor);
      setFrameAnchorTs(anchor);
      setResetRangeNonce((n) => n + 1);
      setRailOpen(false);
    },
    [anchorTimestampFor, onSelectSymbol, stopLifecyclePlayback],
  );

  const handleSourceModeChange = useCallback(
    (nextMode: ReviewSourceMode) => {
      stopLifecyclePlayback();
      setPlaying(false);
      setSourceMode(nextMode);
      saveReviewSourceMode(nextMode);
      if (nextMode === 'mine' && allMySubjects.length > 0) {
        const currentMine = allMySubjects.find((s) => `${s.kind}:${s.id}` === selectedKey);
        const target = currentMine ?? allMySubjects[0];
        const anchor = anchorTimestampFor(target);
        setSelectedKey(`${target.kind}:${target.id}`);
        setSymbol(subjectSymbol(target));
        setCursorTs(anchor);
        setFrameAnchorTs(anchor);
        setResetRangeNonce((n) => n + 1);
      } else if (nextMode === 'traders' && deliveries.length > 0) {
        const currentDel = deliveries.find((d) => `delivery:${d.id}` === selectedKey);
        const target = currentDel ?? deliveries[0];
        const anchor = toEpochSec(target.open_time) || Math.floor(Date.now() / 1000);
        setSelectedKey(`delivery:${target.id}`);
        setSymbol(target.symbol);
        setActiveTf(pickDeliveryTimeframe(target));
        setCursorTs(anchor);
        setFrameAnchorTs(anchor);
        setResetRangeNonce((n) => n + 1);
      }
    },
    [allMySubjects, deliveries, selectedKey, anchorTimestampFor, stopLifecyclePlayback],
  );

  // Unified cycle list based on active source mode (always matches visible filtered/sorted rail!)
  const activeCycleList = useMemo<ReviewTapeSubject[]>(() => {
    if (sourceMode === 'traders') {
      return filteredDeliveries.map((d) => ({ kind: 'delivery', id: d.id, delivery: d }));
    }
    return displayedMySubjects ?? filteredMySubjects;
  }, [sourceMode, filteredDeliveries, displayedMySubjects, filteredMySubjects]);

  const stepSubject = useCallback(
    (delta: -1 | 1) => {
      if (activeCycleList.length === 0) return;
      const idx = selectedSubject
        ? activeCycleList.findIndex(
            (s) => s.kind === selectedSubject.kind && s.id === selectedSubject.id,
          )
        : -1;
      const nextIdx =
        idx < 0
          ? 0
          : Math.max(0, Math.min(activeCycleList.length - 1, idx + delta));
      if (nextIdx === idx && idx >= 0) return;
      handleSelectSubject(activeCycleList[nextIdx]);
    },
    [activeCycleList, selectedSubject, handleSelectSubject],
  );

  const tfStepSec = TIMEFRAME_SECONDS[activeTf] ?? 900;
  const subjectMatchesSymbol =
    selectedSubject != null && sameSymbol(subjectSymbol(selectedSubject), symbol);
  const selectedBounds = useMemo(
    () =>
      subjectMatchesSymbol && selectedSubject
        ? subjectTimeBounds(selectedSubject, bootstrap)
        : { entrySec: 0, exitSec: 0 },
    [subjectMatchesSymbol, selectedSubject, bootstrap],
  );
  const activeDeliveryExchange = useMemo(
    () =>
      activeDelivery && sameSymbol(activeDelivery.symbol, symbol)
        ? resolveDeliveryMarketExchange(activeDelivery, activeTrader)
        : undefined,
    [activeDelivery, activeTrader, symbol],
  );
  const windowTag =
    subjectMatchesSymbol && selectedSubject && selectedBounds.entrySec > 0
      ? `subj:${selectedSubject.kind}:${selectedSubject.id}`
      : 'latest';
  const sliceKey = `${activeDeliveryExchange ?? ''}|${symbol}|${activeTf}|${windowTag}`;
  const fullBars = useMemo<Bar[]>(() => {
    if (barsSlice.key === sliceKey) return barsSlice.bars;
    return reviewBarCacheRef.current.get(sliceKey)?.bars ?? [];
  }, [barsSlice, sliceKey]);

  const isDeliveryCached = useCallback(
    (d: TraderDelivery): boolean => {
      // Touch cacheRev so dots react immediately after fetch/prefetch completes.
      void cacheRev;
      const ex = resolveDeliveryMarketExchange(d, activeTrader);
      const params = buildDeliveryWindowParams(d, pickDeliveryTimeframe(d), ex);
      return client.hasFreshBarWindow(params);
    },
    [client, cacheRev, activeTrader],
  );

  // Load market bars (LRU barWindowCache enabled for instant 0ms Review switching)
  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    if (prevProxyUrlRef.current !== bootstrap.status.proxy_url) {
      prevProxyUrlRef.current = bootstrap.status.proxy_url;
      reviewBarCacheRef.current.clear();
      btcAnchorCacheRef.current.clear();
    }
    reviewHistoryRef.current = { key: sliceKey, inFlight: false, exhausted: false };
    setLoadingMoreBars(false);
    setBarsErrorState(null);

    const t0 = performance.now();

    if (activeDelivery && sameSymbol(activeDelivery.symbol, symbol)) {
      const winParams = buildDeliveryWindowParams(
        activeDelivery,
        activeTf,
        activeDeliveryExchange,
      );
      const isWarm = client.hasFreshBarWindow(winParams);
      const cachedEntry = getReviewCachedBars(reviewBarCacheRef.current, sliceKey);
      const cachedSlice = cachedEntry?.bars;
      const entrySec = toEpochSec(activeDelivery.open_time);
      const exitSec =
        activeDelivery.close_time > 0
          ? Math.max(entrySec, toEpochSec(activeDelivery.close_time))
          : entrySec;
      const sliceCoversTrade =
        cachedSlice != null &&
        cachedSlice.length > 0 &&
        cachedSlice[0].time <= entrySec + tfStepSec &&
        cachedSlice[cachedSlice.length - 1].time >= exitSec - tfStepSec;

      if (sliceCoversTrade && cachedSlice) {
        setBarsSlice({ key: sliceKey, bars: cachedSlice });
        setBarsSourceInfo({
          key: sliceKey,
          source: cachedEntry?.source,
          fallbackFrom: cachedEntry?.fallbackFrom,
        });
        setBarsLoading(false);
        if (isWarm) {
          setLoadTiming({ key: sliceKey, ms: 0, fromCache: true });
          return () => {
            cancelled = true;
            ac.abort();
          };
        }
      } else if (!isWarm) {
        setBarsLoading(true);
      }

      client
        .getMarketBars({ ...winParams, useWindowCache: true, signal: ac.signal })
        .then((res) => {
          if (cancelled) return;
          const elapsed = Math.max(0, Math.round(performance.now() - t0));
          const bars = res.bars ?? [];
          if (bars.length < 2) reviewHistoryRef.current.exhausted = true;
          setReviewCachedBars(
            reviewBarCacheRef.current,
            sliceKey,
            bars,
            Date.now(),
            res.source,
            res.fallback_from,
          );
          setBarsSlice({ key: sliceKey, bars });
          setBarsSourceInfo({
            key: sliceKey,
            source: res.source,
            fallbackFrom: res.fallback_from,
          });
          setFullMetrics(res.metrics ?? []);
          setBarsLoading(false);
          setLoadTiming({ key: sliceKey, ms: isWarm ? 0 : elapsed, fromCache: isWarm });
          setCacheRev((v) => v + 1);

          if (bars.length > 0) {
            const minT = bars[0].time;
            const maxT = bars[bars.length - 1].time;
            setCursorTs((prev) => {
              if (prev <= 0 || prev < minT || prev > maxT) {
                if (entrySec >= minT && entrySec <= maxT) return entrySec;
                return hideFutureRef.current ? minT : maxT;
              }
              return prev;
            });
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setBarsLoading(false);
          setBarsErrorState({ raw: err instanceof Error ? err.message : null });
        });

      return () => {
        cancelled = true;
        ac.abort();
      };
    }

    // Standard user trade/position/ticket path (with TTL on |latest entries & window cache on backfill)
    const cachedEntry = getReviewCachedBars(
      reviewBarCacheRef.current,
      sliceKey,
      sliceKey.endsWith('|latest') ? REVIEW_LATEST_TTL_MS : undefined,
    );
    const cachedSlice = cachedEntry?.bars;
    if (cachedSlice && cachedSlice.length > 0) {
      setBarsSlice({ key: sliceKey, bars: cachedSlice });
      setBarsSourceInfo({
        key: sliceKey,
        source: cachedEntry?.source,
        fallbackFrom: cachedEntry?.fallbackFrom,
      });
      setBarsLoading(false);
    } else {
      setBarsLoading(true);
    }

    (async () => {
      try {
        let fromCache = false;
        let baseBars: Bar[] | undefined;
        let resolvedSource: string | undefined;
        let resolvedFallbackFrom: string | undefined;
        const sharedCached = client.getCachedBars(symbol, activeTf);
        if (
          sharedCached &&
          sharedCached.bars.length > 0 &&
          Date.now() - sharedCached.updatedAt < REVIEW_LATEST_TTL_MS
        ) {
          baseBars = sharedCached.bars;
          fromCache = true;
        }
        let latestMetrics: MetricsPoint[] = [];
        if (!baseBars || baseBars.length === 0) {
          const barsRes = await client.getMarketBars({
            symbol,
            tf: activeTf,
            limit: 800,
            useWindowCache: true,
            signal: ac.signal,
          });
          if (cancelled) return;
          baseBars = barsRes.bars ?? [];
          latestMetrics = barsRes.metrics ?? [];
          resolvedSource = barsRes.source;
          resolvedFallbackFrom = barsRes.fallback_from;
          if (baseBars.length > 0) {
            client.setCachedBars(symbol, activeTf, {
              bars: baseBars,
              marketCycle: barsRes.market_cycle ?? null,
              symbolCycle: barsRes.symbol_cycle ?? null,
              fullLoaded: true,
            });
          }
        }

        let finalBars = baseBars;
        if (
          selectedBounds.entrySec > 0 &&
          finalBars.length > 0 &&
          selectedBounds.entrySec < finalBars[0].time + 10 * tfStepSec
        ) {
          const targetEnd = Math.max(selectedBounds.exitSec, selectedBounds.entrySec);
          const histParams = {
            symbol,
            tf: activeTf,
            limit: 800,
            beforeTs: targetEnd + 200 * tfStepSec,
            includeCycle: false,
          };
          const histWarm = client.hasFreshBarWindow(histParams);
          const histRes = await client.getMarketBars({
            ...histParams,
            useWindowCache: true,
            signal: ac.signal,
          });
          if (cancelled) return;
          if ((histRes.bars?.length ?? 0) > 0) {
            finalBars = histRes.bars;
            resolvedSource = histRes.source;
            resolvedFallbackFrom = histRes.fallback_from;
          }
          fromCache = histWarm;
          setCacheRev((v) => v + 1);
        }

        if (finalBars.length < 2) {
          reviewHistoryRef.current.exhausted = true;
        }
        setReviewCachedBars(
          reviewBarCacheRef.current,
          sliceKey,
          finalBars,
          Date.now(),
          resolvedSource,
          resolvedFallbackFrom,
        );
        setBarsSlice({ key: sliceKey, bars: finalBars });
        setBarsSourceInfo({
          key: sliceKey,
          source: resolvedSource,
          fallbackFrom: resolvedFallbackFrom,
        });
        setFullMetrics(latestMetrics);
        setBarsLoading(false);
        const elapsed = Math.max(0, Math.round(performance.now() - t0));
        setLoadTiming({ key: sliceKey, ms: fromCache ? 0 : elapsed, fromCache });

        if (finalBars.length > 0) {
          const minT = finalBars[0].time;
          const maxT = finalBars[finalBars.length - 1].time;
          setCursorTs((prev) => {
            if (prev <= 0 || prev < minT || prev > maxT) {
              return selectedBounds.entrySec >= minT && selectedBounds.entrySec <= maxT
                ? selectedBounds.entrySec
                : maxT;
            }
            return prev;
          });
        }
      } catch (err) {
        if (cancelled) return;
        setBarsLoading(false);
        setBarsErrorState({ raw: err instanceof Error ? err.message : null });
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [
    client,
    bootstrap.status.proxy_url,
    symbol,
    activeTf,
    sliceKey,
    activeDelivery,
    activeDeliveryExchange,
    selectedBounds.entrySec,
    selectedBounds.exitSec,
    tfStepSec,
  ]);

  // Non-blocking entry-time BTC 1h/4h anchor (strictly closed bars before open_time, zero lookahead)
  const btcAnchorKey = useMemo(() => {
    if (!activeDelivery || !subjectMatchesSymbol) return '';
    if (baseCoin(activeDelivery.symbol).toUpperCase() === 'BTC') return '';
    const openSec = toEpochSec(activeDelivery.open_time);
    if (openSec <= 0) return '';
    const hourBucket = Math.floor(openSec / 3600) * 3600;
    return `${activeDeliveryExchange ?? ''}|${hourBucket}`;
  }, [activeDelivery, subjectMatchesSymbol, activeDeliveryExchange]);

  useEffect(() => {
    if (!btcAnchorKey) return;
    const hit = btcAnchorCacheRef.current.get(btcAnchorKey);
    if (hit !== undefined) {
      if (hit) {
        setBtcAnchorState({ key: btcAnchorKey, data: hit });
      }
      return;
    }
    const sep = btcAnchorKey.indexOf('|');
    const ex = sep > 0 ? btcAnchorKey.slice(0, sep) : undefined;
    const hourBucket = Number(btcAnchorKey.slice(sep + 1));
    if (!Number.isFinite(hourBucket) || hourBucket <= 0) return;

    const ac = new AbortController();
    let cancelled = false;
    client
      .getMarketBars({
        symbol: 'BTC/USDT:USDT',
        tf: '1h',
        limit: 8,
        beforeTs: hourBucket + 3600,
        includeCycle: false,
        exchange: ex || undefined,
        useWindowCache: true,
        signal: ac.signal,
      })
      .then((res) => {
        if (cancelled) return;
        const closed = (res.bars ?? []).filter((b) => b.time + 3600 <= hourBucket);
        const last = closed[closed.length - 1];
        if (!last || last.open <= 0) {
          btcAnchorCacheRef.current.set(btcAnchorKey, null);
          return;
        }
        const ret1hPct = ((last.close - last.open) / last.open) * 100;
        const ref4h = closed.length >= 4 ? closed[closed.length - 4] : null;
        const ret4hPct =
          ref4h && ref4h.open > 0 ? ((last.close - ref4h.open) / ref4h.open) * 100 : null;
        const data: BtcAnchorData = { ret1hPct, ret4hPct };
        btcAnchorCacheRef.current.set(btcAnchorKey, data);
        while (btcAnchorCacheRef.current.size > MAX_BTC_ANCHOR_CACHE) {
          const oldest = btcAnchorCacheRef.current.keys().next().value;
          if (oldest === undefined) break;
          btcAnchorCacheRef.current.delete(oldest);
        }
        setBtcAnchorState({ key: btcAnchorKey, data });
      })
      .catch(() => {
        // Non-blocking context strip: ignore anchor fetch failures silently.
      });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, btcAnchorKey]);

  // Non-blocking idle adjacent-delivery prefetch (follows active filtered/sorted queue!)
  useEffect(() => {
    const queueList = filteredDeliveries.length > 0 ? filteredDeliveries : deliveries;
    if (sourceMode !== 'traders' || queueList.length < 2) return;
    const activeIdx = activeDelivery
      ? queueList.findIndex((d) => d.id === activeDelivery.id)
      : 0;
    const neighborOffsets = [1, -1, 2];
    const queue = neighborOffsets
      .map((off) => queueList[activeIdx + off])
      .filter((d): d is TraderDelivery => Boolean(d))
      .map((d) =>
        buildDeliveryWindowParams(
          d,
          pickDeliveryTimeframe(d),
          resolveDeliveryMarketExchange(d, activeTrader),
        ),
      )
      .filter((p) => !client.hasFreshBarWindow(p));
    if (queue.length === 0) return;

    const ac = new AbortController();
    let cancelled = false;
    const runPrefetch = async () => {
      for (const params of queue) {
        if (cancelled || ac.signal.aborted) break;
        if (client.hasFreshBarWindow(params)) continue;
        try {
          await client.getMarketBars({ ...params, useWindowCache: true, signal: ac.signal });
          if (!cancelled) setCacheRev((v) => v + 1);
        } catch {
          // Ignore prefetch failure silently.
        }
      }
    };

    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(() => void runPrefetch(), { timeout: 600 });
      return () => {
        cancelled = true;
        ac.abort();
        w.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(() => void runPrefetch(), 180);
    return () => {
      cancelled = true;
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [client, sourceMode, filteredDeliveries, deliveries, activeDelivery, activeTrader]);

  // Load drawings only when symbol changes (never on timeframe switch)
  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    setSessionDrawingIds((prev) => (prev.size === 0 ? prev : new Set()));
    client
      .getDrawings(symbol, ac.signal)
      .then((drawList) => {
        if (!cancelled) setFullDrawings(drawList);
      })
      .catch(() => {
        if (!cancelled) setFullDrawings([]);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, symbol]);

  const handleLoadMoreHistory = useCallback(
    (oldestTimeSec: number) => {
      if (hideFuture || oldestTimeSec <= 0) return;
      if (reviewHistoryRef.current.key !== sliceKey) {
        reviewHistoryRef.current = { key: sliceKey, inFlight: false, exhausted: false };
      }
      if (reviewHistoryRef.current.inFlight || reviewHistoryRef.current.exhausted) {
        return;
      }
      reviewHistoryRef.current.inFlight = true;
      setLoadingMoreBars(true);
      client
        .getMarketBars({
          symbol,
          tf: activeTf,
          limit: 800,
          beforeTs: oldestTimeSec,
          includeCycle: false,
          exchange: activeDeliveryExchange,
          useWindowCache: true,
        })
        .then((res) => {
          if (reviewHistoryRef.current.key !== sliceKey) return;
          const older = (res.bars ?? []).filter((b) => b.time < oldestTimeSec);
          if (older.length < 2) {
            reviewHistoryRef.current.exhausted = true;
          }
          if (older.length > 0) {
            setBarsSlice((prev) => {
              const existingEntry = reviewBarCacheRef.current.get(sliceKey);
              const curBars =
                prev.key === sliceKey ? prev.bars : (existingEntry?.bars ?? []);
              const byTime = new Map<number, Bar>();
              for (const b of older) byTime.set(b.time, b);
              for (const b of curBars) byTime.set(b.time, b);
              const nextBars = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
              setReviewCachedBars(
                reviewBarCacheRef.current,
                sliceKey,
                nextBars,
                existingEntry?.updatedAt,
                existingEntry?.source,
                existingEntry?.fallbackFrom,
              );
              return { key: sliceKey, bars: nextBars };
            });
          }
        })
        .catch(() => {
          // Ignore transient pagination error.
        })
        .finally(() => {
          if (reviewHistoryRef.current.key === sliceKey) {
            reviewHistoryRef.current.inFlight = false;
            setLoadingMoreBars(false);
          }
        });
    },
    [client, hideFuture, symbol, activeTf, sliceKey, activeDeliveryExchange],
  );

  // Replay uses 0ms local slicing from fullBars/fullDrawings/subject fills — no per-tick getReplayState calls.
  const minCursorTs = fullBars[0]?.time ?? Math.max(0, cursorTs - 86400);
  const maxCursorTs =
    fullBars[fullBars.length - 1]?.time ?? Math.floor(Date.now() / 1000);

  const hasClosedExit =
    activeDelivery != null
      ? toEpochSec(activeDelivery.close_time) > 0
      : selectedSubject?.kind === 'trade'
        ? selectedSubject.trade.exit_time_ms > 0
        : selectedBounds.exitSec > selectedBounds.entrySec;

  const canPlayLifecycle =
    subjectMatchesSymbol &&
    fullBars.length > 0 &&
    selectedBounds.entrySec > 0 &&
    hasClosedExit &&
    selectedBounds.exitSec >= selectedBounds.entrySec;

  const handleToggleLifecyclePlay = useCallback(() => {
    if (!canPlayLifecycle) return;
    if (lifecycleActive) {
      if (playing) {
        setPlaying(false);
        return;
      }
      if (cursorTsRef.current < lifecycleRef.current.endTs) {
        setHideFuture(true);
        setPlaying(true);
        return;
      }
    }
    if (lifecyclePauseTimerRef.current != null) {
      window.clearTimeout(lifecyclePauseTimerRef.current);
      lifecyclePauseTimerRef.current = null;
    }
    const startTs = Math.max(minCursorTs, selectedBounds.entrySec - 12 * tfStepSec);
    const effectiveExitTs = Math.max(selectedBounds.exitSec, selectedBounds.entrySec + tfStepSec);
    const endTs = Math.min(maxCursorTs, effectiveExitTs + 12 * tfStepSec);
    lifecycleRef.current = {
      active: true,
      entrySec: selectedBounds.entrySec,
      exitSec: effectiveExitTs,
      endTs,
      pausedEntry: false,
      pausedExit: false,
    };
    setLifecycleActive(true);
    setHideFuture(true);
    setStoryboardAct('before');
    setCursorTs(startTs);
    setPlaying(true);
  }, [
    canPlayLifecycle,
    lifecycleActive,
    playing,
    minCursorTs,
    maxCursorTs,
    selectedBounds.entrySec,
    selectedBounds.exitSec,
    tfStepSec,
  ]);

  const stepCursor = useCallback(
    (delta: 1 | -1) => {
      stopLifecyclePlayback();
      if (!hideFuture) setHideFuture(true);
      setCursorTs((prev) => {
        const next = prev + delta * stepBars * tfStepSec;
        return Math.max(minCursorTs, Math.min(maxCursorTs, next));
      });
    },
    [hideFuture, stepBars, tfStepSec, minCursorTs, maxCursorTs, stopLifecyclePlayback],
  );

  // Playback timer (supports smooth 0.5-10x speed and guided lifecycle micro-pauses)
  useEffect(() => {
    if (!playing) {
      if (lifecyclePauseTimerRef.current != null) {
        window.clearTimeout(lifecyclePauseTimerRef.current);
        lifecyclePauseTimerRef.current = null;
      }
      return;
    }
    const intervalMs = Math.max(50, Math.round(800 / Math.max(0.5, playSpeed)));
    const id = window.setInterval(() => {
      if (lifecyclePauseTimerRef.current != null) return;
      const lc = lifecycleRef.current;
      if (lc.active) {
        const prev = cursorTsRef.current;
        const next = prev + tfStepSec;
        if (!lc.pausedEntry && lc.entrySec > 0 && prev < lc.entrySec && next >= lc.entrySec) {
          lc.pausedEntry = true;
          setCursorTs(lc.entrySec);
          lifecyclePauseTimerRef.current = window.setTimeout(() => {
            lifecyclePauseTimerRef.current = null;
          }, 400);
          return;
        }
        if (!lc.pausedExit && lc.exitSec > lc.entrySec && prev < lc.exitSec && next >= lc.exitSec) {
          lc.pausedExit = true;
          setCursorTs(lc.exitSec);
          lifecyclePauseTimerRef.current = window.setTimeout(() => {
            lifecyclePauseTimerRef.current = null;
          }, 400);
          return;
        }
        if (next >= lc.endTs) {
          setCursorTs(lc.endTs);
          lc.active = false;
          setLifecycleActive(false);
          setPlaying(false);
          setStoryboardAct('reveal');
          setHideFuture(false);
          return;
        }
        setCursorTs(next);
        return;
      }
      setCursorTs((prev) => {
        const next = prev + stepBars * tfStepSec;
        if (next >= maxCursorTs) {
          setPlaying(false);
          return maxCursorTs;
        }
        return next;
      });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [playing, playSpeed, stepBars, tfStepSec, maxCursorTs]);

  // Anomaly jump timestamps (`a` prev / `n` next)
  const symbolAnomalyTimes = useMemo(() => {
    if (isDeliverySubject) return [];
    const times = new Set<number>();
    for (const a of bootstrap.anomalies) {
      if (sameSymbol(a.symbol, symbol)) times.add(a.timestamp);
    }
    for (const b of bootstrap.tickets) {
      if (sameSymbol(b.ticket.symbol, symbol) && b.ticket.signal_at > 0) {
        times.add(b.ticket.signal_at);
      }
    }
    return [...times].sort((a, b) => a - b);
  }, [bootstrap.anomalies, bootstrap.tickets, symbol, isDeliverySubject]);

  const jumpAnomaly = useCallback(
    (dir: -1 | 1) => {
      if (symbolAnomalyTimes.length === 0) return;
      if (!hideFuture) setHideFuture(true);
      if (dir === -1) {
        const prev = [...symbolAnomalyTimes]
          .reverse()
          .find((ts) => ts < cursorTs - 1);
        if (prev != null) setCursorTs(prev);
      } else {
        const next = symbolAnomalyTimes.find((ts) => ts > cursorTs + 1);
        if (next != null) setCursorTs(next);
      }
    },
    [symbolAnomalyTimes, cursorTs, hideFuture],
  );

  const handleToggleHideFuture = useCallback(() => {
    stopLifecyclePlayback();
    setPlaying(false);
    setHideFuture((prev) => {
      const next = !prev;
      if (next) {
        setStoryboardAct('before');
        if (fullBars.length > 0) {
          const minT = fullBars[0].time;
          const maxT = fullBars[fullBars.length - 1].time;
          if (selectedBounds.entrySec >= minT && selectedBounds.entrySec <= maxT) {
            if (cursorTs >= maxT - tfStepSec || cursorTs < minT) {
              setCursorTs(selectedBounds.entrySec);
              setFrameAnchorTs(selectedBounds.entrySec);
            } else {
              setFrameAnchorTs(cursorTs);
            }
          } else if (fullBars.length > 60 && cursorTs >= maxT - tfStepSec) {
            const fallbackTs = fullBars[Math.max(0, fullBars.length - 60)].time;
            setCursorTs(fallbackTs);
            setFrameAnchorTs(fallbackTs);
          } else {
            setFrameAnchorTs(cursorTs);
          }
        } else {
          setFrameAnchorTs(cursorTs);
        }
      } else {
        setStoryboardAct('reveal');
      }
      setResetRangeNonce((n) => n + 1);
      return next;
    });
  }, [fullBars, cursorTs, tfStepSec, selectedBounds.entrySec, stopLifecyclePlayback]);

  const handleSelectStoryboardAct = useCallback(
    (nextAct: StoryboardAct) => {
      if (!activeDelivery) return;
      stopLifecyclePlayback();
      setPlaying(false);
      setStoryboardAct(nextAct);
      const openSec = toEpochSec(activeDelivery.open_time);
      const closeSec = toEpochSec(activeDelivery.close_time);
      if (nextAct === 'before') {
        const ts = openSec > 0 ? openSec : Math.floor(Date.now() / 1000);
        setHideFuture(true);
        setCursorTs(ts);
        setFrameAnchorTs(ts);
        setResetRangeNonce((n) => n + 1);
        return;
      }
      if (nextAct === 'during') {
        const metrics = computeDeliveryMetrics(activeDelivery, 0, tfStepSec);
        setHideFuture(true);
        setCursorTs(metrics.midpointTs);
        setFrameAnchorTs(metrics.midpointTs);
        setResetRangeNonce((n) => n + 1);
        return;
      }
      const revealTs = closeSec > 0 ? closeSec : openSec;
      setHideFuture(false);
      setCursorTs(revealTs);
      setFrameAnchorTs(revealTs);
      setResetRangeNonce((n) => n + 1);
    },
    [activeDelivery, tfStepSec, stopLifecyclePlayback],
  );

  const handleJumpToTs = useCallback(
    (targetSec: number) => {
      if (targetSec <= 0) return;
      stopLifecyclePlayback();
      setPlaying(false);
      setHideFuture(true);
      const clamped = Math.max(minCursorTs, Math.min(maxCursorTs, targetSec));
      setCursorTs(clamped);
      setFrameAnchorTs(clamped);
      setResetRangeNonce((n) => n + 1);
    },
    [minCursorTs, maxCursorTs, stopLifecyclePlayback],
  );

  const handleJumpEntry = useCallback(() => {
    if (selectedBounds.entrySec <= 0 || fullBars.length === 0) return;
    handleJumpToTs(selectedBounds.entrySec);
  }, [selectedBounds.entrySec, fullBars.length, handleJumpToTs]);

  const handleJumpExit = useCallback(() => {
    if (fullBars.length === 0) return;
    if (selectedBounds.exitSec < selectedBounds.entrySec || !hasClosedExit) return;
    const isMaskedNow =
      (activeDelivery != null &&
        isDeliveryOutcomeMasked(activeDelivery, hideFutureRef.current, cursorTsRef.current)) ||
      (selectedSubject?.kind === 'trade' &&
        hideFutureRef.current &&
        selectedBounds.exitSec > selectedBounds.entrySec &&
        cursorTsRef.current < selectedBounds.exitSec);
    if (isMaskedNow) return;
    stopLifecyclePlayback();
    setPlaying(false);
    const clamped = Math.max(minCursorTs, Math.min(maxCursorTs, selectedBounds.exitSec));
    setCursorTs(clamped);
    setFrameAnchorTs(clamped);
    setResetRangeNonce((n) => n + 1);
  }, [
    fullBars.length,
    selectedBounds.entrySec,
    selectedBounds.exitSec,
    hasClosedExit,
    activeDelivery,
    selectedSubject,
    stopLifecyclePlayback,
    minCursorTs,
    maxCursorTs,
  ]);

  const handleResetRange = useCallback(() => {
    setFrameAnchorTs(cursorTsRef.current);
    setResetRangeNonce((n) => n + 1);
  }, []);

  // Hotkeys: J/K/Up/Down cycle, [ collapse rail, 1/2/3 storyboard act, E/X/R jump & reset, Space play/pause, Left/Right step, a/n anomaly
  const replayKeyRef = useRef({
    playing,
    hideFuture,
    stepCursor,
    jumpAnomaly,
    stepSubject,
    eventsPanelOpen,
    railOpen,
    campaignModalOpen,
    isDeliverySubject,
    selectAct: handleSelectStoryboardAct,
    jumpEntry: handleJumpEntry,
    jumpExit: handleJumpExit,
    resetRange: handleResetRange,
  });
  replayKeyRef.current = {
    playing,
    hideFuture,
    stepCursor,
    jumpAnomaly,
    stepSubject,
    eventsPanelOpen,
    railOpen,
    campaignModalOpen,
    isDeliverySubject,
    selectAct: handleSelectStoryboardAct,
    jumpEntry: handleJumpEntry,
    jumpExit: handleJumpExit,
    resetRange: handleResetRange,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (replayKeyRef.current.eventsPanelOpen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setEventsPanelOpen(false);
        } else if (replayKeyRef.current.campaignModalOpen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setCampaignModalOpen(false);
        } else if (replayKeyRef.current.railOpen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setRailOpen(false);
        }
        return;
      }
      if (isEditableTarget(e.target)) return;

      if (replayKeyRef.current.isDeliverySubject) {
        if (e.key === '1') {
          e.preventDefault();
          replayKeyRef.current.selectAct('before');
          return;
        }
        if (e.key === '2') {
          e.preventDefault();
          replayKeyRef.current.selectAct('during');
          return;
        }
        if (e.key === '3') {
          e.preventDefault();
          replayKeyRef.current.selectAct('reveal');
          return;
        }
      }

      const lower = e.key.toLowerCase();
      if (lower === 'e') {
        e.preventDefault();
        replayKeyRef.current.jumpEntry();
        return;
      }
      if (lower === 'x') {
        e.preventDefault();
        replayKeyRef.current.jumpExit();
        return;
      }
      if (lower === 'r') {
        e.preventDefault();
        replayKeyRef.current.resetRange();
        return;
      }
      if (e.key === '[') {
        e.preventDefault();
        setRailOpen((v) => !v);
        return;
      }
      if (lower === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        replayKeyRef.current.stepSubject(1);
        return;
      }
      if (lower === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        replayKeyRef.current.stepSubject(-1);
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        if (!replayKeyRef.current.hideFuture) {
          setHideFuture(true);
        }
        setPlaying((p) => !p);
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        replayKeyRef.current.stepCursor(-1);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        replayKeyRef.current.stepCursor(1);
        return;
      }
      if (lower === 'a') {
        e.preventDefault();
        replayKeyRef.current.jumpAnomaly(-1);
        return;
      }
      if (lower === 'n') {
        e.preventDefault();
        replayKeyRef.current.jumpAnomaly(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // Zero-lookahead visible data passed to KairosChart (strictly closed bars: b.time + tfStepSec <= cursorTs)
  const chartBars = useMemo<Bar[]>(() => {
    if (!hideFuture) return fullBars;
    return fullBars.filter((b) => b.time + tfStepSec <= cursorTs);
  }, [hideFuture, fullBars, cursorTs, tfStepSec]);

  const chartDrawings = useMemo<ChartDrawingItem[]>(() => {
    if (!hideFuture) return fullDrawings;
    return filterBlindReviewDrawings(fullDrawings, cursorTs, sessionDrawingIds);
  }, [hideFuture, fullDrawings, cursorTs, sessionDrawingIds]);

  const activeFills = useMemo<TradeFillItem[]>(() => {
    if (!subjectMatchesSymbol || chartBars.length === 0 || isDeliverySubject) return [];
    let baseFills: TradeFillItem[] = [];
    if (selectedSubject?.kind === 'ticket') {
      baseFills =
        selectedSubject.bundle.fills ?? selectedSubject.bundle.linked_trade?.fills ?? [];
    } else if (selectedSubject?.kind === 'trade') {
      baseFills = selectedSubject.trade.fills ?? [];
    } else if (selectedSubject?.kind === 'position') {
      baseFills = findMatchingOpenTrade(bootstrap, selectedSubject.position)?.fills ?? [];
    }
    if (hideFuture) {
      return baseFills.filter((f) => Math.floor(f.time_ms / 1000) <= cursorTs);
    }
    return baseFills;
  }, [
    hideFuture,
    cursorTs,
    selectedSubject,
    subjectMatchesSymbol,
    chartBars.length,
    bootstrap,
    isDeliverySubject,
  ]);

  const futureCount = useMemo(() => {
    if (!hideFuture || fullBars.length === 0) return null;
    return { shown: chartBars.length, total: fullBars.length };
  }, [hideFuture, fullBars.length, chartBars.length]);

  const deliveryOutcomeMasked =
    activeDelivery != null && isDeliveryOutcomeMasked(activeDelivery, hideFuture, cursorTs);

  const tradeOutcomeMasked =
    selectedSubject?.kind === 'trade' &&
    hideFuture &&
    selectedBounds.exitSec > selectedBounds.entrySec &&
    cursorTs < selectedBounds.exitSec;

  const subjectPreEntryMasked =
    hideFuture && selectedBounds.entrySec > 0 && cursorTs < selectedBounds.entrySec;

  const effectiveStoryboardAct: StoryboardAct = activeDelivery
    ? resolveEffectiveStoryboardAct(activeDelivery, hideFuture, cursorTs, storyboardAct)
    : 'reveal';

  const liveFloatingPnl = useMemo(() => {
    if (!hideFuture || !subjectMatchesSymbol || chartBars.length === 0) return null;
    const lastBar = chartBars[chartBars.length - 1];
    if (!lastBar || lastBar.close <= 0) return null;
    if (activeDelivery) {
      const openSec = toEpochSec(activeDelivery.open_time);
      const closeSec = toEpochSec(activeDelivery.close_time);
      if (openSec <= 0 || cursorTs < openSec) return null;
      if (closeSec > openSec && cursorTs >= closeSec) return null;
      if (closeSec > 0 && closeSec <= openSec && cursorTs >= openSec + 60) return null;
      return computeFloatingPnl({
        side: activeDelivery.side,
        entryPrice: activeDelivery.entry_price,
        markClose: lastBar.close,
        leverage: activeDelivery.leverage,
      });
    }
    if (selectedSubject?.kind === 'trade' && selectedSubject.trade.status !== 'open') {
      const tr = selectedSubject.trade;
      const entrySec = Math.floor(tr.entry_time_ms / 1000);
      const exitSec = Math.floor(tr.exit_time_ms / 1000);
      if (entrySec <= 0 || cursorTs < entrySec) return null;
      if (exitSec > entrySec && cursorTs >= exitSec) return null;
      const notional = Math.abs(tr.entry_price * tr.qty);
      const margin = tr.margin > 0 ? tr.margin : notional / Math.max(1, tr.leverage);
      return computeFloatingPnl({
        side: tr.direction === 'short' || tr.direction === 'down' ? 'short' : 'long',
        entryPrice: tr.entry_price,
        markClose: lastBar.close,
        leverage: tr.leverage,
        marginUsd: margin,
        qty: tr.qty,
      });
    }
    return null;
  }, [hideFuture, subjectMatchesSymbol, chartBars, activeDelivery, selectedSubject, cursorTs]);

  const reviewPriceLines = useMemo<ChartPriceLineSpec[]>(() => {
    if (!selectedSubject || !subjectMatchesSymbol || chartBars.length === 0) return [];
    const lines: ChartPriceLineSpec[] = [];
    if (selectedSubject.kind === 'delivery') {
      const d = selectedSubject.delivery;
      const openSec = toEpochSec(d.open_time);
      const closeSec = toEpochSec(d.close_time);
      const isShort = d.side === 'short';
      const entryColor = isShort ? 'var(--candle-bear)' : 'var(--candle-bull)';
      const outcomeColor = d.realized_pnl >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)';
      if (d.entry_price > 0 && (!hideFuture || openSec <= cursorTs)) {
        lines.push({
          id: 'entry',
          price: d.entry_price,
          title: t('review.priceLine.entry'),
          color: entryColor,
        });
      }
      if (d.exit_price > 0 && closeSec > 0 && !deliveryOutcomeMasked) {
        lines.push({
          id: 'exit',
          price: d.exit_price,
          title: t('review.priceLine.exit'),
          color: outcomeColor,
          dashed: true,
        });
      }
    } else if (selectedSubject.kind === 'ticket') {
      if (hideFuture && selectedBounds.entrySec > cursorTs) return lines;
      const ticket = selectedSubject.bundle.ticket;
      const entry =
        selectedSubject.bundle.decision?.planned_entry ?? ticket.risk_plan.entry_price;
      if (entry > 0) {
        lines.push({
          id: 'entry',
          price: entry,
          title: t('review.priceLine.entry'),
          color: '#D97757',
          draggable: false,
        });
      }
      const stopVal =
        selectedSubject.bundle.decision?.planned_stop ?? ticket.risk_plan.stop_price;
      if (stopVal != null && stopVal > 0) {
        const stopPct = entry > 0 ? ((stopVal - entry) / entry) * 100 : null;
        lines.push({
          id: 'stop',
          price: stopVal,
          title:
            stopPct != null
              ? `${t('review.priceLine.stop')} ${fmtPctPoints(stopPct)}`
              : t('review.priceLine.stop'),
          color: '#B85450',
          dashed: true,
          draggable: false,
        });
      }
    } else if (selectedSubject.kind === 'trade') {
      const tr = selectedSubject.trade;
      const isShort = tr.direction === 'short' || tr.direction === 'down';
      const entryColor = isShort ? 'var(--candle-bear)' : 'var(--candle-bull)';
      const outcomeColor = tr.net_pnl >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)';
      if (tr.entry_price > 0 && (!hideFuture || selectedBounds.entrySec <= cursorTs)) {
        lines.push({
          id: 'entry',
          price: tr.entry_price,
          title: t('review.priceLine.entry'),
          color: entryColor,
        });
      }
      if (tr.exit_price > 0 && (!hideFuture || tr.exit_time_ms / 1000 <= cursorTs)) {
        lines.push({
          id: 'exit',
          price: tr.exit_price,
          title: t('review.priceLine.exit'),
          color: outcomeColor,
          dashed: true,
        });
      }
      if (
        tr.status === 'open' &&
        tr.liq_price > 0 &&
        (!hideFuture || selectedBounds.entrySec <= cursorTs)
      ) {
        lines.push({
          id: 'liq',
          price: tr.liq_price,
          title: t('review.priceLine.liq'),
          color: '#D49B4B',
          dashed: true,
        });
      }
      if (tr.linked_ticket_id && (!hideFuture || selectedBounds.entrySec <= cursorTs)) {
        const linkedBundle = bootstrap.tickets.find(
          (b) => b.ticket.id === tr.linked_ticket_id,
        );
        if (linkedBundle) {
          const plannedEntry =
            linkedBundle.decision?.planned_entry ?? linkedBundle.ticket.risk_plan.entry_price;
          const plannedStop =
            linkedBundle.decision?.planned_stop ?? linkedBundle.ticket.risk_plan.stop_price;
          if (plannedEntry != null && plannedEntry > 0) {
            lines.push({
              id: 'planned_entry',
              price: plannedEntry,
              title: t('review.priceLine.plannedEntry'),
              color: '#D97757',
              dashed: true,
              draggable: false,
            });
          }
          if (plannedStop != null && plannedStop > 0) {
            const refEntry = tr.entry_price > 0 ? tr.entry_price : plannedEntry ?? 0;
            const stopPct = refEntry > 0 ? ((plannedStop - refEntry) / refEntry) * 100 : null;
            lines.push({
              id: 'planned_stop',
              price: plannedStop,
              title:
                stopPct != null
                  ? `${t('review.priceLine.plannedStop')} ${fmtPctPoints(stopPct)}`
                  : t('review.priceLine.plannedStop'),
              color: '#B85450',
              dashed: true,
              draggable: false,
            });
          }
        }
      }
    } else if (selectedSubject.kind === 'position') {
      if (hideFuture && selectedBounds.entrySec > cursorTs) return lines;
      const pos = selectedSubject.position;
      if (pos.entry_price > 0) {
        lines.push({
          id: 'entry',
          price: pos.entry_price,
          title: t('review.priceLine.avg'),
          color: '#D97757',
        });
      }
      if (pos.stop_loss != null && pos.stop_loss > 0) {
        const slPct = pos.entry_price > 0 ? ((pos.stop_loss - pos.entry_price) / pos.entry_price) * 100 : null;
        lines.push({
          id: 'stop',
          price: pos.stop_loss,
          title:
            slPct != null
              ? `${t('review.priceLine.stop')} ${fmtPctPoints(slPct)}`
              : t('review.priceLine.stop'),
          color: '#B85450',
          dashed: true,
        });
      }
      if (pos.take_profit != null && pos.take_profit > 0) {
        const tpPct = pos.entry_price > 0 ? ((pos.take_profit - pos.entry_price) / pos.entry_price) * 100 : null;
        lines.push({
          id: 'tp',
          price: pos.take_profit,
          title:
            tpPct != null
              ? `${t('review.priceLine.takeProfit')} ${fmtPctPoints(tpPct)}`
              : t('review.priceLine.takeProfit'),
          color: '#5D9670',
          dashed: true,
        });
      }
      if (pos.liq_price > 0) {
        const liqPct = pos.entry_price > 0 ? ((pos.liq_price - pos.entry_price) / pos.entry_price) * 100 : null;
        lines.push({
          id: 'liq',
          price: pos.liq_price,
          title:
            liqPct != null
              ? `${t('review.priceLine.liq')} ${fmtPctPoints(liqPct)}`
              : t('review.priceLine.liq'),
          color: '#D49B4B',
          dashed: true,
        });
      }
      if (pos.linked_ticket_id) {
        const linkedBundle = bootstrap.tickets.find(
          (b) => b.ticket.id === pos.linked_ticket_id,
        );
        if (linkedBundle) {
          const plannedEntry =
            linkedBundle.decision?.planned_entry ?? linkedBundle.ticket.risk_plan.entry_price;
          const plannedStop =
            linkedBundle.decision?.planned_stop ?? linkedBundle.ticket.risk_plan.stop_price;
          if (plannedEntry != null && plannedEntry > 0) {
            lines.push({
              id: 'planned_entry',
              price: plannedEntry,
              title: t('review.priceLine.plannedEntry'),
              color: '#D97757',
              dashed: true,
              draggable: false,
            });
          }
          if (plannedStop != null && plannedStop > 0) {
            const refEntry = pos.entry_price > 0 ? pos.entry_price : plannedEntry ?? 0;
            const stopPct = refEntry > 0 ? ((plannedStop - refEntry) / refEntry) * 100 : null;
            lines.push({
              id: 'planned_stop',
              price: plannedStop,
              title:
                stopPct != null
                  ? `${t('review.priceLine.plannedStop')} ${fmtPctPoints(stopPct)}`
                  : t('review.priceLine.plannedStop'),
              color: '#B85450',
              dashed: true,
              draggable: false,
            });
          }
        }
      }
    }
    return lines;
  }, [
    selectedSubject,
    subjectMatchesSymbol,
    chartBars.length,
    selectedBounds.entrySec,
    hideFuture,
    cursorTs,
    deliveryOutcomeMasked,
    bootstrap.tickets,
    t,
  ]);

  const reviewTradeSegment = useMemo<ChartTradeSegmentInput | null>(() => {
    if (!selectedSubject || !subjectMatchesSymbol || chartBars.length === 0) return null;
    if (hideFuture && selectedBounds.entrySec > cursorTs) return null;
    if (selectedSubject.kind === 'delivery') {
      const d = selectedSubject.delivery;
      if (d.entry_price <= 0 || selectedBounds.entrySec <= 0) return null;
      const isShort = d.side === 'short';
      const showExit =
        d.exit_price > 0 &&
        toEpochSec(d.close_time) > 0 &&
        selectedBounds.exitSec >= selectedBounds.entrySec &&
        !deliveryOutcomeMasked;
      const openTag = isShort ? t('review.study.openShort') : t('review.study.openLong');
      const levTag = d.leverage > 0 ? ` ${Math.round(d.leverage)}x` : '';
      const dirSym = isShort ? '▼' : '▲';
      const exitTag = d.realized_pnl >= 0 ? t('review.study.closeWin') : t('review.study.closeLoss');
      const trimPrice = (p: number) => fmtPrice(p).replace(/\.00$/, '');
      return {
        entryTime: selectedBounds.entrySec,
        entryPrice: d.entry_price,
        exitTime: showExit ? selectedBounds.exitSec : null,
        exitPrice: showExit ? d.exit_price : null,
        profitable: showExit ? d.realized_pnl >= 0 : undefined,
        side: d.side,
        roiPct: showExit ? d.roi_pct : null,
        entryLabel: `${dirSym} ${openTag}${levTag} · ${trimPrice(d.entry_price)}`,
        exitLabel: showExit
          ? `${exitTag} ${fmtPctPoints(d.roi_pct, 1)} · ${trimPrice(d.exit_price)}`
          : undefined,
      };
    }
    if (selectedSubject.kind === 'trade') {
      const tr = selectedSubject.trade;
      if (tr.entry_price <= 0 || selectedBounds.entrySec <= 0) return null;
      const isShort = tr.direction === 'short' || tr.direction === 'down';
      const side: 'long' | 'short' = isShort ? 'short' : 'long';
      const showExit =
        tr.exit_price > 0 &&
        selectedBounds.exitSec > 0 &&
        (!hideFuture || selectedBounds.exitSec <= cursorTs);
      const notional = Math.abs(tr.entry_price * tr.qty);
      const margin = tr.margin > 0 ? tr.margin : notional / Math.max(1, tr.leverage);
      const roiPct = showExit && margin > 0 ? (tr.net_pnl / margin) * 100 : null;
      const openTag = isShort ? t('review.study.openShort') : t('review.study.openLong');
      const levTag = tr.leverage > 0 ? ` ${Math.round(tr.leverage)}x` : '';
      const dirSym = isShort ? '▼' : '▲';
      const exitTag = tr.net_pnl >= 0 ? t('review.study.closeWin') : t('review.study.closeLoss');
      const trimPrice = (p: number) => fmtPrice(p).replace(/\.00$/, '');
      return {
        entryTime: selectedBounds.entrySec,
        entryPrice: tr.entry_price,
        exitTime: showExit ? selectedBounds.exitSec : null,
        exitPrice: showExit ? tr.exit_price : null,
        profitable: showExit ? tr.net_pnl >= 0 : undefined,
        side,
        roiPct,
        entryLabel: `${dirSym} ${openTag}${levTag} · ${trimPrice(tr.entry_price)}`,
        exitLabel:
          showExit && roiPct != null
            ? `${exitTag} ${fmtPctPoints(roiPct, 1)} · ${trimPrice(tr.exit_price)}`
            : showExit
              ? `${exitTag} · ${trimPrice(tr.exit_price)}`
              : undefined,
      };
    }
    return null;
  }, [
    selectedSubject,
    subjectMatchesSymbol,
    chartBars.length,
    selectedBounds.entrySec,
    selectedBounds.exitSec,
    hideFuture,
    cursorTs,
    deliveryOutcomeMasked,
    t,
  ]);

  const symbolDeliveries = useMemo<TraderDelivery[]>(() => {
    if (sourceMode !== 'traders' || deliveries.length === 0) return [];
    return deliveries.filter((d) => sameSymbol(d.symbol, symbol));
  }, [sourceMode, deliveries, symbol]);

  const backgroundChartTrades = useMemo<ChartBackgroundTradeInput[]>(() => {
    if (plotMode !== 'all' || sourceMode !== 'traders' || symbolDeliveries.length === 0) {
      return [];
    }
    const activeId = activeDelivery?.id ?? '';
    const out: ChartBackgroundTradeInput[] = [];
    for (let i = 0; i < symbolDeliveries.length; i += 1) {
      const d = symbolDeliveries[i];
      if (d.id === activeId) continue;
      const openSec = toEpochSec(d.open_time);
      if (openSec <= 0 || !Number.isFinite(d.entry_price) || d.entry_price <= 0) continue;
      // Blind-review protection: never leak deliveries opened after cursorTs.
      if (hideFuture && openSec > cursorTs) continue;
      const closeSec = toEpochSec(d.close_time);
      const revealClose =
        closeSec > 0 &&
        closeSec >= openSec &&
        Number.isFinite(d.exit_price) &&
        d.exit_price > 0 &&
        (!hideFuture || (closeSec > openSec ? closeSec <= cursorTs : cursorTs >= openSec + 60));
      const isShort = d.side === 'short';
      const openTag = isShort ? t('review.study.openShort') : t('review.study.openLong');
      const levTag = d.leverage > 0 ? ` ${Math.round(d.leverage)}x` : '';
      const exitTag = d.realized_pnl >= 0 ? t('review.study.closeWin') : t('review.study.closeLoss');
      out.push({
        id: d.id,
        entryTime: openSec,
        entryPrice: d.entry_price,
        exitTime: revealClose ? closeSec : null,
        exitPrice: revealClose ? d.exit_price : null,
        profitable: revealClose ? d.realized_pnl >= 0 : undefined,
        side: d.side,
        roiPct: revealClose ? d.roi_pct : null,
        leverage: d.leverage,
        realizedPnl: revealClose ? d.realized_pnl : null,
        entryLabel: `${isShort ? '▼' : '▲'} ${openTag}${levTag}`,
        exitLabel: revealClose ? `${exitTag} ${fmtPctPoints(d.roi_pct, 0)}` : undefined,
      });
    }
    return out;
  }, [plotMode, sourceMode, symbolDeliveries, activeDelivery?.id, hideFuture, cursorTs, t]);

  const handleSelectBackgroundDelivery = useCallback(
    (deliveryId: string) => {
      const target = symbolDeliveries.find((d) => d.id === deliveryId);
      if (!target) return;
      stopLifecyclePlayback();
      setPlaying(false);
      const nextSliceKey = `${activeDeliveryExchange ?? ''}|${symbol}|${activeTf}|subj:delivery:${target.id}`;
      // Carry forward the already-loaded candle array seamlessly when it covers the clicked trade,
      // keeping the user's exact viewport without any jump or reload flash.
      if (fullBars.length > 0) {
        const tOpen = toEpochSec(target.open_time);
        const tClose = target.close_time > 0 ? Math.max(tOpen, toEpochSec(target.close_time)) : tOpen;
        if (
          fullBars[0].time <= tOpen + tfStepSec &&
          fullBars[fullBars.length - 1].time >= tClose - tfStepSec
        ) {
          setReviewCachedBars(
            reviewBarCacheRef.current,
            nextSliceKey,
            fullBars,
            Date.now(),
            barsSourceInfo?.key === sliceKey ? barsSourceInfo.source : undefined,
            barsSourceInfo?.key === sliceKey ? barsSourceInfo.fallbackFrom : undefined,
          );
          setBarsSlice({ key: nextSliceKey, bars: fullBars });
          setLoadTiming({ key: nextSliceKey, ms: 0, fromCache: true });
        }
      }
      setSelectedKey(`delivery:${target.id}`);
      if (!hideFutureRef.current) {
        const anchor = toEpochSec(target.open_time);
        if (anchor > 0) setCursorTs(anchor);
      }
    },
    [symbolDeliveries, stopLifecyclePlayback, activeDeliveryExchange, symbol, activeTf, fullBars, tfStepSec],
  );

  const reviewTraderDeliveries = useMemo<ChartTraderDelivery[]>(() => {
    if (!activeDelivery || !subjectMatchesSymbol || chartBars.length === 0) return [];
    const openSec = toEpochSec(activeDelivery.open_time);
    const closeSec = toEpochSec(activeDelivery.close_time);
    if (hideFuture && openSec > cursorTs) return [];
    const revealClose = closeSec > 0 && !deliveryOutcomeMasked;
    const out: ChartTraderDelivery[] = [
      {
        id: activeDelivery.id,
        traderId: activeDelivery.trader_id,
        traderName: activeDelivery.trader_name,
        source: activeDelivery.source,
        color: 'var(--accent-brand)',
        side: activeDelivery.side,
        openTime: openSec,
        closeTime: revealClose ? closeSec : 0,
        entryPrice: activeDelivery.entry_price,
        exitPrice: revealClose ? activeDelivery.exit_price : 0,
        leverage: activeDelivery.leverage,
        realizedPnl: revealClose ? activeDelivery.realized_pnl : 0,
        roiPct: revealClose ? activeDelivery.roi_pct : 0,
        status: activeDelivery.status,
        compactReplayBadge: true,
        suppressMarker: reviewTradeSegment != null,
      },
    ];
    if (plotMode === 'all' && symbolDeliveries.length > 1) {
      const minT = chartBars[0].time - tfStepSec;
      const maxT = chartBars[chartBars.length - 1].time + tfStepSec;
      for (let i = 0; i < symbolDeliveries.length; i += 1) {
        const d = symbolDeliveries[i];
        if (d.id === activeDelivery.id) continue;
        const dOpen = toEpochSec(d.open_time);
        const dClose = toEpochSec(d.close_time);
        const endT = dClose > dOpen ? dClose : dOpen;
        if (endT < minT || dOpen > maxT) continue;
        if (hideFuture && dOpen > cursorTs) continue;
        const dReveal =
          dClose > 0 &&
          dClose >= dOpen &&
          (!hideFuture || (dClose > dOpen ? dClose <= cursorTs : cursorTs >= dOpen + 60));
        out.push({
          id: d.id,
          traderId: d.trader_id,
          traderName: d.trader_name,
          source: d.source,
          color: d.side === 'short' ? 'var(--candle-bear)' : 'var(--candle-bull)',
          side: d.side,
          openTime: dOpen,
          closeTime: dReveal ? dClose : 0,
          entryPrice: d.entry_price,
          exitPrice: dReveal ? d.exit_price : 0,
          leverage: d.leverage,
          realizedPnl: dReveal ? d.realized_pnl : 0,
          roiPct: dReveal ? d.roi_pct : 0,
          status: d.status,
          compactReplayBadge: true,
        });
      }
    }
    return out;
  }, [
    activeDelivery,
    subjectMatchesSymbol,
    chartBars,
    hideFuture,
    cursorTs,
    deliveryOutcomeMasked,
    plotMode,
    symbolDeliveries,
    tfStepSec,
  ]);

  const allKeyEvents = useMemo<TrainKeyEvent[]>(
    () => [...customEvents, ...BUILTIN_TRAIN_EVENTS].sort((a, b) => b.time - a.time),
    [customEvents],
  );

  const reviewTimeAnnotations = useMemo<ChartTimeAnnotation[]>(() => {
    if (!showEventContext) return [];
    return allKeyEvents
      .filter((ev) => !ev.symbol || sameSymbol(ev.symbol, symbol))
      .filter((ev) => !hideFuture || ev.time <= cursorTs)
      .map((ev) => ({
        id: ev.id,
        time: ev.time,
        title: ev.title,
        note: ev.note,
        tone: ev.tone,
      }));
  }, [allKeyEvents, showEventContext, symbol, hideFuture, cursorTs]);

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
      stopLifecyclePlayback();
      setEventsPanelOpen(false);
      setPlaying(false);
      setHideFuture(true);
      const firstTs = fullBars[0]?.time ?? 0;
      const lastTs = fullBars.length > 0 ? fullBars[fullBars.length - 1].time : 0;
      const clamped =
        lastTs > 0 && ev.time > lastTs
          ? lastTs + tfStepSec
          : Math.max(ev.time, firstTs) + tfStepSec;
      setCursorTs(clamped);
      setFrameAnchorTs(clamped);
      setResetRangeNonce((n) => n + 1);
    },
    [fullBars, tfStepSec, stopLifecyclePlayback],
  );

  const firstFullBarTime = fullBars[0]?.time ?? 0;
  const lastFullBarTime = fullBars[fullBars.length - 1]?.time ?? 0;

  const coverageWarning = useMemo<string | null>(() => {
    if (barsLoading || barsError || !subjectMatchesSymbol || selectedBounds.entrySec <= 0) {
      return null;
    }
    if (fullBars.length === 0) {
      return t('review.coverage.noBars');
    }
    if (
      selectedBounds.entrySec < firstFullBarTime - tfStepSec ||
      selectedBounds.entrySec > lastFullBarTime + tfStepSec
    ) {
      return t('review.coverage.missingWindow', {
        from: fmtDateTimeSec(firstFullBarTime),
        to: fmtDateTimeSec(lastFullBarTime),
      });
    }
    return null;
  }, [
    barsLoading,
    barsError,
    subjectMatchesSymbol,
    selectedBounds.entrySec,
    fullBars.length,
    firstFullBarTime,
    lastFullBarTime,
    tfStepSec,
    t,
  ]);

  // Explicit one-shot viewport request keyed solely by resetRangeNonce so
  // historical prepends or background refreshes never snap the viewport back.
  const reviewVisibleRange = useMemo<ChartVisibleRangeRequest | null>(() => {
    if (!subjectMatchesSymbol || selectedBounds.entrySec <= 0) {
      return null;
    }
    const requestKey = `${resetRangeNonce}|${symbol}|${activeTf}`;
    if (hideFuture) {
      // Zero-lookahead framing: show 140 bars of prior trend context and 12 bars right padding without touching exitSec.
      const anchor = frameAnchorTs || selectedBounds.entrySec;
      const baseLeft = Math.min(selectedBounds.entrySec, anchor);
      const from = baseLeft - 140 * tfStepSec;
      const to = Math.max(from + tfStepSec, anchor + 12 * tfStepSec);
      return { from: from as Time, to: to as Time, requestKey };
    }
    const from = selectedBounds.entrySec - 120 * tfStepSec;
    const to = Math.max(selectedBounds.exitSec, selectedBounds.entrySec) + 36 * tfStepSec;
    return { from: from as Time, to: Math.max(from + tfStepSec, to) as Time, requestKey };
  }, [
    resetRangeNonce,
    symbol,
    activeTf,
    hideFuture,
    frameAnchorTs,
    subjectMatchesSymbol,
    selectedBounds.entrySec,
    selectedBounds.exitSec,
    tfStepSec,
  ]);

  const handleUserDrawing = useCallback(
    async (kind: DrawingKind, points: ChartDrawingPoint[]) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const tempId = -Date.now() - Math.floor(Math.random() * 1000);
      const trackInBlindSession = hideFutureRef.current;
      const optimistic: ChartDrawingItem = {
        id: tempId,
        symbol,
        kind,
        points,
        created_at: nowSec,
        updated_at: nowSec,
      };
      setFullDrawings((prev) => [...prev, optimistic]);
      if (trackInBlindSession) {
        setSessionDrawingIds((prev) => {
          const next = new Set(prev);
          next.add(tempId);
          return next;
        });
      }
      try {
        const created = await client.createDrawing({ symbol, kind, points });
        const replaceTemp = (list: ChartDrawingItem[]) =>
          list.map((d) => (d.id === tempId ? { ...created, points: d.points } : d));
        setFullDrawings(replaceTemp);
        if (trackInBlindSession) {
          setSessionDrawingIds((prev) => {
            if (!prev.has(tempId)) return prev;
            const next = new Set(prev);
            next.delete(tempId);
            next.add(created.id);
            return next;
          });
        }
      } catch {
        // Ignore transient failure.
      }
    },
    [client, symbol],
  );

  const handleDeleteDrawing = useCallback(
    async (id: number) => {
      setFullDrawings((prev) => prev.filter((d) => d.id !== id));
      setSessionDrawingIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      if (id <= 0) return;
      try {
        await client.deleteDrawing(id);
      } catch {
        // Ignore.
      }
    },
    [client],
  );

  const handleUpdateDrawing = useCallback(
    async (id: number, points: ChartDrawingPoint[]) => {
      const patch = (list: ChartDrawingItem[]) =>
        list.map((d) => (d.id === id ? { ...d, points } : d));
      setFullDrawings(patch);
      if (id <= 0) return;
      try {
        const updated = await client.updateDrawing(id, { points });
        const apply = (list: ChartDrawingItem[]) =>
          list.map((d) => (d.id === id ? updated : d));
        setFullDrawings(apply);
      } catch {
        // Ignore transient failure.
      }
    },
    [client],
  );

  const handleEraseDrawings = useCallback(async () => {
    setFullDrawings([]);
    setSessionDrawingIds((prev) => (prev.size === 0 ? prev : new Set()));
    try {
      await client.deleteDrawingsForSymbol(symbol);
    } catch {
      // Ignore.
    }
  }, [client, symbol]);

  const activeTicket =
    selectedSubject?.kind === 'ticket' ? selectedSubject.bundle : null;
  const activeTrade =
    selectedSubject?.kind === 'trade'
      ? selectedSubject.trade
      : activeTicket?.linked_trade ?? null;
  const activePosition =
    selectedSubject?.kind === 'position' ? selectedSubject.position : null;
  const activePositionOpenTrade = useMemo(
    () => (activePosition ? findMatchingOpenTrade(bootstrap, activePosition) : null),
    [activePosition, bootstrap],
  );
  const capitalResolution = useMemo(
    () => resolveReferenceCapital(bootstrap.status),
    [bootstrap.status],
  );
  const referenceCapital = capitalResolution.amount;

  const activeLoadBadge = loadTiming && loadTiming.key === sliceKey ? loadTiming : null;

  const totalVisibleTradesCount = useMemo(() => {
    if (plotMode !== 'all') return 0;
    const activeVisible =
      activeDelivery != null &&
      subjectMatchesSymbol &&
      (!hideFuture || selectedBounds.entrySec <= cursorTs) &&
      firstFullBarTime > 0 &&
      selectedBounds.entrySec >= firstFullBarTime - tfStepSec &&
      selectedBounds.entrySec <= lastFullBarTime + tfStepSec
        ? 1
        : 0;
    return Math.min(symbolDeliveries.length, visibleBgTradeCount + activeVisible);
  }, [
    plotMode,
    activeDelivery,
    subjectMatchesSymbol,
    hideFuture,
    selectedBounds.entrySec,
    cursorTs,
    firstFullBarTime,
    lastFullBarTime,
    tfStepSec,
    symbolDeliveries.length,
    visibleBgTradeCount,
  ]);

  // Scrub track pin percentages for entry & exit
  const scrubSpan = Math.max(tfStepSec, maxCursorTs - minCursorTs);
  const entryPinPct =
    selectedBounds.entrySec > 0 && fullBars.length > 0
      ? Math.max(0, Math.min(100, ((selectedBounds.entrySec - minCursorTs) / scrubSpan) * 100))
      : null;
  const exitPinPct =
    !deliveryOutcomeMasked &&
    !tradeOutcomeMasked &&
    hasClosedExit &&
    selectedBounds.exitSec >= selectedBounds.entrySec &&
    fullBars.length > 0
      ? Math.max(0, Math.min(100, ((selectedBounds.exitSec - minCursorTs) / scrubSpan) * 100))
      : null;
  const clampedCursor = Math.min(Math.max(cursorTs, minCursorTs), Math.max(minCursorTs + 60, maxCursorTs));

  const activeTraderKey = activeTrader?.id ?? '';
  const phasedDeliveries = useMemo(
    () =>
      sourceMode === 'traders'
        ? filterDeliveriesByPhase(deliveries, phaseFilter, activeTraderKey)
        : [],
    [sourceMode, deliveries, phaseFilter, activeTraderKey],
  );

  const effectiveStartCapital = useMemo(() => {
    if (startCapitalOverride && startCapitalOverride.traderId === activeTraderKey) {
      return startCapitalOverride.amount;
    }
    return defaultStartCapital(activeTraderKey, phasedDeliveries);
  }, [activeTraderKey, phasedDeliveries, startCapitalOverride]);

  const reviewCampaigns = useMemo(
    () => buildReviewCampaigns(phasedDeliveries),
    [phasedDeliveries],
  );

  // Fetch long-range real BTC 1d bars once per trader/exchange for bull/bear/range & sentiment cycle tagging.
  const btcDailyMaxTs = useMemo(() => {
    if (sourceMode !== 'traders' || deliveries.length === 0) return 0;
    let maxTs = 0;
    for (const d of deliveries) {
      const t = toEpochSec(d.close_time) || toEpochSec(d.open_time);
      if (t > maxTs) maxTs = t;
    }
    return maxTs > 0 ? maxTs + 86400 : 0;
  }, [sourceMode, deliveries]);

  const btcDailyKey =
    sourceMode === 'traders' && btcDailyMaxTs > 0
      ? `${activeDeliveryExchange ?? ''}|${Math.ceil(btcDailyMaxTs / (7 * 86400))}`
      : '';

  useEffect(() => {
    if (!btcDailyKey) return;
    if (btcDailyState?.key === btcDailyKey) return;
    const ac = new AbortController();
    void client
      .getMarketBars({
        symbol: 'BTC/USDT:USDT',
        tf: '1d',
        limit: 1000,
        beforeTs: btcDailyMaxTs,
        includeCycle: false,
        exchange: activeDeliveryExchange,
        signal: ac.signal,
      })
      .then((res) => {
        if (!ac.signal.aborted && res.bars?.length) {
          setBtcDailyState({ key: btcDailyKey, bars: res.bars });
        }
      })
      .catch(() => {
        // Honest fallback: leave cycle labels hidden when BTC history is unavailable.
      });
    return () => ac.abort();
  }, [client, btcDailyKey, btcDailyMaxTs, activeDeliveryExchange, btcDailyState?.key]);

  const btcDailyBars =
    btcDailyKey && btcDailyState?.key === btcDailyKey ? btcDailyState.bars : [];

  const densityBuckets = useMemo(
    () => buildDensityBuckets(phasedDeliveries, btcDailyBars),
    [phasedDeliveries, btcDailyBars],
  );

  const activeBtcCycle = useMemo(() => {
    if (btcDailyBars.length === 0) return null;
    const ts = hideFuture
      ? cursorTs
      : activeDelivery
        ? toEpochSec(activeDelivery.close_time) || toEpochSec(activeDelivery.open_time)
        : cursorTs;
    return classifyBtcMarketCycle(btcDailyBars, ts);
  }, [btcDailyBars, hideFuture, cursorTs, activeDelivery]);

  const grayZoneStats = useMemo(
    () => computeGrayZoneStats(phasedDeliveries, effectiveStartCapital),
    [phasedDeliveries, effectiveStartCapital],
  );

  const activeMarkPrice =
    chartBars.length > 0 ? chartBars[chartBars.length - 1].close : 0;

  const accountCursorSnapshot = useMemo(
    () =>
      snapshotAccountAtCursor(
        phasedDeliveries,
        hideFuture ? cursorTs : Number.MAX_SAFE_INTEGER,
        effectiveStartCapital,
        symbol,
        activeMarkPrice,
      ),
    [phasedDeliveries, hideFuture, cursorTs, effectiveStartCapital, symbol, activeMarkPrice],
  );

  // Fetch daily bars once per symbol/exchange/anchor month for zero-lookahead EMA20 + RSI14 sparkline.
  const dailyAnchorAnchorTs = useMemo(() => {
    if (sourceMode !== 'traders' || !activeDelivery) return 0;
    const base = toEpochSec(activeDelivery.close_time) || toEpochSec(activeDelivery.open_time);
    return base > 0 ? Math.ceil(base / (30 * 86400)) * (30 * 86400) : 0;
  }, [sourceMode, activeDelivery]);

  const dailyAnchorKey =
    sourceMode === 'traders' && symbol && dailyAnchorAnchorTs > 0
      ? `${activeDeliveryExchange ?? ''}|${symbol}|${dailyAnchorAnchorTs}`
      : '';

  useEffect(() => {
    if (!dailyAnchorKey || !hudOpen) return;
    if (dailyAnchorBarsState?.key === dailyAnchorKey) return;
    const ac = new AbortController();
    void client
      .getMarketBars({
        symbol,
        tf: '1d',
        limit: 60,
        beforeTs: dailyAnchorAnchorTs,
        includeCycle: false,
        exchange: activeDeliveryExchange,
        signal: ac.signal,
      })
      .then((res) => {
        if (!ac.signal.aborted && res.bars?.length) {
          setDailyAnchorBarsState({ key: dailyAnchorKey, bars: res.bars });
        }
      })
      .catch(() => {
        // Non-blocking decorative HTF anchor.
      });
    return () => ac.abort();
  }, [client, dailyAnchorKey, hudOpen, symbol, dailyAnchorAnchorTs, activeDeliveryExchange, dailyAnchorBarsState?.key]);

  const dailyAnchorSnapshot = useMemo(() => {
    if (!dailyAnchorKey || dailyAnchorBarsState?.key !== dailyAnchorKey) return null;
    const ts = hideFuture ? cursorTs : dailyAnchorAnchorTs;
    return computeDailyAnchor(dailyAnchorBarsState.bars, ts);
  }, [dailyAnchorKey, dailyAnchorBarsState, hideFuture, cursorTs, dailyAnchorAnchorTs]);

  const handlePlayCampaign = useCallback(
    (camp: ReviewCampaign, autoPlay = false) => {
      stopLifecyclePlayback();
      handleChangePlotMode('all');
      setSymbol(camp.symbol);
      setSelectedKey(`delivery:${camp.firstTradeId}`);
      const dur = camp.endSec - camp.startSec;
      const nextTf: Timeframe = dur > 18 * 3600 ? '15m' : dur > 3 * 3600 ? '5m' : '1m';
      setActiveTf(nextTf);
      setHideFuture(true);
      setStoryboardAct('before');
      setCursorTs(camp.startSec);
      setFrameAnchorTs(camp.startSec);
      setResetRangeNonce((n) => n + 1);
      setPlaying(autoPlay);
    },
    [handleChangePlotMode, stopLifecyclePlayback],
  );

  const handleJumpDensity = useCallback(
    (bucket: ReviewDensityBucket, autoPlay = false) => {
      stopLifecyclePlayback();
      handleChangePlotMode('all');
      setSymbol(bucket.topSymbol);
      setSelectedKey(`delivery:${bucket.firstTradeId}`);
      setActiveTf('15m');
      setHideFuture(true);
      setStoryboardAct('before');
      setCursorTs(bucket.startSec);
      setFrameAnchorTs(bucket.startSec);
      setResetRangeNonce((n) => n + 1);
      setPlaying(autoPlay);
    },
    [handleChangePlotMode, stopLifecyclePlayback],
  );

  const handlePlayWindow = useCallback(() => {
    if (symbolDeliveries.length === 0) return;
    const sorted = [...symbolDeliveries].sort(
      (a, b) => toEpochSec(a.open_time) - toEpochSec(b.open_time),
    );
    const activeId = activeDelivery?.id;
    const camp = reviewCampaigns.find((c) => c.trades.some((tr) => tr.id === activeId));
    const startSec = camp ? camp.startSec : toEpochSec(sorted[0].open_time);
    stopLifecyclePlayback();
    handleChangePlotMode('all');
    setHideFuture(true);
    setStoryboardAct('before');
    setCursorTs(startSec);
    setFrameAnchorTs(startSec);
    setResetRangeNonce((n) => n + 1);
    setPlaying(true);
  }, [symbolDeliveries, activeDelivery?.id, reviewCampaigns, stopLifecyclePlayback, handleChangePlotMode]);

  const handleJumpCampaignTrade = useCallback(
    (tradeId: string) => {
      const target = deliveries.find((d) => d.id === tradeId);
      if (!target) return;
      handleSelectSubject({ kind: 'delivery', id: target.id, delivery: target });
    },
    [deliveries, handleSelectSubject],
  );

  // Minimal toolbar controls inside KairosChart
  const reviewToolbarSlot = (
    <div className="flex shrink-0 items-center gap-1">
      {sourceMode === 'traders' && symbolDeliveries.length > 0 ? (
        <div
          role="group"
          aria-label={t('review.plotMode.all')}
          className="flex shrink-0 items-center rounded-[5px] p-0.5 text-[11px]"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <button
            type="button"
            aria-pressed={plotMode === 'single'}
            onClick={() => handleChangePlotMode('single')}
            className="rounded-[4px] px-2 py-0.5 font-medium whitespace-nowrap transition-colors"
            style={{
              backgroundColor: plotMode === 'single' ? 'var(--bg-active)' : 'transparent',
              color: plotMode === 'single' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            {t('review.plotMode.single')}
          </button>
          <button
            type="button"
            aria-pressed={plotMode === 'all'}
            onClick={() => handleChangePlotMode('all')}
            className="rounded-[4px] px-2 py-0.5 font-mono font-medium whitespace-nowrap tabular-nums transition-colors"
            style={{
              backgroundColor: plotMode === 'all' ? 'var(--bg-active)' : 'transparent',
              color: plotMode === 'all' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            {t('review.plotMode.allCount', { count: symbolDeliveries.length })}
          </button>
        </div>
      ) : null}

      {sourceMode === 'traders' && deliveries.length > 0 ? (
        <button
          type="button"
          onClick={() => setCampaignModalOpen(true)}
          aria-pressed={campaignModalOpen}
          className="flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          style={{
            backgroundColor: campaignModalOpen ? 'var(--bg-active)' : 'transparent',
            color: campaignModalOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
          }}
        >
          <Activity className="h-3.5 w-3.5" style={{ color: campaignModalOpen ? 'var(--accent-brand)' : undefined }} />
          <span>{t('review.camp.btn')}</span>
        </button>
      ) : null}

      <ToolbarDropdown
        label={locale === 'zh' ? '显示' : 'View'}
        icon={<Layers className="h-3.5 w-3.5" />}
        activeDot={Boolean((sourceMode === 'traders' && hudOpen) || eventsPanelOpen)}
        items={[
          ...(sourceMode === 'traders' && deliveries.length > 0
            ? [
                {
                  id: 'hud',
                  label: t('review.hud.toggle'),
                  icon: <Eye className="h-3.5 w-3.5" />,
                  active: hudOpen,
                  onSelect: () => setHudOpen((v) => !v),
                },
              ]
            : []),
          {
            id: 'events',
            label: t('review.eventsBtn'),
            icon: <Bookmark className="h-3.5 w-3.5" />,
            active: eventsPanelOpen,
            title: t('review.eventsBtnTitle'),
            onSelect: () => setEventsPanelOpen((v) => !v),
          },
        ]}
      />

      {syncingAccount ? (
        <span
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]"
          style={{ color: 'var(--text-muted)' }}
        >
          <RefreshCw className="h-3 w-3 animate-spin" />
          <span>{t('review.toolbar.syncing')}</span>
        </span>
      ) : null}
    </div>
  );

  const activeSourceInfo = barsSourceInfo && barsSourceInfo.key === sliceKey ? barsSourceInfo : null;
  const activeBtcAnchor = btcAnchorState && btcAnchorState.key === btcAnchorKey ? btcAnchorState.data : null;

  // Single-line context strip rendering
  const renderContextStrip = () => {
    const sourceFallbackBadge = activeSourceInfo?.fallbackFrom && activeSourceInfo.source ? (
      <span
        title={t('review.tape.sourceFallbackTitle', { source: activeSourceInfo.source.toUpperCase() })}
        className="inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[9.5px] font-medium"
        style={{
          backgroundColor: 'var(--state-warn-soft)',
          color: 'var(--state-warn)',
        }}
      >
        {t('review.tape.sourceFallbackBadge', { source: activeSourceInfo.source.toUpperCase() })}
      </span>
    ) : null;

    const btcAnchorBadge = activeBtcAnchor ? (
      <span
        title={t('review.tape.btcAnchorTitle')}
        className="hidden shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums lg:inline-flex"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-secondary)',
        }}
      >
        <span>BTC</span>
        <span
          style={{
            color: activeBtcAnchor.ret1hPct >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
          }}
        >
          1h {fmtPctPoints(activeBtcAnchor.ret1hPct, 1, true)}
        </span>
        {activeBtcAnchor.ret4hPct != null ? (
          <span
            style={{
              color: activeBtcAnchor.ret4hPct >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
            }}
          >
            4h {fmtPctPoints(activeBtcAnchor.ret4hPct, 1, true)}
          </span>
        ) : null}
      </span>
    ) : null;

    const cacheBadge = activeLoadBadge ? (
      <span
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
        style={{
          backgroundColor: activeLoadBadge.fromCache
            ? 'var(--accent-info-soft)'
            : 'var(--bg-elevated)',
          color: activeLoadBadge.fromCache ? 'var(--accent-info)' : 'var(--text-muted)',
        }}
      >
        {activeLoadBadge.fromCache ? <Zap className="h-2.5 w-2.5" /> : null}
        <span>
          {activeLoadBadge.fromCache
            ? t('review.tape.cacheBadgeHit', { ms: activeLoadBadge.ms })
            : t('review.tape.cacheBadgeNet', { ms: activeLoadBadge.ms })}
        </span>
      </span>
    ) : null;

    const activeJournalEntry = selectedSubject
      ? journalEntries[`${selectedSubject.kind}:${selectedSubject.id}`] ?? null
      : null;

    const journalToggleBtn = (
      <button
        type="button"
        onClick={() => setJournalOpen((v) => !v)}
        aria-pressed={journalOpen}
        title={t('review.journal.btnTitle')}
        className="kairos-btn relative flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[11px] font-medium"
        style={{
          backgroundColor: journalOpen ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
          borderColor: journalOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
          color: journalOpen ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
        }}
      >
        <BookOpen className="h-3 w-3" />
        <span>{t('review.journal.btn')}</span>
        {activeJournalEntry ? (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: 'var(--accent-brand)' }}
          />
        ) : null}
      </button>
    );

    const hideFutureBtn = (
      <button
        type="button"
        onClick={handleToggleHideFuture}
        aria-pressed={hideFuture}
        className="kairos-btn flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[11px] font-medium"
        style={{
          backgroundColor: hideFuture ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
          borderColor: hideFuture ? 'var(--accent-brand)' : 'var(--border-hairline)',
          color: hideFuture ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
        }}
      >
        {hideFuture ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
        <span>{hideFuture ? t('review.tape.hideFutureOn') : t('review.tape.hideFuture')}</span>
      </button>
    );

    const expandRailBtn = (
      <button
        type="button"
        onClick={() => setRailOpen((v) => !v)}
        title={t('review.tape.expand')}
        aria-label={t('review.tape.expand')}
        className="kairos-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border"
        style={{
          backgroundColor: railOpen ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
          borderColor: railOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
          color: railOpen ? 'var(--accent-brand-text)' : 'var(--text-primary)',
        }}
      >
        <PanelLeftOpen className="h-3.5 w-3.5" />
      </button>
    );

    const cycleButtons =
      activeCycleList.length > 0 ? (
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={t('review.toolbar.prevRecord')}
            aria-label={t('review.toolbar.prevRecord')}
            onClick={() => stepSubject(-1)}
            className="kairos-btn grid h-6 w-6 place-items-center rounded border border-transparent"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t('review.toolbar.nextRecord')}
            aria-label={t('review.toolbar.nextRecord')}
            onClick={() => stepSubject(1)}
            className="kairos-btn grid h-6 w-6 place-items-center rounded border border-transparent"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null;

    if (activeDelivery && subjectMatchesSymbol) {
      const d = activeDelivery;
      const isShort = d.side === 'short';
      const dirLabel = isShort ? t('review.dir.short') : t('review.dir.long');
      const win = d.realized_pnl >= 0;
      const posSize = computeDeliveryPositionSize(d);

      return (
        <div
          className="flex h-9 shrink-0 items-center justify-between gap-2 overflow-hidden border-b px-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap font-mono tabular-nums">
            {expandRailBtn}
            <span
              className="shrink-0 rounded px-1 py-0.5 text-[9px] font-semibold"
              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
            >
              {sourceShort(
                d.source,
                t('review.tape.sourceImported'),
                t('review.tape.sourceSnapshot'),
              )}
            </span>
            <span
              className="min-w-0 max-w-[100px] truncate font-sans font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {d.trader_name}
            </span>
            <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>·</span>
            <span className="shrink-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
              {cleanSymbol(d.symbol)}
            </span>
            <span
              className="shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold"
              style={{
                backgroundColor: isShort ? 'var(--candle-bear-soft)' : 'var(--candle-bull-soft)',
                borderColor: isShort
                  ? 'color-mix(in srgb, var(--candle-bear) 32%, transparent)'
                  : 'color-mix(in srgb, var(--candle-bull) 32%, transparent)',
                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
              }}
            >
              {dirLabel} {fmtLev(d.leverage)}
            </span>
            {posSize.notionalUsd != null ? (
              <>
                <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>·</span>
                <span
                  className="shrink-0 text-[10.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                  title={t('review.tape.marginSizeTooltip', {
                    notional: fmtUsdSizing(posSize.notionalUsd),
                    margin: fmtUsdSizing(posSize.marginUsd),
                  })}
                >
                  {t('review.strip.notional', { notional: fmtCompactUsd(posSize.notionalUsd) })}
                </span>
              </>
            ) : null}
            <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>·</span>
            {liveFloatingPnl ? (
              <span
                className="shrink-0 font-semibold"
                style={{
                  color: liveFloatingPnl.roePct >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                }}
              >
                {t('review.scrub.floatingPnl')} {fmtPctPoints(liveFloatingPnl.roePct, 1)}
              </span>
            ) : (
              <span
                className="shrink-0 font-semibold"
                style={{
                  color: deliveryOutcomeMasked
                    ? 'var(--text-muted)'
                    : win
                      ? 'var(--pnl-pos)'
                      : 'var(--pnl-neg)',
                }}
              >
                {deliveryOutcomeMasked
                  ? '···'
                  : `${fmtUsd(d.realized_pnl, true)} (${fmtPctPoints(d.roi_pct, 1)})`}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sourceFallbackBadge}
            {btcAnchorBadge}
            {cacheBadge}
            {cycleButtons}
            {journalToggleBtn}
            {hideFutureBtn}
          </div>
        </div>
      );
    }

    if (activePosition && subjectMatchesSymbol) {
      const pos = activePosition;
      const isShort = isShortPosition(pos);
      const dirLabel = isShort ? t('review.dir.short') : t('review.dir.long');
      const notional =
        pos.position_value && pos.position_value > 0
          ? pos.position_value
          : Math.abs(pos.qty * pos.entry_price);
      const margin =
        pos.isolated_wallet > 0 ? pos.isolated_wallet : notional / Math.max(1, pos.leverage);
      const trancheEq = calcEquivalentTranches(referenceCapital, margin);
      const roe = margin > 0 ? (pos.unrealized_pnl / margin) * 100 : null;
      const entrySec = activePositionOpenTrade?.entry_time_ms
        ? Math.floor(activePositionOpenTrade.entry_time_ms / 1000)
        : 0;
      const holdSec = entrySec > 0 ? Math.max(0, Math.floor(Date.now() / 1000) - entrySec) : null;

      return (
        <div
          className="flex h-9 shrink-0 items-center justify-between gap-2 overflow-hidden border-b px-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap font-mono tabular-nums">
            {expandRailBtn}
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {cleanSymbol(pos.symbol)}
            </span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
              style={{
                backgroundColor: isShort ? 'var(--candle-bear-soft)' : 'var(--candle-bull-soft)',
                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
              }}
            >
              {dirLabel} {fmtLev(pos.leverage)}
            </span>
            <span style={{ color: 'var(--accent-info)' }}>{t('review.detail.openPosition')}</span>
            <span style={{ color: 'var(--text-secondary)' }}>
              {fmtPrice(pos.entry_price)}
              {pos.mark_price > 0 ? ` → ${fmtPrice(pos.mark_price)}` : ''}
            </span>
            {trancheEq != null ? (
              <span style={{ color: 'var(--accent-brand-text)' }}>
                {t('review.detail.trancheValue', { used: formatTrancheCount(trancheEq) })}
              </span>
            ) : null}
            {holdSec != null ? (
              <span style={{ color: 'var(--text-muted)' }}>· {fmtDurationSec(holdSec)}</span>
            ) : null}
            <span
              className="font-semibold"
              style={{ color: pos.unrealized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
            >
              {fmtUsd(pos.unrealized_pnl, true)}
              {roe != null ? ` (${fmtPctPoints(roe, 1)})` : ''}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {cacheBadge}
            {cycleButtons}
            {journalToggleBtn}
            {hideFutureBtn}
            <button
              type="button"
              onClick={() => setDetailExpanded((v) => !v)}
              title={detailExpanded ? t('review.detail.toggleHide') : t('review.detail.toggleShow')}
              aria-label={detailExpanded ? t('review.detail.toggleHide') : t('review.detail.toggleShow')}
              className="kairos-btn rounded p-0.5"
              style={{ color: 'var(--text-muted)' }}
            >
              {detailExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      );
    }

    if (activeTrade && subjectMatchesSymbol) {
      const tr = activeTrade;
      const isShort = tr.direction === 'short' || tr.direction === 'down';
      const dirLabel = isShort ? t('review.dir.short') : t('review.dir.long');
      const notional = Math.abs(tr.entry_price * tr.qty);
      const margin = tr.margin > 0 ? tr.margin : notional / Math.max(1, tr.leverage);
      const trancheEq = calcEquivalentTranches(referenceCapital, margin);
      const roe = margin > 0 ? (tr.net_pnl / margin) * 100 : null;
      const holdSec =
        tr.exit_time_ms > tr.entry_time_ms && tr.entry_time_ms > 0
          ? Math.floor((tr.exit_time_ms - tr.entry_time_ms) / 1000)
          : null;

      return (
        <div
          className="flex h-9 shrink-0 items-center justify-between gap-2 overflow-hidden border-b px-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap font-mono tabular-nums">
            {expandRailBtn}
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {cleanSymbol(tr.symbol)}
            </span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
              style={{
                backgroundColor: isShort ? 'var(--candle-bear-soft)' : 'var(--candle-bull-soft)',
                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
              }}
            >
              {dirLabel} {fmtLev(tr.leverage)}
            </span>
            <span style={{ color: 'var(--text-secondary)' }}>
              {subjectPreEntryMasked
                ? '···'
                : `${fmtPrice(tr.entry_price)}${
                    tradeOutcomeMasked
                      ? ` → ${t('review.study.maskedValue')}`
                      : tr.exit_price > 0
                        ? ` → ${fmtPrice(tr.exit_price)}`
                        : ''
                  }`}
            </span>
            {trancheEq != null ? (
              <span style={{ color: 'var(--accent-brand-text)' }}>
                {t('review.detail.trancheValue', { used: formatTrancheCount(trancheEq) })}
              </span>
            ) : null}
            {!tradeOutcomeMasked && holdSec != null ? (
              <span style={{ color: 'var(--text-muted)' }}>· {fmtDurationSec(holdSec)}</span>
            ) : null}
            {liveFloatingPnl ? (
              <span
                className="font-semibold"
                style={{
                  color: liveFloatingPnl.roePct >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                }}
              >
                {t('review.scrub.floatingPnl')}{' '}
                {liveFloatingPnl.pnlUsd != null ? `${fmtUsd(liveFloatingPnl.pnlUsd, true)} ` : ''}
                ({fmtPctPoints(liveFloatingPnl.roePct, 1)})
              </span>
            ) : (
              <span
                className="font-semibold"
                style={{
                  color: tradeOutcomeMasked
                    ? 'var(--text-muted)'
                    : tr.net_pnl > 0
                      ? 'var(--pnl-pos)'
                      : tr.net_pnl < 0
                        ? 'var(--pnl-neg)'
                        : 'var(--text-primary)',
                }}
              >
                {tradeOutcomeMasked
                  ? '···'
                  : `${fmtUsd(tr.net_pnl, true)}${roe != null ? ` (${fmtPctPoints(roe, 1)})` : ''}`}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {cacheBadge}
            {cycleButtons}
            {journalToggleBtn}
            {hideFutureBtn}
            <button
              type="button"
              onClick={() => setDetailExpanded((v) => !v)}
              title={detailExpanded ? t('review.detail.toggleHide') : t('review.detail.toggleShow')}
              aria-label={detailExpanded ? t('review.detail.toggleHide') : t('review.detail.toggleShow')}
              className="kairos-btn rounded p-0.5"
              style={{ color: 'var(--text-muted)' }}
            >
              {detailExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      );
    }

    if (activeTicket && subjectMatchesSymbol) {
      const tk = activeTicket.ticket;
      const isShort = tk.direction === 'down';
      const dirLabel = isShort ? t('review.dir.short') : t('review.dir.long');
      const netR = activeTicket.outcome?.net_r;
      return (
        <div
          className="flex h-9 shrink-0 items-center justify-between gap-2 overflow-hidden border-b px-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap font-mono tabular-nums">
            {expandRailBtn}
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {cleanSymbol(tk.symbol)}
            </span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
              style={{
                backgroundColor: isShort ? 'var(--candle-bear-soft)' : 'var(--candle-bull-soft)',
                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
              }}
            >
              {dirLabel} {tk.grade}
            </span>
            {netR != null ? (
              <span
                className="font-semibold"
                style={{ color: netR >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
              >
                {fmtR(netR)}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {cacheBadge}
            {cycleButtons}
            {journalToggleBtn}
            {hideFutureBtn}
          </div>
        </div>
      );
    }

    return (
      <div
        className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-2.5 text-[11px]"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          {expandRailBtn}
          <span className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>
            {cleanSymbol(symbol)}
          </span>
          <span style={{ color: 'var(--text-muted)' }}>{t('review.toolbar.empty')}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {cacheBadge}
          {journalToggleBtn}
          {hideFutureBtn}
        </div>
      </div>
    );
  };

  return (
    <div
      className="relative flex h-full min-h-0 w-full overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Persistent Left Split Tape Rail (`[` to collapse) */}
      <ReviewTapeRail
        open={railOpen}
        onCollapse={() => setRailOpen(false)}
        sourceMode={sourceMode}
        onSourceModeChange={handleSourceModeChange}
        selectorTab={selectorTab}
        onSelectorTabChange={setSelectorTab}
        mySubjects={filteredMySubjects}
        selectedKey={selectedKey}
        onSelectSubject={handleSelectSubject}
        traderSourceFilter={traderSourceFilter}
        onTraderSourceFilterChange={setTraderSourceFilter}
        traders={traders}
        tradersLoading={tradersLoading}
        tradersError={tradersError}
        traderSearch={traderSearch}
        onTraderSearchChange={setTraderSearch}
        activeTrader={activeTrader}
        onSelectTrader={handleSelectTrader}
        isTraderPinned={isTraderPinned}
        onTogglePinTrader={handleTogglePinTrader}
        deliveries={deliveries}
        deliveriesLoading={deliveriesLoading}
        deliveriesError={deliveriesError}
        deliveriesHidden={deliveriesHidden}
        onRefreshDeliveries={handleRefreshDeliveries}
        onOpenImport={() => setImportModalOpen(true)}
        onDeleteImportedTrader={handleDeleteImportedTrader}
        isDeliveryCached={isDeliveryCached}
        maskActiveOutcome={deliveryOutcomeMasked}
        maskAllOutcomes={hideFuture}
        onFilteredDeliveriesChange={setFilteredDeliveries}
        onFilteredMySubjectsChange={setDisplayedMySubjects}
      />

      <TraderImportModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        client={client}
        defaultDestination={sourceMode === 'mine' ? 'personal' : 'trader'}
        onImported={handleTraderImported}
        onPersonalImported={handlePersonalImported}
      />

      <ReviewCampaignModal
        open={campaignModalOpen}
        onClose={() => setCampaignModalOpen(false)}
        traderName={activeTrader?.nickname || activeDelivery?.trader_name || ''}
        phase={phaseFilter}
        onChangePhase={setPhaseFilter}
        startCapital={effectiveStartCapital}
        onChangeStartCapital={(val) =>
          setStartCapitalOverride({ traderId: activeTraderKey, amount: val })
        }
        campaigns={reviewCampaigns}
        densityBuckets={densityBuckets}
        btcDailyBars={btcDailyBars}
        stats={grayZoneStats}
        account={accountCursorSnapshot}
        allDeliveries={phasedDeliveries}
        onPlayCampaign={handlePlayCampaign}
        onJumpDensity={handleJumpDensity}
        onJumpTrade={handleJumpCampaignTrade}
      />

      {/* Right Main Full-Width Replay Stage */}
      <section className="relative flex min-w-0 flex-1 flex-col">
        <KeyEventsPopover
          open={eventsPanelOpen}
          onClose={() => setEventsPanelOpen(false)}
          events={allKeyEvents}
          activeSymbol={symbol}
          showOnChart={showEventContext}
          onToggleShowOnChart={setShowEventContext}
          onAddEvent={handleAddEvent}
          onDeleteEvent={handleDeleteEvent}
          onJumpEvent={handleJumpEvent}
          align="right"
        />

        {/* Single-line delivery / trade context strip */}
        {renderContextStrip()}

        {/* Optional expandable detail drawer for user live position / closed trade */}
        {detailExpanded && !isDeliverySubject && (activePosition || activeTrade) && subjectMatchesSymbol ? (
          <div
            className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b px-3 py-1.5 font-mono text-[11px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            {activePosition ? (
              (() => {
                const pos = activePosition;
                const notional =
                  pos.position_value && pos.position_value > 0
                    ? pos.position_value
                    : Math.abs(pos.qty * pos.entry_price);
                const margin =
                  pos.isolated_wallet > 0
                    ? pos.isolated_wallet
                    : notional / Math.max(1, pos.leverage);
                const mmLabel =
                  pos.margin_mode === 'isolated'
                    ? t('review.detail.marginIsolated')
                    : t('review.detail.marginCross');
                return (
                  <>
                    <DetailDatum label={mmLabel} value={`${fmtCompactQty(pos.qty)} ${baseCoin(pos.symbol)}`} />
                    <DetailDatum label={t('review.detail.notional')} value={fmtUsd(notional)} />
                    <DetailDatum label={t('review.detail.margin')} value={fmtUsd(margin)} />
                    {pos.take_profit != null && pos.take_profit > 0 ? (
                      <DetailDatum
                        label={t('review.detail.tp')}
                        value={
                          pos.entry_price > 0
                            ? `${fmtPrice(pos.take_profit)} (${fmtPctPoints(((pos.take_profit - pos.entry_price) / pos.entry_price) * 100)})`
                            : fmtPrice(pos.take_profit)
                        }
                        color="var(--pnl-pos)"
                      />
                    ) : null}
                    {pos.stop_loss != null && pos.stop_loss > 0 ? (
                      <DetailDatum
                        label={t('review.detail.sl')}
                        value={
                          pos.entry_price > 0
                            ? `${fmtPrice(pos.stop_loss)} (${fmtPctPoints(((pos.stop_loss - pos.entry_price) / pos.entry_price) * 100)})`
                            : fmtPrice(pos.stop_loss)
                        }
                        color="var(--pnl-neg)"
                      />
                    ) : null}
                    {pos.liq_price > 0 ? (
                      <DetailDatum
                        label={t('review.detail.liq')}
                        value={
                          pos.entry_price > 0
                            ? `${fmtPrice(pos.liq_price)} (${fmtPctPoints(((pos.liq_price - pos.entry_price) / pos.entry_price) * 100)})`
                            : fmtPrice(pos.liq_price)
                        }
                        color="var(--state-warn)"
                      />
                    ) : null}
                    {pos.break_even_price != null && pos.break_even_price > 0 ? (
                      <DetailDatum label={t('review.detail.breakEven')} value={fmtPrice(pos.break_even_price)} />
                    ) : null}
                  </>
                );
              })()
            ) : activeTrade ? (
              (() => {
                const tr = activeTrade;
                const notional = Math.abs(tr.entry_price * tr.qty);
                const margin = tr.margin > 0 ? tr.margin : notional / Math.max(1, tr.leverage);
                const fillCount = tr.fills?.length ?? 0;
                const mmLabel =
                  tr.margin_mode === 'isolated'
                    ? t('review.detail.marginIsolated')
                    : t('review.detail.marginCross');
                return (
                  <>
                    <DetailDatum label={mmLabel} value={`${fmtCompactQty(tr.qty)} ${baseCoin(tr.symbol)}`} />
                    <DetailDatum label={t('review.detail.notional')} value={fmtUsd(notional)} />
                    <DetailDatum label={t('review.detail.margin')} value={fmtUsd(margin)} />
                    <DetailDatum
                      label={t('review.detail.grossPnl')}
                      value={fmtUsd(tr.realized_pnl, true)}
                      color={tr.realized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                    />
                    <DetailDatum label={t('review.detail.fee')} value={fmtUsd(tr.fee_usd === 0 ? 0 : -tr.fee_usd, true)} />
                    {Math.abs(tr.funding_usd) > 1e-6 ? (
                      <DetailDatum
                        label={t('review.detail.funding')}
                        value={fmtUsd(tr.funding_usd, true)}
                        color={tr.funding_usd >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                      />
                    ) : null}
                    {fillCount > 0 ? (
                      <DetailDatum
                        label={t('review.detail.fills')}
                        value={t('review.detail.fillsCount', { count: fillCount })}
                      />
                    ) : null}
                  </>
                );
              })()
            ) : null}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col">
          <KairosChart
            chartId="review-replay"
            symbol={symbol}
            timeframe={activeTf}
            availableTimeframes={REVIEW_TIMEFRAMES}
            onTimeframeChange={handleChangeTimeframe}
            statusSlot={reviewToolbarSlot}
            bars={chartBars}
            metrics={hideFuture ? [] : fullMetrics}
            direction={
              activeDelivery
                ? activeDelivery.side === 'short'
                  ? 'down'
                  : 'up'
                : activeTicket
                  ? activeTicket.ticket.direction
                  : activeTrade
                    ? activeTrade.direction === 'short' || activeTrade.direction === 'down'
                      ? 'down'
                      : 'up'
                    : activePosition
                      ? isShortPosition(activePosition)
                        ? 'down'
                        : 'up'
                      : undefined
            }
            priceLines={reviewPriceLines}
            tradeSegment={reviewTradeSegment}
            backgroundTrades={backgroundChartTrades}
            onSelectBackgroundTrade={
              plotMode === 'all' && sourceMode === 'traders'
                ? handleSelectBackgroundDelivery
                : undefined
            }
            onVisibleBackgroundTradeCountChange={
              plotMode === 'all' && sourceMode === 'traders'
                ? setVisibleBgTradeCount
                : undefined
            }
            viewportOverlayBadge={
              plotMode === 'all' && sourceMode === 'traders' && symbolDeliveries.length > 0
                ? t('review.plotMode.viewportCount', {
                    shown: totalVisibleTradesCount,
                    total: symbolDeliveries.length,
                  })
                : null
            }
            coverageWarning={coverageWarning}
            visibleRange={reviewVisibleRange}
            sessionKey={activeDeliveryExchange ?? sourceMode}
            fills={activeFills}
            ticketSignalAt={
              activeTicket && (!hideFuture || activeTicket.ticket.signal_at <= cursorTs)
                ? activeTicket.ticket.signal_at
                : null
            }
            drawings={chartDrawings}
            timeAnnotations={reviewTimeAnnotations}
            traderDeliveries={reviewTraderDeliveries}
            loading={barsLoading}
            loadingMore={loadingMoreBars}
            error={barsError}
            onLoadMoreHistory={hideFuture ? undefined : handleLoadMoreHistory}
            cursorTs={hideFuture ? cursorTs : null}
            onCursorDrag={(ts) => {
              stopLifecyclePlayback();
              setPlaying(false);
              setCursorTs(ts);
            }}
            hideFuture={hideFuture}
            futureCount={futureCount}
            followLatest={playing || hideFuture}
            onUserDrawing={handleUserDrawing}
            onUpdateDrawing={handleUpdateDrawing}
            onDeleteDrawing={handleDeleteDrawing}
            onEraseDrawings={handleEraseDrawings}
          />

          {sourceMode === 'traders' && phasedDeliveries.length > 0 ? (
            <ReviewFloatingHud
              open={hudOpen && !campaignModalOpen}
              onClose={() => setHudOpen(false)}
              onOpenModal={() => setCampaignModalOpen(true)}
              traderName={activeTrader?.nickname || activeDelivery?.trader_name || ''}
              account={accountCursorSnapshot}
              dailyAnchor={dailyAnchorSnapshot}
              btcCycle={activeBtcCycle}
            />
          ) : null}
        </div>

        {/* Unified Bottom Playback Dock (Act pills + Scrub timeline + Step/Speed) */}
        <div
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-t px-2 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {/* Left cluster: 01/02/03 compact act pills + play position */}
          <div className="flex shrink-0 items-center gap-1">
            {activeDelivery && subjectMatchesSymbol ? (
              <div
                className="flex shrink-0 items-center rounded-[5px] border p-0.5"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                {(
                  [
                    {
                      id: 'before' as const,
                      step: '01',
                      label: t('review.study.actBeforeShort'),
                      title: `${t('review.study.actBefore')} (1) — ${t('review.study.actBeforeHint')}`,
                    },
                    {
                      id: 'during' as const,
                      step: '02',
                      label: t('review.study.actDuringShort'),
                      title: `${t('review.study.actDuring')} (2) — ${t('review.study.actDuringHint')}`,
                    },
                    {
                      id: 'reveal' as const,
                      step: '03',
                      label: t('review.study.actRevealShort'),
                      title: `${t('review.study.actReveal')} (3) — ${t('review.study.actRevealHint')}`,
                    },
                  ] as const
                ).map((item) => {
                  const active = effectiveStoryboardAct === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectStoryboardAct(item.id)}
                      aria-pressed={active}
                      title={item.title}
                      className="kairos-press flex items-center gap-0.5 rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap"
                      style={{
                        backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                        color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                      }}
                    >
                      <span
                        className="font-mono text-[9px] font-semibold tabular-nums"
                        style={{ color: active ? 'var(--accent-brand-text)' : 'var(--text-muted)' }}
                      >
                        {item.step}
                      </span>
                      <span className="hidden xl:inline">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {canPlayLifecycle ? (
              <button
                type="button"
                onClick={handleToggleLifecyclePlay}
                title={t('review.scrub.playPositionTitle')}
                aria-pressed={lifecycleActive && playing}
                className="kairos-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor: lifecycleActive
                    ? 'var(--accent-brand-soft)'
                    : 'var(--bg-canvas)',
                  borderColor: lifecycleActive
                    ? 'var(--accent-brand)'
                    : 'var(--border-hairline)',
                  color: 'var(--accent-brand-text)',
                }}
              >
                {lifecycleActive && playing ? (
                  <Pause className="h-3 w-3" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                <span>
                  {lifecycleActive && playing
                    ? t('review.scrub.pausePosition')
                    : t('review.scrub.playPosition')}
                </span>
              </button>
            ) : null}
            {sourceMode === 'traders' && symbolDeliveries.length > 1 ? (
              <button
                type="button"
                onClick={handlePlayWindow}
                title={t('review.camp.playWindowTitle')}
                className="kairos-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Play className="h-3 w-3" />
                <span>{t('review.camp.playWindow')}</span>
              </button>
            ) : null}
          </div>

          {/* Center cluster: Jump Entry E · ‹ · ▷ · › · Scrub track · Jump Exit X */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <button
              type="button"
              disabled={selectedBounds.entrySec <= 0 || fullBars.length === 0}
              onClick={handleJumpEntry}
              title={t('review.scrub.entryPin')}
              className="kairos-btn flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-[5px] border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-40"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--accent-brand-text)',
              }}
            >
              <ArrowLeft className="h-2.5 w-2.5" />
              <span>{t('review.scrub.jumpEntry')}</span>
            </button>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                disabled={fullBars.length === 0}
                onClick={() => stepCursor(-1)}
                title={t('review.scrub.prevBar')}
                aria-label={t('review.scrub.prevBar')}
                className="kairos-btn grid h-6 w-5 place-items-center rounded border border-transparent disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={fullBars.length === 0}
                onClick={() => {
                  if (!hideFuture) setHideFuture(true);
                  setPlaying((p) => !p);
                }}
                title={playing ? t('review.scrub.pause') : t('review.scrub.play')}
                aria-label={playing ? t('review.scrub.pause') : t('review.scrub.play')}
                className="kairos-btn grid h-6 w-6 place-items-center rounded border disabled:opacity-40"
                style={{
                  backgroundColor: playing ? 'var(--accent-brand-soft)' : 'transparent',
                  borderColor: playing ? 'var(--accent-brand)' : 'transparent',
                  color: playing ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                }}
              >
                {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
              </button>
              <button
                type="button"
                disabled={fullBars.length === 0}
                onClick={() => stepCursor(1)}
                title={t('review.scrub.nextBar')}
                aria-label={t('review.scrub.nextBar')}
                className="kairos-btn grid h-6 w-5 place-items-center rounded border border-transparent disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Interactive timeline track with entry & revealed-exit pin markers */}
            <div className="relative flex h-6 min-w-[72px] flex-1 items-center">
              {entryPinPct != null ? (
                <button
                  type="button"
                  aria-label={t('review.scrub.entryPin')}
                  title={`${t('review.scrub.entryPin')} · ${fmtDateTimeWithSec(selectedBounds.entrySec)}`}
                  onClick={handleJumpEntry}
                  className="absolute top-0 bottom-0 z-10 flex -translate-x-1/2 flex-col items-center justify-center"
                  style={{ left: `${entryPinPct}%` }}
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{
                      backgroundColor:
                        activeDelivery?.side === 'short'
                          ? 'var(--candle-bear)'
                          : activeDelivery?.side === 'long'
                            ? 'var(--candle-bull)'
                            : 'var(--accent-brand)',
                      boxShadow: '0 0 0 1.5px var(--bg-surface)',
                    }}
                  />
                  <span
                    className="mt-0.5 h-2.5 w-[1.5px]"
                    style={{
                      backgroundColor:
                        activeDelivery?.side === 'short'
                          ? 'var(--candle-bear)'
                          : activeDelivery?.side === 'long'
                            ? 'var(--candle-bull)'
                            : 'var(--accent-brand)',
                    }}
                  />
                </button>
              ) : null}

              {exitPinPct != null ? (
                <button
                  type="button"
                  aria-label={t('review.scrub.exitPin')}
                  title={`${t('review.scrub.exitPin')} · ${fmtDateTimeWithSec(selectedBounds.exitSec)}`}
                  onClick={handleJumpExit}
                  className="absolute top-0 bottom-0 z-10 flex -translate-x-1/2 flex-col items-center justify-center"
                  style={{ left: `${exitPinPct}%` }}
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{
                      backgroundColor:
                        activeDelivery != null
                          ? activeDelivery.realized_pnl >= 0
                            ? 'var(--candle-bull)'
                            : 'var(--candle-bear)'
                          : 'var(--accent-info)',
                      boxShadow: '0 0 0 1.5px var(--bg-surface)',
                    }}
                  />
                  <span
                    className="mt-0.5 h-2.5 w-[1.5px]"
                    style={{
                      backgroundColor:
                        activeDelivery != null
                          ? activeDelivery.realized_pnl >= 0
                            ? 'var(--candle-bull)'
                            : 'var(--candle-bear)'
                          : 'var(--accent-info)',
                    }}
                  />
                </button>
              ) : null}

              <input
                type="range"
                aria-label={t('review.replay.cursorAria')}
                disabled={fullBars.length === 0}
                min={minCursorTs}
                max={Math.max(minCursorTs + 60, maxCursorTs)}
                step={Math.min(60, tfStepSec)}
                value={clampedCursor}
                onChange={(e) => {
                  stopLifecyclePlayback();
                  setPlaying(false);
                  if (!hideFuture) setHideFuture(true);
                  setCursorTs(Number(e.target.value));
                }}
                className="kairos-range relative z-[5] h-4 w-full disabled:opacity-40"
              />
            </div>

            <button
              type="button"
              disabled={
                deliveryOutcomeMasked ||
                tradeOutcomeMasked ||
                !hasClosedExit ||
                selectedBounds.exitSec < selectedBounds.entrySec ||
                fullBars.length === 0
              }
              onClick={handleJumpExit}
              title={
                deliveryOutcomeMasked || tradeOutcomeMasked
                  ? t('review.study.maskedValue')
                  : t('review.scrub.exitPin')
              }
              className="kairos-btn flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-[5px] border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-40"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--accent-info)',
              }}
            >
              <span>{t('review.scrub.jumpExit')}</span>
              <ArrowRight className="h-2.5 w-2.5" />
            </button>
          </div>

          {/* Right cluster: anomalies + step + speed */}
          <div className="flex shrink-0 items-center gap-1">
            {symbolAnomalyTimes.length > 0 ? (
              <div className="hidden shrink-0 items-center gap-0.5 xl:flex">
                <button
                  type="button"
                  title={t('review.replay.prevAnomaly')}
                  aria-label={t('review.replay.prevAnomaly')}
                  onClick={() => jumpAnomaly(-1)}
                  className="kairos-btn grid h-6 w-5 place-items-center rounded border border-transparent"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <SkipBack className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title={t('review.replay.nextAnomaly')}
                  aria-label={t('review.replay.nextAnomaly')}
                  onClick={() => jumpAnomaly(1)}
                  className="kairos-btn grid h-6 w-5 place-items-center rounded border border-transparent"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <SkipForward className="h-3 w-3" />
                </button>
              </div>
            ) : null}

            <select
              aria-label={t('chart.stepSizeAria')}
              value={stepBars}
              onChange={(e) => handleChangeStepBars(Number(e.target.value))}
              className="rounded border px-1 py-0.5 font-mono text-[10px] tabular-nums outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              {STEP_BAR_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {t('review.scrub.stepPrefix')} {t('chart.stepBarsOption', { count: n })}
                </option>
              ))}
            </select>

            <select
              aria-label={t('chart.playSpeedAria')}
              value={playSpeed}
              onChange={(e) => setPlaySpeed(Number(e.target.value))}
              className="rounded border px-1 py-0.5 font-mono text-[10px] tabular-nums outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              {REPLAY_SPEED_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {t('review.scrub.speedPrefix')} {s}x
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <ReviewJournalDrawer
        open={journalOpen}
        onClose={() => setJournalOpen(false)}
        subject={
          selectedSubject
            ? {
                kind: selectedSubject.kind,
                id: selectedSubject.id,
                symbol: subjectSymbol(selectedSubject),
              }
            : null
        }
        entry={
          selectedSubject
            ? journalEntries[`${selectedSubject.kind}:${selectedSubject.id}`] ?? null
            : null
        }
        saving={journalSaving}
        onSave={handleSaveJournal}
        onDelete={handleDeleteJournal}
        onExport={handleExportJournal}
      />
    </div>
  );
}

function DetailDatum({
  label,
  value,
  color,
  bold,
}: {
  label: string;
  value: string;
  color?: string;
  bold?: boolean;
}) {
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
        {label}
      </span>
      <span
        className={bold ? 'font-semibold' : 'font-medium'}
        style={{ color: color ?? 'var(--text-primary)' }}
      >
        {value}
      </span>
    </span>
  );
}
