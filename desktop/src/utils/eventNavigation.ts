import type { AnomalyItem, Bar, TicketBundle } from '../types/kairos';
import type { TrainKeyEvent } from './trainEvents';

function normalizeSym(sym: string): string {
  return sym
    .toUpperCase()
    .replace(':USDT', '')
    .replace(/[^A-Z0-9]/g, '');
}

function sameSymbol(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return normalizeSym(a) === normalizeSym(b);
}

export interface LoadedBarWindow {
  fromSec: number;
  toSec: number;
}

export interface ReviewKeyEventClassification {
  isOutOfWindow: boolean;
  isCrossSymbol: boolean;
  needsOnDemandFetch: boolean;
}

/**
 * Classifies a key event relative to Review's currently loaded bar window and symbol.
 */
export function classifyReviewKeyEvent(
  ev: Pick<TrainKeyEvent, 'time' | 'symbol'>,
  activeSymbol: string,
  loadedWindow: LoadedBarWindow | null | undefined,
): ReviewKeyEventClassification {
  const isCrossSymbol = Boolean(ev.symbol && ev.symbol.trim() && !sameSymbol(ev.symbol, activeSymbol));
  const isOutOfWindow =
    loadedWindow == null ||
    loadedWindow.fromSec <= 0 ||
    loadedWindow.toSec <= 0 ||
    ev.time < loadedWindow.fromSec ||
    ev.time > loadedWindow.toSec;
  return {
    isOutOfWindow,
    isCrossSymbol,
    needsOnDemandFetch: isOutOfWindow || isCrossSymbol,
  };
}

/**
 * Validates that a fetched bar slice actually covers the vicinity of targetTs
 * (preventing silent clamping when an exchange returns empty or unrelated latest bars).
 */
export function doesBarWindowCoverTimestamp(
  bars: readonly Pick<Bar, 'time'>[],
  targetTs: number,
  tfStepSec: number,
): boolean {
  if (bars.length === 0 || !Number.isFinite(targetTs) || targetTs <= 0) return false;
  const firstTs = bars[0].time;
  const lastTs = bars[bars.length - 1].time;
  const margin = Math.max(tfStepSec * 2, 60);
  return targetTs >= firstTs - margin && targetTs <= lastTs + margin;
}

/**
 * Collects unique sorted anomaly and ticket signal timestamps for a symbol,
 * strictly bounded to [firstBarTime, lastBarTime].
 */
export function filterAnomaliesInWindow(
  anomalies: readonly Pick<AnomalyItem, 'symbol' | 'timestamp'>[],
  tickets: readonly { ticket: Pick<TicketBundle['ticket'], 'symbol' | 'signal_at'> }[],
  symbol: string,
  firstBarTime: number,
  lastBarTime: number,
): number[] {
  if (firstBarTime <= 0 || lastBarTime <= 0 || lastBarTime < firstBarTime) return [];
  const times = new Set<number>();
  for (const a of anomalies) {
    if (
      sameSymbol(a.symbol, symbol) &&
      a.timestamp >= firstBarTime &&
      a.timestamp <= lastBarTime
    ) {
      times.add(a.timestamp);
    }
  }
  for (const b of tickets) {
    const sig = b.ticket.signal_at;
    if (
      sameSymbol(b.ticket.symbol, symbol) &&
      sig >= firstBarTime &&
      sig <= lastBarTime
    ) {
      times.add(sig);
    }
  }
  return [...times].sort((a, b) => a - b);
}

export interface AnomalyJumpTarget {
  /** Anomaly timestamp used to anchor and center the viewport. */
  anchorTs: number;
  /** Safe cursorTs guaranteed to keep at least one closed bar in chartBars. */
  cursorTs: number;
}

/**
 * Resolves the previous (-1) or next (1) anomaly target relative to cursorTs,
 * ensuring the resulting cursorTs never empties zero-lookahead chartBars.
 */
export function resolveAnomalyJump(
  anomalyTimes: readonly number[],
  cursorTs: number,
  dir: -1 | 1,
  firstBarTime: number,
  tfStepSec: number,
): AnomalyJumpTarget | null {
  if (anomalyTimes.length === 0 || firstBarTime <= 0) return null;
  const target =
    dir === -1
      ? [...anomalyTimes].reverse().find((ts) => ts < cursorTs - 1)
      : anomalyTimes.find((ts) => ts > cursorTs + 1);
  if (target == null) return null;
  const minClosedCursor = firstBarTime + Math.max(1, tfStepSec);
  return {
    anchorTs: target,
    cursorTs: Math.max(target, minClosedCursor),
  };
}
