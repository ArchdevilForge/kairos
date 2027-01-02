import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const CONTRACTS_DIR = path.resolve(
  REPO_ROOT,
  'internal/deskapi/testdata/contracts',
);

const REQUIRED_HTTP_ROUTES = [
  'GET /api/v1/health',
  'GET /api/v1/bootstrap',
  'GET /api/v1/market/bars',
  'GET /api/v1/traders',
  'GET /api/v1/traders/records',
  'POST /api/v1/traders/import',
  'DELETE /api/v1/traders/import/{id}',
  'GET /api/v1/replay/state',
  'GET /api/v1/drawings',
  'POST /api/v1/drawings',
  'PUT /api/v1/drawings/{id}',
  'DELETE /api/v1/drawings/{id}',
  'DELETE /api/v1/drawings',
  'GET /api/v1/screener',
  'GET /api/v1/watchlist',
  'PUT /api/v1/watchlist',
  'DELETE /api/v1/watchlist',
  'POST /api/v1/account/sync',
  'GET /api/v1/stats',
  'PUT /api/v1/settings',
  'POST /api/v1/system/wake',
];

const REQUIRED_WS_EVENTS = [
  'subscribed',
  'ticker',
  'kline',
  'bars_updated',
  'pulse',
  'anomaly',
  'notice',
  'account_updated',
  'catalog_updated',
  'error',
];

function readJSON(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing golden contract fixture: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function assertRuntimeContracts(httpContracts, wsContracts, deskReady) {
  // 1. All active HTTP routes must be present.
  for (const route of REQUIRED_HTTP_ROUTES) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(httpContracts, route),
      `Missing HTTP contract fixture for route: ${route}`,
    );
  }

  // 2. All emitted WS frames must be present, and unemitted ticket_updated must be absent.
  for (const evType of REQUIRED_WS_EVENTS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(wsContracts, evType),
      `Missing WS contract fixture for event: ${evType}`,
    );
    assert.equal(wsContracts[evType].type, evType);
  }
  assert.ok(
    !Object.prototype.hasOwnProperty.call(wsContracts, 'ticket_updated'),
    'Unexpected unemitted ticket_updated in WS fixtures',
  );

  // 3. Verify the four resolved wire contract invariants explicitly.
  const bootstrap = httpContracts['GET /api/v1/bootstrap'];
  assert.ok(Array.isArray(bootstrap.unplanned_trades) && bootstrap.unplanned_trades.length > 0, 'bootstrap.unplanned_trades must be non-empty');
  for (const trade of bootstrap.unplanned_trades) {
    assert.equal(typeof trade.exchange, 'string', 'SyncedTrade.exchange must be a string');
    assert.ok(trade.exchange.length > 0, 'SyncedTrade.exchange must be non-empty');
    assert.ok(!('review' in trade), 'SyncedTrade must not contain unemitted review field');
  }
  assert.ok(Array.isArray(bootstrap.open_positions) && bootstrap.open_positions.length > 0, 'bootstrap.open_positions must be non-empty');
  for (const pos of bootstrap.open_positions) {
    assert.ok(!('review' in pos), 'PositionSnapshot must not contain unemitted review field');
  }
  for (const bundle of bootstrap.tickets ?? []) {
    assert.ok(!('review' in bundle), 'TicketBundle must not contain unemitted review field');
  }

  // subscribed.subs invariant
  const sub = wsContracts.subscribed;
  assert.ok(Array.isArray(sub.subs) && sub.subs.length > 0, 'WS subscribed.subs must be a non-empty array');
  assert.equal(typeof sub.subs[0].symbol, 'string', 'WS subscribed.subs[0].symbol must be a string');
  assert.ok(Array.isArray(sub.subs[0].tfs), 'WS subscribed.subs[0].tfs must be an array');

  // 4. Verify KAIROSD_DESK_READY handshake payload.
  assert.equal(typeof deskReady.url, 'string', 'KAIROSD_DESK_READY.url must be string');
  assert.ok(deskReady.url.startsWith('http://'), 'KAIROSD_DESK_READY.url must start with http://');
  assert.equal(typeof deskReady.ws_url, 'string', 'KAIROSD_DESK_READY.ws_url must be string');
  assert.ok(deskReady.ws_url.startsWith('ws://'), 'KAIROSD_DESK_READY.ws_url must start with ws://');
  assert.equal(typeof deskReady.token, 'string', 'KAIROSD_DESK_READY.token must be string');
  assert.ok(deskReady.token.length >= 16, 'KAIROSD_DESK_READY.token must be non-empty');

  // 5. Verify desktop/src/types/kairos.ts does not re-introduce dead ticket_updated or review fields.
  const kairosTypesSrc = fs.readFileSync(
    path.join(DESKTOP_ROOT, 'src/types/kairos.ts'),
    'utf8',
  );
  assert.ok(
    !kairosTypesSrc.includes("type: 'ticket_updated'"),
    'desktop/src/types/kairos.ts must not declare unemitted ticket_updated WsEvent',
  );
}

