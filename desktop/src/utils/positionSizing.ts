/**
 * Deterministic 3-tranche / 5x default position sizing helpers shared across
 * Train paper trading, Review detail bars, and Stats account summaries.
 */

import { baseCoin } from './symbols.ts';

export const DEFAULT_TOTAL_TRANCHES = 3;
export const DEFAULT_TRANCHE_COUNT = 1 as const;
export const DEFAULT_LEVERAGE = 5;
export const DEFAULT_MAJOR_LEVERAGE = 10;
export const MAX_PAPER_LEVERAGE = 20;
export const MIN_MEANINGFUL_CAPITAL_USD = 10;
export const DEFAULT_REVIEW_BANKROLL_USD = 1000;
export const TRANCHE_PRESETS = [1, 2, 3] as const;
export const LEVERAGE_PRESETS = [1, 3, 5, 10] as const;

export type ReferenceCapitalSource = 'account' | 'bankroll' | 'default';

export interface ReferenceCapitalResolution {
  amount: number;
  source: ReferenceCapitalSource;
}

/**
 * Resolves a sane capital baseline for 3-tranche / 5x estimations.
 * Dust account balances (< $10, e.g. $0.03 leftover after withdrawal) are never
 * treated as a real trading bankroll; instead we fall back to the configured
 * trading_bankroll_usd, another funded synced exchange account, or a clear $1,000 baseline.
 */
export function resolveReferenceCapital(input: {
  account?: { total_equity_usd?: number; wallet_balance_usd?: number } | null;
  accounts?: Record<string, { total_equity_usd?: number; wallet_balance_usd?: number }> | null;
  risk_config?: { trading_bankroll_usd?: number } | null;
}): ReferenceCapitalResolution {
  const acct = input.account;
  if (acct) {
    if (
      typeof acct.total_equity_usd === 'number' &&
      Number.isFinite(acct.total_equity_usd) &&
      acct.total_equity_usd >= MIN_MEANINGFUL_CAPITAL_USD
    ) {
      return { amount: acct.total_equity_usd, source: 'account' };
    }
    if (
      typeof acct.wallet_balance_usd === 'number' &&
      Number.isFinite(acct.wallet_balance_usd) &&
      acct.wallet_balance_usd >= MIN_MEANINGFUL_CAPITAL_USD
    ) {
      return { amount: acct.wallet_balance_usd, source: 'account' };
    }
  }

  const bankroll = input.risk_config?.trading_bankroll_usd;
  if (
    typeof bankroll === 'number' &&
    Number.isFinite(bankroll) &&
    bankroll >= MIN_MEANINGFUL_CAPITAL_USD
  ) {
    return { amount: bankroll, source: 'bankroll' };
  }

  if (input.accounts) {
    let bestOther = 0;
    for (const other of Object.values(input.accounts)) {
      if (!other) continue;
      const candidate =
        typeof other.total_equity_usd === 'number' && other.total_equity_usd >= MIN_MEANINGFUL_CAPITAL_USD
          ? other.total_equity_usd
          : typeof other.wallet_balance_usd === 'number' && other.wallet_balance_usd >= MIN_MEANINGFUL_CAPITAL_USD
            ? other.wallet_balance_usd
            : 0;
      if (candidate > bestOther) bestOther = candidate;
    }
    if (bestOther >= MIN_MEANINGFUL_CAPITAL_USD) {
      return { amount: bestOther, source: 'account' };
    }
  }

  return { amount: DEFAULT_REVIEW_BANKROLL_USD, source: 'default' };
}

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
  maxMajorLeverage?: number;
  maxAltLeverage?: number;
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
  const base = baseCoin(symbol).toUpperCase();
  return base === 'BTC' || base === 'ETH';
}

