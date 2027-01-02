import type { Bar, EquityPoint } from '../types/kairos';

export interface LogicalRange {
  from: number;
  to: number;
}

/**
 * Adaptive price tick step for single-pointer stepper buttons and numeric inputs.
 */
export function computeTickStep(price: number): number {
  if (!Number.isFinite(price) || price <= 0) return 0.01;
  const abs = Math.abs(price);
  if (abs >= 10000) return 10;
  if (abs >= 1000) return 1;
  if (abs >= 100) return 0.1;
  if (abs >= 10) return 0.01;
  if (abs >= 1) return 0.005;
  if (abs >= 0.1) return 0.0005;
  if (abs >= 0.01) return 0.0001;
  return 0.00001;
}

/**
 * Round a stepped price cleanly to avoid IEEE-754 trailing decimals.
 */
export function roundPriceToStep(price: number, step: number): number {
  if (!Number.isFinite(price) || price <= 0) return price;
  const decimals = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step))));
  return Number(price.toFixed(decimals));
}

/**
 * Zoom a logical range around its midpoint.
 * factor < 1 zooms in (narrower span); factor > 1 zooms out (wider span).
 */
export function zoomLogicalRange(
  range: LogicalRange,
  factor: number,
  minSpan = 6,
  maxSpan = 2000,
): LogicalRange {
  const span = Math.max(1, range.to - range.from);
  const nextSpan = Math.max(minSpan, Math.min(maxSpan, span * factor));
  const mid = (range.from + range.to) / 2;
  return {
    from: mid - nextSpan / 2,
    to: mid + nextSpan / 2,
  };
}

/**
 * Pan a logical range left (-1) or right (+1) by a fraction of the visible span.
 */
export function panLogicalRange(
  range: LogicalRange,
  direction: -1 | 1,
  fraction = 0.25,
): LogicalRange {
  const span = Math.max(1, range.to - range.from);
  const delta = Math.max(1, span * fraction) * direction;
  return {
    from: range.from + delta,
    to: range.to + delta,
  };
}

/**
 * Compute the next keyboard cursor index for standard navigation keys.
 * Returns null if the key is not a cursor navigation key or total <= 0.
 */
export function computeNextCursorIndex(
  current: number | null,
  total: number,
  key: string,
  pageStep = 10,
): number | null {
  if (total <= 0) return null;
  const last = total - 1;
  const base = current == null ? last : Math.max(0, Math.min(last, current));
  const step = Math.max(1, pageStep);

  switch (key) {
    case 'ArrowLeft':
      return current == null ? last : Math.max(0, base - 1);
    case 'ArrowRight':
      return current == null ? last : Math.min(last, base + 1);
    case 'PageUp':
      return Math.max(0, base - step);
    case 'PageDown':
      return Math.min(last, base + step);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}

/**
 * Compute a concise summary of price bounds for a bar slice.
 */
export function summarizeBarsRange(bars: readonly Bar[]): {
  low: number;
  high: number;
  latest: Bar;
} | null {
  if (bars.length === 0) return null;
  let low = bars[0].low;
  let high = bars[0].high;
  for (let i = 1; i < bars.length; i += 1) {
    if (bars[i].low < low) low = bars[i].low;
    if (bars[i].high > high) high = bars[i].high;
  }
  return { low, high, latest: bars[bars.length - 1] };
}

/**
 * Compute a concise summary of equity points for ARIA labeling.
 */
export function summarizeEquityPoints(points: readonly EquityPoint[]): {
  first: EquityPoint;
  latest: EquityPoint;
  maxDrawdownPct: number;
} | null {
  if (points.length === 0) return null;
  let maxDd = 0;
  for (let i = 0; i < points.length; i += 1) {
    const dd = Math.abs(points[i].drawdown_pct);
    if (dd > maxDd) maxDd = dd;
  }
  return {
    first: points[0],
    latest: points[points.length - 1],
    maxDrawdownPct: maxDd,
  };
}
