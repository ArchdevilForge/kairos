import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Info, Radar, RefreshCw, Star, X } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { PaginationBar } from './PaginationBar';
import { ListRowSkeleton, OptionsPairSkeleton } from './Skeleton';
import { useI18n } from '../i18n';
import type { DeskClient } from '../services/deskClient';
import type {
  OptionsPulse,
  ScreenerItem,
  ScreenerResponse,
  WatchlistItem,
} from '../types/kairos';
import { normalizeSymbolKey, sameSymbol } from '../utils/doctrine';
import { fmtPctPoints, fmtPrice } from '../utils/format';

export interface WatchScreenerPanelProps {
  open: boolean;
  onClose: () => void;
  client: DeskClient;
  exchange: string;
  activeSymbol: string;
  watchlist: readonly WatchlistItem[];
  pendingSymbols: ReadonlySet<string>;
  onToggleWatchlist: (symbol: string) => void;
  onSelectSymbol: (symbol: string) => void;
  onScreenerItemsLoaded?: (items: ScreenerItem[]) => void;
  drawerRef?: React.RefObject<HTMLElement | null>;
  closeBtnRef?: React.RefObject<HTMLButtonElement | null>;
}

type ScreenerFilter = 'all' | 'top' | 'leader' | 'squeeze_seed' | 'oi_anomaly' | 'quiet_build' | 'resilient';

interface BadgeSpec {
  key: string;
  label: string;
  bg: string;
  fg: string;
}

const MAX_POLL_RETRIES = 20;
const POLL_DELAY_MS = 3_000;

const dtfHmUtc8 = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function fmtTimeHm(epochSec: number | null | undefined): string {
  if (epochSec == null || !Number.isFinite(epochSec) || epochSec <= 0) return '—';
  const ms = epochSec > 1e12 ? epochSec : epochSec * 1000;
  return dtfHmUtc8.format(ms);
}

function baseTicker(sym: string): string {
  const clean = sym.trim().replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
  if (clean.length > 4 && /USDT$/i.test(clean)) {
    return clean.slice(0, -4);
  }
  return clean;
}

function fmtStrike(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  return `$${fmtPrice(v)}`;
}

function fmtOiPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function fmtFundingPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtScore(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return Math.round(v).toString();
}

function toneForPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v === 0) return 'var(--text-secondary)';
  return v > 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)';
}

function matchesFilter(item: ScreenerItem, filter: ScreenerFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'top':
      return item.rec_tier === 'top';
    case 'leader':
      return item.leader_tier === 'true_leader' || item.leader_tier === 'emerging' || Boolean(item.is_sector_leader);
    case 'squeeze_seed':
      return item.regime === 'squeeze_seed';
    case 'oi_anomaly':
      return item.regime === 'oi_anomaly' || item.oi_signal !== 'none';
    case 'quiet_build':
      return item.oi_signal === 'quiet_build';
    case 'resilient':
      return (
        item.regime === 'leader' ||
        item.rs_resilience_score >= 60 ||
        item.rs_vs_btc_24h_pct > 1.5
      );
    default: {
      const _exhaustive: never = filter;
      return Boolean(_exhaustive);
    }
  }
}

