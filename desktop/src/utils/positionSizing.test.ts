import { describe, expect, it } from 'vitest';
import {
  calcAddOnMarginForUnits,
  calcEquivalentTranches,
  calcTrancheMargin,
  calcTranchePlan,
  calcTrancheUsage,
  DEFAULT_LEVERAGE,
  DEFAULT_REVIEW_BANKROLL_USD,
  DEFAULT_TOTAL_TRANCHES,
  formatTrancheCount,
  isMajorPerpSymbol,
  MAX_PAPER_LEVERAGE,
  mergeSameSidePosition,
  resolveReferenceCapital,
  round2,
  validatePaperOrderSizing,
} from './positionSizing';

describe('resolveReferenceCapital', () => {
  it('prefers primary account total_equity_usd when >= $10', () => {
    expect(
      resolveReferenceCapital({
        account: { total_equity_usd: 2500, wallet_balance_usd: 2000 },
        risk_config: { trading_bankroll_usd: 5000 },
      }),
    ).toEqual({ amount: 2500, source: 'account' });
  });

  it('falls back to primary account wallet_balance_usd when equity is dust', () => {
    expect(
      resolveReferenceCapital({
        account: { total_equity_usd: 0.03, wallet_balance_usd: 800 },
        risk_config: { trading_bankroll_usd: 5000 },
      }),
    ).toEqual({ amount: 800, source: 'account' });
  });

  it('falls back to configured trading_bankroll_usd when primary account is dust or missing', () => {
    expect(
      resolveReferenceCapital({
        account: { total_equity_usd: 2.5, wallet_balance_usd: 1.0 },
        risk_config: { trading_bankroll_usd: 3000 },
      }),
    ).toEqual({ amount: 3000, source: 'bankroll' });
  });

  it('picks the highest funded synced exchange account when bankroll is unset', () => {
    expect(
      resolveReferenceCapital({
        account: { total_equity_usd: 0 },
        accounts: {
          binance: { total_equity_usd: 5 },
          okx: { total_equity_usd: 1200 },
          bybit: { wallet_balance_usd: 3400 },
        },
      }),
    ).toEqual({ amount: 3400, source: 'account' });
  });

  it('returns the default $1,000 review bankroll when all inputs are dust or missing', () => {
    expect(resolveReferenceCapital({})).toEqual({
      amount: DEFAULT_REVIEW_BANKROLL_USD,
      source: 'default',
    });
    expect(
      resolveReferenceCapital({
        account: { total_equity_usd: Number.NaN, wallet_balance_usd: 9.99 },
        risk_config: { trading_bankroll_usd: 0 },
      }),
    ).toEqual({ amount: DEFAULT_REVIEW_BANKROLL_USD, source: 'default' });
  });
});

