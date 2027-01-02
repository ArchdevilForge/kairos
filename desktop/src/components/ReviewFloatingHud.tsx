import { useState } from 'react';
import { Activity, ChevronDown, ChevronUp, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { BtcCycleSnapshot, CursorAccountSnapshot, DailyAnchorSnapshot } from '../utils/reviewCampaigns';
import { fmtPctPoints, fmtPrice, fmtUsd } from '../utils/format';

export interface ReviewFloatingHudProps {
  open: boolean;
  onClose: () => void;
  onOpenModal: () => void;
  traderName: string;
  account: CursorAccountSnapshot;
  dailyAnchor: DailyAnchorSnapshot | null;
  btcCycle?: BtcCycleSnapshot | null;
}

function buildSparkPath(values: readonly number[], width: number, height: number, minVal: number, maxVal: number): string {
  const span = Math.max(maxVal - minVal, 1e-9);
  const parts: string[] = [];
  let started = false;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const x = values.length > 1 ? (i / (values.length - 1)) * width : width / 2;
    const y = height - ((v - minVal) / span) * (height - 4) - 2;
    parts.push(`${started ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`);
    started = true;
  }
  return parts.join(' ');
}

export function ReviewFloatingHud({
  open,
  onClose,
  onOpenModal,
  traderName,
  account,
  dailyAnchor,
  btcCycle = null,
}: ReviewFloatingHudProps) {
  const { t } = useI18n();
  const [narrowCollapsed, setNarrowCollapsed] = useState(false);
  if (!open) return null;

  const effColor =
    account.effectiveLeverage >= 5
      ? 'var(--pnl-neg)'
      : account.effectiveLeverage >= 2
        ? 'var(--state-warn)'
        : 'var(--pnl-pos)';

  const minSpark = dailyAnchor
    ? Math.min(
        ...dailyAnchor.closes,
        ...dailyAnchor.ema20.filter((x) => Number.isFinite(x)),
      )
    : 0;
  const maxSpark = dailyAnchor
    ? Math.max(
        ...dailyAnchor.closes,
        ...dailyAnchor.ema20.filter((x) => Number.isFinite(x)),
      )
    : 1;

  return (
    <div
      className="kairos-floating pointer-events-auto relative mx-2 my-2 z-20 w-auto max-w-full rounded-[8px] px-2.5 py-2 text-label backdrop-blur-md md:absolute md:top-11 md:right-[76px] md:m-0 md:w-[212px] md:max-w-[calc(100%-1rem)]"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 84%, transparent)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="min-w-0 break-words font-semibold" style={{ color: 'var(--text-primary)' }}>
          {traderName}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={onOpenModal}
            className="kairos-btn flex items-center gap-0.5 rounded-[4px] border px-1.5 py-0.5 text-micro font-medium"
            style={{
              backgroundColor: 'var(--accent-brand-soft)',
              borderColor: 'var(--accent-brand)',
              color: 'var(--accent-brand-text)',
            }}
          >
            <Activity className="h-2.5 w-2.5" />
            <span>{t('review.hud.openLedger')}</span>
          </button>
          <button
            type="button"
            onClick={() => setNarrowCollapsed((v) => !v)}
            aria-expanded={!narrowCollapsed}
            aria-label={narrowCollapsed ? t('train.dock.expand') : t('train.dock.collapse')}
            className="kairos-btn rounded p-0.5 md:hidden"
            style={{ color: 'var(--text-muted)' }}
          >
            {narrowCollapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('review.hud.hide')}
            className="kairos-btn rounded p-0.5"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      <div className={narrowCollapsed ? 'hidden md:block' : 'block'}>

      {/* Live Equity + Multiple */}
      <div className="mt-1.5 flex items-baseline justify-between gap-1 font-mono tabular-nums">
        <span className="text-ui-base font-semibold" style={{ color: 'var(--text-primary)' }}>
          {fmtUsd(account.equity)}
        </span>
        <span
          className="text-caption font-medium"
          style={{ color: account.multiple >= 1 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
        >
          ×{account.multiple.toFixed(account.multiple >= 10 ? 1 : 2)}
        </span>
      </div>

      {/* Real Effective Leverage vs Nominal Leverage */}
      <div
        className="mt-1 flex items-center justify-between gap-1 rounded-[5px] border px-1.5 py-1 font-mono text-micro tabular-nums"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--bg-canvas) 75%, transparent)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <span style={{ color: 'var(--text-muted)' }}>{t('review.hud.effLev')}</span>
        <span className="font-semibold" style={{ color: effColor }}>
          {account.effectiveLeverage.toFixed(2)}x
          {account.maxNominalLeverage > 0 ? (
            <span className="ml-1 font-normal" style={{ color: 'var(--text-muted)' }}>
              ({t('review.hud.nomLev', { lev: Math.round(account.maxNominalLeverage) })})
            </span>
          ) : null}
        </span>
      </div>

      {/* Live Open Position or Last Closed Result */}
      <div className="mt-1.5 font-mono text-micro tabular-nums">
        {account.primaryOpen ? (
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: account.primaryOpen.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}>
              {account.primaryOpen.side === 'long' ? 'L' : 'S'} {Math.round(account.primaryOpen.leverage)}x ·{' '}
              {fmtPrice(account.primaryOpen.entryPrice)}
            </span>
            <span
              className="font-semibold"
              style={{ color: account.primaryOpen.pnlUsd >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
            >
              {fmtUsd(account.primaryOpen.pnlUsd, true)}
            </span>
          </div>
        ) : account.lastClosed ? (
          <div className="flex items-center justify-between gap-1">
            <span style={{ color: 'var(--text-muted)' }}>
              {t('review.hud.flat')} · {account.lastClosed.realizedPnl >= 0 ? 'TP' : 'SL'}
            </span>
            <span
              className="font-semibold"
              style={{ color: account.lastClosed.realizedPnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
            >
              {fmtUsd(account.lastClosed.realizedPnl, true)}
            </span>
          </div>
        ) : (
          <span style={{ color: 'var(--text-muted)' }}>{t('review.hud.flat')}</span>
        )}
      </div>

      {/* Mini Daily EMA20 + RSI14 Anchor */}
      {dailyAnchor ? (
        <div
          className="mt-1.5 border-t pt-1.5"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="mb-0.5 flex items-center justify-between text-2xs">
            <span style={{ color: 'var(--text-muted)' }}>{t('review.hud.dailyEma')}</span>
            <span
              className="font-mono tabular-nums"
              style={{
                color:
                  dailyAnchor.aboveEma20 === true
                    ? 'var(--pnl-pos)'
                    : dailyAnchor.aboveEma20 === false
                      ? 'var(--pnl-neg)'
                      : 'var(--text-secondary)',
              }}
            >
              {dailyAnchor.aboveEma20 === true
                ? t('review.hud.aboveEma')
                : dailyAnchor.aboveEma20 === false
                  ? t('review.hud.belowEma')
                  : '—'}
              {dailyAnchor.rsi14 != null ? ` · RSI ${Math.round(dailyAnchor.rsi14)}` : ''}
            </span>
          </div>
          <svg
            viewBox="0 0 184 36"
            className="h-9 w-full overflow-visible"
            aria-label="Daily EMA20 sparkline"
          >
            {dailyAnchor.ema20.some((x) => Number.isFinite(x)) ? (
              <path
                d={buildSparkPath(dailyAnchor.ema20, 184, 36, minSpark, maxSpark)}
                fill="none"
                stroke="var(--accent-info)"
                strokeWidth="1.2"
                strokeDasharray="2 2"
              />
            ) : null}
            <path
              d={buildSparkPath(dailyAnchor.closes, 184, 36, minSpark, maxSpark)}
              fill="none"
              stroke="var(--text-primary)"
              strokeWidth="1.4"
            />
          </svg>
        </div>
      ) : null}

      {btcCycle ? (
        <div
          className="mt-1 flex items-center justify-between gap-1 border-t pt-1 text-micro"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <span
            className="rounded px-1.5 py-0.5 font-medium"
            style={{
              backgroundColor:
                btcCycle.regime === 'bull'
                  ? 'var(--candle-bull-soft)'
                  : btcCycle.regime === 'bear'
                    ? 'var(--candle-bear-soft)'
                    : 'var(--bg-elevated)',
              color:
                btcCycle.regime === 'bull'
                  ? 'var(--pnl-pos)'
                  : btcCycle.regime === 'bear'
                    ? 'var(--pnl-neg)'
                    : 'var(--text-secondary)',
            }}
          >
            {t(`review.cycle.${btcCycle.regime}` as Parameters<typeof t>[0])} ·{' '}
            {t(`review.cycle.${btcCycle.sentiment}` as Parameters<typeof t>[0])}
          </span>
          <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
            BTC30d {fmtPctPoints(btcCycle.btc30dPct, 0, true)}
          </span>
        </div>
      ) : null}
      </div>
    </div>
  );
}
