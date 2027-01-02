import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_DISPLAY_PREFS,
  applyDisplayPrefs,
  loadDisplayPrefs,
  sanitizeCandlePolarity,
  sanitizeDisplayPrefs,
  sanitizePriceScaleMode,
  saveDisplayPrefs,
  updateDisplayPrefs,
} from '../src/utils/displayPrefs.ts';

function withMockBrowserEnv(fn) {
  const storage = new Map();
  const events = [];
  const dataset = {};
  const styleProps = new Map();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;

  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  globalThis.window = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => storage.set(key, String(val)),
      removeItem: (key) => storage.delete(key),
    },
    dispatchEvent: (evt) => {
      events.push(evt);
      return true;
    },
  };
  globalThis.document = {
    documentElement: {
      dataset,
      style: {
        setProperty: (k, v) => styleProps.set(k, v),
      },
    },
  };

  try {
    return fn({ storage, events, dataset, styleProps });
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevCustomEvent === undefined) delete globalThis.CustomEvent;
    else globalThis.CustomEvent = prevCustomEvent;
  }
}

test('sanitizePriceScaleMode accepts valid modes and falls back to normal', () => {
  assert.equal(sanitizePriceScaleMode('normal'), 'normal');
  assert.equal(sanitizePriceScaleMode('log'), 'log');
  assert.equal(sanitizePriceScaleMode('percentage'), 'percentage');
  assert.equal(sanitizePriceScaleMode('indexedTo100'), 'normal');
  assert.equal(sanitizePriceScaleMode(null), 'normal');
  assert.equal(sanitizePriceScaleMode(123), 'normal');
});

test('sanitizeCandlePolarity accepts valid polarity values and falls back to green-up', () => {
  assert.equal(sanitizeCandlePolarity('green-up'), 'green-up');
  assert.equal(sanitizeCandlePolarity('red-up'), 'red-up');
  assert.equal(sanitizeCandlePolarity('blue-up'), 'green-up');
  assert.equal(sanitizeCandlePolarity(undefined), 'green-up');
});

test('sanitizeDisplayPrefs sanitizes invalid fields while keeping valid ones', () => {
  const result = sanitizeDisplayPrefs({
    uiScale: 1.25,
    chartFontSize: 999,
    showChartGrid: false,
    modalScale: 'wide',
    reducedMotion: 'yes',
    priceScaleMode: 'log',
    invertPriceScale: true,
    candlePolarity: 'red-up',
  });

  assert.deepEqual(result, {
    uiScale: 1.25,
    chartFontSize: DEFAULT_DISPLAY_PREFS.chartFontSize,
    showChartGrid: false,
    modalScale: 'wide',
    reducedMotion: DEFAULT_DISPLAY_PREFS.reducedMotion,
    priceScaleMode: 'log',
    invertPriceScale: true,
    candlePolarity: 'red-up',
  });
});

test('applyDisplayPrefs sets document.documentElement.dataset.candlePolarity', () => {
  withMockBrowserEnv(({ dataset, styleProps }) => {
    applyDisplayPrefs({
      ...DEFAULT_DISPLAY_PREFS,
      candlePolarity: 'red-up',
      modalScale: 'wide',
      reducedMotion: true,
      uiScale: 1.25,
    });
    assert.equal(dataset.candlePolarity, 'red-up');
    assert.equal(dataset.modalScale, 'wide');
    assert.equal(dataset.motion, 'reduced');
    assert.equal(styleProps.get('--kairos-ui-scale'), '1.25');

    applyDisplayPrefs({
      ...DEFAULT_DISPLAY_PREFS,
      candlePolarity: 'green-up',
    });
    assert.equal(dataset.candlePolarity, 'green-up');
  });
});

test('saveDisplayPrefs / updateDisplayPrefs / loadDisplayPrefs persist and restore scale and polarity', () => {
  withMockBrowserEnv(({ dataset, events }) => {
    saveDisplayPrefs({
      ...DEFAULT_DISPLAY_PREFS,
      priceScaleMode: 'percentage',
      invertPriceScale: true,
      candlePolarity: 'red-up',
    });

    assert.equal(dataset.candlePolarity, 'red-up');
    assert.equal(events.length, 1);

    const restored = loadDisplayPrefs();
    assert.equal(restored.priceScaleMode, 'percentage');
    assert.equal(restored.invertPriceScale, true);
    assert.equal(restored.candlePolarity, 'red-up');

    const patched = updateDisplayPrefs({
      priceScaleMode: 'log',
      invertPriceScale: false,
    });
    assert.equal(patched.priceScaleMode, 'log');
    assert.equal(patched.invertPriceScale, false);
    assert.equal(patched.candlePolarity, 'red-up');
    assert.equal(loadDisplayPrefs().priceScaleMode, 'log');
  });
});
