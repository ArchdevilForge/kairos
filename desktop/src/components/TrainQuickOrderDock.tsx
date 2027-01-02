import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Crosshair,
  FastForward,
  GripHorizontal,
  Wallet,
  X,
} from 'lucide-react';
import { FormFieldMessage, useFormFieldA11y } from './FormFieldError';
import { useI18n } from '../i18n';
import { fmtPctPoints, fmtPrice, fmtUsd } from '../utils/format';
import {
  MAX_PAPER_LEVERAGE,
  TRANCHE_PRESETS,
  formatTrancheCount,
  type TranchePreset,
} from '../utils/positionSizing';

const DOCK_POS_KEY = 'kairos.train.quickDock.pos';
const DOCK_COLLAPSED_KEY = 'kairos.train.quickDock.collapsed';

interface DockPos {
  x: number;
  y: number;
}

function loadSavedPos(): DockPos | null {
  try {
    const raw = window.localStorage.getItem(DOCK_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DockPos>;
    if (
      typeof parsed.x === 'number' &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === 'number' &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    // Ignore storage error.
  }
  return null;
}

function loadSavedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(DOCK_COLLAPSED_KEY) !== '0';
  } catch {
    return true;
  }
}

export interface TrainQuickOrderDockPositionSummary {
  side: 'long' | 'short';
  entryPrice: number;
  leverage: number;
  tranches: number;
  margin: number;
  netPnl: number;
  roePct: number;
  liqPrice: number;
  hasSl: boolean;
  hasTp: boolean;
  canAddOneTranche: boolean;
}

export interface TrainQuickOrderDockProps {
  markPrice: number;
  selectedTranches: TranchePreset | null;
  marginText: string;
  leverage: number;
  notional: number;
  slInput: string;
  tpInput: string;
  slDistPct: number | null;
  slIsWide: boolean;
  slEstPnlUsd: number | null;
  tpDistPct: number | null;
  tpRMultiple: number | null;
  pickTarget: 'none' | 'sl' | 'tp';
  drawModeActive: boolean;
  tradeErr: string | null;
  marginInvalid?: boolean;
  marginErrorMsg?: string | null;
  leverageInvalid?: boolean;
  leverageWarnMsg?: string | null;
  canStep: boolean;
  position: TrainQuickOrderDockPositionSummary | null;
  collapsedSignal?: number;
  onSelectTranche: (preset: TranchePreset) => void;
  onMarginChange: (raw: string) => void;
  onLeverageChange: (raw: string) => void;
  onOpenPosition: (side: 'long' | 'short') => void;
  onCloseAll: () => void;
  onCloseHalf: () => void;
  onAddOneTranche: () => void;
  onFastForward: () => void;
  onTogglePickTarget: (target: 'sl' | 'tp') => void;
  onClearSl: () => void;
  onClearTp: () => void;
  onSetBreakevenSl: () => void;
  onOpenBlotter: () => void;
}

