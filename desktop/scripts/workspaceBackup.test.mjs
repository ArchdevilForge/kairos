import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKUP_LOCAL_STORAGE_KEYS,
  BACKUP_RESTORED_EVENT,
  applyLocalStorageBackup,
  buildWorkspaceBackupBundle,
  parseAndValidateWorkspaceBackup,
} from '../src/utils/workspaceBackup.ts';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('buildWorkspaceBackupBundle merges SQLite payload with all four localStorage keys and zero secrets', () => {
  const storage = createMemoryStorage({
    'kairos.review.studyNotes.v1': JSON.stringify({ d1: 'Good entry' }),
    'kairos.train.paperAccount.v1': JSON.stringify({ balance: 1050, closedTrades: [{ id: 'p1' }] }),
    'kairos.train.keyEvents.v1': JSON.stringify([{ id: 'ev1', label: 'CPI' }]),
    'kairos.desk.traderOverlay.v2': JSON.stringify({ enabled: true, selected: [{ id: 'tr1' }], seeded: true }),
    'kairos.desk.token': 'super-secret-token-must-not-export',
  });

  const sqliteExport = {
    schema_version: 1,
    exported_at: '2026-01-01T00:00:00Z',
    tables: {
      chart_drawings: [{ id: 1, symbol: 'BTC/USDT:USDT', kind: 'hline', points: [{ time: 1700000000, price: 65000 }], created_at: 1, updated_at: 1 }],
      imported_traders: [],
      trainer_sessions: [],
      trainer_attempts: [],
    },
    counts: { chart_drawings: 1, imported_traders: 0, trainer_sessions: 0, trainer_attempts: 0 },
  };

  const bundle = buildWorkspaceBackupBundle(sqliteExport, storage);
  const raw = JSON.stringify(bundle);
  assert.ok(!raw.includes('super-secret-token'));
  for (const key of BACKUP_LOCAL_STORAGE_KEYS) {
    assert.ok(key in bundle.local_storage, `missing key ${key}`);
  }

  const preview = parseAndValidateWorkspaceBackup(raw);
  assert.equal(preview.sqliteCounts.chart_drawings, 1);
  assert.equal(preview.localStorageCounts['kairos.review.studyNotes.v1'], 1);
  assert.equal(preview.localStorageCounts['kairos.train.keyEvents.v1'], 1);
  assert.equal(preview.localStorageCounts['kairos.desk.traderOverlay.v2'], 1);
});

test('parseAndValidateWorkspaceBackup rejects malformed JSON, bad schema version, and secret fields', () => {
  assert.throws(() => parseAndValidateWorkspaceBackup(''), /empty/i);
  assert.throws(() => parseAndValidateWorkspaceBackup('{bad'), /valid JSON/i);
  assert.throws(
    () => parseAndValidateWorkspaceBackup(JSON.stringify({ schema_version: 2, sqlite: {} })),
    /Unsupported backup schema_version/i,
  );
  assert.throws(
    () =>
      parseAndValidateWorkspaceBackup(
        JSON.stringify({
          schema_version: 1,
          api_secret: 'leaked',
          sqlite: { chart_drawings: [], imported_traders: [], trainer_sessions: [], trainer_attempts: [] },
        }),
      ),
    /credential field/i,
  );
});

test('applyLocalStorageBackup supports merge and replace modes and dispatches change events', () => {
  const storage = createMemoryStorage({
    'kairos.review.studyNotes.v1': JSON.stringify({ old: 'keep-in-merge' }),
    'kairos.train.keyEvents.v1': JSON.stringify([{ id: 'ev-existing', label: 'Existing' }]),
  });

  const events = [];
  const target = new EventTarget();
  for (const evtName of ['kairos-key-events-changed', 'kairos-trader-overlay-changed', BACKUP_RESTORED_EVENT]) {
    target.addEventListener(evtName, () => events.push(evtName));
  }

  // Merge mode preserves existing study note and existing key event while adding new ones.
  applyLocalStorageBackup(
    {
      'kairos.review.studyNotes.v1': { added: 'new-note' },
      'kairos.train.keyEvents.v1': [{ id: 'ev-new', label: 'New' }],
    },
    'merge',
    storage,
    target,
  );

  assert.deepEqual(JSON.parse(storage.getItem('kairos.review.studyNotes.v1')), {
    old: 'keep-in-merge',
    added: 'new-note',
  });
  assert.equal(JSON.parse(storage.getItem('kairos.train.keyEvents.v1')).length, 2);
  assert.deepEqual(events, [
    'kairos-key-events-changed',
    'kairos-trader-overlay-changed',
    BACKUP_RESTORED_EVENT,
  ]);

  // Replace mode clears keys omitted from backup and overwrites present ones.
  applyLocalStorageBackup(
    {
      'kairos.review.studyNotes.v1': { only: 'replaced' },
    },
    'replace',
    storage,
    target,
  );
  assert.deepEqual(JSON.parse(storage.getItem('kairos.review.studyNotes.v1')), {
    only: 'replaced',
  });
  assert.equal(storage.getItem('kairos.train.keyEvents.v1'), null);
});
