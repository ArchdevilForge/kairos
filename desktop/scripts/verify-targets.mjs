#!/usr/bin/env node
// Automated WCAG 2.2 SC 2.5.8 (24x24 CSS px minimum target size) verification
// across Watch, Review, and Train workspaces in headless Chrome via CDP.
// Zero external npm dependencies: uses Node 22 built-in http, WebSocket, fetch.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(DESKTOP_DIR, 'dist');
const SCREENSHOT_DIR = process.env.CAPTURE_SCREENSHOTS || '';
const VIEWPORTS = [
  { name: '1280x720', width: 1280, height: 720 },
  { name: '1440x900', width: 1440, height: 900 },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }

  // Fallback: check Playwright cache if present
  const pwDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    for (const entry of fs.readdirSync(pwDir)) {
      if (entry.startsWith('chromium-')) {
        const chromePath = path.join(pwDir, entry, 'chrome-linux', 'chrome');
        if (fs.existsSync(chromePath)) return chromePath;
      }
    }
  }

  throw new Error(
    'Could not locate Chrome/Chromium binary. Set CHROME_BIN or install google-chrome.',
  );
}

// ---------------------------------------------------------------------------
// Deterministic mock API fixtures
// ---------------------------------------------------------------------------

const NOW_SEC = Math.floor(Date.now() / 1000);
const NOW_MS = NOW_SEC * 1000;

function makeBars(symbol, tf, count = 220) {
  const tfSec =
    tf === '1m' ? 60 :
    tf === '5m' ? 300 :
    tf === '15m' ? 900 :
    tf === '1h' ? 3600 :
    tf === '4h' ? 14400 : 86400;
  const base =
    symbol.startsWith('ETH') ? 3200 :
    symbol.startsWith('SOL') ? 165 :
    symbol.startsWith('BNB') ? 610 : 84000;
  const start = Math.floor(NOW_SEC / tfSec) * tfSec - count * tfSec;
  const bars = [];
  let prev = base;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.14) * base * 0.008 + Math.cos(i * 0.05) * base * 0.004;
    const open = prev;
    const close = Math.max(base * 0.5, base + wave + ((i % 7) - 3) * base * 0.0008);
    const high = Math.max(open, close) + base * 0.0022;
    const low = Math.min(open, close) - base * 0.0021;
    bars.push({
      time: start + i * tfSec,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 120 + (i % 15) * 18,
      quote_vol: (120 + (i % 15) * 18) * close,
    });
    prev = close;
  }
  return bars;
}

const MOCK_TRADERS = [
  {
    id: 'imported:alpha-tape',
    source: 'imported',
    external_id: 'alpha-tape',
    nickname: 'AlphaTape',
    roi_30d: 42.5,
    pnl_30d: 18450,
    win_rate: 66.7,
    aum: 120000,
    mdd: 8.2,
    lead_days: 90,
    followers: 0,
    delivery_count: 6,
  },
  {
    id: 'binance:titan-lead',
    source: 'binance',
    external_id: 'titan-lead',
    nickname: 'TitanLead',
    roi_30d: 31.2,
    pnl_30d: 26800,
    win_rate: 61.5,
    aum: 410000,
    mdd: 11.4,
    lead_days: 145,
    followers: 812,
    delivery_count: 4,
  },
  {
    id: 'snapshot:macro-desk',
    source: 'snapshot',
    external_id: 'macro-desk',
    nickname: 'MacroDesk',
    roi_30d: 19.8,
    pnl_30d: 9120,
    win_rate: 58.0,
    aum: 95000,
    mdd: 6.5,
    lead_days: 60,
    followers: 240,
    snapshot: true,
    delivery_count: 3,
  },
];

