import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { THEME_OPTIONS } from '../src/utils/themes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CSS_PATH = path.resolve(__dirname, '../src/styles/theme.css');

function extractRuleBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  assert.ok(match, `Expected CSS block matching ${selectorPattern}`);
  return match[1];
}

function parseCustomProperties(blockBody) {
  const props = new Map();
  for (const line of blockBody.split('\n')) {
    const m = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i);
    if (m) {
      props.set(m[1], m[2].trim());
    }
  }
  return props;
}

test('all 10 theme blocks define immutable green/red palette tokens without circular references', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.equal(THEME_OPTIONS.length, 10, 'expected 10 themes in THEME_OPTIONS');

  const requiredPaletteTokens = [
    '--palette-green',
    '--palette-green-text',
    '--palette-green-soft',
    '--palette-red',
    '--palette-red-text',
    '--palette-red-soft',
  ];

  for (const option of THEME_OPTIONS) {
    const escaped = option.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockBody = extractRuleBlock(
      css,
      new RegExp(`\\[data-theme="${escaped}"\\]\\s*\\{([\\s\\S]*?)\\}`),
    );
    const props = parseCustomProperties(blockBody);

    for (const token of requiredPaletteTokens) {
      const val = props.get(token);
      assert.ok(val, `Theme "${option.id}" missing ${token}`);
      assert.equal(
        val.includes('var('),
        false,
        `Theme "${option.id}" ${token} must be an immutable color value, got: ${val}`,
      );
    }

    assert.equal(
      props.has('--candle-bull'),
      false,
      `Theme "${option.id}" should not hardcode --candle-bull directly`,
    );
    assert.equal(
      props.has('--candle-bear'),
      false,
      `Theme "${option.id}" should not hardcode --candle-bear directly`,
    );
  }
});

test('semantic polarity mappings swap all 6 bull/bear/PnL tokens cleanly without cycles', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');

  const defaultBody = extractRuleBlock(css, /:root,\s*\[data-theme\]\s*\{([\s\S]*?)\}/);
  const defaultProps = parseCustomProperties(defaultBody);
  assert.equal(defaultProps.get('--candle-bull'), 'var(--palette-green)');
  assert.equal(defaultProps.get('--pnl-pos'), 'var(--palette-green-text)');
  assert.equal(defaultProps.get('--candle-bull-soft'), 'var(--palette-green-soft)');
  assert.equal(defaultProps.get('--candle-bear'), 'var(--palette-red)');
  assert.equal(defaultProps.get('--pnl-neg'), 'var(--palette-red-text)');
  assert.equal(defaultProps.get('--candle-bear-soft'), 'var(--palette-red-soft)');

  const redUpBody = extractRuleBlock(
    css,
    /:root\[data-candle-polarity="red-up"\],\s*\[data-candle-polarity="red-up"\],\s*\[data-candle-polarity="red-up"\]\s*\[data-theme\]\s*\{([\s\S]*?)\}/,
  );
  const redUpProps = parseCustomProperties(redUpBody);
  assert.equal(redUpProps.get('--candle-bull'), 'var(--palette-red)');
  assert.equal(redUpProps.get('--pnl-pos'), 'var(--palette-red-text)');
  assert.equal(redUpProps.get('--candle-bull-soft'), 'var(--palette-red-soft)');
  assert.equal(redUpProps.get('--candle-bear'), 'var(--palette-green)');
  assert.equal(redUpProps.get('--pnl-neg'), 'var(--palette-green-text)');
  assert.equal(redUpProps.get('--candle-bear-soft'), 'var(--palette-green-soft)');
});