const REASON_META: Record<string, { labelKey: Parameters<ReturnType<typeof useI18n>['t']>[0]; bg: string; fg: string }> = {
  trend_long: { labelKey: 'watch.screener.reasonTrendLong', bg: 'var(--candle-bull-soft)', fg: 'var(--pnl-pos)' },
  trend_short: { labelKey: 'watch.screener.reasonTrendShort', bg: 'var(--candle-bear-soft)', fg: 'var(--pnl-neg)' },
  tight_range: { labelKey: 'watch.screener.reasonTightRange', bg: 'var(--accent-info-soft)', fg: 'var(--accent-info)' },
  near_ema: { labelKey: 'watch.screener.reasonNearEma', bg: 'var(--accent-brand-soft)', fg: 'var(--accent-brand-text)' },
  atr_sweet: { labelKey: 'watch.screener.reasonAtrSweet', bg: 'var(--bg-elevated)', fg: 'var(--text-primary)' },
  oi_quiet: { labelKey: 'watch.screener.reasonOiQuiet', bg: 'var(--accent-brand-soft)', fg: 'var(--accent-brand-text)' },
  oi_trend: { labelKey: 'watch.screener.reasonOiTrend', bg: 'var(--candle-bull-soft)', fg: 'var(--pnl-pos)' },
  short_fuel: { labelKey: 'watch.screener.reasonShortFuel', bg: 'var(--state-warn-soft)', fg: 'var(--state-warn)' },
  rs_leader: { labelKey: 'watch.screener.reasonRsLeader', bg: 'var(--candle-bull-soft)', fg: 'var(--pnl-pos)' },
  near_high: { labelKey: 'watch.screener.reasonNearHigh', bg: 'var(--bg-elevated)', fg: 'var(--text-secondary)' },
  atr_wide: { labelKey: 'watch.screener.reasonAtrWide', bg: 'var(--candle-bear-soft)', fg: 'var(--pnl-neg)' },
  far_ema: { labelKey: 'watch.screener.reasonFarEma', bg: 'var(--state-warn-soft)', fg: 'var(--state-warn)' },
  extended: { labelKey: 'watch.screener.reasonExtended', bg: 'var(--candle-bear-soft)', fg: 'var(--pnl-neg)' },
  crowded: { labelKey: 'watch.screener.reasonCrowded', bg: 'var(--candle-bear-soft)', fg: 'var(--pnl-neg)' },
  dead_vol: { labelKey: 'watch.screener.reasonDeadVol', bg: 'var(--bg-elevated)', fg: 'var(--text-muted)' },
};

