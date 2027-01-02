import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, GraduationCap, KeyRound, RefreshCw } from 'lucide-react';
import EquityCurve from '../chart/EquityCurve';
import { PaginationBar } from '../components/PaginationBar';
import { StatsSkeleton } from '../components/Skeleton';
import { useI18n } from '../i18n';
import type {
  PositionSnapshot,
  ReviewSubjectType,
  StatsPayload,
  StatsWorkspaceProps,
  SymbolStatsRow,
} from '../types/kairos';
import { createLatestRequestGuard } from '../utils/asyncGuards';
import { formatExchangeLabel, resolveAccountExchange, sameSymbol } from '../utils/doctrine';
import {
  fmtDateTimeSec,
  fmtPctPoints,
  fmtPrice,
  fmtR,
  fmtRatioPct,
  fmtUsd,
} from '../utils/format';
import {
  calcEquivalentTranches,
  calcTranchePlan,
  calcTrancheUsage,
  formatTrancheCount,
} from '../utils/positionSizing';

interface RecentReviewRow {
  key: string;
  subjectKind: ReviewSubjectType;
  subjectId: string;
  symbol: string;
  ts: number;
  ticketId?: string;
  badge: string;
  badgeTone: 'pos' | 'neg' | 'warn' | 'info';
  metricText: string;
  metricPositive: boolean;
}

function cleanSymbol(sym: string): string {
  return sym.replace(/:USDT$/, '');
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
  if (lev == null || !Number.isFinite(lev) || lev <= 0) return '—';
  return `${Number(lev.toFixed(1))}x`;
}

function calcLiqBufferPct(pos: PositionSnapshot): number | null {
  if (!Number.isFinite(pos.liq_price) || pos.liq_price <= 0) return null;
  if (!Number.isFinite(pos.mark_price) || pos.mark_price <= 0) return null;
  const sideUpper = pos.position_side.trim().toUpperCase();
  const isShort = sideUpper === 'SHORT' ? true : sideUpper === 'LONG' ? false : pos.qty < 0;
  const dist = isShort
    ? (pos.liq_price - pos.mark_price) / pos.mark_price
    : (pos.mark_price - pos.liq_price) / pos.mark_price;
  if (!Number.isFinite(dist)) return null;
  return Math.max(0, dist * 100);
}

