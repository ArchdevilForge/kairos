/**
 * Deterministic 3-tranche / 5x default position sizing helpers shared across
 * Train paper trading, Review detail bars, and Stats account summaries.
 */

export const DEFAULT_TOTAL_TRANCHES = 3;
export const DEFAULT_TRANCHE_COUNT = 1 as const;
export const DEFAULT_LEVERAGE = 5;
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

export type SizingMode = 'tranches' | 'risk_pct' | 'risk_usd';
export type PaperOrderType = 'market' | 'limit' | 'stop';
export const RISK_PCT_PRESETS = [0.5, 1, 2] as const;
export type RiskPctPreset = (typeof RISK_PCT_PRESETS)[number];

export interface PaperTpTarget {
  id: string;
  price: number;
  closeRatio: number; // fraction of initial position (0..1]
  moveSlToBe: boolean;
  filled?: boolean;
}

export interface PendingPaperOrder {
  id: string;
  symbol: string;
  side: 'long' | 'short';
  orderType: 'limit' | 'stop';
  triggerPrice: number;
  margin: number;
  leverage: number;
  tranches: number;
  qty: number;
  feeRate: number;
  sl: number;
  tp: number;
  tpTargets?: PaperTpTarget[];
  trailingStopDist?: number;
  createdAt: number;
}

export interface OhlcBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type RiskSizingErrorKey =
  | 'train.err.badRisk'
  | 'train.err.riskNeedSl'
  | 'train.err.invalidSlLong'
  | 'train.err.invalidSlShort'
  | 'train.err.riskExceedsMaxLev'
  | 'train.err.riskExceedsBalance'
  | 'train.err.badLeverage';

export interface RiskSizingInput {
  balance: number;
  availableMargin: number;
  mode: 'risk_pct' | 'risk_usd';
  riskPct: number;
  riskUsd: number;
  entryPrice: number;
  stopPrice: number;
  side?: 'long' | 'short';
  leverage: number;
  feeRate: number;
  symbol?: string;
}

export interface RiskSizingResult {
  ok: boolean;
  errorKey: RiskSizingErrorKey | null;
  inferredSide: 'long' | 'short' | null;
  riskUsd: number;
  stopDist: number;
  stopDistPct: number;
  notional: number;
  qty: number;
  requiredMargin: number;
  impliedLeverage: number;
  roundTripFeeUsd: number;
  feeInR: number;
  tranches: number;
  recommendedMaxLev: number;
  exceedsRecommendedLev: boolean;
}

/**
 * Pure risk-based sizing helper.
 * Computes notional = riskUsd / (|entry - stop| / entry), quantity, required margin,
 * implied leverage, and round-trip fee expressed in R-multiples.
 */
