import type {
  BackupExportResponse,
  BackupImportMode,
  BackupSqliteTables,
  BackupTableCounts,
} from '../types/kairos';

export const WORKSPACE_BACKUP_SCHEMA_VERSION = 1;
export const WORKSPACE_BACKUP_APP_ID = 'kairos-desk';
export const BACKUP_RESTORED_EVENT = 'kairos-backup-restored';

export const BACKUP_LOCAL_STORAGE_KEYS = [
  'kairos.review.studyNotes.v1',
  'kairos.train.paperAccount.v1',
  'kairos.train.keyEvents.v1',
  'kairos.desk.traderOverlay.v2',
] as const;

export type BackupLocalStorageKey = (typeof BACKUP_LOCAL_STORAGE_KEYS)[number];
export type BackupLocalStorageMap = Partial<Record<BackupLocalStorageKey, unknown>>;

export interface WorkspaceBackupBundle {
  schema_version: number;
  app: string;
  exported_at: string;
  sqlite: BackupSqliteTables;
  local_storage: BackupLocalStorageMap;
}

export interface WorkspaceBackupPreview {
  bundle: WorkspaceBackupBundle;
  exportedAt: string;
  sqliteCounts: BackupTableCounts;
  localStorageCounts: Record<BackupLocalStorageKey, number>;
  totalRecords: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'api_key',
  'apikey',
  'api_secret',
  'apisecret',
  'secret',
  'secret_key',
  'secretkey',
  'passphrase',
  'auth_token',
  'authtoken',
  'access_token',
  'accesstoken',
  'binance_api_key',
  'bybit_api_key',
  'okx_api_key',
  'okx_passphrase',
  'telegram_token',
  'desk_token',
  'private_key',
  'privatekey',
  'exchange_secrets',
]);

export function findForbiddenSecretKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenSecretKey(item);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.trim().toLowerCase())) {
        return k;
      }
      const hit = findForbiddenSecretKey(v);
      if (hit) return hit;
    }
  }
  return null;
}

function countLocalStorageEntry(key: BackupLocalStorageKey, value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (key === 'kairos.desk.traderOverlay.v2' && Array.isArray(obj.selected)) {
      return obj.selected.length;
    }
    if (key === 'kairos.train.paperAccount.v1') {
      const closed = Array.isArray(obj.closedTrades) ? obj.closedTrades.length : 0;
      const open = Array.isArray(obj.openPositions) ? obj.openPositions.length : 0;
      return Math.max(1, closed + open);
    }
    return Object.keys(obj).length;
  }
  if (typeof value === 'string') return value.trim().length > 0 ? 1 : 0;
  return 1;
}

/**
 * Reads the four user-authored renderer localStorage keys into a plain JSON-safe object.
 */
export function readUserLocalStorageBackup(storage: StorageLike | null | undefined): BackupLocalStorageMap {
  const out: BackupLocalStorageMap = {};
  if (!storage) return out;

  for (const key of BACKUP_LOCAL_STORAGE_KEYS) {
    try {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try {
        out[key] = JSON.parse(raw);
      } catch {
        out[key] = raw;
      }
    } catch {
      // Ignore storage read failure for individual key.
    }
  }
  return out;
}

/**
 * Combines the daemon SQLite backup export with the four user localStorage keys
 * into one versioned JSON backup bundle containing zero credential fields.
 */
