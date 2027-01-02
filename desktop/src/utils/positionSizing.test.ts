import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PAPER_LEVERAGE,
  calcRiskBasedSizing,
  calcTrailingStopUpdate,
  evalBarExits,
  evalPendingOrderTrigger,
  type OhlcBar,
  type PaperTpTarget,
} from './positionSizing.ts';

function approx(actual: number, expected: number, eps = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`,
  );
}

test('calcRiskBasedSizing: 1% risk on $10,000 balance with 2% stop distance', () => {
  const res = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 1,
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 98,
    side: 'long',
    leverage: 5,
    feeRate: 0.0005, // 0.05% per side
    symbol: 'BTC/USDT:USDT',
  });

  assert.equal(res.ok, true);
  assert.equal(res.errorKey, null);
  approx(res.riskUsd, 100);
  approx(res.notional, 5000);
  approx(res.qty, 50);
  approx(res.impliedLeverage, 0.5);
  approx(res.requiredMargin, 1000);
  // Round-trip fee = 5000 * 0.0005 * 2 = $5 => 5 / 100 = 0.05R
  approx(res.roundTripFeeUsd, 5);
  approx(res.feeInR, 0.05);
});

test('calcRiskBasedSizing: USD risk mode for short setup and fee-R calculation', () => {
  const res = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_usd',
    riskPct: 1,
    riskUsd: 250,
    entryPrice: 2000,
    stopPrice: 2050, // 2.5% stop
    side: 'short',
    leverage: 5,
    feeRate: 0.00055,
    symbol: 'ETH/USDT:USDT',
  });

  assert.equal(res.ok, true);
  approx(res.riskUsd, 250);
  approx(res.notional, 10000);
  approx(res.qty, 5);
  approx(res.impliedLeverage, 1);
  approx(res.requiredMargin, 2000);
  approx(res.roundTripFeeUsd, 11);
  approx(res.feeInR, 11 / 250);
});

test('calcRiskBasedSizing: blocks missing SL, wrong-side SL, balance overflow, and > MAX_PAPER_LEVERAGE', () => {
  const missingSl = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 1,
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 0,
    side: 'long',
    leverage: 5,
    feeRate: 0.0005,
  });
  assert.equal(missingSl.ok, false);
  assert.equal(missingSl.errorKey, 'train.err.riskNeedSl');

  const wrongSideLong = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 1,
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 102,
    side: 'long',
    leverage: 5,
    feeRate: 0.0005,
  });
  assert.equal(wrongSideLong.ok, false);
  assert.equal(wrongSideLong.errorKey, 'train.err.invalidSlLong');

  const wrongSideShort = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 1,
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 98,
    side: 'short',
    leverage: 5,
    feeRate: 0.0005,
  });
  assert.equal(wrongSideShort.ok, false);
  assert.equal(wrongSideShort.errorKey, 'train.err.invalidSlShort');

  // Implied leverage 25x > MAX_PAPER_LEVERAGE (20x)
  const exceedsMaxLev = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 5, // $500 risk
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 99.8, // 0.2% stop => $250,000 notional => 25x
    side: 'long',
    leverage: MAX_PAPER_LEVERAGE,
    feeRate: 0.0005,
  });
  assert.equal(exceedsMaxLev.ok, false);
  assert.equal(exceedsMaxLev.errorKey, 'train.err.riskExceedsMaxLev');

  // Implied leverage 6x (<= 20x), but at 5x leverage requiredMargin is $12,000 > $10,000 balance
  const exceedsBal = calcRiskBasedSizing({
    balance: 10000,
    availableMargin: 10000,
    mode: 'risk_pct',
    riskPct: 6, // $600 risk
    riskUsd: 0,
    entryPrice: 100,
    stopPrice: 99, // 1% stop => $60,000 notional => $12,000 margin at 5x
    side: 'long',
    leverage: 5,
    feeRate: 0.0005,
  });
  assert.equal(exceedsBal.ok, false);
  assert.equal(exceedsBal.errorKey, 'train.err.riskExceedsBalance');
});

test('evalPendingOrderTrigger: limit and stop fills including gap opens', () => {
  const bar: OhlcBar = { time: 1000, open: 102, high: 105, low: 99, close: 104 };

  // Limit long touches 100 => fills at 100
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'long', orderType: 'limit', triggerPrice: 100 }, bar),
    { triggered: true, fillPrice: 100 },
  );
  // Limit long gap down (bar opens at 97 below trigger 100) => favorable open fill at 97
  const gapDownBar: OhlcBar = { time: 1300, open: 97, high: 99, low: 96, close: 98 };
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'long', orderType: 'limit', triggerPrice: 100 }, gapDownBar),
    { triggered: true, fillPrice: 97 },
  );
  // Limit short misses when bar high is below trigger
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'short', orderType: 'limit', triggerPrice: 106 }, bar),
    { triggered: false, fillPrice: 0 },
  );

  // Stop long triggers at 104 => fills at 104
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'long', orderType: 'stop', triggerPrice: 104 }, bar),
    { triggered: true, fillPrice: 104 },
  );
  // Stop long gap up (bar opens at 106 above trigger 104) => adverse open fill at 106
  const gapUpBar: OhlcBar = { time: 1600, open: 106, high: 108, low: 105, close: 107 };
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'long', orderType: 'stop', triggerPrice: 104 }, gapUpBar),
    { triggered: true, fillPrice: 106 },
  );
  // Stop short triggers at 99.5 => fills at 99.5
  assert.deepEqual(
    evalPendingOrderTrigger({ side: 'short', orderType: 'stop', triggerPrice: 99.5 }, bar),
    { triggered: true, fillPrice: 99.5 },
  );
});

test('evalBarExits: multi-TP partial fills, auto-breakeven flag, and conservative liq > sl > tp precedence', () => {
  const targets: PaperTpTarget[] = [
    { id: 'tp1', price: 102, closeRatio: 0.5, moveSlToBe: true },
    { id: 'tp2', price: 104, closeRatio: 0.5, moveSlToBe: false },
  ];

  // Bar hits TP1 only
  const barTp1: OhlcBar = { time: 2000, open: 100.5, high: 102.5, low: 100, close: 102.2 };
  const res1 = evalBarExits(
    { side: 'long', entryPrice: 100, sl: 98, tp: 0, tpTargets: targets },
    barTp1,
    82,
  );
  assert.equal(res1.fullExit, null);
  assert.equal(res1.partialFills.length, 1);
  assert.deepEqual(res1.partialFills[0], {
    targetId: 'tp1',
    price: 102,
    closeRatio: 0.5,
    moveSlToBe: true,
  });

  // Conservative intrabar precedence: bar spans both SL (98) and TP1 (102) => SL wins
  const barBoth: OhlcBar = { time: 2300, open: 100, high: 103, low: 97.5, close: 101 };
  const resBoth = evalBarExits(
    { side: 'long', entryPrice: 100, sl: 98, tp: 0, tpTargets: targets },
    barBoth,
    82,
  );
  assert.deepEqual(resBoth.fullExit, { price: 98, reason: 'sl' });
  assert.equal(resBoth.partialFills.length, 0);

  // Liquidation takes precedence over SL
  const barLiq: OhlcBar = { time: 2600, open: 99, high: 100, low: 80, close: 85 };
  const resLiq = evalBarExits(
    { side: 'long', entryPrice: 100, sl: 98, tp: 0, tpTargets: targets },
    barLiq,
    82,
  );
  assert.deepEqual(resLiq.fullExit, { price: 82, reason: 'liq' });

  // After TP1 is filled and SL moved to breakeven (100), next bar hits TP2 (104)
  const targetsAfterTp1: PaperTpTarget[] = [
    { ...targets[0], filled: true },
    targets[1],
  ];
  const barTp2: OhlcBar = { time: 2900, open: 102.2, high: 104.5, low: 101.8, close: 104.2 };
  const res2 = evalBarExits(
    { side: 'long', entryPrice: 100, sl: 100, tp: 0, tpTargets: targetsAfterTp1 },
    barTp2,
    82,
  );
  assert.equal(res2.fullExit, null);
  assert.equal(res2.partialFills.length, 1);
  assert.equal(res2.partialFills[0].targetId, 'tp2');
  assert.equal(res2.partialFills[0].price, 104);
});

test('calcTrailingStopUpdate: advances monotonically in favor of position and never widens', () => {
  // Long position with trailing distance $2, initial SL $98
  let sl = 98;
  // Bar high 101 => candidate 99 > 98 => advances to 99
  sl = calcTrailingStopUpdate('long', sl, 2, { time: 1, open: 100, high: 101, low: 99.5, close: 100.5 });
  approx(sl, 99);
  // Pullback bar high 100 => candidate 98 < 99 => stays at 99 (never widens)
  sl = calcTrailingStopUpdate('long', sl, 2, { time: 2, open: 100, high: 100, low: 99.2, close: 99.8 });
  approx(sl, 99);
  // Breakout bar high 105 => candidate 103 > 99 => advances to 103
  sl = calcTrailingStopUpdate('long', sl, 2, { time: 3, open: 100, high: 105, low: 100, close: 104 });
  approx(sl, 103);

  // Short position with trailing distance $2, initial SL $102
  let shortSl = 102;
  // Bar low 99 => candidate 101 < 102 => advances to 101
  shortSl = calcTrailingStopUpdate('short', shortSl, 2, { time: 1, open: 100, high: 100.5, low: 99, close: 99.5 });
  approx(shortSl, 101);
  // Bounce bar low 100 => candidate 102 > 101 => stays at 101 (never widens)
  shortSl = calcTrailingStopUpdate('short', shortSl, 2, { time: 2, open: 99.5, high: 100.8, low: 100, close: 100.2 });
  approx(shortSl, 101);
  // Breakdown bar low 95 => candidate 97 < 101 => advances to 97
  shortSl = calcTrailingStopUpdate('short', shortSl, 2, { time: 3, open: 100, high: 100, low: 95, close: 96 });
  approx(shortSl, 97);
});