function runStrictTypeScriptCheck(httpContracts, wsContracts, deskReady) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-contract-tsc-'));
  try {
    const kairosTypesPath = path
      .relative(tmpDir, path.join(DESKTOP_ROOT, 'src/types/kairos.ts'))
      .replace(/\\/g, '/');

    const wsConstLines = REQUIRED_WS_EVENTS.map((evType) => {
      const safeName = evType.replace(/[^a-zA-Z0-9_]/g, '_');
      return `const _ws_${safeName} = ${JSON.stringify(wsContracts[evType], null, 2)} satisfies WsEvent;`;
    }).join('\n');

    const checkTs = `
import type {
  AccountSyncResponse,
  BootstrapPayload,
  ChartDrawingItem,
  ImportTraderResponse,
  MarketBarsResponse,
  ReplayStateResponse,
  ScreenerResponse,
  StatsPayload,
  TraderListResponse,
  TraderRecordsResponse,
  WatchlistItem,
  WsEvent,
} from '${kairosTypesPath}';

const _health = ${JSON.stringify(httpContracts['GET /api/v1/health'], null, 2)} satisfies { ok: boolean; ts: number };
const _bootstrap = ${JSON.stringify(httpContracts['GET /api/v1/bootstrap'], null, 2)} satisfies BootstrapPayload;
const _marketBars = ${JSON.stringify(httpContracts['GET /api/v1/market/bars'], null, 2)} satisfies MarketBarsResponse;
const _traders = ${JSON.stringify(httpContracts['GET /api/v1/traders'], null, 2)} satisfies TraderListResponse;
const _traderRecords = ${JSON.stringify(httpContracts['GET /api/v1/traders/records'], null, 2)} satisfies TraderRecordsResponse;
const _importTrader = ${JSON.stringify(httpContracts['POST /api/v1/traders/import'], null, 2)} satisfies ImportTraderResponse;
const _deleteTrader = ${JSON.stringify(httpContracts['DELETE /api/v1/traders/import/{id}'], null, 2)} satisfies { ok: boolean; id: string };
const _replayState = ${JSON.stringify(httpContracts['GET /api/v1/replay/state'], null, 2)} satisfies ReplayStateResponse;
const _listDrawings = ${JSON.stringify(httpContracts['GET /api/v1/drawings'], null, 2)} satisfies ChartDrawingItem[];
const _createDrawing = ${JSON.stringify(httpContracts['POST /api/v1/drawings'], null, 2)} satisfies ChartDrawingItem;
const _updateDrawing = ${JSON.stringify(httpContracts['PUT /api/v1/drawings/{id}'], null, 2)} satisfies ChartDrawingItem;
const _deleteDrawing = ${JSON.stringify(httpContracts['DELETE /api/v1/drawings/{id}'], null, 2)} satisfies { status: 204 };
const _deleteDrawings = ${JSON.stringify(httpContracts['DELETE /api/v1/drawings'], null, 2)} satisfies { status: 204 };
const _screener = ${JSON.stringify(httpContracts['GET /api/v1/screener'], null, 2)} satisfies ScreenerResponse;
const _listWatchlist = ${JSON.stringify(httpContracts['GET /api/v1/watchlist'], null, 2)} satisfies { items: WatchlistItem[] };
const _upsertWatchlist = ${JSON.stringify(httpContracts['PUT /api/v1/watchlist'], null, 2)} satisfies { item: WatchlistItem };
const _deleteWatchlist = ${JSON.stringify(httpContracts['DELETE /api/v1/watchlist'], null, 2)} satisfies { ok: boolean };
const _accountSync = ${JSON.stringify(httpContracts['POST /api/v1/account/sync'], null, 2)} satisfies AccountSyncResponse;
const _stats = ${JSON.stringify(httpContracts['GET /api/v1/stats'], null, 2)} satisfies StatsPayload;
const _settings = ${JSON.stringify(httpContracts['PUT /api/v1/settings'], null, 2)} satisfies { ok: boolean };
const _wake = ${JSON.stringify(httpContracts['POST /api/v1/system/wake'], null, 2)} satisfies { ok: boolean };
const _deskReady = ${JSON.stringify(deskReady, null, 2)} satisfies { url: string; ws_url: string; token: string };

${wsConstLines}

void [
  _health, _bootstrap, _marketBars, _traders, _traderRecords,
  _importTrader, _deleteTrader, _replayState, _listDrawings,
  _createDrawing, _updateDrawing, _deleteDrawing, _deleteDrawings,
  _screener, _listWatchlist, _upsertWatchlist, _deleteWatchlist,
  _accountSync, _stats, _settings, _wake, _deskReady,
  ${REQUIRED_WS_EVENTS.map((t) => `_ws_${t.replace(/[^a-zA-Z0-9_]/g, '_')}`).join(', ')}
];
`;

    const checkFile = path.join(tmpDir, 'contract-check.ts');
    const tsconfigFile = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(checkFile, checkTs, 'utf8');
    fs.writeFileSync(
      tsconfigFile,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            jsx: 'react-jsx',
            strict: true,
            skipLibCheck: true,
          },
          files: [checkFile],
        },
        null,
        2,
      ),
      'utf8',
    );

    const tscBin = path.join(
      DESKTOP_ROOT,
      'node_modules/.bin',
      process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
    );
    execFileSync(tscBin, ['--project', tsconfigFile, '--noEmit', '--pretty', 'false'], {
      cwd: DESKTOP_ROOT,
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const httpContracts = readJSON(path.join(CONTRACTS_DIR, 'http_contracts.json'));
  const wsContracts = readJSON(path.join(CONTRACTS_DIR, 'ws_contracts.json'));
  const deskReady = readJSON(path.join(CONTRACTS_DIR, 'desk_ready.json'));

  assertRuntimeContracts(httpContracts, wsContracts, deskReady);
  runStrictTypeScriptCheck(httpContracts, wsContracts, deskReady);

  console.log(
    `verify-contracts OK: verified ${REQUIRED_HTTP_ROUTES.length} HTTP routes, ${REQUIRED_WS_EVENTS.length} WS event frames, and KAIROSD_DESK_READY against desktop/src/types/kairos.ts.`,
  );
}

main();