export function validatePaperOrderSizing(input: SizingValidationInput): SizingValidationResult {
  const { margin, leverage, availableMargin, totalCapital, symbol, maxMajorLeverage, maxAltLeverage } = input;
  const majorCap =
    typeof maxMajorLeverage === 'number' && Number.isFinite(maxMajorLeverage) && maxMajorLeverage > 0
      ? maxMajorLeverage
      : DEFAULT_MAJOR_LEVERAGE;
  const altCap =
    typeof maxAltLeverage === 'number' && Number.isFinite(maxAltLeverage) && maxAltLeverage > 0
      ? maxAltLeverage
      : DEFAULT_LEVERAGE;
  const recommendedMaxLev = isMajorPerpSymbol(symbol) ? majorCap : altCap;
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

export interface PositionMergeInput {
  existing: {
    entryPrice: number;
    margin: number;
    leverage: number;
    qty: number;
    feeRate: number;
    entryFee: number;
    tranches: number;
  };
  addMargin: number;
  addPrice: number;
  totalCapital: number;
  freeMargin: number;
  totalTranches?: number;
}

export interface PositionMergeResult {
  ok: boolean;
  errorKey: 'train.err.positionFull' | 'train.err.badAddMargin' | null;
  addMargin: number;
  addNotional: number;
  addQty: number;
  addFee: number;
  nextEntryPrice: number;
  nextMargin: number;
  nextQty: number;
  nextEntryFee: number;
  nextNotional: number;
  nextTranches: number;
}

/**
 * Computes add-on margin for `units` tranches, snapping to exact `freeMargin`
 * when the remaining dust would be <= $0.05 so 1/3 -> 2/3 -> 3/3 cleanly reaches 100%.
 */
export function calcAddOnMarginForUnits(
  totalCapital: number,
  freeMargin: number,
  units: number,
  totalTranches = DEFAULT_TOTAL_TRANCHES,
): number {
  const safeFree = Number.isFinite(freeMargin) && freeMargin > 0 ? floor2(freeMargin) : 0;
  if (safeFree <= 0 || !Number.isFinite(units) || units <= 0) return 0;
  const target = calcTrancheMargin(totalCapital, units, totalTranches);
  if (target <= 0 || target >= safeFree || safeFree - target <= 0.05) {
    return safeFree;
  }
  return target;
}

export function mergeSameSidePosition(input: PositionMergeInput): PositionMergeResult {
  const { existing, addMargin, addPrice, totalCapital, freeMargin } = input;
  const totalTranches =
    input.totalTranches && input.totalTranches > 0 ? input.totalTranches : DEFAULT_TOTAL_TRANCHES;
  const safeFree = Number.isFinite(freeMargin) && freeMargin > 0 ? freeMargin : 0;
  const zeroResult = (
    errorKey: 'train.err.positionFull' | 'train.err.badAddMargin',
  ): PositionMergeResult => ({
    ok: false,
    errorKey,
    addMargin: 0,
    addNotional: 0,
    addQty: 0,
    addFee: 0,
    nextEntryPrice: existing.entryPrice,
    nextMargin: existing.margin,
    nextQty: existing.qty,
    nextEntryFee: existing.entryFee,
    nextNotional: existing.entryPrice * existing.qty,
    nextTranches: existing.tranches,
  });

  if (safeFree <= 0.005 || existing.tranches >= totalTranches - 0.005) {
    return zeroResult('train.err.positionFull');
  }
  if (
    !Number.isFinite(addMargin) ||
    addMargin <= 0 ||
    addMargin > safeFree + 1e-6 ||
    !Number.isFinite(addPrice) ||
    addPrice <= 0
  ) {
    return zeroResult('train.err.badAddMargin');
  }

  const effectiveAddMargin = Math.min(safeFree, addMargin);
  const addNotional = effectiveAddMargin * existing.leverage;
  const addQty = addNotional / addPrice;
  const addFee = addNotional * existing.feeRate;
  const prevCostNotional = existing.entryPrice * existing.qty;
  const nextQty = existing.qty + addQty;
  const nextNotional = prevCostNotional + addNotional;
  const nextEntryPrice = nextQty > 0 ? nextNotional / nextQty : addPrice;
  const nextMargin = Math.min(
    Number.isFinite(totalCapital) && totalCapital > 0 ? totalCapital : existing.margin + effectiveAddMargin,
    round2(existing.margin + effectiveAddMargin),
  );
  const nextEntryFee = existing.entryFee + addFee;
  const rawTranches = calcEquivalentTranches(totalCapital, nextMargin, totalTranches) ?? existing.tranches;
  const remainingAfter = Math.max(0, totalCapital - nextMargin);
  const nextTranches =
    remainingAfter <= 0.02 ? totalTranches : Math.min(totalTranches, rawTranches);

  return {
    ok: true,
    errorKey: null,
    addMargin: effectiveAddMargin,
    addNotional,
    addQty,
    addFee,
    nextEntryPrice,
    nextMargin,
    nextQty,
    nextEntryFee,
    nextNotional,
    nextTranches,
  };
}
