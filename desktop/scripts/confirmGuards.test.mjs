import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIRM_ARM_TIMEOUT_MS,
  isSettingsFormDirty,
  resolveDirtyCloseAction,
  stepTwoStepConfirm,
} from '../src/utils/confirmGuards.ts';

const BASE_INITIAL = {
  marketExchange: 'bybit',
  accountExchange: 'bybit',
  timezone: 'Asia/Shanghai',
  proxyUrl: 'http://127.0.0.1:7897',
};

const BASE_CURRENT = {
  ...BASE_INITIAL,
  apiKey: '',
  apiSecret: '',
  apiPassphrase: '',
};

test('stepTwoStepConfirm arms on first click and executes+disarms on second click', () => {
  const first = stepTwoStepConfirm(false);
  assert.deepEqual(first, { nextArmed: true, shouldExecute: false });

  const second = stepTwoStepConfirm(first.nextArmed);
  assert.deepEqual(second, { nextArmed: false, shouldExecute: true });

  // After executing, another click must arm again rather than executing immediately.
  const third = stepTwoStepConfirm(second.nextArmed);
  assert.deepEqual(third, { nextArmed: true, shouldExecute: false });
  assert.ok(CONFIRM_ARM_TIMEOUT_MS > 0);
});

test('isSettingsFormDirty returns false when all fields match initial values', () => {
  assert.equal(isSettingsFormDirty(BASE_CURRENT, BASE_INITIAL), false);
});

test('isSettingsFormDirty ignores leading/trailing whitespace on text and empty credentials', () => {
  assert.equal(
    isSettingsFormDirty(
      {
        ...BASE_CURRENT,
        timezone: '  Asia/Shanghai  ',
        proxyUrl: '  http://127.0.0.1:7897  ',
        apiKey: '   ',
        apiSecret: '\t',
        apiPassphrase: '  \n ',
      },
      BASE_INITIAL,
    ),
    false,
  );
});

test('isSettingsFormDirty detects marketExchange, accountExchange, timezone, and proxyUrl edits', () => {
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, marketExchange: 'binance' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, accountExchange: 'okx' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, timezone: 'UTC' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, proxyUrl: 'socks5://127.0.0.1:1080' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, proxyUrl: '' }, BASE_INITIAL),
    true,
  );
});

test('isSettingsFormDirty detects non-empty credential inputs including OKX passphrase', () => {
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, apiKey: 'my-key' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, apiSecret: 'my-secret' }, BASE_INITIAL),
    true,
  );
  assert.equal(
    isSettingsFormDirty({ ...BASE_CURRENT, apiPassphrase: 'my-pass' }, BASE_INITIAL),
    true,
  );
});

test('resolveDirtyCloseAction closes immediately when clean and prompts when dirty', () => {
  assert.equal(resolveDirtyCloseAction(false), 'close');
  assert.equal(resolveDirtyCloseAction(true), 'prompt');
});
