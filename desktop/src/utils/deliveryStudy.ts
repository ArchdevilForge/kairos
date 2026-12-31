import type { Bar, TraderDelivery, TraderSource } from '../types/kairos';
import { DEFAULT_LEVERAGE, calcTranchePlan } from './positionSizing';

export type StoryboardAct = 'before' | 'during' | 'reveal';

export function toEpochSec(ts: number | null | undefined): number {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
}

/**
 * Single source of truth for anti-spoiler masking on public trader deliveries.
 * Returns true while zero-lookahead replay is active and the close time has not been reached.
 * For sub-minute/same-minute closed trades (closeSec <= openSec), reveal once cursorTs >= openSec + 60
 * so entry stays blind and stepping past entry or playing the trade always reveals cleanly.
 */
export function isDeliveryOutcomeMasked(
  delivery: Pick<TraderDelivery, 'open_time' | 'close_time'>,
  hideFuture: boolean,
  cursorTs: number,
): boolean {
  if (!hideFuture) return false;
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (closeSec <= 0) return true;
  if (closeSec <= openSec) {
    return openSec <= 0 || cursorTs < openSec + 60;
  }
  return cursorTs < closeSec;
}

/**
 * Derives the active storyboard act directly from replay state so act pills,
 * keyboard shortcuts, and scrub-bar position stay synchronized without drift.
 */
export function resolveEffectiveStoryboardAct(
  delivery: Pick<TraderDelivery, 'open_time' | 'close_time'>,
  hideFuture: boolean,
  cursorTs: number,
  preferredAct: StoryboardAct,
): StoryboardAct {
  if (!hideFuture) return 'reveal';
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (closeSec > openSec && cursorTs >= closeSec) return 'reveal';
  if (closeSec > 0 && closeSec <= openSec && openSec > 0 && cursorTs >= openSec + 60) {
    return 'reveal';
  }
  if (closeSec > 0 && closeSec <= openSec && preferredAct === 'before' && cursorTs === openSec) {
    return 'before';
  }
  if (cursorTs > openSec) return 'during';
  if (preferredAct === 'during' && cursorTs >= openSec && openSec <= 0) return 'during';
  return 'before';
}

export interface DeliveryMetrics {
  priceMovePct: number | null;
  holdDurationSec: number;
  midpointTs: number;
  equivMargin: number;
  equivNotional5x: number;
  equivPnl5x: number | null;
  equivRoe5xPct: number | null;
}

/**
 * Computes price move %, hold duration, midpoint cursor, and equivalent
 * 1-of-3-tranche 5x PnL strictly from real delivery entry/exit/side prices.
 */
export function computeDeliveryMetrics(
  delivery: TraderDelivery,
  referenceCapital: number,
  tfStepSec = 900,
): DeliveryMetrics {
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  const hasPrices = delivery.entry_price > 0 && delivery.exit_price > 0;
  const dirSign = delivery.side === 'short' ? -1 : 1;
  const priceMovePct = hasPrices
    ? ((delivery.exit_price - delivery.entry_price) / delivery.entry_price) * 100 * dirSign
    : null;

  const holdDurationSec =
    closeSec > openSec && openSec > 0 ? closeSec - openSec : 0;

  const midpointTs =
    holdDurationSec > 0
      ? openSec + Math.floor(holdDurationSec / 2)
      : openSec + Math.max(tfStepSec, 60);

  const plan = calcTranchePlan(referenceCapital, DEFAULT_LEVERAGE);
  const equivMargin = plan.unitMargin;
  const equivNotional5x = plan.unitNotional5x;
  const equivPnl5x =
    priceMovePct != null && equivNotional5x > 0
      ? equivNotional5x * (priceMovePct / 100)
      : null;
  const equivRoe5xPct =
    priceMovePct != null ? priceMovePct * DEFAULT_LEVERAGE : null;

  return {
    priceMovePct,
    holdDurationSec,
    midpointTs,
    equivMargin,
    equivNotional5x,
    equivPnl5x,
    equivRoe5xPct,
  };
}

export interface DeliveryPositionSize {
  marginUsd: number | null;
  notionalUsd: number | null;
}

/**
 * Derives USDT margin and notional position size across Bitlanglang snapshots,
 * exchange API deliveries, and imported CSV/JSON records without fabricating
 * values when source fields are missing.
 */
export function computeDeliveryPositionSize(
  delivery: Pick<TraderDelivery, 'entry_price' | 'leverage' | 'size' | 'margin'>,
): DeliveryPositionSize {
  const lev =
    Number.isFinite(delivery.leverage) && delivery.leverage > 0 ? delivery.leverage : 0;
  const rawMargin =
    Number.isFinite(delivery.margin) && delivery.margin > 0 ? delivery.margin : null;
  const rawNotionalFromSize =
    Number.isFinite(delivery.size) &&
    delivery.size > 0 &&
    Number.isFinite(delivery.entry_price) &&
    delivery.entry_price > 0
      ? Math.abs(delivery.size * delivery.entry_price)
      : null;

  let notionalUsd: number | null = null;
  let marginUsd: number | null = rawMargin;

  if (rawMargin != null && lev > 0) {
    notionalUsd = rawMargin * lev;
  } else if (rawNotionalFromSize != null) {
    notionalUsd = rawNotionalFromSize;
  }

  if (marginUsd == null && notionalUsd != null && lev > 0) {
    marginUsd = notionalUsd / lev;
  }

  return { marginUsd, notionalUsd };
}