describe('tranche plan, margin, usage, and formatting', () => {
  it('rounds finite numbers to 2 decimals and guards non-finite values', () => {
    expect(round2(12.345)).toBe(12.35);
    expect(round2(-0.004)).toBe(-0);
    expect(round2(Number.NaN)).toBe(0);
    expect(round2(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('computes tranche plan with defaults and sanitizes non-positive inputs', () => {
    const plan = calcTranchePlan(3000);
    expect(plan).toEqual({
      totalCapital: 3000,
      totalTranches: DEFAULT_TOTAL_TRANCHES,
      unitMargin: 1000,
      unitNotional5x: 5000,
      unitNotionalAtLeverage: 1000 * DEFAULT_LEVERAGE,
      leverage: DEFAULT_LEVERAGE,
    });

    const invalid = calcTranchePlan(-100, 0, 0);
    expect(invalid.totalCapital).toBe(0);
    expect(invalid.totalTranches).toBe(DEFAULT_TOTAL_TRANCHES);
    expect(invalid.leverage).toBe(DEFAULT_LEVERAGE);
  });

  it('clamps 3/3 tranche margin to floor2(totalCapital) to prevent rounding drift', () => {
    expect(calcTrancheMargin(100, 1)).toBe(33.33);
    expect(calcTrancheMargin(100, 2)).toBe(66.67);
    expect(calcTrancheMargin(100, 3)).toBe(100);
    expect(calcTrancheMargin(100.999, 3)).toBe(100.99);
    expect(calcTrancheMargin(0, 1)).toBe(0);
    expect(calcTrancheMargin(100, 0)).toBe(0);
  });

  it('computes tranche usage and remaining capacity cleanly', () => {
    const usage = calcTrancheUsage(3000, 1000);
    expect(usage.usedMargin).toBe(1000);
    expect(usage.freeMargin).toBe(2000);
    expect(usage.usedTranches).toBeCloseTo(1, 6);
    expect(usage.remainingTranches).toBeCloseTo(2, 6);

    const overUsed = calcTrancheUsage(1000, 1500);
    expect(overUsed.freeMargin).toBe(0);
    expect(overUsed.usedTranches).toBe(3);
    expect(overUsed.remainingTranches).toBe(0);
  });

  it('computes equivalent tranches and formats near-integer counts cleanly', () => {
    expect(calcEquivalentTranches(3000, 1000)).toBeCloseTo(1, 6);
    expect(calcEquivalentTranches(0, 100)).toBeNull();
    expect(calcEquivalentTranches(3000, 0)).toBeNull();

    expect(formatTrancheCount(0)).toBe('0');
    expect(formatTrancheCount(-1)).toBe('0');
    expect(formatTrancheCount(1.01)).toBe('1');
    expect(formatTrancheCount(1.5)).toBe('1.5');
    expect(formatTrancheCount(2.98)).toBe('3');
  });
});

describe('isMajorPerpSymbol & validatePaperOrderSizing', () => {
  it('recognizes BTC and ETH perpetuals across formats', () => {
    expect(isMajorPerpSymbol('BTC/USDT:USDT')).toBe(true);
    expect(isMajorPerpSymbol('ethusdt')).toBe(true);
    expect(isMajorPerpSymbol('SOL/USDT:USDT')).toBe(false);
    expect(isMajorPerpSymbol(undefined)).toBe(false);
  });

  it('validates margin and leverage bounds and flags recommended leverage caps', () => {
    const validAlt = validatePaperOrderSizing({
      margin: 333.33,
      leverage: 5,
      availableMargin: 1000,
      totalCapital: 1000,
      symbol: 'SOL/USDT:USDT',
    });
    expect(validAlt.ok).toBe(true);
    expect(validAlt.errorKey).toBeNull();
    expect(validAlt.recommendedMaxLev).toBe(5);
    expect(validAlt.exceedsRecommendedLev).toBe(false);

    const highLevAlt = validatePaperOrderSizing({
      margin: 300,
      leverage: 8,
      availableMargin: 1000,
      totalCapital: 1000,
      symbol: 'SOL/USDT:USDT',
    });
    expect(highLevAlt.ok).toBe(true);
    expect(highLevAlt.exceedsRecommendedLev).toBe(true);

    const okBtc10x = validatePaperOrderSizing({
      margin: 300,
      leverage: 10,
      availableMargin: 1000,
      totalCapital: 1000,
      symbol: 'BTC/USDT:USDT',
    });
    expect(okBtc10x.ok).toBe(true);
    expect(okBtc10x.recommendedMaxLev).toBe(10);
    expect(okBtc10x.exceedsRecommendedLev).toBe(false);

    const badMargin = validatePaperOrderSizing({
      margin: 1200,
      leverage: 5,
      availableMargin: 1000,
      totalCapital: 1000,
    });
    expect(badMargin.ok).toBe(false);
    expect(badMargin.errorKey).toBe('train.err.badMargin');

    const badLev = validatePaperOrderSizing({
      margin: 300,
      leverage: MAX_PAPER_LEVERAGE + 1,
      availableMargin: 1000,
      totalCapital: 1000,
    });
    expect(badLev.ok).toBe(false);
    expect(badLev.errorKey).toBe('train.err.badLeverage');
  });
});

describe('calcAddOnMarginForUnits & mergeSameSidePosition', () => {
  it('snaps add-on margin to exact freeMargin when leftover dust is <= $0.05', () => {
    // 100 / 3 = 33.33; after 2 tranches (66.66), freeMargin = 33.34 -> diff is 0.01 <= 0.05 -> snaps to 33.34
    expect(calcAddOnMarginForUnits(100, 33.34, 1)).toBe(33.34);
    expect(calcAddOnMarginForUnits(3000, 2000, 1)).toBe(1000);
    expect(calcAddOnMarginForUnits(3000, 0, 1)).toBe(0);
  });

  it('merges a same-side add-on with weighted average entry price and fee accumulation', () => {
    const res = mergeSameSidePosition({
      existing: {
        entryPrice: 100,
        margin: 1000,
        leverage: 5,
        qty: 50,
        feeRate: 0.0005,
        entryFee: 2.5,
        tranches: 1,
      },
      addMargin: 1000,
      addPrice: 125,
      totalCapital: 3000,
      freeMargin: 2000,
    });

    expect(res.ok).toBe(true);
    expect(res.errorKey).toBeNull();
    expect(res.addNotional).toBe(5000);
    expect(res.addQty).toBe(40);
    expect(res.addFee).toBeCloseTo(2.5, 6);
    expect(res.nextQty).toBe(90);
    expect(res.nextNotional).toBe(10000);
    expect(res.nextEntryPrice).toBeCloseTo(10000 / 90, 6);
    expect(res.nextMargin).toBe(2000);
    expect(res.nextEntryFee).toBeCloseTo(5.0, 6);
    expect(res.nextTranches).toBeCloseTo(2, 6);
  });

  it('rejects add-on when position is already full or addMargin is invalid', () => {
    const full = mergeSameSidePosition({
      existing: {
        entryPrice: 100,
        margin: 3000,
        leverage: 5,
        qty: 150,
        feeRate: 0.0005,
        entryFee: 7.5,
        tranches: 3,
      },
      addMargin: 100,
      addPrice: 100,
      totalCapital: 3000,
      freeMargin: 0,
    });
    expect(full.ok).toBe(false);
    expect(full.errorKey).toBe('train.err.positionFull');

    const badAdd = mergeSameSidePosition({
      existing: {
        entryPrice: 100,
        margin: 1000,
        leverage: 5,
        qty: 50,
        feeRate: 0.0005,
        entryFee: 2.5,
        tranches: 1,
      },
      addMargin: 2500,
      addPrice: 100,
      totalCapital: 3000,
      freeMargin: 2000,
    });
    expect(badAdd.ok).toBe(false);
    expect(badAdd.errorKey).toBe('train.err.badAddMargin');
  });
});
