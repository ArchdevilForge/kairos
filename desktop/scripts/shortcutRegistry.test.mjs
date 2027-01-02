import assert from 'node:assert/strict';
import test from 'node:test';
import { shellEn, shellZh } from '../src/i18n/slices/shell.ts';
import {
  SHORTCUT_REGISTRY,
  SHORTCUT_SCOPE_META,
  SHORTCUT_SCOPES,
  expandComboSignatures,
  getShortcutBadge,
  getShortcutById,
  getShortcutHelpGroups,
  matchesModalBlockedShortcut,
  matchesShortcutCombo,
  matchesShortcutDefinition,
} from '../src/utils/shortcutRegistry.ts';

function makeKeyEvent(overrides = {}) {
  return {
    key: '',
    code: '',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

test('every registered shortcut and scope has valid non-empty zh and en translation keys', () => {
  for (const scope of SHORTCUT_SCOPES) {
    const meta = SHORTCUT_SCOPE_META[scope];
    assert.ok(meta, `missing scope meta for ${scope}`);
    for (const key of [meta.groupTitleKey, meta.filterLabelKey]) {
      assert.equal(typeof shellZh[key], 'string', `missing zh key: ${key}`);
      assert.ok(shellZh[key].trim().length > 0, `empty zh value for: ${key}`);
      assert.equal(typeof shellEn[key], 'string', `missing en key: ${key}`);
      assert.ok(shellEn[key].trim().length > 0, `empty en value for: ${key}`);
    }
  }

  for (const def of SHORTCUT_REGISTRY) {
    const key = def.labelKey;
    assert.equal(typeof shellZh[key], 'string', `missing zh labelKey for ${def.id}: ${key}`);
    assert.ok(shellZh[key].trim().length > 0, `empty zh label for ${def.id}: ${key}`);
    assert.equal(typeof shellEn[key], 'string', `missing en labelKey for ${def.id}: ${key}`);
    assert.ok(shellEn[key].trim().length > 0, `empty en label for ${def.id}: ${key}`);
  }
});

test('no duplicate shortcut ids exist and no duplicate key combos exist within the same scope', () => {
  const seenIds = new Set();
  const seenScopeCombos = new Map();

  for (const def of SHORTCUT_REGISTRY) {
    assert.equal(seenIds.has(def.id), false, `duplicate shortcut id: ${def.id}`);
    seenIds.add(def.id);
    assert.ok(def.combos.length > 0, `shortcut ${def.id} must declare at least one combo`);

    for (const combo of def.combos) {
      const sigs = expandComboSignatures(combo);
      for (const sig of sigs) {
        const scopedKey = `${def.scope}::${sig}`;
        assert.equal(
          seenScopeCombos.has(scopedKey),
          false,
          `duplicate key combo ${sig} in scope ${def.scope}: ${seenScopeCombos.get(scopedKey)} vs ${def.id}`,
        );
        seenScopeCombos.set(scopedKey, def.id);
      }
    }
  }
});

test('help groups cover every registered shortcut with keycaps and include all 5 scopes', () => {
  const groups = getShortcutHelpGroups();
  assert.deepEqual(
    groups.map((g) => g.scope),
    ['global', 'watch', 'chart', 'review', 'train'],
  );

  const coveredIds = new Set();
  for (const group of groups) {
    assert.ok(group.rows.length > 0, `empty help group for ${group.scope}`);
    for (const row of group.rows) {
      assert.ok(row.keyCaps.length > 0, `help row ${row.id} has no keyCaps`);
      for (const id of row.shortcutIds) {
        coveredIds.add(id);
      }
    }
  }

  for (const def of SHORTCUT_REGISTRY) {
    assert.ok(coveredIds.has(def.id), `shortcut ${def.id} missing from getShortcutHelpGroups()`);
  }

  // Verify the 3 Watch tab shortcuts and new Train shortcuts are present.
  for (const requiredId of [
    'global.zoomIn',
    'global.zoomOut',
    'global.zoomReset',
    'watch.tabSwitch',
    'watch.tabClose',
    'watch.tabReopen',
    'review.actBefore',
    'review.actDuring',
    'review.actReveal',
    'review.jumpEntry',
    'review.jumpExit',
    'review.resetRange',
    'review.toggleRail',
    'review.nextRecord',
    'review.prevRecord',
    'train.playPause',
    'train.stepBack',
    'train.stepN',
    'train.stepOne',
    'train.randomSession',
  ]) {
    assert.ok(getShortcutById(requiredId), `missing required shortcut ${requiredId}`);
  }

  assert.equal(getShortcutBadge('watch.split'), 'S');
  assert.equal(getShortcutBadge('global.help'), '?');
});

test('Train playPause matches both Space and P, and Shift+ArrowRight is distinct from ArrowRight', () => {
  const playPause = getShortcutById('train.playPause');
  const stepBack = getShortcutById('train.stepBack');
  const stepN = getShortcutById('train.stepN');
  const stepOne = getShortcutById('train.stepOne');

  assert.ok(playPause && stepBack && stepN && stepOne);

  assert.equal(matchesShortcutDefinition(makeKeyEvent({ key: 'ArrowLeft' }), stepBack), true);
  assert.equal(
    matchesShortcutDefinition(makeKeyEvent({ key: 'ArrowLeft', shiftKey: true }), stepBack),
    false,
  );

  assert.equal(
    matchesShortcutDefinition(makeKeyEvent({ code: 'Space', key: ' ' }), playPause),
    true,
  );
  assert.equal(matchesShortcutDefinition(makeKeyEvent({ key: 'p' }), playPause), true);
  assert.equal(matchesShortcutDefinition(makeKeyEvent({ key: 'P' }), playPause), true);
  assert.equal(
    matchesShortcutDefinition(makeKeyEvent({ key: 'p', ctrlKey: true }), playPause),
    false,
  );

  const plainRight = makeKeyEvent({ key: 'ArrowRight' });
  const shiftRight = makeKeyEvent({ key: 'ArrowRight', shiftKey: true });

  assert.equal(matchesShortcutDefinition(plainRight, stepN), true);
  assert.equal(matchesShortcutDefinition(shiftRight, stepN), false);
  assert.equal(matchesShortcutDefinition(shiftRight, stepOne), true);
  assert.equal(matchesShortcutDefinition(plainRight, stepOne), false);
});

test('matchesModalBlockedShortcut blocks all workspace keys including previously missed Train/Review/Tab keys', () => {
  const shouldBlock = [
    makeKeyEvent({ key: 'l' }),
    makeKeyEvent({ key: 'c' }),
    makeKeyEvent({ key: 'h' }),
    makeKeyEvent({ key: 't' }),
    makeKeyEvent({ key: 'p' }),
    makeKeyEvent({ key: 'f' }),
    makeKeyEvent({ key: 'b' }),
    makeKeyEvent({ key: 'B', shiftKey: true }),
    makeKeyEvent({ key: '[' }),
    makeKeyEvent({ code: 'Space', key: ' ' }),
    makeKeyEvent({ key: 'ArrowRight' }),
    makeKeyEvent({ key: 'ArrowRight', shiftKey: true }),
    makeKeyEvent({ key: 'ArrowLeft' }),
    makeKeyEvent({ key: 'ArrowUp' }),
    makeKeyEvent({ key: 'ArrowDown' }),
    makeKeyEvent({ key: 's' }),
    makeKeyEvent({ key: 'm' }),
    makeKeyEvent({ key: 'j' }),
    makeKeyEvent({ key: 'k' }),
    makeKeyEvent({ key: '1' }),
    makeKeyEvent({ key: '5' }),
    makeKeyEvent({ key: '1', altKey: true }),
    makeKeyEvent({ key: 'w', altKey: true }),
    makeKeyEvent({ key: 'T', ctrlKey: true, shiftKey: true }),
    makeKeyEvent({ key: 'Delete' }),
  ];

  for (const ev of shouldBlock) {
    assert.equal(
      matchesModalBlockedShortcut(ev),
      true,
      `expected modal blocker to block ${JSON.stringify(ev)}`,
    );
  }

  const shouldNotBlock = [
    makeKeyEvent({ key: 'k', metaKey: true }),
    makeKeyEvent({ key: 'k', ctrlKey: true }),
    makeKeyEvent({ key: '?', shiftKey: true }),
    makeKeyEvent({ key: 'Escape' }),
    makeKeyEvent({ key: '=', metaKey: true }),
    makeKeyEvent({ key: '-', ctrlKey: true }),
    makeKeyEvent({ key: '0', metaKey: true }),
    makeKeyEvent({ key: 'Enter' }),
    makeKeyEvent({ key: 'Tab' }),
  ];

  for (const ev of shouldNotBlock) {
    assert.equal(
      matchesModalBlockedShortcut(ev),
      false,
      `expected modal blocker NOT to block ${JSON.stringify(ev)}`,
    );
  }
});

test('matchesShortcutCombo enforces modifier checks uniformly', () => {
  assert.equal(matchesShortcutCombo(makeKeyEvent({ key: 's' }), { key: 's' }), true);
  assert.equal(
    matchesShortcutCombo(makeKeyEvent({ key: 's', ctrlKey: true }), { key: 's' }),
    false,
  );
  assert.equal(
    matchesShortcutCombo(makeKeyEvent({ key: 's', shiftKey: true }), { key: 's' }),
    false,
  );
  assert.equal(
    matchesShortcutCombo(makeKeyEvent({ key: '?', shiftKey: true }), {
      key: '?',
      allowShift: true,
    }),
    true,
  );
  assert.equal(
    matchesShortcutCombo(makeKeyEvent({ key: '3', altKey: true }), {
      keyRange: ['1', '9'],
      alt: true,
    }),
    true,
  );
  assert.equal(
    matchesShortcutCombo(makeKeyEvent({ key: '3' }), {
      keyRange: ['1', '9'],
      alt: true,
    }),
    false,
  );
});