export function buildWorkspaceBackupBundle(
  sqliteExport: BackupExportResponse,
  storage: StorageLike | null | undefined = typeof window !== 'undefined' ? window.localStorage : null,
): WorkspaceBackupBundle {
  const localStorageData = readUserLocalStorageBackup(storage);
  const bundle: WorkspaceBackupBundle = {
    schema_version: WORKSPACE_BACKUP_SCHEMA_VERSION,
    app: WORKSPACE_BACKUP_APP_ID,
    exported_at: sqliteExport.exported_at || new Date().toISOString(),
    sqlite: {
      chart_drawings: Array.isArray(sqliteExport.tables?.chart_drawings)
        ? sqliteExport.tables.chart_drawings
        : [],
      imported_traders: Array.isArray(sqliteExport.tables?.imported_traders)
        ? sqliteExport.tables.imported_traders
        : [],
      trainer_sessions: Array.isArray(sqliteExport.tables?.trainer_sessions)
        ? sqliteExport.tables.trainer_sessions
        : [],
      trainer_attempts: Array.isArray(sqliteExport.tables?.trainer_attempts)
        ? sqliteExport.tables.trainer_attempts
        : [],
    },
    local_storage: localStorageData,
  };

  const secretHit = findForbiddenSecretKey(bundle);
  if (secretHit) {
    throw new Error(`Refusing to export backup containing secret field: ${secretHit}`);
  }
  return bundle;
}

/**
 * Parses and validates a raw `.kairos-backup.json` string, returning preview counts
 * or throwing a descriptive error if malformed, unsupported, or containing secrets.
 */
