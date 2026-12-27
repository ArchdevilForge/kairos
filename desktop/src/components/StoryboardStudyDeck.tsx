import React, { useMemo } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  PanelRightClose,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { Bar, TraderDelivery } from '../types/kairos';
import {
  STUDY_CHECKLIST_KEYS,
  computeDeliveryExcursions,
  computeDeliveryMetrics,
  computeDeliveryPositionSize,
  emptyStudyNote,
  shortTraderSource,
  toEpochSec,
  type DeliveryStudyNote,
  type StoryboardAct,
  type StudyChecklistKey,
} from '../utils/deliveryStudy';
import {
  fmtDateTimeSec,
  fmtDurationSec,
  fmtPctPoints,
  fmtPrice,
  fmtUsd,
  fmtUsdSizing,
} from '../utils/format';
import type { ReferenceCapitalSource } from '../utils/positionSizing';

function cleanSymbol(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function fmtLev(lev: number | null | undefined): string {
  if (lev == null || !Number.isFinite(lev) || lev <= 0) return '1x';
  return `${Number(lev.toFixed(1))}x`;
}

export interface StoryboardActBarProps {
  act: StoryboardAct;
  onSelectAct: (act: StoryboardAct) => void;
  outcomeMasked: boolean;
}

export const StoryboardActBar: React.FC<StoryboardActBarProps> = ({
  act,
  onSelectAct,
  outcomeMasked,
}) => {
  const { t } = useI18n();

  const acts: ReadonlyArray<{
    id: StoryboardAct;
    step: string;
    label: string;
    hint: string;
  }> = [
    {
      id: 'before',
      step: '01',
      label: t('review.study.actBefore'),
      hint: t('review.study.actBeforeHint'),
    },
    {
      id: 'during',
      step: '02',
      label: t('review.study.actDuring'),
      hint: t('review.study.actDuringHint'),
    },
    {
      id: 'reveal',
      step: '03',
      label: t('review.study.actReveal'),
      hint: t('review.study.actRevealHint'),
    },
  ];

  const currentHint = acts.find((a) => a.id === act)?.hint ?? '';

  return (
    <div
      className="kairos-no-scrollbar flex h-8 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b px-2.5 text-[11px]"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex shrink-0 items-center gap-1">
        {acts.map((item) => {
          const active = act === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectAct(item.id)}
              aria-pressed={active}
              className="kairos-press flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap"
              style={{
                backgroundColor: active ? 'var(--accent-brand-soft)' : 'var(--bg-surface)',
                borderColor: active ? 'var(--accent-brand)' : 'var(--border-hairline)',
                color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
              }}
            >
              <span
                className="font-mono text-[10px] font-semibold tabular-nums"
                style={{ color: active ? 'var(--accent-brand-text)' : 'var(--text-muted)' }}
              >
                {item.step}
              </span>
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex min-w-0 items-center gap-2 text-[10px]">
        <span
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 font-mono"
          style={{
            backgroundColor: outcomeMasked ? 'var(--state-warn-soft)' : 'var(--candle-bull-soft)',
            color: outcomeMasked ? 'var(--state-warn)' : 'var(--pnl-pos)',
          }}
        >
          {outcomeMasked ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
          <span>{outcomeMasked ? t('review.study.maskedValue') : t('review.study.actReveal')}</span>
        </span>
        <span className="hidden truncate xl:inline" style={{ color: 'var(--text-secondary)' }}>
          {currentHint}
        </span>
        <span
          className="hidden shrink-0 whitespace-nowrap font-mono sm:inline"
          style={{ color: 'var(--text-muted)' }}
        >
          {t('review.study.actShortcutHint')}
        </span>
      </div>
    </div>
  );
};

export interface StudyNotebookRailProps {
  delivery: TraderDelivery;
  bars: ReadonlyArray<Bar>;
  outcomeMasked: boolean;
  referenceCapital: number;
  capitalSource?: ReferenceCapitalSource;
  tfStepSec: number;
  note: DeliveryStudyNote | undefined;
  onToggleCheck: (key: StudyChecklistKey) => void;
  onChangeTakeaway: (text: string) => void;
  onClose: () => void;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}

export const StudyNotebookRail: React.FC<StudyNotebookRailProps> = ({
  delivery,
  bars,
  outcomeMasked,
  referenceCapital,
  capitalSource = 'bankroll',
  tfStepSec,
  note,
  onToggleCheck,
  onChangeTakeaway,
  onClose,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
}) => {
  const { t } = useI18n();
  const isShort = delivery.side === 'short';
  const revealOutcome = !outcomeMasked;
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  const metrics = computeDeliveryMetrics(delivery, referenceCapital, tfStepSec);
  const posSize = computeDeliveryPositionSize(delivery);
  const excursions = useMemo(
    () => (outcomeMasked ? null : computeDeliveryExcursions(bars, delivery, tfStepSec)),
    [outcomeMasked, bars, delivery, tfStepSec],
  );
  const capitalSourceTag =
    capitalSource === 'account'
      ? t('review.study.equivSourceAccount', { capital: fmtUsdSizing(referenceCapital) })
      : capitalSource === 'default'
        ? t('review.study.equivSourceDefault', { capital: fmtUsdSizing(referenceCapital) })
        : t('review.study.equivSourceBankroll', { capital: fmtUsdSizing(referenceCapital) });
  const lev = Number.isFinite(delivery.leverage) && delivery.leverage > 0 ? delivery.leverage : 1;
  const currentNote = note ?? emptyStudyNote();

  const checklistLabels: Record<StudyChecklistKey, string> = {
    trend: t('review.study.checkTrend'),
    pullback: t('review.study.checkPullback'),
    hold: t('review.study.checkHold'),
    copyable: t('review.study.checkCopyable'),
  };

  return (
    <aside
      className="kairos-contain-panel flex h-full w-[244px] shrink-0 flex-col border-l xl:w-[260px]"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Compact Header (single home for entry/exit prices & timestamps) */}
      <div
        className="shrink-0 space-y-1.5 border-b px-3 py-2"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center justify-between gap-1.5">
          <span
            className="font-editorial text-[14px] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('review.study.notebookFullTitle')}
          </span>
          <div className="flex min-w-0 items-center gap-1">
            <span
              className="max-w-[106px] truncate rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                color: 'var(--text-secondary)',
              }}
            >
              {shortTraderSource(delivery.source)} · {delivery.trader_name}
            </span>
            <button
              type="button"
              onClick={onClose}
              title={t('review.detail.toggleHide')}
              aria-label={t('review.detail.toggleHide')}
              className="kairos-btn grid h-5 w-5 shrink-0 place-items-center rounded-[4px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <PanelRightClose className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span
            className="font-mono text-xs font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {cleanSymbol(delivery.symbol)}
          </span>
          <span
            className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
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
            {isShort ? t('review.dir.short') : t('review.dir.long')} {fmtLev(delivery.leverage)}
          </span>
        </div>

        <div
          className="flex items-center justify-between gap-1 font-mono text-[10px] tabular-nums"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span className="truncate">
            {fmtPrice(delivery.entry_price)} →{' '}
            <span style={{ color: revealOutcome ? 'var(--text-primary)' : 'var(--text-muted)' }}>
              {revealOutcome && delivery.exit_price > 0
                ? fmtPrice(delivery.exit_price)
                : t('review.study.maskedValue')}
            </span>
          </span>
        </div>

        <div
          className="truncate font-mono text-[10px] tabular-nums"
          style={{ color: 'var(--text-muted)' }}
        >
          {openSec > 0 ? fmtDateTimeSec(openSec) : '—'}
          {revealOutcome && closeSec > 0 ? ` → ${fmtDateTimeSec(closeSec)}` : ''}
        </div>
      </div>

      {/* Scrollable Body — Deduplicated, MAE/MFE & Tacit Knowledge First */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-2.5 text-[11px]">
        {/* MAE / MFE Excursions (strictly masked while blind) */}
        <section className="space-y-1">
          <div className="flex items-center justify-between">
            <h3
              className="text-[10px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('review.study.excursionsTitle')}
            </h3>
            {revealOutcome && excursions?.rewardRisk != null ? (
              <span
                className="font-mono text-[10px] font-medium tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('review.study.excursionRr', { rr: excursions.rewardRisk.toFixed(2) })}
              </span>
            ) : null}
          </div>
          <div
            className="rounded-[6px] border p-2 font-mono tabular-nums"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            {outcomeMasked ? (
              <div className="font-sans text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.study.maskedValue')}
              </div>
            ) : excursions ? (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <FactCell
                    label={t('review.study.mfeLabel')}
                    value={`+${excursions.mfePct.toFixed(2)}%`}
                    color="var(--pnl-pos)"
                  />
                  <FactCell
                    label={t('review.study.maeLabel')}
                    value={`${excursions.maePct.toFixed(2)}%`}
                    color="var(--pnl-neg)"
                  />
                </div>
                <div
                  className="mt-1.5 font-sans text-[10px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('review.study.excursionMeta', {
                    lev: Number(lev.toFixed(1)),
                    mfe: `+${(excursions.mfePct * lev).toFixed(1)}%`,
                    mae: `${(excursions.maePct * lev).toFixed(1)}%`,
                  })}
                </div>
              </>
            ) : (
              <div className="font-sans text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.study.excursionEmpty')}
              </div>
            )}
          </div>
        </section>

        {/* Equivalent 3-Tranche 5x Capital Sizing */}
        <section className="space-y-1">
          <div className="flex items-center justify-between gap-1">
            <h3
              className="text-[10px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('review.study.equivTitle')}
            </h3>
            {metrics.equivMargin > 0 ? (
              <span
                className="truncate font-mono text-[9.5px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {capitalSourceTag}
              </span>
            ) : null}
          </div>
          <div
            className="rounded-[6px] border p-2"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            {metrics.equivMargin > 0 ? (
              <>
                <div className="flex items-baseline justify-between gap-2 font-mono tabular-nums">
                  <span
                    className={`font-semibold ${revealOutcome ? 'text-[13px]' : 'font-sans text-[10px]'}`}
                    style={{
                      color:
                        revealOutcome && metrics.equivPnl5x != null
                          ? metrics.equivPnl5x >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)'
                          : 'var(--text-muted)',
                    }}
                  >
                    {revealOutcome && metrics.equivPnl5x != null
                      ? fmtUsd(metrics.equivPnl5x, true)
                      : t('review.study.maskedValue')}
                  </span>
                  {revealOutcome && metrics.equivRoe5xPct != null ? (
                    <span
                      className="text-[11px] font-medium"
                      style={{
                        color:
                          metrics.equivRoe5xPct >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)',
                      }}
                    >
                      {fmtPctPoints(metrics.equivRoe5xPct, 1)}
                    </span>
                  ) : null}
                </div>
                <div
                  className="mt-1 font-mono text-[10px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('review.study.equivSub', {
                    margin: fmtUsd(metrics.equivMargin),
                    notional: fmtUsd(metrics.equivNotional5x),
                  })}
                </div>
              </>
            ) : (
              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {t('review.study.equivNoCapital')}
              </div>
            )}
          </div>
        </section>

        {/* Compact Non-Repetitive Delivery Outcome Facts */}
        <section className="space-y-1">
          <h3
            className="text-[10px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--text-muted)' }}
          >
            {t('review.study.factsTitle')}
          </h3>
          <div
            className="grid grid-cols-2 gap-x-2 gap-y-1.5 rounded-[6px] border p-2 font-mono tabular-nums"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <FactCell
              label={t('review.study.notional')}
              value={fmtUsdSizing(posSize.notionalUsd)}
              muted={posSize.notionalUsd == null}
            />
            <FactCell
              label={t('review.study.margin')}
              value={fmtUsdSizing(posSize.marginUsd)}
              muted={posSize.marginUsd == null}
            />
            <FactCell
              label={t('review.detail.holdTime')}
              value={
                revealOutcome && metrics.holdDurationSec > 0
                  ? fmtDurationSec(metrics.holdDurationSec)
                  : revealOutcome
                    ? t('review.study.openDelivery')
                    : t('review.study.maskedValue')
              }
              muted={!revealOutcome}
            />
            <FactCell
              label={t('review.study.priceMove')}
              value={
                revealOutcome && metrics.priceMovePct != null
                  ? fmtPctPoints(metrics.priceMovePct, 2)
                  : t('review.study.maskedValue')
              }
              color={
                revealOutcome && metrics.priceMovePct != null
                  ? metrics.priceMovePct >= 0
                    ? 'var(--pnl-pos)'
                    : 'var(--pnl-neg)'
                  : undefined
              }
              muted={!revealOutcome}
            />
            <FactCell
              label={t('review.study.realizedPnl')}
              value={
                revealOutcome
                  ? fmtUsd(delivery.realized_pnl, true)
                  : t('review.study.maskedValue')
              }
              color={
                revealOutcome
                  ? delivery.realized_pnl >= 0
                    ? 'var(--pnl-pos)'
                    : 'var(--pnl-neg)'
                  : undefined
              }
              muted={!revealOutcome}
            />
            <FactCell
              label={t('review.detail.roe')}
              value={
                revealOutcome
                  ? fmtPctPoints(delivery.roi_pct, 1)
                  : t('review.study.maskedValue')
              }
              color={
                revealOutcome
                  ? delivery.roi_pct >= 0
                    ? 'var(--pnl-pos)'
                    : 'var(--pnl-neg)'
                  : undefined
              }
              muted={!revealOutcome}
            />
          </div>
        </section>

        {/* Tacit-Knowledge Checklist */}
        <section className="space-y-1">
          <h3
            className="text-[10px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--text-muted)' }}
          >
            {t('review.study.checklistTitle')}
          </h3>
          <div className="grid grid-cols-2 gap-1.5">
            {STUDY_CHECKLIST_KEYS.map((key) => {
              const checked = currentNote.checklist[key];
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => onToggleCheck(key)}
                  className="kairos-press flex items-center gap-1.5 rounded-[6px] border px-2 py-1.5 text-left text-[11px] font-medium"
                  style={{
                    backgroundColor: checked ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
                    borderColor: checked ? 'var(--accent-brand)' : 'var(--border-hairline)',
                    color: checked ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                  }}
                >
                  <span
                    className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border"
                    style={{
                      backgroundColor: checked ? 'var(--accent-brand)' : 'transparent',
                      borderColor: checked ? 'var(--accent-brand)' : 'var(--border-strong)',
                      color: 'var(--bg-canvas)',
                    }}
                  >
                    {checked ? <Check className="h-2.5 w-2.5" /> : null}
                  </span>
                  <span className="truncate">{checklistLabels[key]}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* 1-Line Takeaway Note */}
        <section className="space-y-1">
          <div className="flex items-center justify-between">
            <h3
              className="text-[10px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('review.study.noteTitle')}
            </h3>
            {currentNote.updatedAt > 0 ? (
              <span
                className="text-[10px]"
                style={{ color: 'var(--accent-brand-text)' }}
              >
                {t('review.study.noteSaved')}
              </span>
            ) : null}
          </div>
          <textarea
            rows={3}
            value={currentNote.takeaway}
            onChange={(e) => onChangeTakeaway(e.target.value)}
            placeholder={t('review.study.notePlaceholder')}
            className="w-full resize-none rounded-[6px] border px-2 py-1.5 text-[11px] leading-relaxed focus:outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          />
        </section>
      </div>

      {/* Footer Prev/Next Navigation */}
      <div
        className="flex shrink-0 items-center gap-1.5 border-t px-3 py-2"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <button
          type="button"
          disabled={!hasPrev}
          onClick={onPrev}
          className="kairos-btn flex flex-1 items-center justify-center gap-1 rounded-[6px] border py-1 text-[11px] font-medium disabled:opacity-40"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          <span>{t('review.study.prevDelivery')}</span>
        </button>
        <button
          type="button"
          disabled={!hasNext}
          onClick={onNext}
          className="kairos-btn flex flex-1 items-center justify-center gap-1 rounded-[6px] border py-1 text-[11px] font-medium disabled:opacity-40"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          <span>{t('review.study.nextDelivery')}</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </aside>
  );
};

function FactCell({
  label,
  value,
  color,
  muted,
}: {
  label: string;
  value: string;
  color?: string;
  muted?: boolean;
}) {
  return (
    <div className="min-w-0">
      <div className="font-sans text-[10px]" style={{ color: 'var(--text-muted)' }}>
        {label}
      </div>
      <div
        className={`mt-0.5 truncate ${muted ? 'font-sans text-[10px]' : 'text-[11px] font-medium'}`}
        style={{ color: color ?? (muted ? 'var(--text-muted)' : 'var(--text-primary)') }}
      >
        {value}
      </div>
    </div>
  );
}