export function StatsWorkspace({
  client,
  bootstrap,
  onDrillDownReview,
  syncingAccount = false,
  onSyncAccount,
  onOpenSettings,
  onChangeView,
}: StatsWorkspaceProps) {
  const { t, locale } = useI18n();
  const activeExchange = resolveAccountExchange(bootstrap.status);
  const exchangeLabel = formatExchangeLabel(activeExchange, locale);
  const activeAccountEntry = bootstrap.status.accounts?.[activeExchange];
  const primaryAccountMatches =
    !bootstrap.status.account.exchange ||
    bootstrap.status.account.exchange.trim().toLowerCase() === activeExchange;
  const accountConfigured = Boolean(
    activeAccountEntry?.configured ??
      (primaryAccountMatches ? bootstrap.status.account.configured : false),
  );
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ raw: string | null } | null>(null);
  const [hoveredBucket, setHoveredBucket] = useState<string | null>(null);
  const [statsTab, setStatsTab] = useState<'overview' | 'breakdown' | 'rdist'>('overview');
  const [symbolPage, setSymbolPage] = useState(1);
  const [recentPage, setRecentPage] = useState(1);
  const statsGuardRef = useRef(createLatestRequestGuard());

  useEffect(() => {
    const guard = statsGuardRef.current;
    return () => guard.cancelAll();
  }, []);

  const fetchStats = useCallback(async () => {
    const token = statsGuardRef.current.begin();
    setLoading(true);
    setErrorState(null);
    try {
      const res = await client.getStats(token.signal);
      if (!token.isCurrent()) return;
      setStats(res);
    } catch (err) {
      if (!token.isCurrent()) return;
      if (err instanceof Error && err.name === 'AbortError') return;
      setErrorState({ raw: err instanceof Error ? err.message : null });
    } finally {
      if (token.isCurrent()) {
        setLoading(false);
      }
    }
  }, [client]);

  const handleSyncAndRefresh = useCallback(async () => {
    if (accountConfigured && onSyncAccount) {
      await onSyncAccount();
    }
    await fetchStats();
  }, [accountConfigured, onSyncAccount, fetchStats]);

  const error = errorState
    ? errorState.raw !== null
      ? errorState.raw
      : t('stats.loadFailed')
    : null;

  const accountSyncAt = bootstrap.status.account.last_sync_at;
  const tradeCount = bootstrap.unplanned_trades?.length ?? 0;
  const openPosCount = bootstrap.open_positions?.length ?? 0;
  const ticketCount = bootstrap.tickets?.length ?? 0;

  useEffect(() => {
    void fetchStats();
  }, [fetchStats, accountSyncAt, tradeCount, openPosCount, ticketCount]);

  const maxBucketCount = useMemo(() => {
    if (!stats?.r_distribution?.buckets?.length) return 1;
    return Math.max(1, ...stats.r_distribution.buckets.map((b) => b.count));
  }, [stats?.r_distribution?.buckets]);

  const totalBucketTrades = useMemo(() => {
    if (!stats?.r_distribution?.buckets?.length) return 0;
    return stats.r_distribution.buckets.reduce((sum, b) => sum + b.count, 0);
  }, [stats?.r_distribution?.buckets]);

  const openPositions = useMemo(
    () => bootstrap.open_positions ?? [],
    [bootstrap.open_positions],
  );

  const openTradeTimeByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const tr of bootstrap.unplanned_trades ?? []) {
      if (tr.status === 'open' && tr.entry_time_ms > 0) {
        map.set(`${tr.symbol}|${tr.position_side}`, Math.floor(tr.entry_time_ms / 1000));
      }
    }
    return map;
  }, [bootstrap.unplanned_trades]);

  const recentRecords = useMemo<RecentReviewRow[]>(() => {
    const list: RecentReviewRow[] = [];
    const openPosKeys = new Set<string>();
    for (const pos of openPositions) {
      openPosKeys.add(`${pos.symbol}|${pos.position_side}`);
      const entrySec = openTradeTimeByKey.get(`${pos.symbol}|${pos.position_side}`) ?? pos.updated_at;
      const isShort = pos.qty < 0;
      const dir = isShort ? t('review.dir.short') : t('review.dir.long');
      list.push({
        key: `position:${pos.symbol}:${pos.position_side}`,
        subjectKind: 'position',
        subjectId: `${pos.symbol}:${pos.position_side}`,
        symbol: pos.symbol,
        ts: entrySec || 0,
        ticketId: pos.linked_ticket_id,
        badge: `${dir} ${t('stats.recent.positionBadge', { lev: Number(pos.leverage.toFixed(1)) })}`,
        badgeTone: 'info',
        metricText: fmtUsd(pos.unrealized_pnl, true),
        metricPositive: pos.unrealized_pnl >= 0,
      });
    }
    for (const b of bootstrap.tickets ?? []) {
      const rawTs = b.ticket.entry_triggered_at || b.ticket.signal_at || b.ticket.created_at;
      const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0;
      const isShort = b.ticket.direction === 'down';
      const dir = isShort ? t('review.dir.short') : t('review.dir.long');
      const netR = b.outcome?.net_r;
      const netPnl = b.linked_trade?.net_pnl;
      list.push({
        key: `ticket:${b.ticket.id}`,
        subjectKind: 'ticket',
        subjectId: b.ticket.id,
        symbol: b.ticket.symbol,
        ts,
        ticketId: b.ticket.id,
        badge: `${dir} ${b.ticket.grade}`,
        badgeTone: isShort ? 'neg' : 'pos',
        metricText:
          netR != null
            ? fmtR(netR)
            : netPnl != null
              ? fmtUsd(netPnl, true)
              : b.ticket.status,
        metricPositive: (netR ?? netPnl ?? 0) >= 0,
      });
    }
    for (const tr of bootstrap.unplanned_trades ?? []) {
      if (tr.status === 'open' && openPosKeys.has(`${tr.symbol}|${tr.position_side}`)) {
        continue;
      }
      const rawSec = Math.floor((tr.exit_time_ms || tr.entry_time_ms) / 1000);
      const ts = Number.isFinite(rawSec) && rawSec > 0 ? rawSec : 0;
      const isShort = tr.direction === 'short' || tr.direction === 'down';
      const dir = isShort ? t('review.dir.short') : t('review.dir.long');
      list.push({
        key: `trade:${tr.id}`,
        subjectKind: 'trade',
        subjectId: tr.id,
        symbol: tr.symbol,
        ts,
        badge: t('stats.recent.tradeBadge', {
          dir,
          lev: Number((tr.leverage || 1).toFixed(1)),
        }),
        badgeTone: isShort ? 'neg' : 'pos',
        metricText: fmtUsd(tr.net_pnl, true),
        metricPositive: tr.net_pnl >= 0,
      });
    }
    list.sort((a, b) => {
      if (a.subjectKind === 'position' && b.subjectKind !== 'position') return -1;
      if (b.subjectKind === 'position' && a.subjectKind !== 'position') return 1;
      return b.ts - a.ts;
    });
    return list.slice(0, 10);
  }, [openPositions, openTradeTimeByKey, bootstrap.tickets, bootstrap.unplanned_trades, t]);

  const handleDrillPosition = useCallback(
    (pos: PositionSnapshot) => {
      const entrySec = openTradeTimeByKey.get(`${pos.symbol}|${pos.position_side}`) ?? pos.updated_at;
      onDrillDownReview(
        pos.symbol,
        entrySec > 0 ? entrySec : undefined,
        pos.linked_ticket_id,
        'position',
        `${pos.symbol}:${pos.position_side}`,
      );
    },
    [onDrillDownReview, openTradeTimeByKey],
  );

  const handleDrillSymbolRow = useCallback(
    (row: SymbolStatsRow) => {
      const openPos = openPositions.find((p) => sameSymbol(p.symbol, row.symbol));
      if (openPos && !row.sample_trade_id) {
        handleDrillPosition(openPos);
        return;
      }
      if (row.sample_trade_id) {
        onDrillDownReview(
          row.symbol,
          row.last_time_ms > 0 ? Math.floor(row.last_time_ms / 1000) : undefined,
          undefined,
          'trade',
          row.sample_trade_id,
        );
        return;
      }
      if (openPos) {
        handleDrillPosition(openPos);
        return;
      }
      onDrillDownReview(row.symbol);
    },
    [openPositions, handleDrillPosition, onDrillDownReview],
  );

  if (loading && !stats) {
    return <StatsSkeleton />;
  }

  if (error && !stats) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-xs"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
      >
        <AlertTriangle className="h-5 w-5" style={{ color: 'var(--candle-bear)' }} />
        <span>{error}</span>
        <button
          type="button"
          onClick={() => void fetchStats()}
          className="kairos-btn rounded-[6px] border px-3 py-1.5 font-medium"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          {t('stats.retry')}
        </button>
      </div>
    );
  }

  if (!stats) return null;

  const {
    wallet_reconciliation: recon,
    r_distribution: rDist,
    gate_compliance: compliance,
  } = stats;

  const bySymbol = stats.by_symbol ?? [];
  const rBuckets = rDist?.buckets ?? [];
  const closedCount = recon.closed_trades_count ?? rDist.total_trades;
  const openCount = recon.open_positions_count ?? openPositions.length;
  const hasSyncedActivity =
    closedCount > 0 ||
    openCount > 0 ||
    tradeCount > 0 ||
    openPosCount > 0 ||
    bySymbol.length > 0 ||
    rBuckets.length > 0 ||
    (stats.equity_curve?.length ?? 0) > 0;
  const isUnconfiguredEmpty = !accountConfigured && !hasSyncedActivity;
  const winCount = recon.win_count ?? Math.round(rDist.win_rate * closedCount);
  const lossCount = recon.loss_count ?? Math.max(0, closedCount - winCount);
  const equityVal =
    recon.total_equity_usd && recon.total_equity_usd > 0
      ? recon.total_equity_usd
      : recon.wallet_balance_usd;
  const trancheRefCapital = equityVal > 0 ? equityVal : recon.trading_bankroll_usd;
  const openPosUsedMargin = openPositions.reduce((sum, pos) => {
    const posVal =
      pos.position_value && pos.position_value > 0
        ? pos.position_value
        : Math.abs(pos.qty * pos.entry_price);
    const m = pos.isolated_wallet > 0 ? pos.isolated_wallet : posVal / Math.max(1, pos.leverage);
    return sum + m;
  }, 0);
  const usedMarginUsd =
    recon.initial_margin_usd && recon.initial_margin_usd > 0
      ? recon.initial_margin_usd
      : openPosUsedMargin;
  const statsTranchePlan = calcTranchePlan(trancheRefCapital);
  const statsTrancheUsage = calcTrancheUsage(trancheRefCapital, usedMarginUsd);
  const trancheSummaryText =
    trancheRefCapital > 0
      ? t('stats.metric.trancheSummary', {
          unit: fmtUsd(statsTranchePlan.unitMargin),
          notional5x: fmtUsd(statsTranchePlan.unitNotional5x),
          used: formatTrancheCount(statsTrancheUsage.usedTranches),
        })
      : '';
  const rawTrancheParts = trancheSummaryText
    ? trancheSummaryText.split(' · ').filter(Boolean)
    : null;
  const trancheSubItems = rawTrancheParts
    ? rawTrancheParts.length === 3
      ? [rawTrancheParts[0], rawTrancheParts[2], rawTrancheParts[1]]
      : rawTrancheParts
    : null;
  const pfDisplay =
    rDist.profit_factor >= 99 ? '∞' : rDist.profit_factor.toFixed(2);
  const acctModeParts = [
    exchangeLabel,
    recon.account_type === 'UNIFIED' ? 'UTA' : recon.account_type || '',
    recon.margin_mode === 'isolated'
      ? t('review.detail.marginIsolated')
      : recon.margin_mode === 'cross'
        ? t('review.detail.marginCross')
        : '',
  ].filter(Boolean);

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[1120px] flex-1 flex-col gap-4 px-4 py-4 sm:px-8 sm:py-5">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <h1
                className="font-editorial text-[26px] leading-tight font-medium tracking-[-0.02em]"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('stats.title')}
              </h1>
              {acctModeParts.length > 1 ? (
                <div
                  className="flex items-center gap-x-2 font-mono text-[11px] uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {acctModeParts.map((part, idx) => (
                    <span key={`${idx}-${part}`} className="whitespace-nowrap">
                      {part}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              {t('stats.subtitle', { exchange: exchangeLabel })}
            </p>
          </div>
          <button
            type="button"
            disabled={syncingAccount}
            onClick={() => void handleSyncAndRefresh()}
            className="kairos-btn flex items-center gap-1.5 rounded-[5px] border px-3 py-1.5 text-xs font-medium disabled:opacity-65"
            style={{
              backgroundColor: 'transparent',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading || syncingAccount ? 'animate-spin' : ''}`}
            />
            <span>{syncingAccount ? t('stats.syncing') : t('stats.refresh')}</span>
          </button>
        </div>

        {/* Open-Air KPI Ledger Band */}
        <div
          className="grid grid-cols-1 border-y min-[480px]:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-[var(--border-hairline)]"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          {isUnconfiguredEmpty ? (
            <>
              <MetricCard
                label={t('stats.metric.netPnl')}
                value="—"
                sub={t('stats.unconfigured.netPnlSub', { exchange: exchangeLabel })}
                tone="muted"
              />
              <MetricCard
                label={t('stats.metric.accountEquity', { exchange: exchangeLabel })}
                value="—"
                sub={t('stats.unconfigured.equitySub')}
                tone="muted"
              />
              <MetricCard
                label={t('stats.metric.winRate')}
                value="—"
                sub={t('stats.unconfigured.winRateSub')}
                tone="muted"
              />
              <MetricCard
                label={t('stats.metric.openRisk')}
                value="—"
                sub={t('stats.unconfigured.openRiskSub')}
                tone="muted"
              />
            </>
          ) : (
            <>
              <MetricCard
                label={t('stats.metric.netPnl')}
                value={fmtUsd(recon.net_pnl_usd, true)}
                sub={t('stats.metric.netPnlSub', {
                  gross: fmtUsd(recon.realized_pnl_usd, true),
                  fee: fmtUsd(recon.fee_usd === 0 ? 0 : -recon.fee_usd, true),
                  funding: fmtUsd(recon.funding_usd, true),
                })}
                tone={recon.net_pnl_usd >= 0 ? 'pos' : 'neg'}
              />
              <MetricCard
                label={t('stats.metric.accountEquity', { exchange: exchangeLabel })}
                value={fmtUsd(equityVal)}
                sub={t('stats.metric.accountEquitySub', {
                  avail: fmtUsd(recon.available_balance_usd ?? recon.wallet_balance_usd),
                  im: fmtUsd(recon.initial_margin_usd ?? 0),
                  upl: fmtUsd(recon.unrealized_pnl_usd, true),
                })}
                tone="neutral"
              />
              <MetricCard
                label={t('stats.metric.winRate')}
                value={closedCount > 0 ? fmtRatioPct(rDist.win_rate) : '—'}
                secondaryValue={closedCount > 0 ? `PF ${pfDisplay}` : undefined}
                secondaryTone="muted"
                sub={t('stats.metric.winRateSub', {
                  wins: winCount,
                  losses: lossCount,
                  closed: closedCount,
                  lev: fmtLev(recon.avg_leverage),
                })}
                tone={
                  closedCount === 0
                    ? 'neutral'
                    : rDist.win_rate >= 0.5 || recon.net_pnl_usd >= 0
                      ? 'pos'
                      : 'neg'
                }
              />
              <MetricCard
                label={t('stats.metric.openRisk')}
                value={
                  openCount > 0
                    ? String(openCount)
                    : `${compliance.compliance_score.toFixed(0)}%`
                }
                secondaryValue={
                  openCount > 0 ? fmtUsd(recon.unrealized_pnl_usd, true) : undefined
                }
                secondaryTone={
                  openCount > 0
                    ? recon.unrealized_pnl_usd >= 0
                      ? 'pos'
                      : 'neg'
                    : undefined
                }
                capacityMeter={
                  <div
                    className="mt-2 flex items-center gap-2"
                    aria-label={t('stats.positions.trancheTag', {
                      used: formatTrancheCount(statsTrancheUsage.usedTranches),
                    })}
                  >
                    <div className="grid flex-1 grid-cols-3 gap-1.5" aria-hidden="true">
                      {[0, 1, 2].map((idx) => {
                        const fill = Math.max(
                          0,
                          Math.min(1, statsTrancheUsage.usedTranches - idx),
                        );
                        return (
                          <div
                            key={idx}
                            className="h-1.5 overflow-hidden rounded-full border"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              borderColor:
                                fill > 0 ? 'var(--accent-brand)' : 'var(--border-hairline)',
                            }}
                          >
                            {fill > 0 ? (
                              <div
                                className="h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${Math.round(fill * 100)}%`,
                                  backgroundColor: 'var(--accent-brand)',
                                }}
                              />
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                    <span
                      className="shrink-0 whitespace-nowrap font-mono text-[10.5px] font-medium tabular-nums"
                      style={{
                        color:
                          statsTrancheUsage.usedTranches > 0
                            ? 'var(--accent-brand-text)'
                            : 'var(--text-muted)',
                      }}
                    >
                      {formatTrancheCount(statsTrancheUsage.usedTranches)}/3
                    </span>
                  </div>
                }
                sub={
                  trancheSummaryText ||
                  t('stats.metric.openRiskSub', {
                    bankroll: fmtUsd(recon.trading_bankroll_usd),
                    upl: fmtUsd(recon.unrealized_pnl_usd, true),
                    compliance: `${compliance.compliance_score.toFixed(0)}%`,
                  })
                }
                subItems={trancheSubItems ?? undefined}
                tone={
                  openCount > 0
                    ? 'neutral'
                    : compliance.compliance_score >= 80
                      ? 'pos'
                      : 'warn'
                }
              />
            </>
          )}
        </div>

        {/* Underline Workspace Tabs (Single-Screen, No Page Scrollbar) */}
        <div
          className="flex shrink-0 items-center gap-6 border-b text-[12.5px]"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          {(
            [
              { id: 'overview', label: locale === 'zh' ? '资金曲线' : 'Equity Curve' },
              { id: 'breakdown', label: locale === 'zh' ? '分品种与记录' : 'Symbols & Recent', count: bySymbol.length + recentRecords.length },
              { id: 'rdist', label: locale === 'zh' ? 'R 倍数分布' : 'R Distribution', count: rBuckets.length },
            ] as const
          ).map((item) => {
            const active = statsTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStatsTab(item.id)}
                className="relative flex items-center gap-1.5 pb-2.5 font-medium transition-colors"
                style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
              >
                <span>{item.label}</span>
                {'count' in item && item.count > 0 ? (
                  <span className="font-mono text-[10.5px] tabular-nums opacity-65">{item.count}</span>
                ) : null}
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

        {/* Tab 1: Equity Curve + Live Positions */}
        {statsTab === 'overview' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
          <EquityCurve
            points={stats.equity_curve ?? []}
            height={openPositions.length > 0 ? 220 : 320}
            walletSummary={
              isUnconfiguredEmpty
                ? undefined
                : t('stats.walletSummary', {
                    exchange: exchangeLabel,
                    balance: fmtUsd(recon.wallet_balance_usd),
                    equity: fmtUsd(equityVal),
                    unrealized: fmtUsd(recon.unrealized_pnl_usd, true),
                  })
            }
            emptyContent={
              <StatsEmptyStateCard
                title={
                  isUnconfiguredEmpty
                    ? t('stats.emptyCard.unconfiguredTitle', { exchange: exchangeLabel })
                    : t('equity.title')
                }
                description={
                  isUnconfiguredEmpty
                    ? t('stats.emptyCard.unconfiguredDesc')
                    : t('equity.emptyHint')
                }
                unconfigured={!accountConfigured}
                onOpenSettings={onOpenSettings}
                onOpenTrain={onChangeView ? () => onChangeView('train') : undefined}
                onSyncAccount={() => void handleSyncAndRefresh()}
                syncing={syncingAccount}
                connectLabel={t('stats.emptyCard.connectApi')}
                trainLabel={t('stats.emptyCard.openTrain')}
                syncLabel={syncingAccount ? t('stats.syncing') : t('stats.refresh')}
              />
            }
          />

        {/* Live Open Positions */}
        {openPositions.length > 0 ? (
          <section className="kairos-contain-panel">
            <h2
              className="mb-2.5 border-b pb-2 font-editorial text-[19px] font-medium tracking-[-0.015em]"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
            >
              {t('stats.positions.title')}
            </h2>
            <div className="overflow-x-auto">
              <div className="min-w-[640px]">
                <div
                  className="grid grid-cols-[1.15fr_1fr_1.1fr_1.15fr_1.05fr_1fr_1.25fr] gap-3 border-b px-2.5 pb-2 text-[10.5px] font-medium tracking-[0.02em]"
                  style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
                >
                  <span>{t('stats.positions.colSymbol')}</span>
                  <span>{t('stats.positions.colSideLev')}</span>
                  <span className="text-right">{t('stats.positions.colSizeVal')}</span>
                  <span className="text-right">{t('stats.positions.colEntryMark')}</span>
                  <span className="text-right">{t('stats.positions.colSlTp')}</span>
                  <span className="text-right">{t('stats.positions.colLiq')}</span>
                  <span className="text-right">{t('stats.positions.colPnl')}</span>
                </div>
                <div className="divide-y divide-[var(--border-hairline)]">
                {openPositions.map((pos) => {
                  const isShort = pos.qty < 0;
                  const dir = isShort ? t('review.dir.short') : t('review.dir.long');
                  const mmLabel =
                    pos.margin_mode === 'isolated'
                      ? t('review.detail.marginIsolated')
                      : t('review.detail.marginCross');
                  const posVal =
                    pos.position_value && pos.position_value > 0
                      ? pos.position_value
                      : Math.abs(pos.qty * pos.entry_price);
                  const margin =
                    pos.isolated_wallet > 0
                      ? pos.isolated_wallet
                      : posVal / Math.max(1, pos.leverage);
                  const posTranches = calcEquivalentTranches(trancheRefCapital, margin);
                  const roe = margin > 0 ? (pos.unrealized_pnl / margin) * 100 : null;
                  const liqBufferPct = calcLiqBufferPct(pos);
                  const liqBarWidth =
                    liqBufferPct != null
                      ? Math.max(6, Math.min(100, (liqBufferPct / 25) * 100))
                      : 0;
                  const liqTextColor =
                    liqBufferPct == null
                      ? 'var(--state-warn)'
                      : liqBufferPct < 5
                        ? 'var(--pnl-neg)'
                        : liqBufferPct < 12
                          ? 'var(--state-warn)'
                          : 'var(--pnl-pos)';
                  const liqBarColor =
                    liqBufferPct == null
                      ? 'var(--state-warn)'
                      : liqBufferPct < 5
                        ? 'var(--candle-bear)'
                        : liqBufferPct < 12
                          ? 'var(--state-warn)'
                          : 'var(--candle-bull)';
                  const roeBarWidth =
                    roe != null ? Math.max(6, Math.min(100, (Math.abs(roe) / 50) * 100)) : 0;
                  return (
                    <button
                      key={`${pos.symbol}:${pos.position_side}`}
                      type="button"
                      onClick={() => handleDrillPosition(pos)}
                      className="group grid w-full grid-cols-[1.15fr_1fr_1.1fr_1.15fr_1.05fr_1fr_1.25fr] items-center gap-3 px-2.5 py-3 text-left font-mono text-[11.5px] tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)]"
                      title={t('stats.recent.openReview')}
                    >
                      <span
                        className="flex items-center gap-1 font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <span className="truncate">{cleanSymbol(pos.symbol)}</span>
                        <ArrowUpRight
                          className="h-3 w-3 shrink-0 opacity-45 transition-all duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100"
                          style={{ color: 'var(--text-muted)' }}
                        />
                      </span>
                      <span className="flex items-center gap-1.5">
                        <span
                          className="whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: isShort
                              ? 'var(--candle-bear-soft)'
                              : 'var(--candle-bull-soft)',
                            color: isShort ? 'var(--pnl-neg)' : 'var(--pnl-pos)',
                          }}
                        >
                          {dir} {fmtLev(pos.leverage)}
                        </span>
                        <span className="whitespace-nowrap text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {mmLabel}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                          {fmtCompactQty(pos.qty)} {baseCoin(pos.symbol)}
                        </span>
                        <span className="mt-0.5 inline-flex flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          <span className="whitespace-nowrap">{fmtUsd(posVal)}</span>
                          {posTranches != null ? (
                            <span
                              className="whitespace-nowrap rounded-full border px-1.5 py-0 text-[9.5px] leading-[15px]"
                              style={{
                                borderColor: 'var(--border-hairline)',
                                color: 'var(--accent-brand-text)',
                              }}
                            >
                              {t('stats.positions.trancheTag', { used: formatTrancheCount(posTranches) })}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                          {fmtPrice(pos.entry_price)}
                        </span>
                        <span className="block whitespace-nowrap text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {fmtPrice(pos.mark_price)}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block whitespace-nowrap" style={{ color: 'var(--pnl-pos)' }}>
                          {pos.take_profit && pos.take_profit > 0 ? fmtPrice(pos.take_profit) : '—'}
                        </span>
                        <span className="block whitespace-nowrap text-[10px]" style={{ color: 'var(--pnl-neg)' }}>
                          {pos.stop_loss && pos.stop_loss > 0 ? fmtPrice(pos.stop_loss) : '—'}
                        </span>
                      </span>
                      <span className="text-right">
                        <span
                          className="block whitespace-nowrap"
                          style={{ color: pos.liq_price > 0 ? liqTextColor : 'var(--text-muted)' }}
                        >
                          {pos.liq_price > 0 ? fmtPrice(pos.liq_price) : '—'}
                        </span>
                        {liqBufferPct != null ? (
                          <span className="mt-1 flex items-center justify-end gap-1.5">
                            <span
                              className="block h-1 w-10 overflow-hidden rounded-full"
                              style={{ backgroundColor: 'var(--bg-elevated)' }}
                              aria-hidden="true"
                            >
                              <span
                                className="block h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${Math.round(liqBarWidth)}%`,
                                  backgroundColor: liqBarColor,
                                }}
                              />
                            </span>
                            <span
                              className="whitespace-nowrap text-[9.5px] tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {liqBufferPct.toFixed(1)}%
                            </span>
                          </span>
                        ) : null}
                      </span>
                      <span className="text-right">
                        <span
                          className="block whitespace-nowrap font-semibold"
                          style={{
                            color: pos.unrealized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                          }}
                        >
                          {fmtUsd(pos.unrealized_pnl, true)}
                        </span>
                        {roe != null ? (
                          <span className="mt-1 flex items-center justify-end gap-1.5">
                            <span
                              className="block h-1 w-10 overflow-hidden rounded-full"
                              style={{ backgroundColor: 'var(--bg-elevated)' }}
                              aria-hidden="true"
                            >
                              <span
                                className="block h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${Math.round(roeBarWidth)}%`,
                                  backgroundColor:
                                    roe >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)',
                                }}
                              />
                            </span>
                            <span
                              className="whitespace-nowrap text-[10px] tabular-nums"
                              style={{
                                color: roe >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                              }}
                            >
                              {fmtPctPoints(roe, 1)}
                            </span>
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
                </div>
              </div>
            </div>
          </section>
        ) : null}
        </div>
        ) : null}

        {/* Tab 2: Per-Symbol Breakdown + Recent Records Grid (Paginated) */}
        {statsTab === 'breakdown' ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-8 overflow-hidden lg:grid-cols-5 lg:gap-10">
          {/* Performance by Symbol */}
          <section className="kairos-contain-panel lg:col-span-3">
            <h2
              className="mb-3 border-b pb-2.5 font-editorial text-[19px] font-medium tracking-[-0.015em]"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
            >
              {t('stats.bySymbol.title')}
            </h2>

            {bySymbol.length === 0 ? (
              <StatsEmptyStateCard
                title={
                  !accountConfigured
                    ? t('stats.emptyCard.unconfiguredTitle', { exchange: exchangeLabel })
                    : t('stats.bySymbol.title')
                }
                description={
                  !accountConfigured
                    ? t('stats.emptyCard.unconfiguredDesc')
                    : t('stats.bySymbol.empty')
                }
                unconfigured={!accountConfigured}
                onOpenSettings={onOpenSettings}
                onOpenTrain={onChangeView ? () => onChangeView('train') : undefined}
                onSyncAccount={() => void handleSyncAndRefresh()}
                syncing={syncingAccount}
                connectLabel={t('stats.emptyCard.connectApi')}
                trainLabel={t('stats.emptyCard.openTrain')}
                syncLabel={syncingAccount ? t('stats.syncing') : t('stats.refresh')}
                compact
              />
            ) : (
              <div className="overflow-x-auto">
                <div className="min-w-[440px]">
                  <div
                    className="grid grid-cols-[1.25fr_0.65fr_0.75fr_0.65fr_0.95fr_0.8fr_1.05fr] gap-2 border-b px-2 pb-2.5 text-[10.5px] font-medium tracking-[0.02em]"
                    style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
                  >
                    <span>{t('stats.bySymbol.colSymbol')}</span>
                    <span className="text-right">{t('stats.bySymbol.colTrades')}</span>
                    <span className="text-right">{t('stats.bySymbol.colWinRate')}</span>
                    <span className="text-right">{t('stats.bySymbol.colLev')}</span>
                    <span className="text-right">{t('stats.bySymbol.colNotional')}</span>
                    <span className="text-right">{t('stats.bySymbol.colFee')}</span>
                    <span className="text-right">{t('stats.bySymbol.colNetPnl')}</span>
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                  {bySymbol.slice((Math.min(Math.max(1, symbolPage), Math.max(1, Math.ceil(bySymbol.length / 6))) - 1) * 6, Math.min(Math.max(1, symbolPage), Math.max(1, Math.ceil(bySymbol.length / 6))) * 6).map((row) => {
                    const hasClosed = row.closed_count > 0;
                    const primaryPnl = hasClosed ? row.net_pnl_usd : row.unrealized_pnl_usd;
                    return (
                      <button
                        key={row.symbol}
                        type="button"
                        onClick={() => handleDrillSymbolRow(row)}
                        className="group grid w-full grid-cols-[1.25fr_0.65fr_0.75fr_0.65fr_0.95fr_0.8fr_1.05fr] items-center gap-2 px-2 py-3 text-left font-mono text-[11px] tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)]"
                        title={t('stats.recent.openReview')}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className="truncate font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {cleanSymbol(row.symbol)}
                          </span>
                          {row.open_count > 0 ? (
                            <span
                              className="shrink-0 rounded px-1 py-0.5 text-[9px] font-medium"
                              style={{
                                backgroundColor: 'var(--bg-elevated)',
                                color: 'var(--accent-info)',
                              }}
                            >
                              {t('stats.bySymbol.openTag')}
                            </span>
                          ) : null}
                          <ArrowUpRight
                            className="h-3 w-3 shrink-0 opacity-0 transition-all duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-75"
                            style={{ color: 'var(--text-muted)' }}
                          />
                        </span>
                        <span className="whitespace-nowrap text-right" style={{ color: 'var(--text-primary)' }}>
                          {row.closed_count}
                          {row.open_count > 0 ? `+${row.open_count}` : ''}
                        </span>
                        <span className="whitespace-nowrap text-right" style={{ color: 'var(--text-secondary)' }}>
                          {hasClosed ? fmtRatioPct(row.win_rate, 0) : '—'}
                        </span>
                        <span className="whitespace-nowrap text-right" style={{ color: 'var(--text-secondary)' }}>
                          {fmtLev(row.avg_leverage)}
                        </span>
                        <span className="whitespace-nowrap text-right" style={{ color: 'var(--text-secondary)' }}>
                          {fmtUsd(row.total_notional_usd)}
                        </span>
                        <span className="whitespace-nowrap text-right" style={{ color: 'var(--text-muted)' }}>
                          {fmtUsd(row.fee_usd === 0 ? 0 : -row.fee_usd, true)}
                        </span>
                        <span className="text-right">
                          <span
                            className="block whitespace-nowrap font-semibold"
                            style={{
                              color: primaryPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                            }}
                          >
                            {fmtUsd(primaryPnl, true)}
                          </span>
                          {hasClosed && Math.abs(row.unrealized_pnl_usd) > 1e-4 ? (
                            <span
                              className="block whitespace-nowrap text-[9.5px]"
                              style={{
                                color:
                                  row.unrealized_pnl_usd >= 0
                                    ? 'var(--pnl-pos)'
                                    : 'var(--pnl-neg)',
                              }}
                            >
                              {fmtUsd(row.unrealized_pnl_usd, true)}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                  </div>
                </div>
                <PaginationBar
                  page={symbolPage}
                  pageSize={6}
                  totalItems={bySymbol.length}
                  onChangePage={setSymbolPage}
                  className="mt-2 px-0"
                />
              </div>
            )}
          </section>

          {/* Recent Records Drill-Down to Review */}
          <section className="kairos-contain-panel lg:col-span-2">
            <h2
              className="mb-3 border-b pb-2.5 font-editorial text-[19px] font-medium tracking-[-0.015em]"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
            >
              {t('stats.recent.title')}
            </h2>

            {recentRecords.length === 0 ? (
              <StatsEmptyStateCard
                title={
                  !accountConfigured
                    ? t('stats.emptyCard.unconfiguredTitle', { exchange: exchangeLabel })
                    : t('stats.recent.title')
                }
                description={
                  !accountConfigured
                    ? t('stats.emptyCard.unconfiguredDesc')
                    : t('stats.recent.empty')
                }
                unconfigured={!accountConfigured}
                onOpenSettings={onOpenSettings}
                onOpenTrain={onChangeView ? () => onChangeView('train') : undefined}
                onSyncAccount={() => void handleSyncAndRefresh()}
                syncing={syncingAccount}
                connectLabel={t('stats.emptyCard.connectApi')}
                trainLabel={t('stats.emptyCard.openTrain')}
                syncLabel={syncingAccount ? t('stats.syncing') : t('stats.refresh')}
                compact
              />
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {recentRecords.slice((Math.min(Math.max(1, recentPage), Math.max(1, Math.ceil(recentRecords.length / 6))) - 1) * 6, Math.min(Math.max(1, recentPage), Math.max(1, Math.ceil(recentRecords.length / 6))) * 6).map((row) => {
                  const badgeBg =
                    row.badgeTone === 'pos'
                      ? 'var(--candle-bull-soft)'
                      : row.badgeTone === 'neg'
                        ? 'var(--candle-bear-soft)'
                        : row.badgeTone === 'info'
                          ? 'var(--bg-elevated)'
                          : 'var(--state-warn-soft)';
                  const badgeColor =
                    row.badgeTone === 'pos'
                      ? 'var(--pnl-pos)'
                      : row.badgeTone === 'neg'
                        ? 'var(--pnl-neg)'
                        : row.badgeTone === 'info'
                          ? 'var(--accent-info)'
                          : 'var(--state-warn)';
                  return (
                    <button
                      key={row.key}
                      type="button"
                      onClick={() =>
                        onDrillDownReview(
                          row.symbol,
                          row.ts > 0 ? row.ts : undefined,
                          row.ticketId,
                          row.subjectKind,
                          row.subjectId,
                        )
                      }
                      className="group flex w-full items-center justify-between gap-3 px-2 py-3 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)]"
                      title={t('stats.recent.openReview')}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="font-mono text-xs font-semibold tabular-nums"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {cleanSymbol(row.symbol)}
                          </span>
                          <span
                            className="whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums"
                            style={{ backgroundColor: badgeBg, color: badgeColor }}
                          >
                            {row.badge}
                          </span>
                        </div>
                        <div
                          className="mt-0.5 font-mono text-[10px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {row.ts > 0 ? fmtDateTimeSec(row.ts) : '—'}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <span
                          className="whitespace-nowrap font-mono text-xs font-medium tabular-nums"
                          style={{
                            color: row.metricPositive
                              ? 'var(--pnl-pos)'
                              : 'var(--pnl-neg)',
                          }}
                        >
                          {row.metricText}
                        </span>
                        <ArrowUpRight
                          className="h-3.5 w-3.5 opacity-45 transition-all duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100"
                          style={{ color: 'var(--text-muted)' }}
                        />
                      </div>
                    </button>
                  );
                })}
                <PaginationBar
                  page={recentPage}
                  pageSize={6}
                  totalItems={recentRecords.length}
                  onChangePage={setRecentPage}
                  className="mt-2 px-0"
                />
              </div>
            )}
          </section>
        </div>
        ) : null}

        {/* Tab 3: R-Multiple Distribution */}
        {statsTab === 'rdist' ? (
        <section className="kairos-contain-panel flex min-h-0 flex-1 flex-col overflow-hidden">
          <div
            className="mb-4 flex items-baseline justify-between gap-2 border-b pb-2.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex flex-wrap items-baseline gap-3">
              <h2
                className="font-editorial text-[19px] font-medium tracking-[-0.015em]"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('stats.rDist.title')}
              </h2>
              <span
                className="font-mono text-[11px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('stats.metric.meanR')}: {isUnconfiguredEmpty ? '—' : fmtR(rDist.mean_r)}
              </span>
            </div>
            {hoveredBucket && totalBucketTrades > 0 ? (
              <span
                className="font-mono text-[11px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {(() => {
                  const hit = rBuckets.find((b) => b.label === hoveredBucket);
                  if (!hit) return null;
                  const share = ((hit.count / totalBucketTrades) * 100).toFixed(1);
                  return t('stats.rDist.share', { pct: share });
                })()}
              </span>
            ) : null}
          </div>

          {rBuckets.length === 0 ? (
            <StatsEmptyStateCard
              title={
                !accountConfigured
                  ? t('stats.emptyCard.unconfiguredTitle', { exchange: exchangeLabel })
                  : t('stats.rDist.title')
              }
              description={
                !accountConfigured
                  ? t('stats.emptyCard.unconfiguredDesc')
                  : t('stats.rDist.empty')
              }
              unconfigured={!accountConfigured}
              onOpenSettings={onOpenSettings}
              onOpenTrain={onChangeView ? () => onChangeView('train') : undefined}
              onSyncAccount={() => void handleSyncAndRefresh()}
              syncing={syncingAccount}
              connectLabel={t('stats.emptyCard.connectApi')}
              trainLabel={t('stats.emptyCard.openTrain')}
              syncLabel={syncingAccount ? t('stats.syncing') : t('stats.refresh')}
            />
          ) : (
            <div className="space-y-2">
              {rBuckets.map((b) => {
                const pct = (b.count / maxBucketCount) * 100;
                const sharePct =
                  totalBucketTrades > 0
                    ? ((b.count / totalBucketTrades) * 100).toFixed(0)
                    : '0';
                const pos = b.min_r >= 0 || b.net_pnl_usd >= 0;
                const isHovered = hoveredBucket === b.label;
                const dimmed = hoveredBucket !== null && !isHovered;
                return (
                  <div
                    key={b.label}
                    tabIndex={0}
                    onMouseEnter={() => setHoveredBucket(b.label)}
                    onMouseLeave={() => setHoveredBucket(null)}
                    onFocus={() => setHoveredBucket(b.label)}
                    onBlur={() => setHoveredBucket(null)}
                    onClick={() =>
                      setHoveredBucket((prev) => (prev === b.label ? null : b.label))
                    }
                    aria-label={`${b.label}: ${t('stats.rDist.tradeCount', { count: b.count })}, ${t('stats.rDist.share', { pct: sharePct })}, ${fmtUsd(b.net_pnl_usd, true)}`}
                    className="grid cursor-default grid-cols-[64px_1fr_64px_64px] items-center gap-2 rounded-[4px] px-2 py-1.5 font-mono text-[11px] tabular-nums transition-colors duration-150 sm:grid-cols-[96px_1fr_96px_84px] sm:gap-3"
                    style={{
                      backgroundColor: isHovered ? 'var(--bg-hover)' : 'transparent',
                      opacity: dimmed ? 0.5 : 1,
                    }}
                  >
                    <span
                      className="truncate"
                      style={{
                        color: isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      {b.label}
                    </span>
                    <div
                      className="h-2.5 overflow-hidden rounded-[2px]"
                      style={{ backgroundColor: 'var(--bg-hover)' }}
                    >
                      <div
                        className="h-full rounded-[2px] transition-[width] duration-300"
                        style={{
                          width: `${Math.max(b.count > 0 ? 3 : 0, pct)}%`,
                          backgroundColor: pos
                            ? 'var(--candle-bull)'
                            : 'var(--candle-bear)',
                        }}
                      />
                    </div>
                    <span
                      className="whitespace-nowrap text-right"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {t('stats.rDist.tradeCount', { count: b.count })}
                      <span className="ml-1.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {sharePct}%
                      </span>
                    </span>
                    <span
                      className="whitespace-nowrap text-right"
                      style={{
                        color:
                          b.net_pnl_usd >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                      }}
                    >
                      {fmtUsd(b.net_pnl_usd, true)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        ) : null}
      </div>
    </div>
  );
}

function renderSubSegment(part: string) {
  const parenMatch = /^(.+?)\s+(\([^)]+\))$/.exec(part);
  if (!parenMatch) {
    return <span className="whitespace-nowrap">{part}</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1">
      <span className="whitespace-nowrap">{parenMatch[1]}</span>
      <span className="whitespace-nowrap">{parenMatch[2]}</span>
    </span>
  );
}

function StatsEmptyStateCard({
  title,
  description,
  unconfigured,
  onOpenSettings,
  onOpenTrain,
  onSyncAccount,
  syncing = false,
  connectLabel,
  trainLabel,
  syncLabel,
  compact = false,
}: {
  title: string;
  description: string;
  unconfigured: boolean;
  onOpenSettings?: () => void;
  onOpenTrain?: () => void;
  onSyncAccount?: () => void;
  syncing?: boolean;
  connectLabel: string;
  trainLabel: string;
  syncLabel: string;
  compact?: boolean;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-[8px] border border-dashed text-center ${
        compact ? 'px-4 py-8' : 'px-6 py-10'
      }`}
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div
        className="text-[13px] font-medium"
        style={{ color: 'var(--text-primary)' }}
      >
        {title}
      </div>
      <p
        className="mt-1.5 max-w-[440px] text-[12px] leading-relaxed"
        style={{ color: 'var(--text-muted)' }}
      >
        {description}
      </p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {unconfigured && onOpenSettings ? (
          <button
            type="button"
            onClick={onOpenSettings}
            className="kairos-press flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-[12px] font-medium hover:brightness-105"
            style={{
              backgroundColor: 'var(--accent-brand-solid)',
              color: 'var(--bg-canvas)',
            }}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>{connectLabel}</span>
          </button>
        ) : onSyncAccount ? (
          <button
            type="button"
            disabled={syncing}
            onClick={onSyncAccount}
            className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-60"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncLabel}</span>
          </button>
        ) : null}

        {onOpenTrain ? (
          <button
            type="button"
            onClick={onOpenTrain}
            className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'transparent',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            <GraduationCap className="h-3.5 w-3.5" />
            <span>{trainLabel}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function MetricCard({
  label,
  value,
  secondaryValue,
  secondaryTone = 'muted',
  sub,
  subItems,
  capacityMeter,
  tone,
}: {
  label: string;
  value: string;
  secondaryValue?: string;
  secondaryTone?: 'pos' | 'neg' | 'warn' | 'muted' | 'neutral';
  sub: string;
  subItems?: string[];
  capacityMeter?: React.ReactNode;
  tone: 'pos' | 'neg' | 'warn' | 'neutral' | 'muted';
}) {
  const valueColor =
    tone === 'pos'
      ? 'var(--pnl-pos)'
      : tone === 'neg'
        ? 'var(--pnl-neg)'
        : tone === 'warn'
          ? 'var(--state-warn)'
          : tone === 'muted'
            ? 'var(--text-muted)'
            : 'var(--text-primary)';

  const secondaryColor =
    secondaryTone === 'pos'
      ? 'var(--pnl-pos)'
      : secondaryTone === 'neg'
        ? 'var(--pnl-neg)'
        : secondaryTone === 'warn'
          ? 'var(--state-warn)'
          : secondaryTone === 'neutral'
            ? 'var(--text-primary)'
            : 'var(--text-secondary)';

  const resolvedSubItems = (subItems ?? sub.split(' · ')).filter(Boolean);

  return (
    <div className="flex flex-col justify-between px-0 py-4 sm:px-5 lg:py-4 lg:first:pl-0 lg:last:pr-0">
      <div>
        <div
          className="text-[11px] font-medium tracking-[0.02em]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {label}
        </div>
        <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <span
            className="editorial-figure text-[28px] leading-[1.12] font-normal whitespace-nowrap"
            style={{ color: valueColor }}
          >
            {value}
          </span>
          {secondaryValue ? (
            <span
              className="font-mono text-xs font-medium tabular-nums whitespace-nowrap"
              style={{ color: secondaryColor }}
            >
              {secondaryValue}
            </span>
          ) : null}
        </div>
        {capacityMeter ?? null}
      </div>
      <div
        className="mt-2.5 flex flex-col gap-0.5 font-mono text-[10.5px] leading-[1.45] tabular-nums"
        style={{ color: 'var(--text-muted)' }}
      >
        {resolvedSubItems.map((part, idx) => (
          <div key={`${idx}-${part}`} className="whitespace-nowrap">
            {renderSubSegment(part)}
          </div>
        ))}
      </div>
    </div>
  );
}
