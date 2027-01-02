import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  Notification,
  Tray,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  session,
} from 'electron';
import {
  handleCopyImageToClipboard,
  handleOpenJsonFile,
  handleSaveFile,
} from './exportHandlers.mjs';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_PROTOCOL_SCHEME,
  attachNavigationGuards,
  buildContentSecurityPolicy,
  configureSessionCsp,
  configureSessionPermissions,
  createTrustedUiTarget,
  isTrustedIpcEvent,
  isTrustedUiUrl,
  resolveAppAssetPath,
} from './security.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const DIST_INDEX_PATH = path.join(DESKTOP_ROOT, 'dist', 'index.html');
const trustedUiTarget = createTrustedUiTarget({
  distIndexPath: DIST_INDEX_PATH,
  devUrl: process.env.KAIROS_UI_DEV_URL,
  isPackaged: app.isPackaged,
});
if (process.env.KAIROS_UI_DEV_URL && trustedUiTarget.mode !== 'dev') {
  console.warn(
    '[kairos-desk] Ignoring KAIROS_UI_DEV_URL: only loopback http/https URLs are allowed in unpackaged builds.',
  );
}

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let tray = null;
let daemonProc = null;
let tempBuiltBin = null;
let isQuitting = false;
let deskConfig = null;
let wsClient = null;
let wsReconnectTimer = null;
let cleanupDone = false;
let lastPulseState = '';
let lastPulseDir = '';
const notifiedIds = new Set();
const anomalyCooldownByKey = new Map();
const IN_PLAY_NOTIFY_COOLDOWN_MS = 15 * 60 * 1000;
const LEGACY_ANOMALY_NOTIFY_COOLDOWN_MS = 10 * 60 * 1000;

function shortCoin(sym) {
  return String(sym || '')
    .replace(/\/USDT(:USDT)?$/i, '')
    .replace(/:USDT$/i, '');
}

function shouldPassCooldown(key, cooldownMs) {
  const now = Date.now();
  const prev = anomalyCooldownByKey.get(key) || 0;
  if (now - prev < cooldownMs) return false;
  anomalyCooldownByKey.set(key, now);
  if (anomalyCooldownByKey.size > 500) {
    for (const [k, ts] of anomalyCooldownByKey) {
      if (now - ts > IN_PLAY_NOTIFY_COOLDOWN_MS) anomalyCooldownByKey.delete(k);
    }
  }
  return true;
}

function formatInPlayNotification(a) {
  const d = a?.data || {};
  const coin = shortCoin(a.symbol);
  const dir = d.direction === 'short' ? 'short' : 'long';
  const dirLabel = dir === 'short' ? '下行破位' : '上行突破';
  const prefix = a.severity === 'HIGH' ? '强异动' : '异动启动';
  const title = `${prefix} · ${coin} ${dirLabel}`;

  const factors = Array.isArray(d.factors) ? d.factors : [];
  const tags = [];
  if (factors.includes('rvol') && Number(d.rvol) > 0) {
    tags.push(`RVOL ${Number(d.rvol).toFixed(1)}×`);
  }
  if (factors.includes('rs_vs_btc')) {
    const rs15 = Number(d.rs_vs_btc_15m_pct || 0);
    const rs1h = Number(d.rs_vs_btc_1h_pct || 0);
    const rs = Math.abs(rs15) >= Math.abs(rs1h) ? rs15 : rs1h;
    const tf = Math.abs(rs15) >= Math.abs(rs1h) ? '15m' : '1h';
    tags.push(`RS ${tf} ${rs >= 0 ? '+' : ''}${rs.toFixed(1)}%`);
  }
  if (factors.includes('box_breakout') || d.box_breakout) {
    tags.push(`突破24h${dir === 'short' ? '低' : '高'}`);
  }
  if (factors.includes('oi_delta') && d.oi_ready) {
    const oi = Number(d.oi_delta_pct || 0);
    tags.push(`OI ${oi >= 0 ? '+' : ''}${oi.toFixed(1)}%`);
  }
  const price = Number(d.price || 0);
  if (price > 0) {
    tags.push(`现价 ${price < 1 ? price.toPrecision(4) : price.toFixed(price < 10 ? 3 : 2)}`);
  }
  return {
    title,
    body: tags.length > 0 ? tags.join(' · ') : `闭线多因子 ${dirLabel}`,
  };
}

const PULSE_NOTIFY_TITLE = {
  IMPULSE_UP: '大盘脉冲上攻',
  IMPULSE_DOWN: '大盘脉冲下杀',
  TRENDING_UP: '大盘延续上攻',
  TRENDING_DOWN: '大盘延续下跌',
  STRESS_UP: '大盘极端上攻',
  STRESS_DOWN: '大盘极端下跌',
};