function makeDeliveries(traderId, source) {
  const dayMs = 86400 * 1000;
  const specs = [
    { id: 'd1', symbol: 'BTC/USDT:USDT', side: 'long', daysAgo: 28, durH: 6, entry: 82400, exit: 84250, lev: 8, pnl: 1480, roi: 22.4 },
    { id: 'd2', symbol: 'ETH/USDT:USDT', side: 'short', daysAgo: 21, durH: 4, entry: 3320, exit: 3210, lev: 6, pnl: 920, roi: 19.8 },
    { id: 'd3', symbol: 'BTC/USDT:USDT', side: 'long', daysAgo: 14, durH: 8, entry: 83100, exit: 82650, lev: 5, pnl: -360, roi: -5.4 },
    { id: 'd4', symbol: 'SOL/USDT:USDT', side: 'long', daysAgo: 10, durH: 5, entry: 158.4, exit: 167.2, lev: 10, pnl: 2150, roi: 35.1 },
    { id: 'd5', symbol: 'BTC/USDT:USDT', side: 'short', daysAgo: 5, durH: 3, entry: 84900, exit: 83700, lev: 8, pnl: 1120, roi: 14.2 },
    { id: 'd6', symbol: 'BTC/USDT:USDT', side: 'long', daysAgo: 1, durH: 2, entry: 83500, exit: 84400, lev: 10, pnl: 890, roi: 11.6 },
  ];
  return specs.map((s) => {
    const closeTime = NOW_MS - s.daysAgo * dayMs;
    const openTime = closeTime - s.durH * 3600 * 1000;
    return {
      id: `${traderId}:${s.id}`,
      trader_id: traderId,
      trader_name: MOCK_TRADERS.find((t) => t.id === traderId)?.nickname ?? 'AlphaTape',
      source,
      symbol: s.symbol,
      side: s.side,
      open_time: openTime,
      close_time: closeTime,
      entry_price: s.entry,
      exit_price: s.exit,
      leverage: s.lev,
      size: 0.5,
      margin: 4000,
      realized_pnl: s.pnl,
      roi_pct: s.roi,
      status: 'closed',
    };
  });
}