export function calcRiskBasedSizing(input: RiskSizingInput): RiskSizingResult {
  const {
    balance,
    availableMargin,
    mode,
    riskPct,
    riskUsd: rawRiskUsd,
    entryPrice,
    stopPrice,
    side,
    leverage,
    feeRate,
    symbol,
  } = input;

  const safeBalance = Number.isFinite(balance) && balance > 0 ? balance : 0;
  const safeAvailable = Number.isFinite(availableMargin) && availableMargin > 0 ? availableMargin : 0;
  const safeFeeRate = Number.isFinite(feeRate) && feeRate >= 0 ? feeRate : 0;
  const safeLev = Number.isFinite(leverage) ? leverage : 0;
  const recommendedMaxLev = isMajorPerpSymbol(symbol) ? 10 : DEFAULT_LEVERAGE;

  const riskUsd =
    mode === 'risk_pct'
      ? Number.isFinite(riskPct) && riskPct > 0
        ? safeBalance * (riskPct / 100)
        : 0
      : Number.isFinite(rawRiskUsd) && rawRiskUsd > 0
        ? rawRiskUsd
        : 0;

  const inferredSide: 'long' | 'short' | null =
    Number.isFinite(entryPrice) &&
    entryPrice > 0 &&
    Number.isFinite(stopPrice) &&
    stopPrice > 0 &&
    stopPrice !== entryPrice
      ? stopPrice < entryPrice
        ? 'long'
        : 'short'
      : null;

  const fail = (
    errorKey: RiskSizingErrorKey,
    partial?: Partial<RiskSizingResult>,
  ): RiskSizingResult => ({
    ok: false,
    errorKey,
    inferredSide,
    riskUsd,
    stopDist: 0,
    stopDistPct: 0,
    notional: 0,
    qty: 0,
    requiredMargin: 0,
    impliedLeverage: 0,
    roundTripFeeUsd: 0,
    feeInR: 0,
    tranches: 0,
    recommendedMaxLev,
    exceedsRecommendedLev: safeLev > recommendedMaxLev,
    ...partial,
  });

  if (!Number.isFinite(riskUsd) || riskUsd <= 0) {
    return fail('train.err.badRisk');
  }
  if (!Number.isFinite(leverage) || leverage < 1 || leverage > MAX_PAPER_LEVERAGE) {
    return fail('train.err.badLeverage');
  }
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(stopPrice) || stopPrice <= 0) {
    return fail('train.err.riskNeedSl');
  }

  const effectiveSide = side ?? inferredSide;
  if (effectiveSide === 'long' && stopPrice >= entryPrice) {
    return fail('train.err.invalidSlLong');
  }
  if (effectiveSide === 'short' && stopPrice <= entryPrice) {
    return fail('train.err.invalidSlShort');
  }
  if (stopPrice === entryPrice) {
    return fail('train.err.riskNeedSl');
  }

  const stopDist = Math.abs(entryPrice - stopPrice);
  const stopDistPct = stopDist / entryPrice;
  const notional = riskUsd / stopDistPct;
  const qty = notional / entryPrice;
  const requiredMargin = notional / leverage;
  const impliedLeverage = safeBalance > 0 ? notional / safeBalance : Infinity;
  const roundTripFeeUsd = notional * safeFeeRate * 2;
  const feeInR = riskUsd > 0 ? roundTripFeeUsd / riskUsd : 0;
  const tranches = calcEquivalentTranches(safeBalance, requiredMargin) ?? 0;

  const metrics: Partial<RiskSizingResult> = {
    stopDist,
    stopDistPct,
    notional,
    qty,
    requiredMargin,
    impliedLeverage,
    roundTripFeeUsd,
    feeInR,
    tranches,
    exceedsRecommendedLev: impliedLeverage > recommendedMaxLev || safeLev > recommendedMaxLev,
  };

  if (impliedLeverage > MAX_PAPER_LEVERAGE + 1e-9) {
    return fail('train.err.riskExceedsMaxLev', metrics);
  }
  if (requiredMargin > safeAvailable + 1e-6) {
    return fail('train.err.riskExceedsBalance', metrics);
  }

  return {
    ok: true,
    errorKey: null,
    inferredSide,
    riskUsd,
    stopDist,
    stopDistPct,
    notional,
    qty,
    requiredMargin,
    impliedLeverage,
    roundTripFeeUsd,
    feeInR,
    tranches,
    recommendedMaxLev,
    exceedsRecommendedLev: impliedLeverage > recommendedMaxLev || safeLev > recommendedMaxLev,
  };
}

/**
 * Evaluates whether a revealed 5m bar triggers a pending limit or stop entry.
 * Limit fills at triggerPrice (or favorable bar open on gaps).
 * Stop fills at triggerPrice (or adverse bar open on gaps).
 */
export function evalPendingOrderTrigger(
  order: Pick<PendingPaperOrder, 'side' | 'orderType' | 'triggerPrice'>,
  bar: OhlcBar,
): { triggered: boolean; fillPrice: number } {
  const trigger = order.triggerPrice;
  if (!Number.isFinite(trigger) || trigger <= 0) {
    return { triggered: false, fillPrice: 0 };
  }
  if (order.orderType === 'limit') {
    if (order.side === 'long') {
      if (bar.low <= trigger) {
        return { triggered: true, fillPrice: bar.open <= trigger ? bar.open : trigger };
      }
      return { triggered: false, fillPrice: 0 };
    }
    // limit short
    if (bar.high >= trigger) {
      return { triggered: true, fillPrice: bar.open >= trigger ? bar.open : trigger };
    }
    return { triggered: false, fillPrice: 0 };
  }

  // stop entry
  if (order.side === 'long') {
    if (bar.high >= trigger) {
      return { triggered: true, fillPrice: bar.open >= trigger ? bar.open : trigger };
    }
    return { triggered: false, fillPrice: 0 };
  }
  // stop short
  if (bar.low <= trigger) {
    return { triggered: true, fillPrice: bar.open <= trigger ? bar.open : trigger };
  }
  return { triggered: false, fillPrice: 0 };
}