export const TrainQuickOrderDock: React.FC<TrainQuickOrderDockProps> = ({
  markPrice,
  selectedTranches,
  marginText,
  leverage,
  notional,
  slInput,
  tpInput,
  slDistPct,
  slIsWide,
  slEstPnlUsd,
  tpDistPct,
  tpRMultiple,
  pickTarget,
  drawModeActive,
  tradeErr,
  marginInvalid = false,
  marginErrorMsg = null,
  leverageInvalid = false,
  leverageWarnMsg = null,
  canStep,
  position,
  collapsedSignal,
  onSelectTranche,
  onMarginChange,
  onLeverageChange,
  onOpenPosition,
  onCloseAll,
  onCloseHalf,
  onAddOneTranche,
  onFastForward,
  onTogglePickTarget,
  onClearSl,
  onClearTp,
  onSetBreakevenSl,
  onOpenBlotter,
}) => {
  const { t } = useI18n();
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const [pos, setPos] = useState<DockPos | null>(() => loadSavedPos());
  const [collapsed, setCollapsed] = useState<boolean>(() => loadSavedCollapsed());
  const lastSignalRef = useRef<number | undefined>(collapsedSignal);
  const tradeErrId = useId();
  const marginA11y = useFormFieldA11y({
    invalid: marginInvalid,
    describedBy: [
      marginErrorMsg ? `${tradeErrId}-margin` : undefined,
      tradeErr ? tradeErrId : undefined,
    ],
  });
  const leverageA11y = useFormFieldA11y({
    invalid: leverageInvalid,
    describedBy: [
      leverageWarnMsg ? `${tradeErrId}-lev` : undefined,
      tradeErr ? tradeErrId : undefined,
    ],
  });

  useEffect(() => {
    if (collapsedSignal === undefined || collapsedSignal === lastSignalRef.current) return;
    lastSignalRef.current = collapsedSignal;
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DOCK_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage error.
      }
      return next;
    });
  }, [collapsedSignal]);

  const clampPos = useCallback((next: DockPos): DockPos => {
    const el = dockRef.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return next;
    const maxX = Math.max(8, parent.clientWidth - el.offsetWidth - 8);
    const maxY = Math.max(8, parent.clientHeight - el.offsetHeight - 8);
    return {
      x: Math.min(Math.max(8, next.x), maxX),
      y: Math.min(Math.max(8, next.y), maxY),
    };
  }, []);

  useEffect(() => {
    const onResize = () => {
      setPos((prev) => (prev ? clampPos(prev) : null));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clampPos]);

  useEffect(() => {
    if (!pos) return;
    const timer = window.requestAnimationFrame(() => {
      setPos((prev) => (prev ? clampPos(prev) : null));
    });
    return () => window.cancelAnimationFrame(timer);
  }, [clampPos, collapsed, Boolean(position), pos?.x, pos?.y]);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DOCK_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage error.
      }
      return next;
    });
  };

  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    const el = dockRef.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    const startX = e.clientX;
    const startY = e.clientY;
    const originX = pos ? pos.x : el.offsetLeft;
    const originY = pos ? pos.y : el.offsetTop;
    const pointerId = e.pointerId;
    dragStateRef.current = { pointerId, startX, startY, originX, originY };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      setPos(
        clampPos({
          x: originX + (ev.clientX - startX),
          y: originY + (ev.clientY - startY),
        }),
      );
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      dragStateRef.current = null;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      const finalPos = clampPos({
        x: originX + (ev.clientX - startX),
        y: originY + (ev.clientY - startY),
      });
      setPos(finalPos);
      try {
        window.localStorage.setItem(DOCK_POS_KEY, JSON.stringify(finalPos));
      } catch {
        // Ignore storage error.
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  };

  const isSlActive = !drawModeActive && pickTarget === 'sl';
  const isTpActive = !drawModeActive && pickTarget === 'tp';

  const positionStyle: React.CSSProperties = pos
    ? { left: `${pos.x}px`, top: `${pos.y}px` }
    : { right: '88px', bottom: '28px' };

  return (
    <div
      ref={dockRef}
      data-testid="train-quick-dock"
      className={`kairos-floating pointer-events-auto absolute z-30 rounded-[10px] backdrop-blur-md select-none ${
        collapsed ? 'w-auto' : 'w-[258px]'
      }`}
      style={{
        ...positionStyle,
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
        borderColor: 'var(--border-hairline)',
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Drag Handle Header */}
      <div
        onPointerDown={handleHeaderPointerDown}
        className="flex cursor-grab items-center justify-between gap-2 px-2.5 py-1.5 active:cursor-grabbing"
        style={{
          borderBottom: collapsed ? undefined : '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <GripHorizontal className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
          {position ? (
            <span
              className="truncate font-mono text-[10.5px] font-semibold tabular-nums"
              style={{ color: position.side === 'long' ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
            >
              {position.side === 'long' ? t('train.dirLong') : t('train.dirShort')}{' '}
              {position.leverage}x · {formatTrancheCount(position.tranches)}/3
            </span>
          ) : (
            <span className="truncate text-[11px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('train.dock.title')}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {collapsed && position ? (
            <button
              type="button"
              onClick={onCloseAll}
              className="rounded-[4px] px-1.5 py-0.5 text-[10px] font-semibold transition-colors"
              style={{
                backgroundColor: 'var(--accent-brand)',
                color: 'var(--bg-canvas)',
              }}
            >
              {t('train.dock.closeShort')}
            </button>
          ) : null}
          {collapsed && !position ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onOpenPosition('long')}
                className="rounded-[4px] px-1.5 py-0.5 text-[10px] font-semibold"
                style={{
                  backgroundColor: 'var(--candle-bull-soft)',
                  color: 'var(--pnl-pos)',
                }}
              >
                L
              </button>
              <button
                type="button"
                onClick={() => onOpenPosition('short')}
                className="rounded-[4px] px-1.5 py-0.5 text-[10px] font-semibold"
                style={{
                  backgroundColor: 'var(--candle-bear-soft)',
                  color: 'var(--pnl-neg)',
                }}
              >
                S
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={onOpenBlotter}
            title={t('train.dock.openLedgerTitle')}
            aria-label={t('train.dock.openLedgerTitle')}
            className="grid h-5 w-5 place-items-center rounded-[4px] transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Wallet className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={toggleCollapsed}
            title={collapsed ? t('train.dock.expand') : t('train.dock.collapse')}
            aria-label={collapsed ? t('train.dock.expand') : t('train.dock.collapse')}
            className="grid h-5 w-5 place-items-center rounded-[4px] transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            {collapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed ? (
        <div className="space-y-2.5 px-2.5 py-2.5 text-[11px]">
          {position ? (
            <>
              {/* Live PnL + Entry/Liq */}
              <div className="flex items-baseline justify-between gap-2 font-mono tabular-nums">
                <span
                  className="text-[13.5px] font-semibold"
                  style={{
                    color:
                      position.netPnl > 0
                        ? 'var(--pnl-pos)'
                        : position.netPnl < 0
                          ? 'var(--pnl-neg)'
                          : 'var(--text-primary)',
                  }}
                >
                  {fmtUsd(position.netPnl, true)}
                </span>
                <span
                  className="text-[11px] font-medium"
                  style={{
                    color:
                      position.netPnl > 0
                        ? 'var(--pnl-pos)'
                        : position.netPnl < 0
                          ? 'var(--pnl-neg)'
                          : 'var(--text-secondary)',
                  }}
                >
                  {fmtPctPoints(position.roePct, 1)}
                </span>
              </div>
              <div
                className="flex items-center justify-between font-mono text-[10px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>
                  {t('train.entryPrice')} {fmtPrice(position.entryPrice)}
                </span>
                <span style={{ color: 'var(--state-warn)' }}>
                  {t('train.liqEst')} {fmtPrice(position.liqPrice)}
                </span>
              </div>
            </>
          ) : (
            <>
              {/* Quick Tranche Presets */}
              <div className="flex items-center gap-1">
                {TRANCHE_PRESETS.map((preset) => {
                  const active = selectedTranches === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onSelectTranche(preset)}
                      className="kairos-press flex-1 rounded-[5px] py-1 font-mono text-[10.5px] font-semibold tabular-nums transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--accent-brand-soft)' : 'var(--bg-canvas)',
                        color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
                      }}
                    >
                      {t('train.tranchePreset', { count: preset })}
                    </button>
                  );
                })}
              </div>

              {/* Margin & Leverage Inputs */}
              <div className="grid grid-cols-[1fr_70px] gap-1.5">
                <label
                  className="flex items-center gap-1 rounded-[5px] border px-2 py-1"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: marginInvalid ? 'var(--candle-bear)' : 'var(--border-hairline)',
                  }}
                >
                  <span className="shrink-0 text-[9.5px]" style={{ color: 'var(--text-muted)' }}>$</span>
                  <input
                    type="number"
                    min={0}
                    step="50"
                    aria-label={t('train.margin')}
                    {...marginA11y.inputProps}
                    value={marginText}
                    onChange={(e) => onMarginChange(e.target.value)}
                    className="w-full bg-transparent font-mono text-[11px] tabular-nums outline-none"
                    style={{ color: 'var(--text-primary)' }}
                  />
                </label>
                <label
                  className="flex items-center gap-0.5 rounded-[5px] border px-2 py-1"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: leverageInvalid ? 'var(--candle-bear)' : 'var(--border-hairline)',
                  }}
                >
                  <input
                    type="number"
                    min={1}
                    max={MAX_PAPER_LEVERAGE}
                    step={1}
                    aria-label={t('train.leverage')}
                    {...leverageA11y.inputProps}
                    value={leverage}
                    onChange={(e) => onLeverageChange(e.target.value)}
                    className="w-full bg-transparent text-right font-mono text-[11px] tabular-nums outline-none"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  <span className="shrink-0 font-mono text-[9.5px]" style={{ color: 'var(--text-muted)' }}>x</span>
                </label>
              </div>
              {marginErrorMsg ? (
                <FormFieldMessage id={`${tradeErrId}-margin`} tone="error" live="alert" className="text-[9.5px]">
                  {marginErrorMsg}
                </FormFieldMessage>
              ) : null}
              {leverageWarnMsg ? (
                <FormFieldMessage id={`${tradeErrId}-lev`} tone="warn" live="polite" className="text-[9.5px]">
                  {leverageWarnMsg}
                </FormFieldMessage>
              ) : null}
              <div
                className="flex items-center justify-between font-mono text-[9.5px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>{t('train.notional')} {fmtUsd(notional)}</span>
                <span>{markPrice > 0 ? fmtPrice(markPrice) : '--'}</span>
              </div>
            </>
          )}

          {/* Chart-Click SL / TP Strip (Explicit one-shot pick) */}
          <div
            className="space-y-1 border-t pt-2"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <div className="flex items-center justify-between gap-1 text-[10px]">
              <button
                type="button"
                aria-pressed={isSlActive}
                onClick={() => onTogglePickTarget('sl')}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-[4px] px-1.5 py-0.5 font-mono tabular-nums transition-colors"
                style={{
                  backgroundColor: isSlActive ? 'var(--candle-bear-soft)' : 'transparent',
                  color: isSlActive ? 'var(--pnl-neg)' : 'var(--text-secondary)',
                }}
                title={t('train.dock.slDefaultHint')}
              >
                <Crosshair className="h-2.5 w-2.5 shrink-0" />
                <span className="font-sans font-medium">SL</span>
                <span className="truncate">
                  {slInput ? slInput : t('train.dock.clickToSet')}
                </span>
              </button>
              {slInput ? (
                <button
                  type="button"
                  onClick={onClearSl}
                  aria-label="Clear SL"
                  className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              ) : null}
              {position ? (
                <button
                  type="button"
                  onClick={onSetBreakevenSl}
                  title={t('train.dock.breakevenTitle')}
                  className="shrink-0 rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('train.dock.breakeven')}
                </button>
              ) : null}
            </div>
            {slDistPct != null ? (
              <div
                className="flex items-center gap-1 px-1.5 font-mono text-[9.5px] tabular-nums"
                style={{ color: slIsWide ? 'var(--state-warn)' : 'var(--text-muted)' }}
              >
                <span>{fmtPctPoints(slDistPct)}</span>
                {slEstPnlUsd != null ? <span>· {fmtUsd(slEstPnlUsd, true)}</span> : null}
                {slIsWide ? <span className="font-sans font-medium">{t('train.slWideHint')}</span> : null}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-1 text-[10px]">
              <button
                type="button"
                aria-pressed={isTpActive}
                onClick={() => onTogglePickTarget('tp')}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-[4px] px-1.5 py-0.5 font-mono tabular-nums transition-colors"
                style={{
                  backgroundColor: isTpActive ? 'var(--candle-bull-soft)' : 'transparent',
                  color: isTpActive ? 'var(--pnl-pos)' : 'var(--text-secondary)',
                }}
                title={t('train.dock.tpPickHint')}
              >
                <Crosshair className="h-2.5 w-2.5 shrink-0" />
                <span className="font-sans font-medium">TP</span>
                <span className="truncate">
                  {tpInput ? tpInput : t('train.dock.clickToSetTp')}
                </span>
              </button>
              {tpInput ? (
                <button
                  type="button"
                  onClick={onClearTp}
                  aria-label="Clear TP"
                  className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              ) : null}
            </div>
            {tpDistPct != null ? (
              <div
                className="flex items-center gap-1 px-1.5 font-mono text-[9.5px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>{fmtPctPoints(tpDistPct)}</span>
                {tpRMultiple != null ? (
                  <span style={{ color: 'var(--pnl-pos)' }}>· {tpRMultiple.toFixed(2)}R</span>
                ) : null}
              </div>
            ) : null}
          </div>

          <FormFieldMessage
            id={tradeErrId}
            variant="banner"
            tone="error"
            live="alert"
            className="rounded-[5px] px-2 py-1 text-[10px]"
          >
            {tradeErr}
          </FormFieldMessage>

          {/* Primary Actions */}
          {position ? (
            <div className="space-y-1.5 pt-0.5">
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={onCloseHalf}
                  className="kairos-press rounded-[6px] py-1.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {t('train.dock.closeHalf')}
                </button>
                <button
                  type="button"
                  onClick={onCloseAll}
                  className="kairos-press rounded-[6px] py-1.5 text-[10.5px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-brand)',
                    color: 'var(--bg-canvas)',
                  }}
                >
                  {t('train.dock.closeAll')}
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                {position.canAddOneTranche ? (
                  <button
                    type="button"
                    onClick={onAddOneTranche}
                    className="kairos-press flex-1 rounded-[5px] py-1 text-[10px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {t('train.dock.addOne')}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={!canStep || (!position.hasSl && !position.hasTp)}
                  onClick={onFastForward}
                  className="kairos-press flex flex-1 items-center justify-center gap-1 rounded-[5px] py-1 text-[10px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <FastForward className="h-2.5 w-2.5" />
                  <span>{t('train.dock.fastForward')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() => onOpenPosition('long')}
                className="kairos-press rounded-[6px] py-1.5 text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--candle-bull)',
                  color: 'var(--bg-canvas)',
                }}
              >
                {t('train.dock.openLong')}
              </button>
              <button
                type="button"
                onClick={() => onOpenPosition('short')}
                className="kairos-press rounded-[6px] py-1.5 text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--candle-bear)',
                  color: 'var(--bg-canvas)',
                }}
              >
                {t('train.dock.openShort')}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};
