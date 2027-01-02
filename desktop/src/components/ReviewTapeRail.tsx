import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  History,
  Loader2,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { ModalShell } from './ModalShell';
import { ListRowSkeleton } from './Skeleton';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';
import { useI18n } from '../i18n';
import type {
  PositionSnapshot,
  SyncedTrade,
  TicketBundle,
  Timeframe,
  TraderDelivery,
  TraderProfile,
  TraderSource,
} from '../types/kairos';
import {
  TIMEFRAME_SECONDS,
  fmtCompactUsd,
  fmtDateTimeSec,
  fmtPctPoints,
  fmtPrice,
  fmtR,
  fmtUsd,
  fmtUsdSizing,
} from '../utils/format';
import { computeDeliveryPositionSize } from '../utils/deliveryStudy';
import { isShortPosition } from '../utils/positionDirection';

export type ReviewSourceMode = 'mine' | 'traders';
export type ReviewSelectorTab = 'all' | 'positions' | 'closed' | 'tickets';
type DeliverySortMode = 'time' | 'best' | 'worst';
type DeliveryFilterMode = 'all' | 'win' | 'loss';
type DeliveryDurationFilter = 'all' | 'le15m' | '15m_1h' | '1h_4h' | 'gt4h';
type DeliverySideFilter = 'all' | 'long' | 'short';

export type ReviewTapeSubject =
  | { kind: 'ticket'; id: string; bundle: TicketBundle }
  | { kind: 'trade'; id: string; trade: SyncedTrade }
  | { kind: 'position'; id: string; position: PositionSnapshot }
  | { kind: 'delivery'; id: string; delivery: TraderDelivery };

export interface DeliveryWindowParams {
  symbol: string;
  tf: Timeframe;
  limit: number;
  beforeTs?: number;
  includeCycle: boolean;
  exchange?: string;
}

export function resolveDeliveryMarketExchange(
  delivery: Pick<TraderDelivery, 'source'>,
  trader?: Pick<TraderProfile, 'venue'> | null,
): string | undefined {
  if (delivery.source === 'okx') return 'okx';
  if (delivery.source === 'binance') return 'binance';
  if (delivery.source === 'snapshot') {
    const v = trader?.venue?.trim().toLowerCase();
    if (v === 'okx' || v === 'binance' || v === 'bybit') return v;
  }
  return undefined;
}

export function toEpochSec(ts: number | null | undefined): number {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
}

export function pickDeliveryTimeframe(delivery: TraderDelivery): Timeframe {
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  const durSec = closeSec > openSec ? closeSec - openSec : 0;
  if (durSec >= 0 && durSec <= 45 * 60) return '1m';
  if (durSec <= 6 * 3600) return '5m';
  if (durSec <= 24 * 3600) return '15m';
  if (durSec <= 4 * 86400) return '1h';
  return '4h';
}

export function buildDeliveryWindowParams(
  delivery: TraderDelivery,
  tf: Timeframe,
  exchange?: string,
): DeliveryWindowParams {
  const entrySec = toEpochSec(delivery.open_time);
  const exitSec =
    delivery.close_time > 0 ? Math.max(entrySec, toEpochSec(delivery.close_time)) : entrySec;
  const tfSec = TIMEFRAME_SECONDS[tf] ?? 900;
  const holdBars =
    entrySec > 0 && exitSec > entrySec ? Math.ceil((exitSec - entrySec) / tfSec) : 0;
  const leadInBars = 140;
  const trailOutBars = Math.min(180, Math.max(60, Math.round(Math.max(holdBars, 20) * 0.4)));
  const limit = Math.min(1500, Math.max(600, holdBars + leadInBars + trailOutBars));
  const effectiveTrail =
    holdBars + leadInBars + trailOutBars > 1500
      ? Math.max(30, 1500 - holdBars - leadInBars)
      : trailOutBars;
  const beforeTs =
    delivery.status === 'open' || exitSec <= 0
      ? undefined
      : effectiveTrail > 0
        ? exitSec + effectiveTrail * tfSec
        : entrySec + 1200 * tfSec;
  return {
    symbol: delivery.symbol,
    tf,
    limit,
    beforeTs,
    includeCycle: false,
    exchange,
  };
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
  return `${Number(lev.toFixed(1))}x`;
}

function fmtShortStamp(epochSec: number): string {
  return fmtDateTimeSec(epochSec);
}

function deliveryYear(epochSec: number): string {
  const full = fmtDateTimeSec(epochSec);
  return full.length >= 4 && /^\d{4}/.test(full) ? full.slice(0, 4) : '';
}

function fmtCompactDurationSec(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return '<1m';
  const totalMin = Math.round(sec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 24) return m > 0 ? `${h}h${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d${rh}h` : `${d}d`;
}

const DELIVERY_ROW_HEIGHT = 54;
const DELIVERY_OVERSCAN = 10;

function sourceTag(src: TraderSource, importedLabel: string, snapshotLabel: string): string {
  if (src === 'binance') return 'BN';
  if (src === 'okx') return 'OKX';
  if (src === 'imported') return importedLabel;
  if (src === 'snapshot') return snapshotLabel;
  return 'HL';
}

export interface ReviewTapeRailProps {
  open: boolean;
  onCollapse: () => void;
  sourceMode: ReviewSourceMode;
  onSourceModeChange: (mode: ReviewSourceMode) => void;

  // My trades tape
  selectorTab: ReviewSelectorTab;
  onSelectorTabChange: (tab: ReviewSelectorTab) => void;
  mySubjects: readonly ReviewTapeSubject[];
  selectedKey: string;
  onSelectSubject: (subj: ReviewTapeSubject) => void;

  // Public trader deliveries tape
  traderSourceFilter: TraderSource | 'all';
  onTraderSourceFilterChange: (src: TraderSource | 'all') => void;
  traders: readonly TraderProfile[];
  tradersLoading: boolean;
  tradersError: string | null;
  traderSearch: string;
  onTraderSearchChange: (q: string) => void;
  activeTrader: TraderProfile | null;
  onSelectTrader: (trader: TraderProfile) => void;
  isTraderPinned: boolean;
  onTogglePinTrader: () => void;
  deliveries: readonly TraderDelivery[];
  deliveriesLoading: boolean;
  deliveriesError: string | null;
  deliveriesHidden: boolean;
  onRefreshDeliveries: () => void;
  onOpenImport?: () => void;
  onDeleteImportedTrader?: (trader: TraderProfile) => void;
  isDeliveryCached: (delivery: TraderDelivery) => boolean;
  maskActiveOutcome?: boolean;
  maskAllOutcomes?: boolean;
  onFilteredDeliveriesChange?: (items: TraderDelivery[]) => void;
  onFilteredMySubjectsChange?: (items: ReviewTapeSubject[]) => void;
}