/**
 * Monotonically advances a trailing stop loss in favor of the position from the bar extreme.
 * Never widens SL against the position.
 */
export function calcTrailingStopUpdate(
  side: 'long' | 'short',
  currentSl: number,
  trailingStopDist: number,
  bar: OhlcBar,
): number {
  if (!Number.isFinite(trailingStopDist) || trailingStopDist <= 0) return currentSl;
  if (side === 'long') {
    const candidate = bar.high - trailingStopDist;
    if (candidate > 0 && (currentSl <= 0 || candidate > currentSl)) {
      return candidate;
    }
    return currentSl;
  }
  const candidate = bar.low + trailingStopDist;
  if (candidate > 0 && (currentSl <= 0 || candidate < currentSl)) {
    return candidate;
  }
  return currentSl;
}

export interface MultiExitPositionView {
  side: 'long' | 'short';
  entryPrice: number;
  sl: number;
  tp: number;
  tpTargets?: PaperTpTarget[];
}

export interface BarPartialTpFill {
  targetId: string;
  price: number;
  closeRatio: number;
  moveSlToBe: boolean;
}

export interface BarExitEvaluation {
  fullExit: { price: number; reason: 'liq' | 'sl' | 'tp' } | null;
  partialFills: BarPartialTpFill[];
}

/**
 * Evaluates conservative intrabar exits (`liq` before `sl` before `tp` / `tpTargets`).
 * Ordered multi-TP targets are checked ascending for longs and descending for shorts.
 */
export function evalBarExits(
  pos: MultiExitPositionView,
  bar: OhlcBar,
  liqPrice: number,
): BarExitEvaluation {
  if (pos.side === 'long') {
    if (bar.low <= liqPrice) {
      return { fullExit: { price: liqPrice, reason: 'liq' }, partialFills: [] };
    }
    if (pos.sl > 0 && bar.low <= pos.sl) {
      return { fullExit: { price: Math.min(bar.open, pos.sl), reason: 'sl' }, partialFills: [] };
    }
  } else {
    if (bar.high >= liqPrice) {
      return { fullExit: { price: liqPrice, reason: 'liq' }, partialFills: [] };
    }
    if (pos.sl > 0 && bar.high >= pos.sl) {
      return { fullExit: { price: Math.max(bar.open, pos.sl), reason: 'sl' }, partialFills: [] };
    }
  }

  const activeTargets = (pos.tpTargets ?? [])
    .filter((t) => !t.filled && Number.isFinite(t.price) && t.price > 0 && t.closeRatio > 0)
    .sort((a, b) => (pos.side === 'long' ? a.price - b.price : b.price - a.price));

  if (activeTargets.length > 0) {
    const partialFills: BarPartialTpFill[] = [];
    for (const target of activeTargets) {
      const hit = pos.side === 'long' ? bar.high >= target.price : bar.low <= target.price;
      if (!hit) continue;
      const fillPrice =
        pos.side === 'long'
          ? Math.max(bar.open, target.price)
          : Math.min(bar.open, target.price);
      partialFills.push({
        targetId: target.id,
        price: fillPrice,
        closeRatio: target.closeRatio,
        moveSlToBe: target.moveSlToBe,
      });
    }
    if (partialFills.length > 0) {
      return { fullExit: null, partialFills };
    }
    return { fullExit: null, partialFills: [] };
  }

  if (pos.side === 'long') {
    if (pos.tp > 0 && bar.high >= pos.tp) {
      return { fullExit: { price: Math.max(bar.open, pos.tp), reason: 'tp' }, partialFills: [] };
    }
  } else {
    if (pos.tp > 0 && bar.low <= pos.tp) {
      return { fullExit: { price: Math.min(bar.open, pos.tp), reason: 'tp' }, partialFills: [] };
    }
  }

  return { fullExit: null, partialFills: [] };
}
