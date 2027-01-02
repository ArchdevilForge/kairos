import { useMemo, useState } from 'react';
import { Activity, BarChart3, Layers, ListOrdered, Play, TrendingUp } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { useI18n } from '../i18n';
import type { Bar, TraderDelivery } from '../types/kairos';
import {
  classifyBtcMarketCycle,
  type BtcCycleSnapshot,
  type CursorAccountSnapshot,
  type GrayZoneStats,
  type ReviewCampaign,
  type ReviewDensityBucket,
  type ReviewPhaseFilter,
} from '../utils/reviewCampaigns';
import { fmtDateTimeSec, fmtPctPoints, fmtPrice, fmtUsd } from '../utils/format';

export interface ReviewCampaignModalProps {
  open: boolean;
  onClose: () => void;
  traderName: string;
  phase: ReviewPhaseFilter;
  onChangePhase: (next: ReviewPhaseFilter) => void;
  startCapital: number;
  onChangeStartCapital: (val: number) => void;
  campaigns: readonly ReviewCampaign[];
  densityBuckets: readonly ReviewDensityBucket[];
  btcDailyBars: readonly Bar[];
  stats: GrayZoneStats;
  account: CursorAccountSnapshot;
  allDeliveries: readonly TraderDelivery[];
  onPlayCampaign: (campaign: ReviewCampaign, autoPlay?: boolean) => void;
  onJumpDensity: (bucket: ReviewDensityBucket, autoPlay?: boolean) => void;
  onJumpTrade: (tradeId: string) => void;
}

type ModalTab = 'density' | 'campaigns' | 'ledger' | 'curve';
type CampaignSort = 'time' | 'best' | 'worst' | 'retry';
type DensitySort = 'dense' | 'time' | 'best' | 'worst';