export function parseAndValidateWorkspaceBackup(rawText: string): WorkspaceBackupPreview {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('Backup file is empty');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Backup file is not valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Backup payload must be a JSON object');
  }

  const secretHit = findForbiddenSecretKey(parsed);
  if (secretHit) {
    throw new Error(`Backup payload must not contain credential field "${secretHit}"`);
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== WORKSPACE_BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported backup schema_version: ${String(obj.schema_version ?? 'missing')} (expected ${WORKSPACE_BACKUP_SCHEMA_VERSION})`,
    );
  }

  const rawSqlite = obj.sqlite;
  if (!rawSqlite || typeof rawSqlite !== 'object' || Array.isArray(rawSqlite)) {
    throw new Error('Backup payload is missing the "sqlite" object');
  }
  const sqliteObj = rawSqlite as Record<string, unknown>;

  const requiredTables = [
    'chart_drawings',
    'imported_traders',
    'trainer_sessions',
    'trainer_attempts',
  ] as const;
  for (const tbl of requiredTables) {
    if (sqliteObj[tbl] !== undefined && !Array.isArray(sqliteObj[tbl])) {
      throw new Error(`Invalid backup table "${tbl}": expected an array`);
    }
  }

  const rawLocal = obj.local_storage;
  if (rawLocal !== undefined && (!rawLocal || typeof rawLocal !== 'object' || Array.isArray(rawLocal))) {
    throw new Error('Invalid backup "local_storage" field: expected an object');
  }

  const localObj = (rawLocal ?? {}) as Record<string, unknown>;
  const filteredLocal: BackupLocalStorageMap = {};
  const localStorageCounts = {} as Record<BackupLocalStorageKey, number>;

  for (const key of BACKUP_LOCAL_STORAGE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(localObj, key) && localObj[key] !== undefined) {
      filteredLocal[key] = localObj[key];
      localStorageCounts[key] = countLocalStorageEntry(key, localObj[key]);
    } else {
      localStorageCounts[key] = 0;
    }
  }

  const sqlite: BackupSqliteTables = {
    chart_drawings: (sqliteObj.chart_drawings as BackupSqliteTables['chart_drawings']) ?? [],
    imported_traders: (sqliteObj.imported_traders as BackupSqliteTables['imported_traders']) ?? [],
    trainer_sessions: (sqliteObj.trainer_sessions as BackupSqliteTables['trainer_sessions']) ?? [],
    trainer_attempts: (sqliteObj.trainer_attempts as BackupSqliteTables['trainer_attempts']) ?? [],
  };

  const sqliteCounts: BackupTableCounts = {
    chart_drawings: sqlite.chart_drawings.length,
    imported_traders: sqlite.imported_traders.length,
    trainer_sessions: sqlite.trainer_sessions.length,
    trainer_attempts: sqlite.trainer_attempts.length,
  };

  const totalRecords =
    sqliteCounts.chart_drawings +
    sqliteCounts.imported_traders +
    sqliteCounts.trainer_sessions +
    sqliteCounts.trainer_attempts +
    Object.values(localStorageCounts).reduce((sum, n) => sum + n, 0);

  return {
    bundle: {
      schema_version: WORKSPACE_BACKUP_SCHEMA_VERSION,
      app: typeof obj.app === 'string' && obj.app ? obj.app : WORKSPACE_BACKUP_APP_ID,
      exported_at: typeof obj.exported_at === 'string' ? obj.exported_at : '',
      sqlite,
      local_storage: filteredLocal,
    },
    exportedAt: typeof obj.exported_at === 'string' ? obj.exported_at : '',
    sqliteCounts,
    localStorageCounts,
    totalRecords,
  };
}

/**
 * Restores the four user localStorage keys according to the selected mode (`merge` or `replace`)
 * and dispatches custom change events so open workspaces update immediately.
 */
export function applyLocalStorageBackup(
  localStorageData: BackupLocalStorageMap,
  mode: BackupImportMode,
  storage: StorageLike | null | undefined = typeof window !== 'undefined' ? window.localStorage : null,
  dispatchTarget: EventTarget | null | undefined = typeof window !== 'undefined' ? window : null,
): void {
  if (!storage) return;

  for (const key of BACKUP_LOCAL_STORAGE_KEYS) {
    const hasValue =
      Object.prototype.hasOwnProperty.call(localStorageData, key) &&
      localStorageData[key] !== undefined;

    if (!hasValue) {
      if (mode === 'replace') {
        storage.removeItem(key);
      }
      continue;
    }

    const incoming = localStorageData[key];
    if (mode === 'merge') {
      const existingRaw = storage.getItem(key);
      if (existingRaw) {
        try {
          const existingParsed = JSON.parse(existingRaw);
          if (
            key === 'kairos.train.keyEvents.v1' &&
            Array.isArray(existingParsed) &&
            Array.isArray(incoming)
          ) {
            const byId = new Map<string, unknown>();
            for (const item of existingParsed) {
              if (item && typeof item === 'object' && 'id' in item) {
                byId.set(String((item as { id: unknown }).id), item);
              }
            }
            for (const item of incoming) {
              if (item && typeof item === 'object' && 'id' in item) {
                byId.set(String((item as { id: unknown }).id), item);
              }
            }
            storage.setItem(key, JSON.stringify(Array.from(byId.values())));
            continue;
          }
          if (
            key === 'kairos.review.studyNotes.v1' &&
            existingParsed &&
            typeof existingParsed === 'object' &&
            !Array.isArray(existingParsed) &&
            incoming &&
            typeof incoming === 'object' &&
            !Array.isArray(incoming)
          ) {
            storage.setItem(
              key,
              JSON.stringify({
                ...(existingParsed as Record<string, unknown>),
                ...(incoming as Record<string, unknown>),
              }),
            );
            continue;
          }
        } catch {
          // Fall through to overwrite this key.
        }
      }
    }

    const serialized = typeof incoming === 'string' ? incoming : JSON.stringify(incoming);
    storage.setItem(key, serialized);
  }

  if (dispatchTarget && typeof CustomEvent !== 'undefined') {
    dispatchTarget.dispatchEvent(new CustomEvent('kairos-key-events-changed'));
    const overlayRaw = storage.getItem('kairos.desk.traderOverlay.v2');
    let overlayDetail: unknown = null;
    if (overlayRaw) {
      try {
        overlayDetail = JSON.parse(overlayRaw);
      } catch {
        overlayDetail = null;
      }
    }
    dispatchTarget.dispatchEvent(
      new CustomEvent('kairos-trader-overlay-changed', { detail: overlayDetail }),
    );
    dispatchTarget.dispatchEvent(new CustomEvent(BACKUP_RESTORED_EVENT, { detail: { mode } }));
  }
}

export function buildBackupFilename(date: Date = new Date()): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    '-',
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join('');
  return `kairos-workspace-${stamp}.kairos-backup.json`;
}