/**
 * Detects aggregated multi-fill delivery rows where realized_pnl diverges >5%
 * from naive (exit_price - entry_price) * size * dir due to scaling/partial closes.
 */
export function isMultiFillAggregated(
  delivery: Pick<TraderDelivery, 'side' | 'size' | 'entry_price' | 'exit_price' | 'realized_pnl'>,
): boolean {
  if (
    !Number.isFinite(delivery.size) ||
    delivery.size <= 0 ||
    !Number.isFinite(delivery.entry_price) ||
    delivery.entry_price <= 0 ||
    !Number.isFinite(delivery.exit_price) ||
    delivery.exit_price <= 0 ||
    !Number.isFinite(delivery.realized_pnl)
  ) {
    return false;
  }
  const dir = delivery.side === 'short' ? -1 : 1;
  const implied = (delivery.exit_price - delivery.entry_price) * delivery.size * dir;
  return Math.abs(implied - delivery.realized_pnl) / Math.max(Math.abs(delivery.realized_pnl), 1) > 0.05;
}

/**
 * True when an external trader's capital scale dwarfs the user's reference bankroll,
 * signaling the UI should lead with original ROI%/move%/duration rather than personal sizing.
 */
export function isExternalLargeTrader(
  delivery: Pick<TraderDelivery, 'source' | 'entry_price' | 'leverage' | 'size' | 'margin'>,
  referenceCapital: number,
): boolean {
  const isExternal =
    delivery.source === 'snapshot' ||
    delivery.source === 'binance' ||
    delivery.source === 'okx' ||
    delivery.source === 'hyperliquid';
  if (!isExternal || !Number.isFinite(referenceCapital) || referenceCapital <= 0) {
    return false;
  }
  const pos = computeDeliveryPositionSize(delivery);
  if (pos.marginUsd != null && pos.marginUsd >= referenceCapital * 5) return true;
  if (pos.notionalUsd != null && pos.notionalUsd >= referenceCapital * 10) return true;
  return false;
}

export interface DeliveryExcursions {
  /** Best favorable excursion in price % (>= 0). */
  mfePct: number;
  /** Worst adverse excursion in price % (<= 0). */
  maePct: number;
  /** Favorable-to-adverse ratio when adverse excursion is strictly negative. */
  rewardRisk: number | null;
  barCount: number;
  /** True when tfStepSec > 60 and at least one bar straddles openSec or closeSec. */
  approx: boolean;
}

/**
 * Computes pure-data MAE / MFE strictly from candles intersecting [open_time, close_time].
 * Excludes strictly pre-entry and post-exit bars, and flags coarse-timeframe straddling bars
 * with approx: true so the UI avoids presenting contaminated wicks as exact.
 */
export function computeDeliveryExcursions(
  bars: ReadonlyArray<Pick<Bar, 'time' | 'high' | 'low'>>,
  delivery: Pick<TraderDelivery, 'side' | 'entry_price' | 'open_time' | 'close_time'>,
  tfStepSec = 60,
): DeliveryExcursions | null {
  const entry = delivery.entry_price;
  if (!bars || bars.length === 0 || !Number.isFinite(entry) || entry <= 0) {
    return null;
  }
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (openSec <= 0 || closeSec <= 0 || closeSec < openSec) {
    return null;
  }

  const step = Number.isFinite(tfStepSec) && tfStepSec > 0 ? tfStepSec : 60;
  const isSameMinute = closeSec === openSec;
  let maxHigh = -Infinity;
  let minLow = Infinity;
  let barCount = 0;
  let hasStraddle = false;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    if (isSameMinute) {
      if (b.time > openSec || b.time + step <= openSec) continue;
    } else {
      // Strictly exclude pre-entry bars (end <= openSec) and post-exit bars (start >= closeSec).
      if (b.time + step <= openSec || b.time >= closeSec) continue;
    }
    if (
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      b.high <= 0 ||
      b.low <= 0
    ) {
      continue;
    }
    if (step > 60 && (b.time < openSec || b.time + step > closeSec)) {
      hasStraddle = true;
    }
    if (b.high > maxHigh) maxHigh = b.high;
    if (b.low < minLow) minLow = b.low;
    barCount += 1;
  }

  if (barCount === 0 || !Number.isFinite(maxHigh) || !Number.isFinite(minLow)) {
    return null;
  }

  const rawMfe =
    delivery.side === 'short'
      ? ((entry - minLow) / entry) * 100
      : ((maxHigh - entry) / entry) * 100;
  const rawMae =
    delivery.side === 'short'
      ? ((entry - maxHigh) / entry) * 100
      : ((minLow - entry) / entry) * 100;

  const mfePct = Math.max(0, rawMfe);
  const maePct = Math.min(0, rawMae);
  const rewardRisk = maePct < -1e-9 ? mfePct / Math.abs(maePct) : null;

  return { mfePct, maePct, rewardRisk, barCount, approx: hasStraddle };
}

export function shortTraderSource(source: TraderSource): string {
  if (source === 'binance') return 'BN';
  if (source === 'okx') return 'OKX';
  if (source === 'imported') return 'LOCAL';
  if (source === 'snapshot') return 'OKX·SNAP';
  return 'HL';
}