export function WatchScreenerPanel({
  open,
  onClose,
  client,
  exchange,
  activeSymbol,
  watchlist,
  pendingSymbols,
  onToggleWatchlist,
  onSelectSymbol,
  onScreenerItemsLoaded,
  drawerRef,
  closeBtnRef,
}: WatchScreenerPanelProps) {
  const { t, locale } = useI18n();
  const [screener, setScreener] = useState<ScreenerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ScreenerFilter>('all');
  const [panelTab, setPanelTab] = useState<'radar' | 'options' | 'watchlist'>('radar');
  const [radarPage, setRadarPage] = useState(1);
  const [watchlistPage, setWatchlistPage] = useState(1);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const pollAttemptsRef = useRef(0);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const loadScreener = useCallback(
    async (refresh: boolean, isPoll = false) => {
      clearPollTimer();
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const seq = ++reqSeqRef.current;

      if (!isPoll) {
        if (refresh) {
          setManualRefreshing(true);
        } else {
          setLoading((prev) => prev || screener === null);
        }
      }

      try {
        const res = await client.getScreener(refresh, ac.signal);
        if (!mountedRef.current || ac.signal.aborted || seq !== reqSeqRef.current) return;
        setScreener(res);
        setFetchError(null);
        if (res.items && res.items.length > 0) {
          onScreenerItemsLoaded?.(res.items);
        }

        if (openRef.current && (res.refreshing || res.stale) && pollAttemptsRef.current < MAX_POLL_RETRIES) {
          pollAttemptsRef.current += 1;
          pollTimerRef.current = window.setTimeout(() => {
            if (!mountedRef.current || !openRef.current) return;
            void loadScreener(false, true);
          }, POLL_DELAY_MS);
        }
      } catch (err) {
        if (!mountedRef.current || ac.signal.aborted || seq !== reqSeqRef.current) return;
        setFetchError(err instanceof Error ? err.message : t('watch.screener.loadFailed'));
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
          setManualRefreshing(false);
        }
      }
    },
    [clearPollTimer, client, onScreenerItemsLoaded, screener, t],
  );

  // Keep latest loadScreener without re-triggering open effect on every data update.
  const loadScreenerRef = useRef(loadScreener);
  loadScreenerRef.current = loadScreener;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
      abortRef.current?.abort();
    };
  }, [clearPollTimer]);

  useEffect(() => {
    if (!open) {
      clearPollTimer();
      abortRef.current?.abort();
      setManualRefreshing(false);
      return;
    }
    pollAttemptsRef.current = 0;
    void loadScreenerRef.current(false, false);
  }, [open, exchange, clearPollTimer]);

  const handleManualRefresh = useCallback(() => {
    pollAttemptsRef.current = 0;
    void loadScreenerRef.current(true, false);
  }, []);

  const radarByKey = useMemo(() => {
    const map = new Map<string, ScreenerItem>();
    for (const item of screener?.items ?? []) {
      map.set(normalizeSymbolKey(item.symbol), item);
    }
    return map;
  }, [screener?.items]);

  const watchlistKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchlist) {
      set.add(normalizeSymbolKey(item.symbol));
    }
    return set;
  }, [watchlist]);

  const filteredItems = useMemo(
    () => (screener?.items ?? []).filter((item) => matchesFilter(item, filter)),
    [screener?.items, filter],
  );

  const filterChips = useMemo<ReadonlyArray<{ id: ScreenerFilter; label: string }>>(
    () => [
      { id: 'all', label: t('watch.screener.filterAll') },
      { id: 'top', label: t('watch.screener.filterTop') },
      { id: 'leader', label: t('watch.screener.filterLeader') },
      { id: 'squeeze_seed', label: t('watch.screener.filterSqueeze') },
      { id: 'oi_anomaly', label: t('watch.screener.filterOi') },
      { id: 'quiet_build', label: t('watch.screener.filterQuietBuild') },
      { id: 'resilient', label: t('watch.screener.filterResilient') },
    ],
    [t],
  );

  const optionsByCurrency = useMemo(() => {
    const order: Array<'BTC' | 'ETH'> = ['BTC', 'ETH'];
    const found = new Map<string, OptionsPulse>();
    for (const opt of screener?.options ?? []) {
      found.set(opt.currency, opt);
    }
    const ordered: OptionsPulse[] = [];
    for (const cur of order) {
      const opt = found.get(cur);
      if (opt) ordered.push(opt);
    }
    return ordered;
  }, [screener?.options]);

  const buildRowBadges = useCallback(
    (item: ScreenerItem): BadgeSpec[] => {
      const out: BadgeSpec[] = [];
      const seenLabels = new Set<string>();
      const pushBadge = (key: string, label: string, bg: string, fg: string) => {
        if (!label || seenLabels.has(label)) return;
        seenLabels.add(label);
        out.push({ key, label, bg, fg });
      };

      if (item.rec_reasons && item.rec_reasons.length > 0) {
        for (const code of item.rec_reasons) {
          const meta = REASON_META[code];
          if (meta) {
            pushBadge(`rec-${code}`, t(meta.labelKey), meta.bg, meta.fg);
          }
        }
        return out.slice(0, 4);
      }

      if (item.regime === 'squeeze_seed') {
        pushBadge(
          'regime-squeeze',
          t('watch.screener.tagSqueeze'),
          'var(--accent-info-soft)',
          'var(--accent-info)',
        );
      } else if (item.regime === 'oi_anomaly') {
        pushBadge(
          'regime-oi',
          t('watch.screener.tagOiAnomaly'),
          'var(--state-warn-soft)',
          'var(--state-warn)',
        );
      } else if (item.regime === 'leader') {
        pushBadge(
          'regime-leader',
          t('watch.screener.tagResilient'),
          'var(--candle-bull-soft)',
          'var(--pnl-pos)',
        );
      } else if (item.regime === 'extended') {
        pushBadge(
          'regime-extended',
          t('watch.screener.tagExtended'),
          'var(--candle-bear-soft)',
          'var(--pnl-neg)',
        );
      }

      if (item.oi_signal === 'quiet_build') {
        pushBadge(
          'oi-quiet',
          t('watch.screener.tagQuietBuild'),
          'var(--accent-brand-soft)',
          'var(--accent-brand-text)',
        );
      } else if (item.oi_signal === 'trend_build') {
        pushBadge(
          'oi-trend',
          t('watch.screener.tagTrendBuild'),
          'var(--candle-bull-soft)',
          'var(--pnl-pos)',
        );
      } else if (item.oi_signal === 'short_build') {
        pushBadge(
          'oi-short',
          t('watch.screener.tagShortBuild'),
          'var(--candle-bear-soft)',
          'var(--pnl-neg)',
        );
      } else if (item.oi_signal === 'squeeze') {
        pushBadge(
          'oi-squeeze',
          t('watch.screener.tagOiSqueeze'),
          'var(--state-warn-soft)',
          'var(--state-warn)',
        );
      }

      if (item.headroom_30d_pct > 0 && item.headroom_30d_pct <= 5) {
        pushBadge(
          'near-high',
          t('watch.screener.tagNearHigh'),
          'var(--bg-elevated)',
          'var(--text-secondary)',
        );
      }

      if (item.crowded) {
        pushBadge(
          'crowded',
          t('watch.screener.tagCrowded'),
          'var(--candle-bear-soft)',
          'var(--pnl-neg)',
        );
      }

      for (const rawTag of item.tags ?? []) {
        const lower = rawTag.trim().toLowerCase();
        if (!lower) continue;
        if (lower.includes('squeeze_seed') || lower === 'squeeze') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagSqueeze'), 'var(--accent-info-soft)', 'var(--accent-info)');
        } else if (lower === 'quiet_build') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagQuietBuild'), 'var(--accent-brand-soft)', 'var(--accent-brand-text)');
        } else if (lower === 'oi_anomaly' || lower === 'oi_spike') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagOiAnomaly'), 'var(--state-warn-soft)', 'var(--state-warn)');
        } else if (lower === 'active') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagActive'), 'var(--bg-elevated)', 'var(--text-primary)');
        } else if (lower === 'leader' || lower === 'resilient') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagResilient'), 'var(--candle-bull-soft)', 'var(--pnl-pos)');
        } else if (lower === 'near_high') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagNearHigh'), 'var(--bg-elevated)', 'var(--text-secondary)');
        } else if (lower === 'crowded') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagCrowded'), 'var(--candle-bear-soft)', 'var(--pnl-neg)');
        } else if (lower === 'extended') {
          pushBadge(`tag-${lower}`, t('watch.screener.tagExtended'), 'var(--candle-bear-soft)', 'var(--pnl-neg)');
        } else {
          pushBadge(`tag-${rawTag}`, rawTag, 'var(--bg-elevated)', 'var(--text-secondary)');
        }
      }

      return out.slice(0, 4);
    },
    [t],
  );

  const isUpdating = manualRefreshing || Boolean(screener?.refreshing);
  const bannerError = fetchError || screener?.error || null;

  if (!open) return null;

  return (
    <ModalShell
      onClose={onClose}
      title={t('watch.screener.panelTitle')}
      icon={<Radar className="h-3.5 w-3.5" />}
      size="lg"
      closeAriaLabel={t('watch.screener.closeAria')}
      closeBtnRef={closeBtnRef}
      panelRef={drawerRef as React.Ref<HTMLDivElement> | undefined}
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
      subHeader={
        <div
          className="flex shrink-0 items-center gap-5 border-b px-5 text-[12px]"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}
        >
          {(
            [
              { id: 'radar', label: locale === 'zh' ? `筛选雷达` : 'Radar', count: filteredItems.length },
              { id: 'watchlist', label: locale === 'zh' ? `自选监控` : 'Watchlist', count: watchlist.length },
              { id: 'options', label: locale === 'zh' ? `期权波动` : 'Options', count: screener?.options?.length ?? 0 },
            ] as const
          ).map((item) => {
            const active = panelTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setPanelTab(item.id)}
                className="relative flex items-center gap-1.5 py-2.5 font-medium transition-colors"
                style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
              >
                <span>{item.label}</span>
                <span className="font-mono text-[10.5px] tabular-nums opacity-70">{item.count}</span>
                {active ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-0 bottom-0 left-0 h-[2px] rounded-t-full"
                    style={{ backgroundColor: 'var(--accent-brand)' }}
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      }
      titleMeta={
        screener?.market_pulse_state ? (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px] font-medium"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
            }}
          >
            {screener.market_pulse_state}
          </span>
        ) : null
      }
      headerActions={
        <>
          {screener ? (
            <span
              className="font-mono text-[10.5px] tabular-nums"
              style={{ color: toneForPct(screener.btc_change_24h_pct) }}
              title={t('watch.screener.btc24h')}
            >
              BTC {fmtPctPoints(screener.btc_change_24h_pct, 1, true)}
            </span>
          ) : null}
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isUpdating}
            className="kairos-btn flex items-center gap-1 rounded-[6px] border px-2 py-1 text-[11px] font-medium disabled:opacity-50"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <RefreshCw className={`h-3 w-3 ${isUpdating ? 'animate-spin' : ''}`} />
            <span>{isUpdating ? t('watch.screener.refreshing') : t('watch.screener.refresh')}</span>
          </button>
        </>
      }
    >
        {/* Status / error banner */}
        {bannerError || screener?.stale ? (
          <div
            className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-[10.5px]"
            style={{
              backgroundColor:
                bannerError && !screener?.items.length
                  ? 'var(--candle-bear-soft)'
                  : 'var(--state-warn-soft)',
              borderColor: 'var(--border-hairline)',
              color:
                bannerError && !screener?.items.length ? 'var(--pnl-neg)' : 'var(--state-warn)',
            }}
          >
            <span className="min-w-0 truncate">
              {bannerError ?? t('watch.screener.staleBadge')}
            </span>
            {screener?.stale ? (
              <span className="shrink-0 font-mono text-[9.5px] opacity-90">
                {screener.refreshing
                  ? t('watch.screener.refreshing')
                  : t('watch.screener.staleBadge')}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Tabbed body (no stacked full-modal scroll) */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Section A: Deribit Options Volatility & Key Walls */}
          {panelTab === 'options' ? (
          <section
            className="flex min-h-0 flex-1 flex-col px-5 py-4"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <h3
                  className="truncate text-[12px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('watch.screener.optionsTitle')}
                </h3>
                <span
                  className="shrink-0 font-mono text-[10.5px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('watch.screener.optionsScope')}
                </span>
              </div>
              <span
                className="inline-flex shrink-0 items-center"
                title={t('watch.screener.optionsTooltip')}
                aria-label={t('watch.screener.optionsTooltip')}
                style={{ color: 'var(--text-muted)' }}
              >
                <Info className="h-3.5 w-3.5" />
              </span>
            </div>

            {optionsByCurrency.length === 0 ? (
              !screener && !fetchError ? (
                <OptionsPairSkeleton />
              ) : (
                <div
                  className="py-2 text-[12px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {loading ? t('watch.screener.radarLoading') : t('watch.screener.optionsEmpty')}
                </div>
              )
            ) : (
              <div className="grid grid-cols-2">
                {optionsByCurrency.map((opt, idx) => {
                  const dvolStateLabel =
                    opt.dvol_state === 'compressed'
                      ? t('watch.screener.dvolCompressed')
                      : opt.dvol_state === 'elevated'
                        ? t('watch.screener.dvolElevated')
                        : t('watch.screener.dvolNormal');
                  const dvolStateColor =
                    opt.dvol_state === 'compressed'
                      ? 'var(--accent-info)'
                      : opt.dvol_state === 'elevated'
                        ? 'var(--pnl-neg)'
                        : 'var(--text-muted)';
                  return (
                    <div
                      key={opt.currency}
                      className={idx === 0 ? 'min-w-0 border-r pr-5' : 'min-w-0 pl-5'}
                      style={idx === 0 ? { borderColor: 'var(--border-hairline)' } : undefined}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span
                            className="font-mono text-[12.5px] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {opt.currency}
                          </span>
                          <span
                            className="truncate font-mono text-[11px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {fmtStrike(opt.spot)}
                          </span>
                        </div>
                        <span
                          className="shrink-0 text-[11px] font-medium"
                          style={{ color: opt.vol_expansion_hint ? 'var(--state-warn)' : dvolStateColor }}
                        >
                          {opt.vol_expansion_hint ? t('watch.screener.volExpansion') : dvolStateLabel}
                        </span>
                      </div>

                      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[11px] tabular-nums">
                        <div className="flex min-w-0 items-baseline justify-between gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>DVOL</span>
                          <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                            {Number.isFinite(opt.dvol) ? opt.dvol.toFixed(1) : '—'}
                            <span className="ml-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                              {Math.round(opt.dvol_pctile_30d)}%
                            </span>
                          </span>
                        </div>
                        <div className="flex min-w-0 items-baseline justify-between gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>{t('watch.screener.pcRatio')}</span>
                          <span style={{ color: 'var(--text-primary)' }}>
                            {Number.isFinite(opt.put_call_oi_ratio)
                              ? opt.put_call_oi_ratio.toFixed(2)
                              : '—'}
                          </span>
                        </div>

                        <div className="col-span-2 flex items-baseline justify-between gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>
                            {t('watch.screener.callWall')}
                          </span>
                          <span
                            className="inline-flex items-baseline gap-1"
                            style={{ color: opt.near_wall ? 'var(--state-warn)' : 'var(--pnl-neg)' }}
                          >
                            {fmtStrike(opt.call_wall_strike)}{' '}
                            <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                              {fmtPctPoints(opt.call_wall_dist_pct, 1, true)}
                            </span>
                            {opt.near_wall ? (
                              <span
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0 text-[9px] font-semibold leading-[14px]"
                                style={{
                                  backgroundColor: 'var(--state-warn-soft)',
                                  color: 'var(--state-warn)',
                                }}
                              >
                                <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                <span>{t('watch.screener.nearWall')}</span>
                              </span>
                            ) : null}
                          </span>
                        </div>

                        <div className="col-span-2 flex items-baseline justify-between gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>
                            {t('watch.screener.putWall')}
                          </span>
                          <span
                            className="inline-flex items-baseline gap-1"
                            style={{ color: opt.near_wall ? 'var(--state-warn)' : 'var(--pnl-pos)' }}
                          >
                            {fmtStrike(opt.put_wall_strike)}{' '}
                            <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                              {fmtPctPoints(opt.put_wall_dist_pct, 1, true)}
                            </span>
                            {opt.near_wall ? (
                              <span
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0 text-[9px] font-semibold leading-[14px]"
                                style={{
                                  backgroundColor: 'var(--state-warn-soft)',
                                  color: 'var(--state-warn)',
                                }}
                              >
                                <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                <span>{t('watch.screener.nearWall')}</span>
                              </span>
                            ) : null}
                          </span>
                        </div>

                        <div className="col-span-2 flex items-baseline justify-between gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>
                            {t('watch.screener.maxPain')}
                          </span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {fmtStrike(opt.max_pain_strike)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          ) : null}

          {/* Section B: Tier-1 Watchlist */}
          {panelTab === 'watchlist' ? (
          <section
            className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pt-3"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('watch.screener.watchlistTitle')}
                </h3>
                <span
                  className="font-mono text-[11px] tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {watchlist.length}
                </span>
              </div>
            </div>

            {watchlist.length === 0 ? (
              <div className="py-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {t('watch.screener.watchlistEmpty')}
              </div>
            ) : (() => {
              const pageSize = 7;
              const totalPages = Math.max(1, Math.ceil(watchlist.length / pageSize));
              const safePage = Math.min(Math.max(1, watchlistPage), totalPages);
              const pageItems = watchlist.slice((safePage - 1) * pageSize, safePage * pageSize);
              return (
              <>
              <div className="-mx-5 min-h-0 flex-1 overflow-hidden border-t" style={{ borderColor: 'var(--border-hairline)' }}>
                {pageItems.map((item) => {
                  const key = normalizeSymbolKey(item.symbol);
                  const live = radarByKey.get(key);
                  const isActive = sameSymbol(item.symbol, activeSymbol);
                  const busy = pendingSymbols.has(key);
                  return (
                    <div
                      key={item.symbol}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        onSelectSymbol(live?.symbol ?? item.symbol);
                        onClose();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectSymbol(live?.symbol ?? item.symbol);
                          onClose();
                        }
                      }}
                      title={t('watch.screener.switchChartTitle', {
                        symbol: baseTicker(item.symbol),
                      })}
                      className="kairos-row flex min-w-0 cursor-pointer items-center justify-between gap-3 border-b px-5 py-2 transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                        borderColor: 'var(--border-hairline)',
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="truncate font-mono text-[12.5px] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {baseTicker(item.symbol)}
                        </span>
                        {live ? (
                          <span
                            className="font-mono text-[11px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {fmtPrice(live.price)}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-3 font-mono text-[11.5px] tabular-nums">
                        {live ? (
                          <>
                            <span style={{ color: toneForPct(live.change_24h_pct) }}>
                              {fmtPctPoints(live.change_24h_pct, 1, true)}
                            </span>
                            <span style={{ color: 'var(--accent-brand-text)' }} title={t('watch.screener.metricScore')}>
                              {fmtScore(live.seed_score)}
                            </span>
                          </>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={t('watch.screener.watchlistRemoveAria', {
                            symbol: baseTicker(item.symbol),
                          })}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleWatchlist(item.symbol);
                          }}
                          className="kairos-btn grid h-6 w-6 place-items-center rounded-[5px] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <PaginationBar
                page={safePage}
                pageSize={pageSize}
                totalItems={watchlist.length}
                onChangePage={setWatchlistPage}
                className="-mx-5"
              />
              </>
              );
            })()}
          </section>
          ) : null}

          {/* Section C: Algorithmic Screener Radar */}
          {panelTab === 'radar' ? (
          <section className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pt-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('watch.screener.radarTitle')}
                </h3>
                {screener ? (
                  <span
                    className="font-mono text-[11px] tabular-nums"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {filteredItems.length}/{screener.items.length}
                  </span>
                ) : null}
              </div>
              {screener?.updated_at ? (
                <span
                  className="font-mono text-[10.5px] tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('watch.screener.updatedAt', { time: fmtTimeHm(screener.updated_at) })}
                </span>
              ) : null}
            </div>

            <div className="mb-2.5 flex flex-wrap gap-1">
              {filterChips.map((chip) => {
                const active = filter === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setFilter(chip.id);
                      setRadarPage(1);
                    }}
                    className="whitespace-nowrap rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    }}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>

            {!open ? null : (!screener && !fetchError) || (loading && !screener) ? (
              <div className="-mx-5 border-t" style={{ borderColor: 'var(--border-hairline)' }}>
                <ListRowSkeleton count={6} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="py-10 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {t('watch.screener.radarEmpty')}
              </div>
            ) : (() => {
              const pageSize = 6;
              const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
              const safePage = Math.min(Math.max(1, radarPage), totalPages);
              const pageItems = filteredItems.slice((safePage - 1) * pageSize, safePage * pageSize);
              return (
              <>
              <div className="-mx-5 min-h-0 flex-1 overflow-hidden border-t" style={{ borderColor: 'var(--border-hairline)' }}>
                {pageItems.map((item, idx) => {
                  const key = normalizeSymbolKey(item.symbol);
                  const starred = watchlistKeys.has(key);
                  const isActive = sameSymbol(item.symbol, activeSymbol);
                  const busy = pendingSymbols.has(key);
                  const badges = buildRowBadges(item);
                  const base = baseTicker(item.symbol);
                  const rank = item.rec_rank && item.rec_rank > 0 ? item.rec_rank : idx + 1;
                  const fitScore = typeof item.fit_score === 'number' && Number.isFinite(item.fit_score) ? item.fit_score : item.seed_score;
                  const tier = item.rec_tier ?? 'watch';
                  const tierFg =
                    tier === 'top'
                      ? 'var(--accent-brand-text)'
                      : tier === 'avoid'
                        ? 'var(--pnl-neg)'
                        : 'var(--text-muted)';
                  const tierBg =
                    tier === 'top'
                      ? 'var(--accent-brand-soft)'
                      : tier === 'avoid'
                        ? 'var(--candle-bear-soft)'
                        : 'var(--bg-elevated)';
                  const tierLabel =
                    tier === 'top'
                      ? t('watch.screener.tierTop')
                      : tier === 'avoid'
                        ? t('watch.screener.tierAvoid')
                        : t('watch.screener.tierWatch');
                  const biasLabel =
                    item.rec_bias === 'long'
                      ? t('watch.screener.biasLong')
                      : item.rec_bias === 'short'
                        ? t('watch.screener.biasShort')
                        : null;
                  const scoreTip = t('watch.screener.metricSeedTip', {
                    fit: fmtScore(fitScore),
                    leader: fmtScore(item.leader_score ?? 0),
                    seed: fmtScore(item.seed_score),
                    dist:
                      typeof item.ema20_dist_pct === 'number' && Number.isFinite(item.ema20_dist_pct)
                        ? fmtPctPoints(item.ema20_dist_pct, 1, true)
                        : '—',
                  });
                  return (
                    <div
                      key={item.symbol}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        onSelectSymbol(item.symbol);
                        onClose();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectSymbol(item.symbol);
                          onClose();
                        }
                      }}
                      title={t('watch.screener.switchChartTitle', { symbol: base })}
                      className="kairos-list-item group relative min-w-0 cursor-pointer border-b px-3 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                        borderColor: 'var(--border-hairline)',
                        opacity: tier === 'avoid' ? 0.68 : 1,
                      }}
                    >
                      {isActive || tier === 'top' ? (
                        <span
                          aria-hidden="true"
                          className="absolute top-2 bottom-2 left-0 w-[2px] rounded-r-full"
                          style={{
                            backgroundColor: isActive
                              ? 'var(--accent-brand)'
                              : 'color-mix(in srgb, var(--accent-brand) 48%, transparent)',
                          }}
                        />
                      ) : null}
                      <div className="flex min-w-0 items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            aria-pressed={starred}
                            aria-label={
                              starred
                                ? t('watch.screener.starRemoveAria', { symbol: base })
                                : t('watch.screener.starAddAria', { symbol: base })
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleWatchlist(item.symbol);
                            }}
                            className="kairos-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] disabled:opacity-40"
                            style={{
                              color: starred ? 'var(--accent-brand)' : 'var(--text-muted)',
                            }}
                          >
                            <Star
                              className="h-3.5 w-3.5"
                              fill={starred ? 'currentColor' : 'none'}
                            />
                          </button>
                          <span
                            className="w-6 shrink-0 font-mono text-[10.5px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {rank}
                          </span>
                          <span
                            className="font-mono text-[12.5px] font-semibold tracking-[-0.01em]"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {base}
                          </span>
                          <span
                            className="truncate text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {[
                              item.leader_tier === 'true_leader'
                                ? t('watch.screener.leaderTrue')
                                : item.leader_tier === 'emerging'
                                  ? t('watch.screener.leaderEmerging')
                                  : null,
                              item.is_sector_leader && item.sector
                                ? t('watch.screener.leaderSectorFirst', { sector: item.sector })
                                : item.sector && item.sector !== 'Major'
                                  ? item.sector
                                  : null,
                              item.is_new_listing ? t('watch.screener.newListing') : null,
                              biasLabel,
                              ...badges.slice(0, 2).map((b) => b.label),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-2 font-mono text-[11.5px] tabular-nums">
                          <span
                            title={scoreTip}
                            className="inline-flex items-center gap-1"
                            style={{ color: tierFg, fontWeight: tier === 'top' ? 600 : 400 }}
                          >
                            <span
                              className="rounded px-1 py-0 font-sans text-[9px] font-semibold leading-[14px]"
                              style={{ backgroundColor: tierBg, color: tierFg }}
                            >
                              {tierLabel}
                            </span>
                            <span>{fmtScore(fitScore)}</span>
                          </span>
                          <span
                            className="w-[54px] text-right font-medium"
                            style={{ color: toneForPct(item.change_24h_pct) }}
                          >
                            {fmtPctPoints(item.change_24h_pct, 1, true)}
                          </span>
                        </div>
                      </div>

                      <div
                        className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 font-mono text-[9.5px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span className="inline-flex items-center gap-1">
                          {t('watch.screener.metricSqueeze')}{' '}
                          <span style={{ color: item.bbw_pctile_4h <= 25 ? 'var(--accent-info)' : 'var(--text-secondary)' }}>
                            P{Math.round(item.bbw_pctile_4h)}
                          </span>
                          {item.bbw_pctile_4h <= 25 ? (
                            <span
                              className="rounded px-1 py-0 font-sans text-[8.5px] font-semibold leading-[13px]"
                              style={{
                                backgroundColor: 'var(--accent-info-soft)',
                                color: 'var(--accent-info)',
                              }}
                            >
                              {t('watch.screener.squeezeTight')}
                            </span>
                          ) : null}
                        </span>
                        <span>
                          {t('watch.screener.metricRs')}{' '}
                          <span style={{ color: toneForPct(item.rs_vs_btc_24h_pct) }}>
                            {fmtPctPoints(item.rs_vs_btc_24h_pct, 1, true)}
                          </span>
                        </span>
                        <span>
                          {t('watch.screener.metricOi')}{' '}
                          <span style={{ color: toneForPct(item.oi_chg_1h_pct) }}>
                            {fmtOiPct(item.oi_chg_1h_pct)}
                          </span>
                          /
                          <span style={{ color: toneForPct(item.oi_chg_4h_pct) }}>
                            {fmtOiPct(item.oi_chg_4h_pct)}
                          </span>
                          /
                          <span style={{ color: toneForPct(item.oi_chg_24h_pct) }}>
                            {fmtOiPct(item.oi_chg_24h_pct)}
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          {t('watch.screener.metricFunding')}{' '}
                          <span style={{ color: item.crowded ? 'var(--pnl-neg)' : 'var(--text-secondary)' }}>
                            {fmtFundingPct(item.funding_rate_pct)}
                          </span>
                          {item.crowded ? (
                            <span
                              className="inline-flex items-center gap-0.5 rounded px-1 py-0 font-sans text-[8.5px] font-semibold leading-[13px]"
                              style={{
                                backgroundColor: 'var(--candle-bear-soft)',
                                color: 'var(--pnl-neg)',
                              }}
                            >
                              <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                              <span>{t('watch.screener.crowdedShort')}</span>
                            </span>
                          ) : null}
                        </span>
                        <span title={t('watch.screener.metricAtr4hTitle')}>
                          {t('watch.screener.metricAtr4h')}{' '}
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {Number.isFinite(item.atr_4h_pct) ? `${item.atr_4h_pct.toFixed(1)}%` : '—'}
                          </span>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
              <PaginationBar
                page={safePage}
                pageSize={pageSize}
                totalItems={filteredItems.length}
                onChangePage={setRadarPage}
                className="-mx-5"
              />
              </>
              );
            })()}
          </section>
          ) : null}
        </div>
    </ModalShell>
  );
}
