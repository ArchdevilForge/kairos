/**
 * Deterministic 3-tranche / 5x default position sizing helpers shared across
 * Train paper trading, Review detail bars, and Stats account summaries.
 */

export const DEFAULT_TOTAL_TRANCHES = 3;
export const DEFAULT_TRANCHE_COUNT = 1 as const;
export const DEFAULT_LEVERAGE = 5;
export const MAX_PAPER_LEVERAGE = 20;
export const TRANCHE_PRESETS = [1, 2, 3] as const;
export const LEVERAGE_PRESETS = [1, 3, 5, 10] as const;

export type TranchePreset = (typeof TRANCHE_PRESETS)[number];

export interface TranchePlan {
  totalCapital: number;
  totalTranches: number;
  unitMargin: number;
  unitNotional5x: number;
  unitNotionalAtLeverage: number;
  leverage: number;
}

export interface TrancheUsage {
  usedMargin: number;
  freeMargin: number;
  usedTranches: number;
  remainingTranches: number;
  totalTranches: number;
}

export interface SizingValidationInput {
  margin: number;
  leverage: number;
  availableMargin: number;
  totalCapital: number;
  symbol?: string;
}

export interface SizingValidationResult {
  ok: boolean;
  errorKey: 'train.err.badMargin' | 'train.err.badLeverage' | null;
  notional: number;
  tranches: number;
  recommendedMaxLev: number;
  exceedsRecommendedLev: boolean;
}

export function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function floor2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.floor(value * 100 + 1e-9) / 100;
}

export function calcTranchePlan(
  totalCapital: number,
  leverage = DEFAULT_LEVERAGE,
  totalTranches = DEFAULT_TOTAL_TRANCHES,
): TranchePlan {
  const safeCapital = Number.isFinite(totalCapital) && totalCapital > 0 ? totalCapital : 0;
  const safeTranches = totalTranches > 0 ? totalTranches : DEFAULT_TOTAL_TRANCHES;
  const safeLev = Number.isFinite(leverage) && leverage > 0 ? leverage : DEFAULT_LEVERAGE;
  const unitMargin = safeCapital / safeTranches;
  return {
    totalCapital: safeCapital,
    totalTranches: safeTranches,
    unitMargin,
    unitNotional5x: unitMargin * DEFAULT_LEVERAGE,
    unitNotionalAtLeverage: unitMargin * safeLev,
    leverage: safeLev,
  };
}

/**
 * Computes exact margin for `units` of `totalTranches`, clamped to <= totalCapital
 * so selecting all 3 tranches never fails balance checks from rounding drift.
 */
export function calcTrancheMargin(
  totalCapital: number,
  units: number,
  totalTranches = DEFAULT_TOTAL_TRANCHES,
): number {
  if (!Number.isFinite(totalCapital) || totalCapital <= 0 || !Number.isFinite(units) || units <= 0) {
    return 0;
  }
  const safeTranches = totalTranches > 0 ? totalTranches : DEFAULT_TOTAL_TRANCHES;
  if (units >= safeTranches) {
    return floor2(totalCapital);
  }
  const raw = (totalCapital * units) / safeTranches;
  return Math.min(floor2(totalCapital), round2(raw));
}

export function calcTrancheUsage(
  totalCapital: number,
  usedMargin: number,
  totalTranches = DEFAULT_TOTAL_TRANCHES,
): TrancheUsage {
  const safeCapital = Number.isFinite(totalCapital) && totalCapital > 0 ? totalCapital : 0;
  const safeUsed = Number.isFinite(usedMargin) && usedMargin > 0 ? usedMargin : 0;
  const safeTranches = totalTranches > 0 ? totalTranches : DEFAULT_TOTAL_TRANCHES;
  const unitMargin = safeCapital / safeTranches;
  const rawUsedTranches = unitMargin > 0 ? safeUsed / unitMargin : 0;
  const usedTranches = Math.max(0, Math.min(safeTranches, rawUsedTranches));
  const remainingTranches = Math.max(0, safeTranches - usedTranches);
  return {
    usedMargin: safeUsed,
    freeMargin: Math.max(0, safeCapital - safeUsed),
    usedTranches,
    remainingTranches,
    totalTranches: safeTranches,
  };
}

export function calcEquivalentTranches(
  totalCapital: number,
  margin: number,
  totalTranches = DEFAULT_TOTAL_TRANCHES,
): number | null {
  if (!Number.isFinite(totalCapital) || totalCapital <= 0 || !Number.isFinite(margin) || margin <= 0) {
    return null;
  }
  const unitMargin = totalCapital / (totalTranches > 0 ? totalTranches : DEFAULT_TOTAL_TRANCHES);
  if (unitMargin <= 0) return null;
  return margin / unitMargin;
}

export function formatTrancheCount(tranches: number): string {
  if (!Number.isFinite(tranches) || tranches <= 0) return '0';
  const nearestInt = Math.round(tranches);
  if (Math.abs(tranches - nearestInt) < 0.03) {
    return String(nearestInt);
  }
  return Number(tranches.toFixed(1)).toString();
}

export function isMajorPerpSymbol(symbol?: string): boolean {
  if (!symbol) return false;
  const base = symbol.split('/')[0]?.replace(/USDT$/i, '').toUpperCase() ?? '';
  return base === 'BTC' || base === 'ETH';
}

export function validatePaperOrderSizing(input: SizingValidationInput): SizingValidationResult {
  const { margin, leverage, availableMargin, totalCapital, symbol } = input;
  const recommendedMaxLev = isMajorPerpSymbol(symbol) ? 10 : DEFAULT_LEVERAGE;
  const safeMargin = Number.isFinite(margin) ? margin : 0;
  const safeLev = Number.isFinite(leverage) ? leverage : 0;
  const notional = Math.max(0, safeMargin * Math.max(0, safeLev));
  const tranches = calcEquivalentTranches(totalCapital, safeMargin) ?? 0;

  if (!Number.isFinite(margin) || margin <= 0 || margin > availableMargin + 1e-6) {
    return {
      ok: false,
      errorKey: 'train.err.badMargin',
      notional,
      tranches,
      recommendedMaxLev,
      exceedsRecommendedLev: safeLev > recommendedMaxLev,
    };
  }
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > MAX_PAPER_LEVERAGE) {
    return {
      ok: false,
      errorKey: 'train.err.badLeverage',
      notional,
      tranches,
      recommendedMaxLev,
      exceedsRecommendedLev: safeLev > recommendedMaxLev,
    };
  }

  return {
    ok: true,
    errorKey: null,
    notional,
    tranches,
    recommendedMaxLev,
    exceedsRecommendedLev: safeLev > recommendedMaxLev,
  };
}
