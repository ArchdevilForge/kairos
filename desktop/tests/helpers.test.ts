import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEVERAGE,
  DEFAULT_MAJOR_LEVERAGE,
  isMajorPerpSymbol,
  validatePaperOrderSizing,
} from '../src/utils/positionSizing.ts';
import {
  baseCoin,
  cleanSymbol,
  isSameBaseSymbol,
  shortTicker,
  stripQuote,
} from '../src/utils/symbols.ts';

test('validatePaperOrderSizing uses custom risk_config leverage caps for major and alt symbols', () => {
  const btcWithin = validatePaperOrderSizing({
    margin: 100,
    leverage: 12,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'BTC/USDT:USDT',
    maxMajorLeverage: 15,
    maxAltLeverage: 3,
  });
  assert.equal(btcWithin.ok, true);
  assert.equal(btcWithin.recommendedMaxLev, 15);
  assert.equal(btcWithin.exceedsRecommendedLev, false);

  const btcExceeds = validatePaperOrderSizing({
    margin: 100,
    leverage: 16,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'ETH/USDT:USDT',
    maxMajorLeverage: 15,
    maxAltLeverage: 3,
  });
  assert.equal(btcExceeds.ok, true);
  assert.equal(btcExceeds.recommendedMaxLev, 15);
  assert.equal(btcExceeds.exceedsRecommendedLev, true);

  const altExceeds = validatePaperOrderSizing({
    margin: 100,
    leverage: 4,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'SOL/USDT:USDT',
    maxMajorLeverage: 15,
    maxAltLeverage: 3,
  });
  assert.equal(altExceeds.ok, true);
  assert.equal(altExceeds.recommendedMaxLev, 3);
  assert.equal(altExceeds.exceedsRecommendedLev, true);
});

test('validatePaperOrderSizing falls back to 10 (major) and 5 (alt) when omitted or non-positive', () => {
  const majorOmitted = validatePaperOrderSizing({
    margin: 100,
    leverage: 10,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'BTC/USDT:USDT',
  });
  assert.equal(majorOmitted.recommendedMaxLev, DEFAULT_MAJOR_LEVERAGE);
  assert.equal(majorOmitted.recommendedMaxLev, 10);
  assert.equal(majorOmitted.exceedsRecommendedLev, false);

  const altOmitted = validatePaperOrderSizing({
    margin: 100,
    leverage: 6,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'SOL/USDT:USDT',
  });
  assert.equal(altOmitted.recommendedMaxLev, DEFAULT_LEVERAGE);
  assert.equal(altOmitted.recommendedMaxLev, 5);
  assert.equal(altOmitted.exceedsRecommendedLev, true);

  const zeroCaps = validatePaperOrderSizing({
    margin: 100,
    leverage: 11,
    availableMargin: 500,
    totalCapital: 1000,
    symbol: 'ETHUSDT',
    maxMajorLeverage: 0,
    maxAltLeverage: -2,
  });
  assert.equal(zeroCaps.recommendedMaxLev, 10);
  assert.equal(zeroCaps.exceedsRecommendedLev, true);
});

test('shared symbol helpers normalize perpetual and spot notations consistently', () => {
  assert.equal(cleanSymbol('BTC/USDT:USDT'), 'BTC/USDT');
  assert.equal(cleanSymbol('MARKET', 'All Market'), 'All Market');
  assert.equal(stripQuote('SOL/USDT:USDT'), 'SOL/USDT');
  assert.equal(shortTicker('ETH/USDT:USDT'), 'ETH');
  assert.equal(baseCoin('BTC/USDT:USDT'), 'BTC');
  assert.equal(baseCoin('DOGEUSDT'), 'DOGE');
  assert.equal(baseCoin('USDT'), 'USDT');
  assert.equal(isSameBaseSymbol('BTC/USDT:USDT', 'btc/usdt'), true);
  assert.equal(isSameBaseSymbol('BTC/USDT:USDT', 'ETH/USDT:USDT'), false);
  assert.equal(isMajorPerpSymbol('BTC/USDT:USDT'), true);
  assert.equal(isMajorPerpSymbol('ethusdt'), true);
  assert.equal(isMajorPerpSymbol('SOL/USDT:USDT'), false);
});
