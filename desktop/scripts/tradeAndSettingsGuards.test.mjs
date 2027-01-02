import assert from 'node:assert/strict';
import test from 'node:test';
import { isSettingsFormDirty } from '../src/utils/settingsDirty.ts';
import {
  isPricePickActive,
  resolvePickTargetAfterPick,
  togglePickTarget,
  validateSlDirection,
  validateSlTpDirection,
  validateTpDirection,
} from '../src/utils/trainTradeGuards.ts';

test('validateSlDirection and validateTpDirection enforce long position bounds', () => {
  const mark = 100;

  assert.equal(validateSlDirection('long', 95, mark), null);
  assert.equal(validateSlDirection('long', 100, mark), 'train.err.invalidSlLong');
  assert.equal(validateSlDirection('long', 105, mark), 'train.err.invalidSlLong');

  assert.equal(validateTpDirection('long', 110, mark), null);
  assert.equal(validateTpDirection('long', 100, mark), 'train.err.invalidTpLong');
  assert.equal(validateTpDirection('long', 95, mark), 'train.err.invalidTpLong');

  assert.equal(validateSlTpDirection('long', 95, 110, mark), null);
  assert.equal(validateSlTpDirection('long', 101, 110, mark), 'train.err.invalidSlLong');
  assert.equal(validateSlTpDirection('long', 95, 99, mark), 'train.err.invalidTpLong');
});

test('validateSlDirection and validateTpDirection enforce short position bounds', () => {
  const mark = 100;

  assert.equal(validateSlDirection('short', 105, mark), null);
  assert.equal(validateSlDirection('short', 100, mark), 'train.err.invalidSlShort');
  assert.equal(validateSlDirection('short', 95, mark), 'train.err.invalidSlShort');

  assert.equal(validateTpDirection('short', 90, mark), null);
  assert.equal(validateTpDirection('short', 100, mark), 'train.err.invalidTpShort');
  assert.equal(validateTpDirection('short', 105, mark), 'train.err.invalidTpShort');

  assert.equal(validateSlTpDirection('short', 105, 90, mark), null);
  assert.equal(validateSlTpDirection('short', 99, 90, mark), 'train.err.invalidSlShort');
  assert.equal(validateSlTpDirection('short', 105, 101, mark), 'train.err.invalidTpShort');
});

test('SL/TP direction validation allows cleared (0 / NaN) values without error', () => {
  assert.equal(validateSlDirection('long', 0, 100), null);
  assert.equal(validateSlDirection('short', Number.NaN, 100), null);
  assert.equal(validateTpDirection('long', 0, 100), null);
  assert.equal(validateTpDirection('short', Number.NaN, 100), null);
  assert.equal(validateSlTpDirection('long', 0, 0, 100), null);
});

test('opt-in pickTarget transitions arm, switch, toggle off, and reset to none', () => {
  let target = 'none';
  assert.equal(isPricePickActive('none', target), false);

  target = togglePickTarget(target, 'sl');
  assert.equal(target, 'sl');
  assert.equal(isPricePickActive('none', target), true);
  assert.equal(isPricePickActive('hline', target), false);

  // Clicking SL again disarms back to none
  target = togglePickTarget(target, 'sl');
  assert.equal(target, 'none');
  assert.equal(isPricePickActive('none', target), false);

  // Switching directly from SL to TP and disarming TP
  target = togglePickTarget('sl', 'tp');
  assert.equal(target, 'tp');
  assert.equal(togglePickTarget(target, 'tp'), 'none');

  // After a chart price pick, target resets to none
  assert.equal(resolvePickTargetAfterPick(), 'none');
});

test('isSettingsFormDirty detects edits across editable fields and credentials', () => {
  const initial = {
    marketExchange: 'bybit',
    accountExchange: 'bybit',
    timezone: 'Asia/Shanghai',
    proxyUrl: 'http://127.0.0.1:7897',
  };
  const clean = {
    ...initial,
    apiKey: '',
    apiSecret: '',
    apiPassphrase: '',
  };

  assert.equal(isSettingsFormDirty(initial, clean), false);
  assert.equal(
    isSettingsFormDirty(initial, {
      ...clean,
      timezone: '  Asia/Shanghai  ',
      proxyUrl: ' http://127.0.0.1:7897 ',
      apiKey: '   ',
    }),
    false,
  );

  assert.equal(isSettingsFormDirty(initial, { ...clean, marketExchange: 'binance' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, accountExchange: 'okx' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, timezone: 'UTC' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, proxyUrl: '' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, apiKey: 'my-key' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, apiSecret: 'my-secret' }), true);
  assert.equal(isSettingsFormDirty(initial, { ...clean, apiPassphrase: 'pass' }), true);
});