function pulseDirection(state) {
  if (state === 'IMPULSE_UP' || state === 'TRENDING_UP' || state === 'STRESS_UP') {
    return 'up';
  }
  if (state === 'IMPULSE_DOWN' || state === 'TRENDING_DOWN' || state === 'STRESS_DOWN') {
    return 'down';
  }
  return '';
}

app.setName('Kairos');

function createTrayIcon() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'tray-icon.png'));
  if (process.platform === 'linux') {
    return icon;
  }
  return icon.resize({ width: 20, height: 20 });
}

function findInPath(exeName) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function resolveConfigPath() {
  if (process.env.KAIROS_CONFIG) {
    return process.env.KAIROS_CONFIG;
  }
  const candidates = [
    path.join(REPO_ROOT, 'config', 'config.yaml'),
    path.join(os.homedir(), '.config', 'kairos', 'config.yaml'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(os.homedir(), '.config', 'kairos', 'config.yaml');
}

function resolveKairosdBinary() {
  const exeName = process.platform === 'win32' ? 'kairosd.exe' : 'kairosd';
  const candidates = [
    process.env.KAIROSD_BIN,
    process.resourcesPath ? path.join(process.resourcesPath, exeName) : null,
    path.join(REPO_ROOT, exeName),
    path.join(REPO_ROOT, 'bin', exeName),
    findInPath(exeName),
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // continue
    }
  }

  const goMod = path.join(REPO_ROOT, 'go.mod');
  const goBin = findInPath(process.platform === 'win32' ? 'go.exe' : 'go');
  if (fs.existsSync(goMod) && goBin) {
    const outBin = path.join(
      os.tmpdir(),
      `kairosd-desk-${process.pid}${process.platform === 'win32' ? '.exe' : ''}`,
    );
    execFileSync(goBin, ['build', '-o', outBin, './cmd/kairosd'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    tempBuiltBin = outBin;
    return outBin;
  }

  throw new Error(
    'Unable to locate kairosd binary. Build it with `go build -o kairosd ./cmd/kairosd` or set KAIROSD_BIN.',
  );
}

function startDaemon() {
  if (process.env.KAIROS_DESK_URL && process.env.KAIROS_DESK_TOKEN) {
    const url = process.env.KAIROS_DESK_URL.replace(/\/+$/, '');
    const wsUrl =
      process.env.KAIROS_DESK_WS_URL ||
      `${url.replace(/^http/i, 'ws')}/api/v1/ws`;
    return Promise.resolve({
      url,
      wsUrl,
      token: process.env.KAIROS_DESK_TOKEN,
    });
  }

  const binPath = resolveKairosdBinary();
  const cfgPath = resolveConfigPath();

  const spawnEnv = { ...process.env };
  if (trustedUiTarget.mode === 'dev' && trustedUiTarget.origin) {
    const existing = (spawnEnv.KAIROS_DESK_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!existing.includes(trustedUiTarget.origin)) {
      existing.push(trustedUiTarget.origin);
    }
    spawnEnv.KAIROS_DESK_ALLOWED_ORIGINS = existing.join(',');
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(
      binPath,
      ['--desk-listen', '127.0.0.1:0', '--config', cfgPath],
      {
        cwd: REPO_ROOT,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    daemonProc = proc;

    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Timed out waiting for KAIROSD_DESK_READY'));
      }
    }, 20_000);

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!settled && trimmed.startsWith('KAIROSD_DESK_READY ')) {
        try {
          const raw = trimmed.slice('KAIROSD_DESK_READY '.length);
          const parsed = JSON.parse(raw);
          settled = true;
          clearTimeout(timeout);
          resolve({
            url: String(parsed.url || '').replace(/\/+$/, ''),
            wsUrl: String(parsed.ws_url || parsed.wsUrl || ''),
            token: String(parsed.token || ''),
          });
        } catch (err) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Invalid KAIROSD_DESK_READY JSON: ${err.message}`));
        }
      } else {
        console.log(`[kairosd] ${line}`);
      }
    });

    proc.stderr.on('data', (chunk) => {
      process.stderr.write(`[kairosd] ${chunk}`);
    });

    proc.on('exit', (code, signal) => {
      daemonProc = null;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`kairosd exited early (code=${code}, signal=${signal})`));
      } else if (!isQuitting) {
        console.error(`kairosd terminated unexpectedly (code=${code}, signal=${signal})`);
      }
    });
  });
}

async function callDaemon(pathname, method = 'POST') {
  if (!deskConfig?.url || !deskConfig?.token) return;
  try {
    await fetch(`${deskConfig.url}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${deskConfig.token}`,
      },
    });
  } catch (err) {
    console.error(`[kairos-desk] ${method} ${pathname} failed:`, err.message);
  }
}

function showNotification(id, title, body, symbol) {
  if (!Notification.isSupported()) return;
  if (id) {
    if (notifiedIds.has(id)) return;
    notifiedIds.add(id);
    if (notifiedIds.size > 250) {
      const oldest = notifiedIds.values().next().value;
      if (oldest) notifiedIds.delete(oldest);
    }
  }
  const n = new Notification({
    title,
    body,
    silent: false,
  });
  n.on('click', () => {
    showMainWindow();
    if (symbol && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('kairos:focus-symbol', symbol);
    }
  });
  n.show();
}

function connectDaemonNotifications() {
  if (!deskConfig?.wsUrl || !deskConfig?.token || typeof WebSocket === 'undefined') {
    return;
  }
  if (wsClient || isQuitting) return;

  try {
    const ws = new WebSocket(deskConfig.wsUrl, {
      headers: {
        Authorization: `Bearer ${deskConfig.token}`,
      },
    });
    wsClient = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', symbol: '', tfs: [] }));
    };

    ws.onmessage = (msg) => {
      if (typeof msg.data !== 'string') return;
      try {
        const evt = JSON.parse(msg.data);
        if (evt.type === 'pulse') {
          const nextState = evt.pulse?.state || '';
          const nextDir = pulseDirection(nextState);
          const prevState = lastPulseState;
          const prevDir = lastPulseDir;
          const shouldNotify =
            nextDir !== '' &&
            (prevState === '' ||
              prevState === 'QUIET' ||
              prevState === 'DECAY' ||
              prevDir !== nextDir);

          lastPulseState = nextState;
          lastPulseDir = nextDir;

          if (shouldNotify) {
            const breadth =
              nextDir === 'down'
                ? Number(evt.pulse?.down_breadth_60s || 0)
                : Number(evt.pulse?.up_breadth_60s || 0);
            const med60 = Number(evt.pulse?.median_return_60s || 0);
            const rawMovers =
              nextDir === 'down'
                ? evt.pulse?.snapshot?.laggards
                : evt.pulse?.snapshot?.leaders;
            const movers = Array.isArray(rawMovers)
              ? rawMovers
                  .filter((m) => m?.symbol && m.symbol.toUpperCase() !== 'MARKET')
                  .slice(0, 3)
              : [];
            const topSym = movers.length > 0 ? movers[0].symbol : undefined;
            const topLabels = movers
              .map((m) => {
                const coin = String(m.symbol)
                  .replace(/\/USDT(:USDT)?$/i, '')
                  .replace(/:USDT$/i, '');
                const ret = Number(m.return_pct || 0);
                return `${coin} ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%`;
              })
              .join(' · ');
            const summary = `60s 中位 ${med60 >= 0 ? '+' : ''}${med60.toFixed(2)}% · 广度 ${(breadth * 100).toFixed(0)}%`;
            showNotification(
              `pulse:${nextState}:${evt.pulse?.updated_at || Date.now()}`,
              `MarketPulse · ${PULSE_NOTIFY_TITLE[nextState] || nextState}`,
              topLabels ? `${summary} | ${topLabels}` : summary,
              topSym,
            );
          }
        } else if (evt.type === 'ticket_updated' && evt.bundle?.ticket) {
          const t = evt.bundle.ticket;
          if (t.status === 'open') {
            showNotification(
              `ticket:${t.id}:${t.status}`,
              `Decision Ticket · ${t.symbol}`,
              `${t.direction.toUpperCase()} Grade ${t.grade} · ${t.playbook_id}`,
              t.symbol,
            );
          }
        } else if (evt.type === 'anomaly' && evt.anomaly) {
          const a = evt.anomaly;
          const evType = a.event_type || '';
          const sev = String(a.severity || '').toUpperCase();
          if (evType === 'in_play_watch') {
            // Tier-2 watch stays silently in the Watch queue.
          } else if (evType === 'in_play_breakout') {
            const tier = Number(a.data?.tier || 0);
            if (tier === 1 || sev === 'HIGH' || sev === 'MEDIUM') {
              const barKey = a.data?.bar_close_ts || a.event_id || Math.floor(Date.now() / 60_000);
              const symKey = `in_play:${a.symbol}`;
              if (shouldPassCooldown(symKey, IN_PLAY_NOTIFY_COOLDOWN_MS)) {
                const { title, body } = formatInPlayNotification(a);
                showNotification(`anomaly:${evType}:${a.symbol}:${barKey}`, title, body, a.symbol);
              }
            }
          } else if (
            !a.data?.suppressed &&
            (sev === 'HIGH' || sev === 'CRITICAL')
          ) {
            const symKey = `legacy:${evType}:${a.symbol}`;
            if (shouldPassCooldown(symKey, LEGACY_ANOMALY_NOTIFY_COOLDOWN_MS)) {
              const coin = shortCoin(a.symbol);
              const chg = Number(a.data?.change_pct || 0);
              const detail = chg !== 0 ? `变动 ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%` : evType;
              showNotification(
                `anomaly:${a.event_id || `${evType}:${a.symbol}:${Math.floor(Date.now() / 60_000)}`}`,
                `异动告警 · ${coin}`,
                detail,
                a.symbol,
              );
            }
          }
        } else if (evt.type === 'notice' && evt.notice) {
          const n = evt.notice;
          if (
            n.delivery_status !== 'suppressed' &&
            n.trigger_facts?.event_type !== 'in_play_breakout'
          ) {
            showNotification(
              `notice:${n.notice_id}`,
              `Notice · ${n.symbol}`,
              n.trigger_facts?.fact_summary || n.env?.box_state || 'Scene detected',
              n.symbol,
            );
          }
        }
      } catch {
        // ignore malformed frame
      }
    };

    ws.onclose = () => {
      wsClient = null;
      if (!isQuitting && !wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          connectDaemonNotifications();
        }, 5_000);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  } catch {
    // ignore WS startup failure
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 700,
    title: 'Kairos',
    icon: path.join(__dirname, 'tray-icon.png'),
    backgroundColor: '#141413',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  attachNavigationGuards(mainWindow.webContents, (url) =>
    isTrustedUiUrl(url, trustedUiTarget),
  );

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.loadURL(trustedUiTarget.url);
}

function createTray() {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  tray.setToolTip('Kairos');

  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Kairos',
      click: () => showMainWindow(),
    },
    {
      label: 'Sync Account Now',
      click: async () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('kairos:trigger-sync');
        } else {
          await callDaemon('/api/v1/account/sync', 'POST');
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit Kairos & Stop Daemon',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
  tray.on('double-click', () => showMainWindow());
}

async function stopDaemonGracefully() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsClient) {
    try {
      wsClient.close();
    } catch {
      // ignore
    }
    wsClient = null;
  }
  if (daemonProc) {
    const proc = daemonProc;
    daemonProc = null;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3_000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  if (tempBuiltBin && fs.existsSync(tempBuiltBin)) {
    try {
      fs.unlinkSync(tempBuiltBin);
    } catch {
      // ignore
    }
    tempBuiltBin = null;
  }
}

function isTrustedIpcSender(event) {
  return isTrustedIpcEvent(event, {
    mainWindow,
    trustedTarget: trustedUiTarget,
  });
}

ipcMain.handle('kairos:get-config', (event) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return deskConfig;
});
ipcMain.on('kairos:set-zoom', (event, rawFactor) => {
  if (!isTrustedIpcSender(event)) return;
  const factor = Number(rawFactor);
  if (!Number.isFinite(factor)) return;
  const clamped = Math.max(0.85, Math.min(1.45, factor));
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(clamped);
  }
});
ipcMain.handle('kairos:copy-image', async (event, dataUrl) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return handleCopyImageToClipboard(dataUrl, { clipboard, nativeImage });
});
ipcMain.handle('kairos:save-file', async (event, options) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return handleSaveFile(options, {
    dialog,
    browserWindow: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
  });
});
ipcMain.handle('kairos:open-json-file', async (event, options) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return handleOpenJsonFile(options, {
    dialog,
    browserWindow: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
  });
});

app.on('web-contents-created', (_event, contents) => {
  attachNavigationGuards(contents, (url) => isTrustedUiUrl(url, trustedUiTarget));
});

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(async () => {
    configureSessionPermissions(session.defaultSession);
    configureSessionCsp(session.defaultSession, trustedUiTarget);
    session.defaultSession.protocol.handle(APP_PROTOCOL_SCHEME, async (request) => {
      const filePath = resolveAppAssetPath(request.url, trustedUiTarget.distDir);
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404 });
      }
      const res = await net.fetch(pathToFileURL(filePath).href);
      const headers = new Headers(res.headers);
      headers.set('Content-Security-Policy', buildContentSecurityPolicy({ allowInlineScript: false }));
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    });

    try {
      deskConfig = await startDaemon();
    } catch (err) {
      console.error('[kairos-desk] failed to start kairosd:', err);
      app.exit(1);
      return;
    }

    Menu.setApplicationMenu(null);
    createTray();
    createMainWindow();
    connectDaemonNotifications();

    powerMonitor.on('resume', () => {
      void callDaemon('/api/v1/system/wake', 'POST');
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      } else {
        showMainWindow();
      }
    });
  });

  app.on('before-quit', async (event) => {
    if (cleanupDone) return;
    event.preventDefault();
    cleanupDone = true;
    isQuitting = true;
    await stopDaemonGracefully();
    app.exit(0);
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray until explicit quit.
  });
}