function shortPair(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

function fmtShortDate(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '--';
  const s = fmtDateTimeSec(sec);
  return s.length >= 10 ? s.slice(5, 10) : s;
}

type RegimeVisualKey = 'bull' | 'bear' | 'range' | 'unknown';

interface RegimeVisual {
  key: RegimeVisualKey;
  bg: string;
  fg: string;
  bar: string;
  pattern: string;
  borderTop?: string;
}

const REGIME_VISUALS: Record<RegimeVisualKey, RegimeVisual> = {
  bull: {
    key: 'bull',
    bg: 'var(--candle-bull-soft)',
    fg: 'var(--pnl-pos)',
    bar: 'var(--candle-bull)',
    pattern: 'none',
  },
  bear: {
    key: 'bear',
    bg: 'var(--candle-bear-soft)',
    fg: 'var(--pnl-neg)',
    bar: 'var(--candle-bear)',
    pattern:
      'repeating-linear-gradient(-45deg, transparent 0 2px, color-mix(in srgb, var(--bg-canvas) 55%, transparent) 2px 4px)',
  },
  range: {
    key: 'range',
    bg: 'var(--bg-elevated)',
    fg: 'var(--text-secondary)',
    bar: 'var(--accent-info)',
    pattern:
      'repeating-linear-gradient(0deg, transparent 0 2px, color-mix(in srgb, var(--bg-canvas) 55%, transparent) 2px 4px)',
  },
  unknown: {
    key: 'unknown',
    bg: 'var(--bg-elevated)',
    fg: 'var(--text-muted)',
    bar: 'var(--border-strong)',
    pattern:
      'repeating-linear-gradient(45deg, transparent 0 2px, color-mix(in srgb, var(--bg-canvas) 65%, transparent) 2px 3.5px)',
    borderTop: '1px dashed var(--text-muted)',
  },
};

function regimeColors(cycle: BtcCycleSnapshot | null): RegimeVisual {
  if (!cycle) return REGIME_VISUALS.unknown;
  if (cycle.regime === 'bull') return REGIME_VISUALS.bull;
  if (cycle.regime === 'bear') return REGIME_VISUALS.bear;
  return REGIME_VISUALS.range;
}

export function ReviewCampaignModal({
  open,
  onClose,
  traderName,
  phase,
  onChangePhase,
  startCapital,
  onChangeStartCapital,
  campaigns,
  densityBuckets,
  btcDailyBars,
  stats,
  account,
  allDeliveries,
  onPlayCampaign,
  onJumpDensity,
  onJumpTrade,
}: ReviewCampaignModalProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ModalTab>('density');
  const [sort, setSort] = useState<CampaignSort>('time');
  const [densitySort, setDensitySort] = useState<DensitySort>('dense');

  const sortedCampaigns = useMemo(() => {
    const copy = [...campaigns];
    if (sort === 'best') copy.sort((a, b) => b.netPnl - a.netPnl);
    else if (sort === 'worst') copy.sort((a, b) => a.netPnl - b.netPnl);
    else if (sort === 'retry') copy.sort((a, b) => b.retryAfterLossCount - a.retryAfterLossCount || b.tradeCount - a.tradeCount);
    else copy.sort((a, b) => b.endSec - a.endSec);
    return copy.slice(0, 120);
  }, [campaigns, sort]);

  const sortedDensity = useMemo(() => {
    const copy = [...densityBuckets];
    if (densitySort === 'dense') copy.sort((a, b) => b.tradeCount - a.tradeCount);
    else if (densitySort === 'best') copy.sort((a, b) => b.netPnl - a.netPnl);
    else if (densitySort === 'worst') copy.sort((a, b) => a.netPnl - b.netPnl);
    else copy.sort((a, b) => b.startSec - a.startSec);
    return copy.slice(0, 80);
  }, [densityBuckets, densitySort]);

  if (!open) return null;

  const maxWeeklyCount = densityBuckets.reduce((m, b) => Math.max(m, b.tradeCount), 1);

  const equitySvg = (() => {
    const pts = stats.equityPoints;
    if (pts.length < 2) return null;
    const width = 680;
    const height = 160;
    const stride = Math.max(1, Math.floor(pts.length / 240));
    const sampled = pts.filter((_, idx) => idx % stride === 0 || idx === pts.length - 1);
    let minEq = stats.startCapital;
    let maxEq = stats.startCapital;
    for (const p of sampled) {
      if (p.equity < minEq) minEq = p.equity;
      if (p.equity > maxEq) maxEq = p.equity;
    }
    const span = Math.max(maxEq - minEq, 1);
    const d = sampled
      .map((p, i) => {
        const x = (i / (sampled.length - 1)) * width;
        const y = height - ((p.equity - minEq) / span) * (height - 16) - 8;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    const baseY = height - ((stats.startCapital - minEq) / span) * (height - 16) - 8;
    const last = sampled[sampled.length - 1];
    return { d, baseY, width, height, minEq, maxEq, positive: last.equity >= stats.startCapital };
  })();

  return (
    <ModalShell
      onClose={onClose}
      title={`${t('review.camp.modalTitle')} · ${traderName}`}
      icon={<Activity className="h-3.5 w-3.5" />}
      size="xl"
      bodyClassName="space-y-3 p-4"
      bodyStyle={{ backgroundColor: 'var(--bg-surface)' }}
      titleMeta={
        <span className="font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {stats.totalTrades} {t('review.camp.tradesUnit')}
        </span>
      }
      headerActions={
        <>
          <div
            role="group"
            className="flex items-center rounded-[5px] border p-0.5 text-[10px]"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            {(
              [
                { id: 'all', label: t('review.camp.phaseAll') },
                { id: 'phase1', label: t('review.camp.phase1') },
              ] as const
            ).map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={phase === p.id}
                onClick={() => onChangePhase(p.id)}
                className="rounded-[4px] px-2 py-0.5 font-medium"
                style={{
                  backgroundColor: phase === p.id ? 'var(--accent-brand-soft)' : 'transparent',
                  color: phase === p.id ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <label className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
            <span>{t('review.camp.startCap')}</span>
            <input
              type="number"
              min={10}
              value={startCapital}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 10) onChangeStartCapital(v);
              }}
              className="w-[68px] rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] tabular-nums outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
          </label>
        </>
      }
      subHeader={
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-[11px]"
          style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center gap-1">
            {(
              [
                { id: 'density', label: t('review.camp.tabDensity'), icon: BarChart3 },
                { id: 'campaigns', label: t('review.camp.tabCampaigns'), icon: Layers },
                { id: 'ledger', label: t('review.camp.tabLedger'), icon: ListOrdered },
                { id: 'curve', label: t('review.camp.tabCurve'), icon: TrendingUp },
              ] as const
            ).map((item) => {
              const active = tab === item.id;
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTab(item.id)}
                  className="kairos-btn flex items-center gap-1 rounded-[5px] border px-2.5 py-1 text-[10.5px] font-medium"
                  style={{
                    backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
                    borderColor: active ? 'var(--accent-brand)' : 'transparent',
                    color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                  }}
                >
                  <Icon className="h-3 w-3" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          {tab === 'density' ? (
            <div className="flex items-center gap-1 text-[10px]">
              {(
                [
                  { id: 'dense', label: t('review.camp.sortDense') },
                  { id: 'time', label: t('review.tape.sortTime') },
                  { id: 'best', label: t('review.tape.sortBest') },
                  { id: 'worst', label: t('review.tape.sortWorst') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDensitySort(opt.id)}
                  className="kairos-btn rounded-[4px] border px-1.5 py-0.5"
                  style={{
                    backgroundColor: densitySort === opt.id ? 'var(--bg-elevated)' : 'transparent',
                    borderColor: densitySort === opt.id ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: densitySort === opt.id ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          ) : tab === 'campaigns' ? (
            <div className="flex items-center gap-1 text-[10px]">
              {(
                [
                  { id: 'time', label: t('review.tape.sortTime') },
                  { id: 'best', label: t('review.tape.sortBest') },
                  { id: 'worst', label: t('review.tape.sortWorst') },
                  { id: 'retry', label: t('review.camp.sortRetry') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSort(opt.id)}
                  className="kairos-btn rounded-[4px] border px-1.5 py-0.5"
                  style={{
                    backgroundColor: sort === opt.id ? 'var(--bg-elevated)' : 'transparent',
                    borderColor: sort === opt.id ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: sort === opt.id ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      }
    >
          {tab === 'density' ? (
            <div className="space-y-3">
              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.camp.densityHint')}
              </div>

              {densityBuckets.length > 0 ? (
                <div
                  className="rounded-[8px] border p-2.5"
                  style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                >
                  <div className="mb-2 flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-[9.5px]" style={{ color: 'var(--text-secondary)' }}>
                    {(['bull', 'bear', 'range', 'unknown'] as const).map((rk) => {
                      const rv = REGIME_VISUALS[rk];
                      return (
                        <span key={rk} className="inline-flex items-center gap-1 whitespace-nowrap">
                          <span
                            aria-hidden="true"
                            className="inline-block h-2.5 w-3.5 rounded-[2px]"
                            style={{
                              backgroundColor: rv.bar,
                              backgroundImage: rv.pattern,
                              borderTop: rv.borderTop,
                            }}
                          />
                          <span>{t(`review.cycle.${rk}` as Parameters<typeof t>[0])}</span>
                        </span>
                      );
                    })}
                  </div>
                  <div className="flex h-[84px] items-end gap-[2px] overflow-x-auto">
                    {densityBuckets.map((b) => {
                      const pct = Math.max(8, Math.round((b.tradeCount / maxWeeklyCount) * 100));
                      const c = regimeColors(b.cycle);
                      const cycleLabel = b.cycle
                        ? `${t(`review.cycle.${b.cycle.regime}` as Parameters<typeof t>[0])}·${t(`review.cycle.${b.cycle.sentiment}` as Parameters<typeof t>[0])}`
                        : t('review.cycle.unknown');
                      const barSummary = `${b.label} · ${b.tradeCount}${t('review.camp.tradesUnit')} · ${shortPair(b.topSymbol)} · ${fmtUsd(b.netPnl, true)} · ${cycleLabel}`;
                      return (
                        <button
                          key={b.key}
                          type="button"
                          onClick={() => {
                            onJumpDensity(b, false);
                            onClose();
                          }}
                          title={barSummary}
                          aria-label={barSummary}
                          className="h-full min-w-[4px] flex-1 flex items-end transition-opacity hover:opacity-100"
                          style={{ opacity: b.tradeCount >= maxWeeklyCount * 0.5 ? 1 : 0.72 }}
                        >
                          <span
                            className="w-full rounded-t-[2px]"
                            style={{
                              height: `${pct}%`,
                              backgroundColor: c.bar,
                              backgroundImage: c.pattern,
                              borderTop: c.borderTop,
                            }}
                          />
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-1 flex items-center justify-between font-mono text-[9px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    <span>{densityBuckets[0].label}</span>
                    <span>{densityBuckets[densityBuckets.length - 1].label}</span>
                  </div>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {sortedDensity.map((b) => {
                  const c = regimeColors(b.cycle);
                  const win = b.netPnl >= 0;
                  return (
                    <div
                      key={b.key}
                      className="kairos-row flex items-center justify-between gap-2 rounded-[7px] border p-2.5"
                      style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onJumpDensity(b, false);
                          onClose();
                        }}
                        className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {b.label}
                          </span>
                          <span
                            className="rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums"
                            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
                          >
                            {b.tradeCount}{t('review.camp.tradesUnit')}
                          </span>
                          {b.cycle ? (
                            <span
                              className="rounded px-1.5 py-0.5 text-[9px] font-medium"
                              style={{ backgroundColor: c.bg, color: c.fg }}
                            >
                              {t(`review.cycle.${b.cycle.regime}` as Parameters<typeof t>[0])} ·{' '}
                              {t(`review.cycle.${b.cycle.sentiment}` as Parameters<typeof t>[0])}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          <span>{shortPair(b.topSymbol)} ({b.topSymbolCount})</span>
                          <span style={{ color: win ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}>
                            {fmtUsd(b.netPnl, true)}
                          </span>
                          {b.cycle ? (
                            <span>BTC30d {fmtPctPoints(b.cycle.btc30dPct, 0, true)}</span>
                          ) : null}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onJumpDensity(b, true);
                          onClose();
                        }}
                        className="kairos-press flex shrink-0 items-center gap-0.5 rounded-[5px] border px-2 py-1 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--accent-brand-soft)',
                          borderColor: 'var(--accent-brand)',
                          color: 'var(--accent-brand-text)',
                        }}
                      >
                        <Play className="h-2.5 w-2.5" />
                        <span>{t('review.camp.playBtn')}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {tab === 'campaigns' ? (
            sortedCampaigns.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                {t('review.camp.empty')}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {sortedCampaigns.map((c) => {
                  const win = c.netPnl >= 0;
                  const cyc = classifyBtcMarketCycle(btcDailyBars, c.endSec);
                  const cc = regimeColors(cyc);
                  return (
                    <div
                      key={c.id}
                      className="kairos-row flex items-center justify-between gap-2 rounded-[7px] border p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor:
                          c.retryAfterLossCount >= 2
                            ? 'color-mix(in srgb, var(--state-warn) 45%, var(--border-hairline))'
                            : 'var(--border-hairline)',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onPlayCampaign(c, false);
                          onClose();
                        }}
                        className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                      >
                        <div className="flex w-full items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                              {shortPair(c.symbol)}
                            </span>
                            <span
                              className="rounded px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums"
                              style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                            >
                              {c.tradeCount}{t('review.camp.tradesUnit')}
                            </span>
                            {cyc ? (
                              <span
                                className="rounded px-1 py-0.5 text-[9px] font-medium"
                                style={{ backgroundColor: cc.bg, color: cc.fg }}
                              >
                                {t(`review.cycle.${cyc.regime}` as Parameters<typeof t>[0])}·
                                {t(`review.cycle.${cyc.sentiment}` as Parameters<typeof t>[0])}
                              </span>
                            ) : null}
                            {c.retryAfterLossCount > 0 ? (
                              <span
                                className="rounded px-1.5 py-0.5 text-[9px] font-medium"
                                style={{ backgroundColor: 'var(--state-warn-soft)', color: 'var(--state-warn)' }}
                              >
                                {t('review.camp.retryBadge', { count: c.retryAfterLossCount })}
                              </span>
                            ) : null}
                          </div>
                          <span
                            className="font-mono text-xs font-semibold tabular-nums"
                            style={{ color: win ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                          >
                            {fmtUsd(c.netPnl, true)}
                          </span>
                        </div>
                        <div
                          className="flex w-full items-center justify-between gap-2 font-mono text-[10px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span>
                            {fmtShortDate(c.startSec)} → {fmtShortDate(c.endSec)}
                          </span>
                          <span>
                            WR {c.winRate.toFixed(0)}% · Max {Math.round(c.maxLeverage)}x
                          </span>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onPlayCampaign(c, true);
                          onClose();
                        }}
                        className="kairos-press flex shrink-0 items-center gap-0.5 rounded-[5px] border px-2 py-1 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--accent-brand-soft)',
                          borderColor: 'var(--accent-brand)',
                          color: 'var(--accent-brand-text)',
                        }}
                      >
                        <Play className="h-2.5 w-2.5" />
                        <span>{t('review.camp.playBtn')}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )
          ) : null}

          {tab === 'ledger' ? (
            <div className="space-y-1">
              <div className="mb-2 flex items-center justify-between text-[10px]" style={{ color: 'var(--text-muted)' }}>
                <span>{t('review.camp.ledgerHint')}</span>
                <span className="font-mono tabular-nums">
                  {account.closedCount}/{allDeliveries.length}
                </span>
              </div>
              {account.recentEvents.length === 0 ? (
                <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  {t('review.camp.ledgerEmpty')}
                </div>
              ) : (
                account.recentEvents.map((ev) => {
                  const badge =
                    ev.kind === 'open'
                      ? ev.side === 'long'
                        ? t('review.camp.evOpenLong')
                        : t('review.camp.evOpenShort')
                      : ev.kind === 'tp'
                        ? t('review.camp.evTp')
                        : ev.kind === 'sl'
                          ? t('review.camp.evSl')
                          : t('review.camp.evClose');
                  const badgeBg =
                    ev.kind === 'tp' || (ev.kind === 'open' && ev.side === 'long')
                      ? 'var(--candle-bull-soft)'
                      : ev.kind === 'sl' || (ev.kind === 'open' && ev.side === 'short')
                        ? 'var(--candle-bear-soft)'
                        : 'var(--bg-elevated)';
                  const badgeFg =
                    ev.kind === 'tp' || (ev.kind === 'open' && ev.side === 'long')
                      ? 'var(--pnl-pos)'
                      : ev.kind === 'sl' || (ev.kind === 'open' && ev.side === 'short')
                        ? 'var(--pnl-neg)'
                        : 'var(--text-secondary)';
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => {
                        onJumpTrade(ev.tradeId);
                        onClose();
                      }}
                      className="kairos-row flex w-full items-center justify-between gap-2 rounded-[5px] border px-2.5 py-1.5 font-mono text-[10.5px] tabular-nums"
                      style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                          {fmtDateTimeSec(ev.timeSec).slice(5)}
                        </span>
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 font-sans text-[9.5px] font-medium"
                          style={{ backgroundColor: badgeBg, color: badgeFg }}
                        >
                          {badge}
                        </span>
                        <span className="truncate font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {shortPair(ev.symbol)}
                        </span>
                        <span style={{ color: 'var(--text-secondary)' }}>{fmtPrice(ev.price)}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        {ev.realizedPnl != null ? (
                          <span
                            className="font-semibold"
                            style={{ color: ev.realizedPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                          >
                            {fmtUsd(ev.realizedPnl, true)}
                          </span>
                        ) : (
                          <span className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                            {Math.round(ev.leverage)}x
                          </span>
                        )}
                        <span className="w-[70px] text-right text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                          {fmtUsd(ev.runningEquity)}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}

          {tab === 'curve' ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <MetricTile
                  label={t('review.camp.statEndEq')}
                  value={`${fmtUsd(stats.endEquity)} (×${stats.multiple.toFixed(1)})`}
                  color={stats.netPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                />
                <MetricTile
                  label={t('review.camp.statWr')}
                  value={`${stats.winRate.toFixed(1)}% (${stats.wins}W/${stats.losses}L)`}
                />
                <MetricTile
                  label={t('review.camp.statMaxDd')}
                  value={`-${stats.maxDrawdownPct.toFixed(1)}%`}
                  color="var(--pnl-neg)"
                />
                <MetricTile
                  label={t('review.camp.statLev')}
                  value={`${stats.medianEffectiveLev.toFixed(2)}x / ${stats.avgNominalLev.toFixed(1)}x`}
                />
              </div>

              {equitySvg ? (
                <div
                  className="rounded-[8px] border p-3"
                  style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
                >
                  <div className="mb-1 flex items-center justify-between text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    <span>{t('review.camp.curveTitle')}</span>
                    <span className="font-mono tabular-nums">
                      {fmtUsd(equitySvg.minEq)} → {fmtUsd(equitySvg.maxEq)}
                    </span>
                  </div>
                  <svg viewBox={`0 0 ${equitySvg.width} ${equitySvg.height}`} className="h-[160px] w-full">
                    <line
                      x1="0"
                      x2={equitySvg.width}
                      y1={equitySvg.baseY}
                      y2={equitySvg.baseY}
                      stroke="var(--border-strong)"
                      strokeDasharray="4 4"
                      strokeWidth="1"
                    />
                    <path
                      d={equitySvg.d}
                      fill="none"
                      stroke={equitySvg.positive ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                      strokeWidth="2"
                    />
                  </svg>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <MetricTile
                  label={t('review.camp.grayShort')}
                  value={`${stats.shortScalpCount}${t('review.camp.tradesUnit')} · ${fmtUsd(stats.shortScalpPnl, true)}`}
                  color={stats.shortScalpPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                />
                <MetricTile
                  label={t('review.camp.graySwing')}
                  value={`${stats.swingCount}${t('review.camp.tradesUnit')} · ${fmtUsd(stats.swingPnl, true)}`}
                  color={stats.swingPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                />
                <MetricTile
                  label={t('review.camp.graySameRetry')}
                  value={`${stats.sameDirRetryCount}${t('review.camp.tradesUnit')} · ${fmtUsd(stats.sameDirRetryPnl, true)}`}
                  color={stats.sameDirRetryPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                />
                <MetricTile
                  label={t('review.camp.grayFlipRetry')}
                  value={`${stats.flipDirRetryCount}${t('review.camp.tradesUnit')} · ${fmtUsd(stats.flipDirRetryPnl, true)}`}
                  color={stats.flipDirRetryPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)'}
                />
              </div>

              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.camp.maxDdRange', {
                  from: fmtShortDate(stats.maxDdPeakSec),
                  to: fmtShortDate(stats.maxDdTroughSec),
                  maxEff: `${stats.maxEffectiveLev.toFixed(1)}x`,
                })}
              </div>
            </div>
          ) : null}
    </ModalShell>
  );
}

function MetricTile({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div
      className="rounded-[7px] border px-2.5 py-2"
      style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
    >
      <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
        {label}
      </div>
      <div
        className="mt-0.5 font-mono text-[11.5px] font-semibold tabular-nums"
        style={{ color: color ?? 'var(--text-primary)' }}
      >
        {value}
      </div>
    </div>
  );
}