export function ReviewTapeRail({
  open,
  onCollapse,
  sourceMode,
  onSourceModeChange,
  selectorTab,
  onSelectorTabChange,
  mySubjects,
  selectedKey,
  onSelectSubject,
  traderSourceFilter,
  onTraderSourceFilterChange,
  traders,
  tradersLoading,
  tradersError,
  traderSearch,
  onTraderSearchChange,
  activeTrader,
  onSelectTrader,
  isTraderPinned,
  onTogglePinTrader,
  deliveries,
  deliveriesLoading,
  deliveriesError,
  deliveriesHidden,
  onRefreshDeliveries,
  onOpenImport,
  onDeleteImportedTrader,
  isDeliveryCached,
  maskActiveOutcome = false,
  maskAllOutcomes = false,
  onFilteredDeliveriesChange,
  onFilteredMySubjectsChange,
}: ReviewTapeRailProps) {
  const { t } = useI18n();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [myQuery, setMyQuery] = useState('');
  const [myOutcomeFilter, setMyOutcomeFilter] = useState<DeliveryFilterMode>('all');
  const [mySort, setMySort] = useState<DeliverySortMode>('time');
  const [deliverySort, setDeliverySort] = useState<DeliverySortMode>('time');
  const [deliveryFilter, setDeliveryFilter] = useState<DeliveryFilterMode>('all');
  const [durationFilter, setDurationFilter] = useState<DeliveryDurationFilter>('all');
  const [sideFilter, setSideFilter] = useState<DeliverySideFilter>('all');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [deliveryQuery, setDeliveryQuery] = useState('');
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(480);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  const deliveriesScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!dropdownOpen) {
      setConfirmDeleteId(null);
      return;
    }
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 10);
    const onOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('keydown', onEsc, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('keydown', onEsc, true);
    };
  }, [dropdownOpen]);

  // Reset per-trader search, year filter, and scroll when switching traders
  useEffect(() => {
    setDeliveryQuery('');
    setYearFilter('all');
    if (deliveriesScrollRef.current) {
      deliveriesScrollRef.current.scrollTop = 0;
    }
    setListScrollTop(0);
  }, [activeTrader?.id]);

  // Measure deliveries scroll viewport for virtualized rendering
  useEffect(() => {
    const el = deliveriesScrollRef.current;
    if (!el || sourceMode !== 'traders' || !open) return;
    const syncHeight = () => {
      if (el.clientHeight > 0) setListViewportHeight(el.clientHeight);
    };
    syncHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sourceMode, open]);

  // Keep active row scrolled into view for "mine" list
  useEffect(() => {
    if (sourceMode === 'mine') {
      activeRowRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedKey, sourceMode]);

  const sourceOptions = useMemo<ReadonlyArray<SegmentedOption<ReviewSourceMode>>>(
    () => [
      { value: 'mine', label: t('review.tape.mine'), activeColor: 'var(--accent-brand)' },
      { value: 'traders', label: t('review.tape.traders'), activeColor: 'var(--accent-brand)' },
    ],
    [t],
  );

  const myTabOptions = useMemo<ReadonlyArray<SegmentedOption<ReviewSelectorTab>>>(
    () => [
      { value: 'all', label: t('review.selector.tabAll'), activeColor: 'var(--accent-brand)' },
      { value: 'positions', label: t('review.selector.tabPositions'), activeColor: 'var(--accent-info)' },
      { value: 'closed', label: t('review.selector.tabClosed'), activeColor: 'var(--accent-brand)' },
      { value: 'tickets', label: t('review.selector.tabTickets'), activeColor: 'var(--accent-brand)' },
    ],
    [t],
  );

  const availableYears = useMemo(() => {
    const years = new Set<string>();
    for (let i = 0; i < deliveries.length; i += 1) {
      const y = deliveryYear(toEpochSec(deliveries[i].open_time));
      if (y) years.add(y);
    }
    return Array.from(years).sort((a, b) => a.localeCompare(b));
  }, [deliveries]);

  const activeDeliverySymbol = useMemo(() => {
    if (!selectedKey.startsWith('delivery:')) return '';
    const id = selectedKey.slice('delivery:'.length);
    const match = deliveries.find((d) => d.id === id);
    return match ? baseCoin(match.symbol).toUpperCase() : '';
  }, [selectedKey, deliveries]);

  const hasActiveSlicingFilter =
    deliveryFilter !== 'all' ||
    durationFilter !== 'all' ||
    sideFilter !== 'all' ||
    yearFilter !== 'all' ||
    deliveryQuery.trim().length > 0;

  const displayedDeliveries = useMemo(() => {
    const qUpper = deliveryQuery.trim().toUpperCase();
    const filtered = deliveries.filter((d) => {
      if (deliveryFilter === 'win' && d.realized_pnl < 0) return false;
      if (deliveryFilter === 'loss' && d.realized_pnl >= 0) return false;
      if (sideFilter !== 'all' && d.side !== sideFilter) return false;
      const openSec = toEpochSec(d.open_time);
      const closeSec = toEpochSec(d.close_time);
      if (durationFilter !== 'all') {
        const durSec = closeSec > openSec ? closeSec - openSec : 0;
        if (durationFilter === 'le15m' && durSec > 15 * 60) return false;
        if (durationFilter === '15m_1h' && (durSec <= 15 * 60 || durSec > 3600)) return false;
        if (durationFilter === '1h_4h' && (durSec <= 3600 || durSec > 4 * 3600)) return false;
        if (durationFilter === 'gt4h' && durSec <= 4 * 3600) return false;
      }
      if (yearFilter !== 'all' && deliveryYear(openSec) !== yearFilter) return false;
      if (qUpper && !d.symbol.toUpperCase().includes(qUpper)) return false;
      return true;
    });
    if (deliverySort === 'time') return filtered;
    const copy = [...filtered];
    if (deliverySort === 'best') {
      copy.sort((a, b) => b.realized_pnl - a.realized_pnl);
    } else {
      copy.sort((a, b) => a.realized_pnl - b.realized_pnl);
    }
    return copy;
  }, [
    deliveries,
    deliveryFilter,
    sideFilter,
    durationFilter,
    yearFilter,
    deliveryQuery,
    deliverySort,
  ]);

  useEffect(() => {
    onFilteredDeliveriesChange?.(displayedDeliveries);
  }, [displayedDeliveries, onFilteredDeliveriesChange]);

  // Reset scroll to top when sort/filter/search changes
  useEffect(() => {
    if (deliveriesScrollRef.current) {
      deliveriesScrollRef.current.scrollTop = 0;
    }
    setListScrollTop(0);
  }, [deliverySort, deliveryFilter, sideFilter, durationFilter, yearFilter, deliveryQuery]);

  const displayedMySubjects = useMemo(() => {
    const qUpper = myQuery.trim().toUpperCase();
    const subjectPnl = (subj: ReviewTapeSubject): number | null => {
      if (subj.kind === 'trade') return subj.trade.net_pnl;
      if (subj.kind === 'position') return subj.position.unrealized_pnl;
      if (subj.kind === 'ticket') {
        if (subj.bundle.linked_trade != null) return subj.bundle.linked_trade.net_pnl;
        if (subj.bundle.outcome != null) return subj.bundle.outcome.net_r;
        return null;
      }
      return subj.delivery.realized_pnl;
    };
    const subjectSym = (subj: ReviewTapeSubject): string => {
      if (subj.kind === 'trade') return subj.trade.symbol;
      if (subj.kind === 'position') return subj.position.symbol;
      if (subj.kind === 'ticket') return subj.bundle.ticket.symbol;
      return subj.delivery.symbol;
    };

    const filtered = mySubjects.filter((s) => {
      if (qUpper && !subjectSym(s).toUpperCase().includes(qUpper)) return false;
      if (myOutcomeFilter !== 'all') {
        const pnl = subjectPnl(s);
        if (pnl == null) return false;
        if (myOutcomeFilter === 'win' && pnl < 0) return false;
        if (myOutcomeFilter === 'loss' && pnl >= 0) return false;
      }
      return true;
    });

    if (mySort === 'time') return filtered;
    const copy = [...filtered];
    copy.sort((a, b) => {
      const pa = subjectPnl(a);
      const pb = subjectPnl(b);
      if (pa == null && pb == null) return 0;
      if (pa == null) return 1;
      if (pb == null) return -1;
      return mySort === 'best' ? pb - pa : pa - pb;
    });
    return copy;
  }, [mySubjects, myQuery, myOutcomeFilter, mySort]);

  useEffect(() => {
    onFilteredMySubjectsChange?.(displayedMySubjects);
  }, [displayedMySubjects, onFilteredMySubjectsChange]);

  const hasActiveMyFilter =
    myQuery.trim().length > 0 || myOutcomeFilter !== 'all' || mySort !== 'time';

  const activeIndex = useMemo(() => {
    if (sourceMode === 'traders') {
      return displayedDeliveries.findIndex((d) => `delivery:${d.id}` === selectedKey);
    }
    return displayedMySubjects.findIndex((s) => `${s.kind}:${s.id}` === selectedKey);
  }, [sourceMode, displayedDeliveries, displayedMySubjects, selectedKey]);

  // Scroll active virtualized delivery row into view only when the selected delivery changes (e.g. J/K),
  // never overriding scroll-to-top after changing sort, filter, or search query.
  const prevScrolledKeyRef = useRef<string>('');
  useEffect(() => {
    if (sourceMode !== 'traders') return;
    if (prevScrolledKeyRef.current === selectedKey) return;
    prevScrolledKeyRef.current = selectedKey;
    if (activeIndex < 0) return;
    const el = deliveriesScrollRef.current;
    if (!el) return;
    const rowTop = activeIndex * DELIVERY_ROW_HEIGHT;
    const rowBottom = rowTop + DELIVERY_ROW_HEIGHT;
    if (rowTop < el.scrollTop) {
      el.scrollTop = rowTop;
      setListScrollTop(rowTop);
    } else if (rowBottom > el.scrollTop + el.clientHeight) {
      const nextTop = Math.max(0, rowBottom - el.clientHeight);
      el.scrollTop = nextTop;
      setListScrollTop(nextTop);
    }
  }, [sourceMode, selectedKey, activeIndex]);

  const virtualStart = Math.max(
    0,
    Math.floor(listScrollTop / DELIVERY_ROW_HEIGHT) - DELIVERY_OVERSCAN,
  );
  const virtualEnd = Math.min(
    displayedDeliveries.length,
    Math.ceil((listScrollTop + listViewportHeight) / DELIVERY_ROW_HEIGHT) + DELIVERY_OVERSCAN,
  );
  const visibleDeliveries = displayedDeliveries.slice(virtualStart, virtualEnd);

  const totalCount =
    sourceMode === 'traders' ? displayedDeliveries.length : displayedMySubjects.length;

  if (!open) return null;

  return (
    <ModalShell
      onClose={onCollapse}
      title={t('review.selector.title')}
      icon={<History className="h-3.5 w-3.5" />}
      size="md"
      maxHeightClass="max-h-[84dvh]"
      closeAriaLabel={t('review.tape.collapse')}
      bodyClassName="flex min-h-0 flex-1 flex-col"
      subHeader={
        <div
          className="shrink-0 border-b px-3 py-2"
          style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-canvas)' }}
        >
          <SegmentedControl<ReviewSourceMode>
            options={sourceOptions}
            value={sourceMode}
            onChange={(next) => {
              setDropdownOpen(false);
              onSourceModeChange(next);
            }}
            size="xs"
            fullWidth
          />
        </div>
      }
      footer={
        <div className="flex w-full items-center justify-between font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
          <span>{t('review.tape.cycleHint')}</span>
          <span>
            {totalCount > 0 && activeIndex >= 0
              ? t('review.tape.positionCount', { index: activeIndex + 1, total: totalCount })
              : `0/${totalCount}`}
          </span>
        </div>
      }
    >
      {sourceMode === 'mine' ? (
        <>
          <div
            className="shrink-0 space-y-2 border-b px-2.5 py-2"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <SegmentedControl<ReviewSelectorTab>
              options={myTabOptions}
              value={selectorTab}
              onChange={onSelectorTabChange}
              size="xs"
              fullWidth
            />
            <div className="flex items-center gap-1">
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  type="text"
                  value={myQuery}
                  onChange={(e) => setMyQuery(e.target.value)}
                  placeholder={t('review.tape.deliverySearchPlaceholder')}
                  aria-label={t('review.tape.deliverySearchPlaceholder')}
                  className="w-full rounded-[5px] border py-1 pr-2 pl-6 font-mono text-[10px] outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>
              {onOpenImport ? (
                <button
                  type="button"
                  onClick={onOpenImport}
                  title={t('review.tape.importTitle')}
                  className="kairos-btn flex h-[24px] shrink-0 items-center gap-1 rounded-[5px] border px-1.5 text-[10px] font-medium whitespace-nowrap"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Upload className="h-3 w-3" />
                  <span>{t('review.tape.importBtn')}</span>
                </button>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-1.5 text-[10px]">
              <div
                className="flex items-center rounded-[5px] border p-0.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                {(['time', 'best', 'worst'] as const).map((mode) => {
                  const active = mySort === mode;
                  const label =
                    mode === 'time'
                      ? t('review.tape.sortTime')
                      : mode === 'best'
                        ? t('review.tape.sortBest')
                        : t('review.tape.sortWorst');
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setMySort(mode)}
                      className="rounded-[4px] px-1.5 py-0.5 font-medium whitespace-nowrap transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                        color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-1">
                <div
                  className="flex items-center rounded-[5px] border p-0.5"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  {(['all', 'win', 'loss'] as const).map((mode) => {
                    const active = myOutcomeFilter === mode;
                    const label =
                      mode === 'all'
                        ? t('review.tape.filterAll')
                        : mode === 'win'
                          ? t('review.tape.filterWin')
                          : t('review.tape.filterLoss');
                    const activeColor =
                      mode === 'win'
                        ? 'var(--pnl-pos)'
                        : mode === 'loss'
                          ? 'var(--pnl-neg)'
                          : 'var(--text-primary)';
                    return (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setMyOutcomeFilter(mode)}
                        className="rounded-[4px] px-1.5 py-0.5 font-semibold whitespace-nowrap transition-colors"
                        style={{
                          backgroundColor: active
                            ? mode === 'win'
                              ? 'var(--candle-bull-soft)'
                              : mode === 'loss'
                                ? 'var(--candle-bear-soft)'
                                : 'var(--bg-elevated)'
                            : 'transparent',
                          color: active ? activeColor : 'var(--text-secondary)',
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                {hasActiveMyFilter ? (
                  <button
                    type="button"
                    onClick={() => {
                      setMyQuery('');
                      setMyOutcomeFilter('all');
                      setMySort('time');
                    }}
                    title={t('review.tape.filterReset')}
                    aria-label={t('review.tape.filterReset')}
                    className="kairos-btn rounded-[4px] border p-1"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="min-h-0 flex-1 divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
            {displayedMySubjects.length === 0 ? (
              <div
                className="px-3 py-10 text-center text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('review.selector.emptyFiltered')}
              </div>
            ) : (
              displayedMySubjects.map((subj) => {
                if (subj.kind === 'delivery') return null;
                const subjKey = `${subj.kind}:${subj.id}`;
                const active = selectedKey === subjKey;
                if (subj.kind === 'ticket') {
                  const b = subj.bundle;
                  const isShort = b.ticket.direction === 'down';
                  const dir = isShort ? t('review.dir.short') : t('review.dir.long');
                  const win = (b.outcome?.net_r ?? 0) >= 0;
                  return (
                    <button
                      key={subjKey}
                      ref={active ? activeRowRef : null}
                      type="button"
                      onClick={() => onSelectSubject(subj)}
                      className="kairos-list-item kairos-row relative flex w-full items-center gap-2 border-b px-2.5 py-2 text-left"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                        borderColor: 'var(--border-hairline)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                        style={{
                          backgroundColor: active
                            ? 'var(--accent-brand)'
                            : b.outcome
                              ? win
                                ? 'var(--candle-bull)'
                                : 'var(--candle-bear)'
                              : 'var(--border-strong)',
                        }}
                      />
                      <div className="min-w-0 flex-1 pl-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className="truncate font-mono text-[11px] font-semibold tabular-nums"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {cleanSymbol(b.ticket.symbol)}
                          </span>
                          <span
                            className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                            style={{
                              backgroundColor: isShort
                                ? 'var(--candle-bear-soft)'
                                : 'var(--candle-bull-soft)',
                              borderColor: isShort
                                ? 'color-mix(in srgb, var(--candle-bear) 32%, transparent)'
                                : 'color-mix(in srgb, var(--candle-bull) 32%, transparent)',
                              color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                            }}
                          >
                            {dir} {b.ticket.grade}
                          </span>
                        </div>
                        <div
                          className="mt-1 flex items-center justify-between font-mono text-[10px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span>{fmtShortStamp(b.ticket.signal_at || b.ticket.created_at)}</span>
                          {b.outcome ? (
                            <span
                              style={{
                                color: win ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                              }}
                            >
                              {fmtR(b.outcome.net_r)}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  );
                }

                if (subj.kind === 'trade') {
                  const tr = subj.trade;
                  const isShort = tr.direction === 'short' || tr.direction === 'down';
                  const dir = isShort ? t('review.dir.short') : t('review.dir.long');
                  const win = tr.net_pnl >= 0;
                  const durSec =
                    tr.exit_time_ms > tr.entry_time_ms && tr.entry_time_ms > 0
                      ? Math.floor((tr.exit_time_ms - tr.entry_time_ms) / 1000)
                      : 0;
                  return (
                    <button
                      key={subjKey}
                      ref={active ? activeRowRef : null}
                      type="button"
                      onClick={() => onSelectSubject(subj)}
                      className="kairos-list-item kairos-row relative flex w-full items-center gap-2 border-b px-2.5 py-2 text-left"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                        borderColor: 'var(--border-hairline)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                        style={{
                          backgroundColor: active
                            ? 'var(--accent-brand)'
                            : win
                              ? 'var(--candle-bull)'
                              : 'var(--candle-bear)',
                        }}
                      />
                      <div className="min-w-0 flex-1 pl-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex min-w-0 items-center gap-1">
                            <span
                              className="truncate font-mono text-[11px] font-semibold tabular-nums"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {cleanSymbol(tr.symbol)}
                            </span>
                            {tr.exchange === 'imported' ? (
                              <span
                                className="shrink-0 rounded px-1 py-0.5 font-mono text-[8.5px] font-semibold uppercase"
                                style={{
                                  backgroundColor: 'var(--accent-info-soft)',
                                  color: 'var(--accent-info)',
                                }}
                              >
                                {t('review.tape.importedBadge')}
                              </span>
                            ) : null}
                          </div>
                          <span
                            className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                            style={{
                              backgroundColor: isShort
                                ? 'var(--candle-bear-soft)'
                                : 'var(--candle-bull-soft)',
                              borderColor: isShort
                                ? 'color-mix(in srgb, var(--candle-bear) 32%, transparent)'
                                : 'color-mix(in srgb, var(--candle-bull) 32%, transparent)',
                              color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                            }}
                          >
                            {dir} {fmtLev(tr.leverage)}
                          </span>
                        </div>
                        <div
                          className="mt-1 flex items-center justify-between font-mono text-[10px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span>
                            {fmtShortStamp(Math.floor((tr.entry_time_ms || tr.exit_time_ms) / 1000))}
                            {durSec > 0 ? ` · ${fmtCompactDurationSec(durSec)}` : ''}
                          </span>
                          <span
                            className="font-medium"
                            style={{ color: win ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                          >
                            {fmtUsd(tr.net_pnl, true)}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                }

                const pos = subj.position;
                const isShort = isShortPosition(pos);
                const dir = isShort ? t('review.dir.short') : t('review.dir.long');
                const win = pos.unrealized_pnl >= 0;
                return (
                  <button
                    key={subjKey}
                    ref={active ? activeRowRef : null}
                    type="button"
                    onClick={() => onSelectSubject(subj)}
                    className="kairos-list-item kairos-row relative flex w-full items-center gap-2 border-b px-2.5 py-2 text-left"
                    style={{
                      backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                      style={{
                        backgroundColor: active ? 'var(--accent-info)' : win ? 'var(--candle-bull)' : 'var(--candle-bear)',
                      }}
                    />
                    <div className="min-w-0 flex-1 pl-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className="truncate font-mono text-[11px] font-semibold tabular-nums"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {cleanSymbol(pos.symbol)}
                        </span>
                        <span
                          className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                          style={{
                            backgroundColor: isShort
                              ? 'var(--candle-bear-soft)'
                              : 'var(--candle-bull-soft)',
                            borderColor: isShort
                              ? 'color-mix(in srgb, var(--candle-bear) 32%, transparent)'
                              : 'color-mix(in srgb, var(--candle-bull) 32%, transparent)',
                            color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                          }}
                        >
                          {dir} {fmtLev(pos.leverage)}
                        </span>
                      </div>
                      <div
                        className="mt-1 flex items-center justify-between font-mono text-[10px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>
                          {fmtCompactQty(pos.qty)} {baseCoin(pos.symbol)} · {fmtPrice(pos.entry_price)}
                        </span>
                        <span
                          className="font-medium"
                          style={{ color: win ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                        >
                          {fmtUsd(pos.unrealized_pnl, true)}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </>
      ) : (
        <>
          {/* Source filter pills + Trader selector + summary line */}
          <div
            className="shrink-0 space-y-2 border-b px-2.5 py-2"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="space-y-1.5">
              <div
                className="flex w-full items-center rounded-[5px] border p-0.5 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                {(['all', 'imported', 'binance', 'okx', 'hyperliquid'] as const).map((src) => {
                  const active = traderSourceFilter === src;
                  const label =
                    src === 'all'
                      ? t('review.tape.sourceAll')
                      : src === 'imported'
                        ? t('review.tape.sourceImported')
                        : src === 'binance'
                          ? 'BN'
                          : src === 'okx'
                            ? 'OKX'
                            : 'HL';
                  return (
                    <button
                      key={src}
                      type="button"
                      onClick={() => onTraderSourceFilterChange(src)}
                      className="flex-1 rounded-[4px] px-1 py-0.5 font-medium whitespace-nowrap transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                        color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-1">
                {onOpenImport ? (
                  <button
                    type="button"
                    onClick={onOpenImport}
                    title={t('review.tape.importTitle')}
                    aria-label={t('review.tape.importTitle')}
                    className="kairos-btn flex h-6 flex-1 items-center justify-center gap-1 rounded-[5px] border px-2 text-[10px] font-medium whitespace-nowrap"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Upload className="h-3 w-3" />
                    <span>{t('review.tape.importBtn')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={onRefreshDeliveries}
                  disabled={deliveriesLoading || !activeTrader}
                  title={t('review.tape.refresh')}
                  aria-label={t('review.tape.refresh')}
                  className="kairos-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border disabled:opacity-40"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <RefreshCw className={`h-3 w-3 ${deliveriesLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {/* Searchable trader selector dropdown */}
            <div ref={dropdownRef} className="relative">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-expanded={dropdownOpen}
                  aria-haspopup="listbox"
                  onClick={() => setDropdownOpen((v) => !v)}
                  className="kairos-btn flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-[6px] border px-2 py-1.5 text-left text-[11px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: dropdownOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {activeTrader ? (
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-semibold"
                        style={{
                          backgroundColor: activeTrader.snapshot
                            ? 'var(--accent-brand-soft)'
                            : 'var(--bg-elevated)',
                          color: activeTrader.snapshot
                            ? 'var(--accent-brand-text)'
                            : 'var(--text-secondary)',
                        }}
                      >
                        {sourceTag(
                          activeTrader.source,
                          t('review.tape.sourceImported'),
                          t('review.tape.sourceSnapshot'),
                        )}
                      </span>
                      <span className="truncate font-medium">{activeTrader.nickname}</span>
                    </span>
                  ) : (
                    <span className="truncate" style={{ color: 'var(--text-muted)' }}>
                      {tradersLoading
                        ? t('review.tape.traderLoading')
                        : t('review.tape.traderSelect')}
                    </span>
                  )}
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                      dropdownOpen ? 'rotate-180' : ''
                    }`}
                    style={{ color: 'var(--text-muted)' }}
                  />
                </button>
                {activeTrader ? (
                  <button
                    type="button"
                    aria-pressed={isTraderPinned}
                    title={
                      isTraderPinned
                        ? t('review.tape.overlayPinned')
                        : t('review.tape.overlayPin')
                    }
                    aria-label={
                      isTraderPinned
                        ? t('review.tape.overlayPinned')
                        : t('review.tape.overlayPin')
                    }
                    onClick={onTogglePinTrader}
                    className="kairos-btn grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[6px] border"
                    style={{
                      backgroundColor: isTraderPinned
                        ? 'var(--accent-brand-soft)'
                        : 'var(--bg-surface)',
                      borderColor: isTraderPinned
                        ? 'var(--accent-brand)'
                        : 'var(--border-hairline)',
                      color: isTraderPinned ? 'var(--accent-brand-text)' : 'var(--text-muted)',
                    }}
                  >
                    <Pin className="h-3 w-3" />
                  </button>
                ) : null}
              </div>

              {dropdownOpen ? (
                <div
                  className="kairos-floating kairos-animate-popover absolute top-[calc(100%+4px)] right-0 left-0 z-40 flex max-h-[300px] flex-col overflow-hidden rounded-[8px]"
                  role="listbox"
                  aria-label={t('review.tape.traderSelect')}
                >
                  <div
                    className="relative border-b p-1.5"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3.5 h-3 w-3 -translate-y-1/2"
                      style={{ color: 'var(--text-muted)' }}
                    />
                    <input
                      ref={searchInputRef}
                      type="text"
                      value={traderSearch}
                      onChange={(e) => onTraderSearchChange(e.target.value)}
                      placeholder={t('review.tape.traderSearch')}
                      className="w-full rounded-[5px] border py-1 pr-2 pl-7 text-[11px] outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <div className="min-h-0 flex-1 divide-y overflow-y-auto" style={{ borderColor: 'var(--border-hairline)' }}>
                    {tradersLoading && traders.length === 0 ? (
                      <div
                        className="flex items-center justify-center gap-1.5 py-6 text-[11px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Loader2 className="h-3 w-3 animate-spin" style={{ color: 'var(--text-secondary)' }} />
                        <span>{t('review.tape.traderLoading')}</span>
                      </div>
                    ) : traders.length === 0 ? (
                      <div
                        className="px-3 py-6 text-center text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {tradersError ||
                          (traderSourceFilter === 'imported'
                            ? t('review.tape.importedEmptyHint')
                            : t('review.tape.traderEmpty'))}
                      </div>
                    ) : (
                      traders.map((tr) => {
                        const isCur = activeTrader?.id === tr.id;
                        const isImported = tr.source === 'imported' && !tr.snapshot;
                        const isSnapshot = Boolean(tr.snapshot || tr.source === 'snapshot');
                        const isConfirmingDelete = confirmDeleteId === tr.id;
                        return (
                          <div
                            key={tr.id}
                            className="kairos-list-item kairos-row flex w-full items-center gap-1 border-b px-1.5 py-0.5"
                            style={{
                              backgroundColor: isCur ? 'var(--bg-elevated)' : 'transparent',
                              borderColor: 'var(--border-hairline)',
                            }}
                          >
                            <button
                              type="button"
                              role="option"
                              aria-selected={isCur}
                              onClick={() => {
                                onSelectTrader(tr);
                                setDropdownOpen(false);
                              }}
                              className="flex min-w-0 flex-1 items-center justify-between gap-2 px-1 py-1 text-left text-[11px]"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-semibold"
                                  style={{
                                    backgroundColor:
                                      isImported || isSnapshot
                                        ? 'var(--accent-brand-soft)'
                                        : 'var(--bg-canvas)',
                                    color:
                                      isImported || isSnapshot
                                        ? 'var(--accent-brand-text)'
                                        : 'var(--text-secondary)',
                                  }}
                                >
                                  {sourceTag(
                                    tr.source,
                                    t('review.tape.sourceImported'),
                                    t('review.tape.sourceSnapshot'),
                                  )}
                                </span>
                                <span
                                  className="truncate font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {tr.nickname}
                                </span>
                                {isCur ? (
                                  <Check
                                    className="h-3 w-3 shrink-0"
                                    style={{ color: 'var(--accent-brand-text)' }}
                                  />
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums">
                                <span
                                  style={{
                                    color: isSnapshot
                                      ? tr.pnl_30d >= 0
                                        ? 'var(--pnl-pos)'
                                        : 'var(--pnl-neg)'
                                      : tr.roi_30d >= 0
                                        ? 'var(--pnl-pos)'
                                        : 'var(--pnl-neg)',
                                  }}
                                >
                                  {isSnapshot
                                    ? fmtCompactUsd(tr.pnl_30d, true)
                                    : fmtPctPoints(tr.roi_30d, 0)}
                                </span>
                                <span style={{ color: 'var(--text-muted)' }}>
                                  {tr.win_rate > 0 ? `${tr.win_rate.toFixed(0)}%` : '—'}
                                </span>
                              </div>
                            </button>
                            {isImported && onDeleteImportedTrader ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isConfirmingDelete) {
                                    setConfirmDeleteId(null);
                                    onDeleteImportedTrader(tr);
                                  } else {
                                    setConfirmDeleteId(tr.id);
                                  }
                                }}
                                title={
                                  isConfirmingDelete
                                    ? t('review.tape.deleteConfirm')
                                    : t('review.tape.deleteImported')
                                }
                                aria-label={
                                  isConfirmingDelete
                                    ? t('review.tape.deleteConfirm')
                                    : t('review.tape.deleteImported')
                                }
                                className="kairos-btn shrink-0 rounded-[4px] border px-1 py-0.5 text-[9px] font-medium"
                                style={{
                                  backgroundColor: isConfirmingDelete
                                    ? 'var(--candle-bear-soft)'
                                    : 'transparent',
                                  borderColor: isConfirmingDelete
                                    ? 'var(--border-hairline)'
                                    : 'transparent',
                                  color: isConfirmingDelete
                                    ? 'var(--pnl-neg)'
                                    : 'var(--text-muted)',
                                }}
                              >
                                {isConfirmingDelete ? (
                                  t('review.tape.deleteConfirm')
                                ) : (
                                  <Trash2 className="h-3 w-3" />
                                )}
                              </button>
                            ) : null}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : null}
            </div>

            {/* Tiny trader summary line */}
            {activeTrader ? (
              <div className="space-y-1">
                <div
                  className="flex items-center justify-between font-mono text-[10px] tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>
                    {activeTrader.snapshot
                      ? t('review.tape.summaryPnl')
                      : t('review.tape.summaryRoi')}{' '}
                    <span
                      className="font-semibold"
                      style={{
                        color: activeTrader.snapshot
                          ? activeTrader.pnl_30d >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)'
                          : activeTrader.roi_30d >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)',
                      }}
                    >
                      {activeTrader.snapshot
                        ? fmtCompactUsd(activeTrader.pnl_30d, true)
                        : fmtPctPoints(activeTrader.roi_30d, 1)}
                    </span>
                  </span>
                  <span>
                    {t('review.tape.summaryWin')}{' '}
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {activeTrader.win_rate > 0
                        ? `${activeTrader.win_rate.toFixed(activeTrader.snapshot ? 2 : 0)}%`
                        : '—'}
                    </span>
                  </span>
                  <span>
                    {t('review.tape.summaryCount')}{' '}
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {deliveries.length || activeTrader.delivery_count || 0}
                    </span>
                  </span>
                </div>
                {activeTrader.snapshot ? (
                  <div
                    className="rounded-[5px] border px-1.5 py-1 text-[9.5px] leading-snug"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    {t('review.tape.snapshotDisclaimer', {
                      asOf: activeTrader.data_as_of || '2024-06-20',
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Delivery symbol/note search + slicing filters (covers full dataset, zero extra API calls) */}
            {deliveries.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1">
                  <div className="relative min-w-0 flex-1">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2"
                      style={{ color: 'var(--text-muted)' }}
                    />
                    <input
                      type="text"
                      value={deliveryQuery}
                      onChange={(e) => setDeliveryQuery(e.target.value)}
                      placeholder={t('review.tape.deliverySearchPlaceholder')}
                      aria-label={t('review.tape.deliverySearchPlaceholder')}
                      className="w-full rounded-[5px] border py-1 pr-2 pl-6 font-mono text-[10px] outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>
                  {activeDeliverySymbol ? (
                    <button
                      type="button"
                      title={t('review.tape.clusterFilterTitle')}
                      aria-pressed={deliveryQuery.trim().toUpperCase() === activeDeliverySymbol}
                      onClick={() => {
                        setDeliveryQuery((prev) =>
                          prev.trim().toUpperCase() === activeDeliverySymbol ? '' : activeDeliverySymbol,
                        );
                      }}
                      className="kairos-btn h-[24px] shrink-0 rounded-[5px] border px-1.5 text-[10px] font-medium whitespace-nowrap"
                      style={{
                        backgroundColor:
                          deliveryQuery.trim().toUpperCase() === activeDeliverySymbol
                            ? 'var(--accent-brand-soft)'
                            : 'var(--bg-surface)',
                        borderColor:
                          deliveryQuery.trim().toUpperCase() === activeDeliverySymbol
                            ? 'var(--accent-brand)'
                            : 'var(--border-hairline)',
                        color:
                          deliveryQuery.trim().toUpperCase() === activeDeliverySymbol
                            ? 'var(--accent-brand-text)'
                            : 'var(--text-secondary)',
                      }}
                    >
                      {t('review.tape.clusterFilter')}
                    </button>
                  ) : null}
                </div>
                <div className="flex items-center justify-between gap-1.5 text-[10px]">
                  <div
                    className="flex items-center rounded-[5px] border p-0.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    {(['time', 'best', 'worst'] as const).map((mode) => {
                      const active = deliverySort === mode;
                      const label =
                        mode === 'time'
                          ? t('review.tape.sortTime')
                          : mode === 'best'
                            ? t('review.tape.sortBest')
                            : t('review.tape.sortWorst');
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setDeliverySort(mode)}
                          className="rounded-[4px] px-1.5 py-0.5 font-medium whitespace-nowrap transition-colors"
                          style={{
                            backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                            color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <div
                    className="flex items-center rounded-[5px] border p-0.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-hairline)',
                    }}
                  >
                    {(['all', 'win', 'loss'] as const).map((mode) => {
                      const active = deliveryFilter === mode;
                      const label =
                        mode === 'all'
                          ? t('review.tape.filterAll')
                          : mode === 'win'
                            ? t('review.tape.filterWin')
                            : t('review.tape.filterLoss');
                      const activeColor =
                        mode === 'win'
                          ? 'var(--pnl-pos)'
                          : mode === 'loss'
                            ? 'var(--pnl-neg)'
                            : 'var(--text-primary)';
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setDeliveryFilter(mode)}
                          className="rounded-[4px] px-1.5 py-0.5 font-semibold whitespace-nowrap transition-colors"
                          style={{
                            backgroundColor: active
                              ? mode === 'win'
                                ? 'var(--candle-bull-soft)'
                                : mode === 'loss'
                                  ? 'var(--candle-bear-soft)'
                                  : 'var(--bg-elevated)'
                              : 'transparent',
                            color: active ? activeColor : 'var(--text-secondary)',
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-1 text-[10px]">
                  <select
                    aria-label={t('review.tape.filterDurationAll')}
                    value={durationFilter}
                    onChange={(e) => setDurationFilter(e.target.value as DeliveryDurationFilter)}
                    className="min-w-0 flex-1 rounded-[4px] border px-1 py-0.5 font-mono text-[9.5px] outline-none"
                    style={{
                      backgroundColor: durationFilter !== 'all' ? 'var(--accent-brand-soft)' : 'var(--bg-surface)',
                      borderColor: durationFilter !== 'all' ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      color: durationFilter !== 'all' ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                    }}
                  >
                    <option value="all">{t('review.tape.filterDurationAll')}</option>
                    <option value="le15m">{t('review.tape.filterDurationLe15m')}</option>
                    <option value="15m_1h">{t('review.tape.filterDuration15m1h')}</option>
                    <option value="1h_4h">{t('review.tape.filterDuration1h4h')}</option>
                    <option value="gt4h">{t('review.tape.filterDurationGt4h')}</option>
                  </select>
                  <select
                    aria-label={t('review.tape.filterSideAll')}
                    value={sideFilter}
                    onChange={(e) => setSideFilter(e.target.value as DeliverySideFilter)}
                    className="min-w-0 flex-1 rounded-[4px] border px-1 py-0.5 text-[9.5px] outline-none"
                    style={{
                      backgroundColor: sideFilter !== 'all' ? 'var(--accent-brand-soft)' : 'var(--bg-surface)',
                      borderColor: sideFilter !== 'all' ? 'var(--accent-brand)' : 'var(--border-hairline)',
                      color: sideFilter !== 'all' ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                    }}
                  >
                    <option value="all">{t('review.tape.filterSideAll')}</option>
                    <option value="long">{t('review.tape.filterSideLong')}</option>
                    <option value="short">{t('review.tape.filterSideShort')}</option>
                  </select>
                  {availableYears.length > 1 ? (
                    <select
                      aria-label={t('review.tape.filterYearAll')}
                      value={yearFilter}
                      onChange={(e) => setYearFilter(e.target.value)}
                      className="min-w-0 flex-1 rounded-[4px] border px-1 py-0.5 font-mono text-[9.5px] outline-none"
                      style={{
                        backgroundColor: yearFilter !== 'all' ? 'var(--accent-brand-soft)' : 'var(--bg-surface)',
                        borderColor: yearFilter !== 'all' ? 'var(--accent-brand)' : 'var(--border-hairline)',
                        color: yearFilter !== 'all' ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                      }}
                    >
                      <option value="all">{t('review.tape.filterYearAll')}</option>
                      {availableYears.map((y) => (
                        <option key={y} value={y}>
                          {y}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  {hasActiveSlicingFilter ? (
                    <button
                      type="button"
                      title={t('review.tape.filterReset')}
                      aria-label={t('review.tape.filterReset')}
                      onClick={() => {
                        setDeliveryFilter('all');
                        setDurationFilter('all');
                        setSideFilter('all');
                        setYearFilter('all');
                        setDeliveryQuery('');
                      }}
                      className="kairos-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* High-density virtualized deliveries tape */}
          <div
            ref={deliveriesScrollRef}
            onScroll={(e) => setListScrollTop(e.currentTarget.scrollTop)}
            className="min-h-0 flex-1 overflow-y-auto"
          >
            {deliveriesLoading && deliveries.length === 0 ? (
              <ListRowSkeleton count={6} />
            ) : deliveriesHidden ? (
              <div
                className="px-3 py-10 text-center text-[11px]"
                style={{ color: 'var(--state-warn)' }}
              >
                {t('review.tape.traderHidden')}
              </div>
            ) : deliveries.length === 0 ? (
              <div
                className="px-3 py-10 text-center text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {deliveriesError || tradersError || t('review.tape.deliveriesEmpty')}
              </div>
            ) : displayedDeliveries.length === 0 ? (
              <div
                className="px-3 py-10 text-center text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('review.tape.filterEmpty')}
              </div>
            ) : (
              <div
                style={{
                  height: `${displayedDeliveries.length * DELIVERY_ROW_HEIGHT}px`,
                  position: 'relative',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    transform: `translateY(${virtualStart * DELIVERY_ROW_HEIGHT}px)`,
                  }}
                >
                  {visibleDeliveries.map((d) => {
                    const subjKey = `delivery:${d.id}`;
                    const active = selectedKey === subjKey;
                    const isShort = d.side === 'short';
                    const dir = isShort ? t('review.dir.short') : t('review.dir.long');
                    const win = d.realized_pnl >= 0;
                    const openSec = toEpochSec(d.open_time);
                    const closeSec = toEpochSec(d.close_time);
                    const durSec = closeSec > openSec ? closeSec - openSec : 0;
                    const posSize = computeDeliveryPositionSize(d);
                    const warm = isDeliveryCached(d);
                    const outcomeMasked = active ? maskActiveOutcome : maskAllOutcomes;

                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onSelectSubject({ kind: 'delivery', id: d.id, delivery: d })}
                        className="kairos-list-item kairos-row relative box-border flex h-[54px] w-full flex-col justify-center gap-0.5 border-b px-2.5 text-left"
                        style={{
                          backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                          borderColor: 'var(--border-hairline)',
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className="absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                          style={{
                            backgroundColor: active
                              ? 'var(--accent-brand)'
                              : outcomeMasked
                                ? 'var(--border-strong)'
                                : win
                                  ? 'var(--candle-bull)'
                                  : 'var(--candle-bear)',
                          }}
                        />

                        <div className="flex w-full items-center justify-between gap-1.5 pl-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className="truncate font-mono text-[11px] font-semibold tabular-nums"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {cleanSymbol(d.symbol)}
                            </span>
                            <span
                              className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                              style={{
                                backgroundColor: isShort
                                  ? 'var(--candle-bear-soft)'
                                  : 'var(--candle-bull-soft)',
                                borderColor: isShort
                                  ? 'color-mix(in srgb, var(--candle-bear) 32%, transparent)'
                                  : 'color-mix(in srgb, var(--candle-bull) 32%, transparent)',
                                color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                              }}
                            >
                              {dir} {fmtLev(d.leverage)}
                            </span>
                          </div>

                          <span
                            title={outcomeMasked ? t('review.study.maskedValue') : undefined}
                            aria-label={outcomeMasked ? t('review.study.maskedValue') : undefined}
                            className={`shrink-0 tabular-nums ${outcomeMasked ? 'font-sans text-[10px]' : 'font-mono text-[11px] font-semibold'}`}
                            style={{
                              color: outcomeMasked
                                ? 'var(--text-muted)'
                                : win
                                  ? 'var(--pnl-pos)'
                                  : 'var(--pnl-neg)',
                            }}
                          >
                            {outcomeMasked ? t('review.tape.blindRowMask') : fmtUsd(d.realized_pnl, true)}
                          </span>
                        </div>

                        <div
                          className="flex w-full items-center justify-between gap-1 pl-1 font-mono text-[9.5px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                            <span className="shrink-0">{fmtShortStamp(openSec)}</span>
                            {!outcomeMasked && durSec > 0 ? (
                              <span className="shrink-0">· {fmtCompactDurationSec(durSec)}</span>
                            ) : null}
                            {posSize.notionalUsd != null ? (
                              <span
                                className="truncate"
                                style={{ color: 'var(--text-secondary)' }}
                                title={t('review.tape.marginSizeTooltip', {
                                  notional: fmtUsdSizing(posSize.notionalUsd),
                                  margin: fmtUsdSizing(posSize.marginUsd),
                                })}
                              >
                                · {fmtCompactUsd(posSize.notionalUsd)}
                              </span>
                            ) : null}
                          </div>

                          <span className="flex shrink-0 items-center gap-1">
                            <span
                              title={outcomeMasked ? t('review.study.maskedValue') : undefined}
                              style={{
                                color: outcomeMasked
                                  ? 'var(--text-muted)'
                                  : d.roi_pct >= 0
                                    ? 'var(--pnl-pos)'
                                    : 'var(--pnl-neg)',
                              }}
                            >
                              {outcomeMasked ? '···' : fmtPctPoints(d.roi_pct, 1)}
                            </span>
                            {warm ? (
                              <span
                                title={t('review.tape.cachedTitle')}
                                aria-label={t('review.tape.cached')}
                                className="inline-flex items-center gap-0.5 text-[9px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                <span
                                  className="inline-block h-1.5 w-1.5 rounded-full"
                                  style={{ backgroundColor: 'var(--accent-info)' }}
                                />
                              </span>
                            ) : null}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </ModalShell>
  );
}
