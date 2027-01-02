import assert from 'node:assert/strict';
import test from 'node:test';
import { isShortPosition } from '../src/utils/positionDirection.ts';

test('isShortPosition returns true for SHORT even when qty is positive', () => {
  assert.equal(isShortPosition({ position_side: 'SHORT', qty: 2.5 }), true);
  assert.equal(isShortPosition({ position_side: 'SHORT', qty: -2.5 }), true);
});

test('isShortPosition returns false for LONG even when qty is negative or positive', () => {
  assert.equal(isShortPosition({ position_side: 'LONG', qty: 2.5 }), false);
  assert.equal(isShortPosition({ position_side: 'LONG', qty: -2.5 }), false);
});

test('isShortPosition falls back to qty < 0 for BOTH', () => {
  assert.equal(isShortPosition({ position_side: 'BOTH', qty: -1.25 }), true);
  assert.equal(isShortPosition({ position_side: 'BOTH', qty: 1.25 }), false);
  assert.equal(isShortPosition({ position_side: 'BOTH', qty: 0 }), false);
});

test('isShortPosition handles lowercase and surrounding whitespace', () => {
  assert.equal(isShortPosition({ position_side: '  short ', qty: 1 }), true);
  assert.equal(isShortPosition({ position_side: ' long\t', qty: -1 }), false);
  assert.equal(isShortPosition({ position_side: ' both ', qty: -0.5 }), true);
  assert.equal(isShortPosition({ position_side: ' both ', qty: 0.5 }), false);
});

test('isShortPosition falls back to qty < 0 when position_side is empty', () => {
  assert.equal(isShortPosition({ position_side: '', qty: -0.1 }), true);
  assert.equal(isShortPosition({ position_side: '', qty: 0.1 }), false);
  assert.equal(isShortPosition({ position_side: '   ', qty: -0.1 }), true);
  assert.equal(isShortPosition({ position_side: '   ', qty: 0.1 }), false);
});