const MOCK_BOOTSTRAP = {
  status: {
    exchange: 'binance',
    account_exchange: 'binance',
    symbols: ['BTC/USDT:USDT', 'ETH/USDT:USDT', 'SOL/USDT:USDT'],
    available_symbols: ['BTC/USDT:USDT', 'ETH/USDT:USDT', 'SOL/USDT:USDT', 'BNB/USDT:USDT'],
    symbol_catalog: [
      { symbol: 'BTC/USDT:USDT', symbol_type: 'perp', full_name: 'Bitcoin Perpetual' },
      { symbol: 'ETH/USDT:USDT', symbol_type: 'perp', full_name: 'Ethereum Perpetual' },
      { symbol: 'SOL/USDT:USDT', symbol_type: 'perp', full_name: 'Solana Perpetual' },
      { symbol: 'BNB/USDT:USDT', symbol_type: 'perp', full_name: 'BNB Perpetual' },
    ],
    timezone: 'UTC',
    in_live_window: true,
    window_start_hour: 0,
    window_end_hour: 24,
    pulse: {
      state: 'TRENDING_UP',
      direction: 'up',
      updated_at: NOW_SEC,
      data_ok: true,
      median_return_60s: 0.42,
      median_return_300s: 1.15,
      median_z_60s: 1.8,
      up_breadth_60s: 0.72,
      down_breadth_60s: 0.21,
      snapshot: {
        timestamp: NOW_SEC,
        universe_size: 48,
        eligible_symbols: 48,
        valid_symbols: 48,
        valid_symbols_300s: 48,
        valid_z_symbols: 48,
        z_usable: true,
        fresh_ratio: 1,
        median_return_60s: 0.42,
        median_return_180s: 0.85,
        median_return_300s: 1.15,
        median_z_60s: 1.8,
        up_breadth_60s: 0.72,
        down_breadth_60s: 0.21,
        advancers: 34,
        decliners: 10,
        neutral: 4,
        btc_return_60s: 0.35,
        eth_return_60s: 0.51,
        leaders: [
          { symbol: 'SOL/USDT:USDT', return_pct: 4.82, relative_pct: 3.1, z_score: 2.9 },
          { symbol: 'ETH/USDT:USDT', return_pct: 2.14, relative_pct: 1.2, z_score: 1.7 },
        ],
        laggards: [
          { symbol: 'BNB/USDT:USDT', return_pct: -1.45, relative_pct: -2.1, z_score: -1.6 },
        ],
        data_ok: true,
      },
    },
    season_regime: 'SUMMER',
    gate_health: {
      locked_24h_symbols: [],
      active_cooldowns: [],
      consecutive_stops_24h: 0,
    },
    risk_config: {
      trading_bankroll_usd: 25000,
      max_loss_usd: 250,
      max_major_leverage: 20,
      max_alt_leverage: 10,
      cooldown_minutes: 15,
    },
    account: {
      exchange: 'binance',
      account_type: 'futures',
      margin_mode: 'isolated',
      configured: true,
      api_key_masked: 'bn***89',
      wallet_balance_usd: 25480,
      total_equity_usd: 25820,
      available_balance_usd: 21400,
      initial_margin_usd: 4080,
      unrealized_pnl_usd: 340,
      last_sync_at: NOW_SEC,
    },
  },
  tickets: [],
  unplanned_trades: [
    {
      id: 'tr-101',
      symbol: 'BTC/USDT:USDT',
      direction: 'long',
      position_side: 'LONG',
      margin_mode: 'isolated',
      leverage: 10,
      entry_price: 83400,
      exit_price: 84250,
      qty: 0.25,
      entry_time_ms: NOW_MS - 6 * 3600 * 1000,
      exit_time_ms: NOW_MS - 2 * 3600 * 1000,
      realized_pnl: 212.5,
      fee_usd: 8.4,
      funding_usd: -1.2,
      net_pnl: 202.9,
      margin: 2085,
      liq_price: 75400,
      status: 'closed',
    },
  ],
  open_positions: [],
  notices: [],
  anomalies: [
    {
      symbol: 'BTC/USDT:USDT',
      event_type: 'VOLUME_SPIKE',
      severity: 'HIGH',
      data: { volume_ratio: 3.4 },
      timestamp: NOW_SEC - 1800,
      event_id: 'anom-1',
    },
    {
      symbol: 'BTC/USDT:USDT',
      event_type: 'OI_SURGE',
      severity: 'MEDIUM',
      data: { oi_change_pct: 4.1 },
      timestamp: NOW_SEC - 5400,
      event_id: 'anom-2',
    },
  ],
};

function startMockServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (pathname.startsWith('/api/v1/')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (pathname === '/api/v1/health') {
          res.end(JSON.stringify({ ok: true, ts: NOW_SEC }));
          return;
        }
        if (pathname === '/api/v1/bootstrap') {
          res.end(JSON.stringify(MOCK_BOOTSTRAP));
          return;
        }
        if (pathname === '/api/v1/market/bars') {
          const symbol = urlObj.searchParams.get('symbol') || 'BTC/USDT:USDT';
          const tf = urlObj.searchParams.get('tf') || '15m';
          res.end(JSON.stringify({
            symbol,
            tf,
            exchange: 'binance',
            bars: makeBars(symbol, tf, 220),
            metrics: [],
          }));
          return;
        }
        if (pathname === '/api/v1/traders') {
          res.end(JSON.stringify({
            traders: MOCK_TRADERS,
            total: MOCK_TRADERS.length,
            source: urlObj.searchParams.get('source') || 'all',
            fetched_at: NOW_SEC,
          }));
          return;
        }
        if (pathname === '/api/v1/traders/records') {
          const source = urlObj.searchParams.get('source') || 'imported';
          const extId = urlObj.searchParams.get('id') || 'alpha-tape';
          const traderId = `${source}:${extId}`;
          res.end(JSON.stringify({
            trader_id: traderId,
            source,
            external_id: extId,
            deliveries: makeDeliveries(traderId, source),
            positions: [],
            hidden: false,
            fetched_at: NOW_SEC,
          }));
          return;
        }
        if (pathname === '/api/v1/replay/state') {
          const symbol = urlObj.searchParams.get('symbol') || 'BTC/USDT:USDT';
          const bars15m = makeBars(symbol, '15m', 200);
          res.end(JSON.stringify({
            symbol,
            cursor_ts: bars15m[bars15m.length - 20].time,
            bars_by_tf: {
              '15m': bars15m,
              '1h': makeBars(symbol, '1h', 120),
              '4h': makeBars(symbol, '4h', 80),
            },
            drawings: [],
            anomalies: MOCK_BOOTSTRAP.anomalies,
            notices: [],
            tickets: [],
            fills: [],
          }));
          return;
        }
        if (pathname === '/api/v1/drawings') {
          res.end(JSON.stringify({ drawings: [] }));
          return;
        }
        if (pathname === '/api/v1/watchlist') {
          res.end(JSON.stringify({
            items: [
              { symbol: 'BTC/USDT:USDT', tier: 1, note: 'Core leader', added_at: NOW_SEC - 3600 },
              { symbol: 'SOL/USDT:USDT', tier: 1, note: 'High RS', added_at: NOW_SEC - 1800 },
            ],
          }));
          return;
        }
        if (pathname === '/api/v1/screener') {
          res.end(JSON.stringify({
            exchange: 'binance',
            updated_at: NOW_SEC,
            stale: false,
            refreshing: false,
            btc_change_24h_pct: 1.85,
            market_pulse_state: 'TRENDING_UP',
            options: [],
            items: [],
          }));
          return;
        }
        if (pathname === '/api/v1/train/packs') {
          res.end(JSON.stringify([]));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Static files from desktop/dist
      let relPath = pathname === '/' ? '/index.html' : pathname;
      let filePath = path.join(DIST_DIR, relPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(DIST_DIR, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
      fs.createReadStream(filePath).pipe(res);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

// ---------------------------------------------------------------------------
// Minimal CDP Client over Node 22 built-in WebSocket
// ---------------------------------------------------------------------------

async function launchChrome(chromeBin) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-targets-'));
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-sync',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools URL. stderr:\n${stderr}`));
    }, 15_000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderr}`));
    });
  });

  const browserOrigin = wsUrl.replace(/^ws:\/\//, 'http://').split('/devtools/')[0];
  const targetsRes = await fetch(`${browserOrigin}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('No page target found in headless Chrome');
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(`CDP ${msg.error.message} (${msg.error.code})`));
      } else {
        resolve(msg.result);
      }
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page evaluation error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`,
      );
    }
    return res.result?.value;
  }

  async function close() {
    try { ws.close(); } catch { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return { send, evaluate, close };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// In-page WCAG 2.2 SC 2.5.8 target audit function
// ---------------------------------------------------------------------------

const AUDIT_SCRIPT = `(() => {
  const MIN_PX = 24;
  const TOLERANCE = 0.5;
  const FLOOR = MIN_PX - TOLERANCE;
  const SELECTOR = [
    'button',
    'a[href]',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    '[role="button"]',
    '[role="tab"]',
    '[role="separator"]',
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[role="checkbox"]',
    '[role="switch"]',
  ].join(',');

  function isElementVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    if (style.pointerEvents === 'none') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return false;
    if (
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      return false;
    }
    // Check if clipped out of view by an overflow-hidden/auto/scroll ancestor
    let parent = el.parentElement;
    while (parent && parent !== document.body) {
      const pStyle = window.getComputedStyle(parent);
      if (/(hidden|scroll|auto|clip)/.test(pStyle.overflow + pStyle.overflowX + pStyle.overflowY)) {
        const pRect = parent.getBoundingClientRect();
        if (
          rect.right <= pRect.left + 1 ||
          rect.left >= pRect.right - 1 ||
          rect.bottom <= pRect.top + 1 ||
          rect.top >= pRect.bottom - 1
        ) {
          return false;
        }
      }
      parent = parent.parentElement;
    }
    // Check if occluded by a higher z-index overlay (modal, popover, drawer)
    const cx = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
    const cy = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
    const topEl = document.elementFromPoint(cx, cy);
    if (topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el)) {
      return false;
    }
    return true;
  }

  function describeEl(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
    const cls = typeof el.className === 'string' ? el.className.trim().slice(0, 70) : '';
    return [
      tag + (role ? '[role=' + role + ']' : ''),
      aria ? 'aria="' + aria.slice(0, 35) + '"' : '',
      text ? 'text="' + text + '"' : '',
      cls ? 'class="' + cls + '"' : '',
    ].filter(Boolean).join(' ');
  }

  const rawNodes = Array.from(document.querySelectorAll(SELECTOR));
  const targets = [];
  const seen = new Set();

  for (const el of rawNodes) {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
    // If a checkbox/radio is wrapped inside a <label>, the effective pointer target is the <label>.
    let effective = el;
    if (
      el.tagName === 'INPUT' &&
      (el.type === 'checkbox' || el.type === 'radio')
    ) {
      const label = el.closest('label');
      if (label) effective = label;
    }
    if (seen.has(effective)) continue;
    if (!isElementVisible(effective)) continue;
    seen.add(effective);

    const rect = effective.getBoundingClientRect();
    targets.push({
      el: effective,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        cx: rect.left + rect.width / 2,
        cy: rect.top + rect.height / 2,
      },
      desc: describeEl(effective),
    });
  }

  // Distance from point (cx, cy) to axis-aligned rect
  function circleIntersectsRect(cx, cy, r, rect) {
    const closestX = Math.max(rect.left, Math.min(cx, rect.right));
    const closestY = Math.max(rect.top, Math.min(cy, rect.bottom));
    const dx = cx - closestX;
    const dy = cy - closestY;
    return dx * dx + dy * dy < r * r - 0.01;
  }

  const violations = [];
  const spacedUndersized = [];

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const undersized = t.rect.width < FLOOR || t.rect.height < FLOOR;
    if (!undersized) continue;

    // Check WCAG 2.2 SC 2.5.8 Spacing exception (24px diameter = 12px radius)
    let spacingFail = false;
    let collidesWith = '';
    for (let j = 0; j < targets.length; j++) {
      if (i === j) continue;
      const other = targets[j];
      // Skip ancestor/descendant nesting (e.g. a close button inside a tab container)
      if (t.el.contains(other.el) || other.el.contains(t.el)) continue;

      const otherUndersized = other.rect.width < FLOOR || other.rect.height < FLOOR;
      if (circleIntersectsRect(t.rect.cx, t.rect.cy, 12, other.rect)) {
        spacingFail = true;
        collidesWith = other.desc;
        break;
      }
      if (otherUndersized) {
        const dx = t.rect.cx - other.rect.cx;
        const dy = t.rect.cy - other.rect.cy;
        if (Math.hypot(dx, dy) < 23.5) {
          spacingFail = true;
          collidesWith = other.desc;
          break;
        }
      }
    }

    const entry = {
      width: Number(t.rect.width.toFixed(1)),
      height: Number(t.rect.height.toFixed(1)),
      desc: t.desc,
      collidesWith,
    };

    if (spacingFail) {
      violations.push(entry);
    } else {
      spacedUndersized.push(entry);
    }
  }

  const overflowX = document.documentElement.scrollWidth - window.innerWidth;
  return {
    totalChecked: targets.length,
    violations,
    spacedUndersized,
    overflowX,
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  };
})()`;

async function clickByTextOrTitle(evaluate, matchFnSource) {
  return evaluate(`(() => {
    const matcher = ${matchFnSource};
    const candidates = Array.from(document.querySelectorAll('button, [role="tab"], [role="button"]'));
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (matcher(el)) {
        el.click();
        return true;
      }
    }
    return false;
  })()`);
}

async function runScenario(cdp, viewport, scenarioName, screenshotFile = '') {
  await sleep(350);
  const result = await cdp.evaluate(AUDIT_SCRIPT);
  const tag = `[${viewport.name}] ${scenarioName}`;
  const status =
    result.violations.length === 0 && result.overflowX <= 1 ? 'PASS' : 'FAIL';
  console.log(
    `${status} ${tag}: checked=${result.totalChecked}, violations=${result.violations.length}, spacedUndersized=${result.spacedUndersized.length}, overflowX=${result.overflowX}px`,
  );
  if (result.spacedUndersized.length > 0) {
    for (const u of result.spacedUndersized) {
      console.log(`  [spaced <24px] ${u.width}x${u.height}px :: ${u.desc}`);
    }
  }
  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(
        `  [VIOLATION] ${v.width}x${v.height}px :: ${v.desc}` +
          (v.collidesWith ? ` (collides with ${v.collidesWith})` : ''),
      );
    }
  }
  if (result.overflowX > 1) {
    console.error(
      `  [OVERFLOW] scrollWidth=${result.scrollWidth} > innerWidth=${result.innerWidth}`,
    );
  }

  if (SCREENSHOT_DIR && screenshotFile) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(SCREENSHOT_DIR, screenshotFile);
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    console.log(`  [screenshot] saved ${outPath}`);
  }

  return result;
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    console.error('desktop/dist/index.html not found. Run "pnpm run build" first.');
    process.exit(1);
  }

  const chromeBin = findChromeBinary();
  const { server, baseUrl } = await startMockServer();
  const cdp = await launchChrome(chromeBin);

  let totalViolations = 0;
  let totalOverflows = 0;
  let totalChecked = 0;

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    for (const vp of VIEWPORTS) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: false,
      });

      // Seed localStorage before loading app so tabs & locale are deterministic
      await cdp.send('Page.navigate', { url: `${baseUrl}/` });
      await sleep(700);
      await cdp.evaluate(`(() => {
        localStorage.setItem('kairos.desk.locale', 'en');
        localStorage.setItem('kairos.desk.theme', 'midnight');
        localStorage.setItem('kairos.desk.symbol', 'BTC/USDT:USDT');
        localStorage.setItem('kairos.desk.watch.tabs', JSON.stringify(['BTC/USDT:USDT', 'ETH/USDT:USDT', 'SOL/USDT:USDT']));
        localStorage.setItem('kairos.desk.watch.multiTfMode', 'false');
      })()`);
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(1200);

      // 1. Watch Workspace (single chart + tabs + top bar mover chips)
      const rWatch = await runScenario(
        cdp,
        vp,
        'Watch (Single)',
        vp.name === '1440x900' ? 'kairos-watch-single-1440.png' : '',
      );
      totalViolations += rWatch.violations.length;
      totalOverflows += rWatch.overflowX > 1 ? 1 : 0;
      totalChecked += rWatch.totalChecked;

      // 2. Watch Workspace (Split mode -> verifies 24px separator & maximize buttons)
      const openedLayout = await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /1-chart|layout/i.test((el.textContent || '') + ' ' + (el.getAttribute('title') || ''))`,
      );
      if (openedLayout) {
        await sleep(250);
        const pickedSplit = await clickByTextOrTitle(
          cdp.evaluate,
          `(el) => /split|2-chart|dual/i.test((el.textContent || '') + ' ' + (el.getAttribute('title') || ''))`,
        );
        if (pickedSplit) {
          await sleep(500);
          const rSplit = await runScenario(
            cdp,
            vp,
            'Watch (Split)',
            vp.name === '1440x900' ? 'kairos-watch-split-1440.png' : '',
          );
          totalViolations += rSplit.violations.length;
          totalOverflows += rSplit.overflowX > 1 ? 1 : 0;
          totalChecked += rSplit.totalChecked;
        }
      }

      // 3. Review Workspace (Tape Rail + Playback + Timeline Pins + Floating HUD)
      await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /^review$/i.test((el.textContent || '').trim())`,
      );
      await sleep(1100);
      // Open Tape Rail drawer if closed so ReviewTapeRail controls are audited
      await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /tape|drawer|sidebar|list/i.test((el.getAttribute('title') || '') + ' ' + (el.getAttribute('aria-label') || ''))`,
      );
      await sleep(400);
      // Click first trader option if available so deliveries & HUD load
      await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /AlphaTape/i.test(el.textContent || '')`,
      );
      await sleep(600);
      const rReview = await runScenario(
        cdp,
        vp,
        'Review (Workspace + Tape Rail + HUD)',
        vp.name === '1440x900' ? 'kairos-review-1440.png' : '',
      );
      totalViolations += rReview.violations.length;
      totalOverflows += rReview.overflowX > 1 ? 1 : 0;
      totalChecked += rReview.totalChecked;

      // 4. Review Campaign Modal (weekly density bars + phase/sort buttons)
      const openedCampaign = await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /campaign|ledger|equity/i.test((el.textContent || '') + ' ' + (el.getAttribute('title') || ''))`,
      );
      if (openedCampaign) {
        await sleep(500);
        const rCampaign = await runScenario(
          cdp,
          vp,
          'Review (Campaign Modal)',
          vp.name === '1440x900' ? 'kairos-review-campaign-1440.png' : '',
        );
        totalViolations += rCampaign.violations.length;
        totalOverflows += rCampaign.overflowX > 1 ? 1 : 0;
        totalChecked += rCampaign.totalChecked;
        // Close modal via Escape
        await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        await sleep(250);
      }

      // 5. Train Workspace (Quick Order Dock Collapsed + Expanded + Milestones Popover)
      await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /^train$/i.test((el.textContent || '').trim())`,
      );
      await sleep(1100);
      // Expand Quick Order Dock so SL/TP inputs, presets, leverage, and clear buttons are audited
      await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /expand|quick order|open dock/i.test((el.getAttribute('title') || '') + ' ' + (el.getAttribute('aria-label') || ''))`,
      );
      await sleep(350);
      const rTrain = await runScenario(
        cdp,
        vp,
        'Train (Workspace + Expanded Dock)',
        vp.name === '1440x900' ? 'kairos-train-1440.png' : '',
      );
      totalViolations += rTrain.violations.length;
      totalOverflows += rTrain.overflowX > 1 ? 1 : 0;
      totalChecked += rTrain.totalChecked;

      // Open Milestones / Key Events popover
      const openedMilestones = await clickByTextOrTitle(
        cdp.evaluate,
        `(el) => /milestones|key events/i.test((el.textContent || '') + ' ' + (el.getAttribute('title') || ''))`,
      );
      if (openedMilestones) {
        await sleep(350);
        const rEvents = await runScenario(
          cdp,
          vp,
          'Train (Key Events Popover)',
        );
        totalViolations += rEvents.violations.length;
        totalOverflows += rEvents.overflowX > 1 ? 1 : 0;
        totalChecked += rEvents.totalChecked;
      }
    }
  } finally {
    await cdp.close();
    server.close();
  }

  console.log(
    `\nverify-targets summary: checked=${totalChecked} interactive elements across ${VIEWPORTS.length} viewports, violations=${totalViolations}, overflows=${totalOverflows}`,
  );
  if (totalViolations > 0 || totalOverflows > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('verify-targets FAILED:', err);
  process.exit(1);
});
