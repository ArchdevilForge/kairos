import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  session,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDaemonSupervisor } from './daemonSupervisor.mjs';
import {
  APP_PROTOCOL_SCHEME,
  attachNavigationGuards,
  configureSessionPermissions,
  createTrustedUiTarget,
  isTrustedIpcEvent,
  isTrustedUiUrl,
  resolveAppAssetPath,
  validateNotifyPayload,
} from './security.mjs';
import { attachWindowRecoveryHandlers } from './windowRecovery.mjs';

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
let isQuitting = false;
let deskConfig = null;
let wsClient = null;
let wsReconnectTimer = null;
let cleanupDone = false;
let lastPulseState = '';
let lastPulseDir = '';
let lastNotificationWsKey = '';
const daemonSpawnEnv = { ...process.env };
if (trustedUiTarget.mode === 'dev' && trustedUiTarget.origin) {
  const existing = (daemonSpawnEnv.KAIROS_DESK_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!existing.includes(trustedUiTarget.origin)) {
    existing.push(trustedUiTarget.origin);
  }
  daemonSpawnEnv.KAIROS_DESK_ALLOWED_ORIGINS = existing.join(',');
}
const daemonSupervisor = createDaemonSupervisor({
  repoRoot: REPO_ROOT,
  env: daemonSpawnEnv,
});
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

function disconnectDaemonNotifications() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsClient) {
    const prev = wsClient;
    wsClient = null;
    try {
      prev.close();
    } catch {
      // ignore
    }
  }
  lastNotificationWsKey = '';
}

function broadcastDaemonHealth(health) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('kairos:daemon-health', health);
  }
}

daemonSupervisor.onHealthChange((health) => {
  if (health.status === 'running' && health.config?.url) {
    deskConfig = health.config;
    const nextWsKey = `${health.config.wsUrl}|${health.config.token}`;
    if (!wsClient || lastNotificationWsKey !== nextWsKey) {
      disconnectDaemonNotifications();
      connectDaemonNotifications();
    }
  } else if (
    health.status === 'restarting' ||
    health.status === 'failed' ||
    health.status === 'stopped'
  ) {
    disconnectDaemonNotifications();
  }
  broadcastDaemonHealth(health);
});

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
    lastNotificationWsKey = `${deskConfig.wsUrl}|${deskConfig.token}`;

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
      if (wsClient !== ws) return;
      wsClient = null;
      if (
        !isQuitting &&
        !wsReconnectTimer &&
        daemonSupervisor.getHealth().status === 'running'
      ) {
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

function loadMainWindowContent(win) {
  if (!win || win.isDestroyed()) return;
  void win.loadURL(trustedUiTarget.url);
}

async function showRecoveryDialog({ title, message, detail }) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const res = await dialog.showMessageBox(parent, {
    type: 'error',
    title,
    message,
    detail,
    buttons: ['Retry', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return res.response === 0 ? 'retry' : 'quit';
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

  attachWindowRecoveryHandlers({
    win: mainWindow,
    loadContent: () => loadMainWindowContent(mainWindow),
    showRecoveryDialog,
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
    isQuitting: () => isQuitting,
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  loadMainWindowContent(mainWindow);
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
  disconnectDaemonNotifications();
  await daemonSupervisor.stop();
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
  return daemonSupervisor.getConfig() ?? deskConfig;
});
ipcMain.handle('kairos:get-daemon-health', (event) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return daemonSupervisor.getHealth();
});
ipcMain.handle('kairos:restart-daemon', async (event) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  return daemonSupervisor.restart();
});
ipcMain.handle('kairos:sync-now', async (event) => {
  if (!isTrustedIpcSender(event)) {
    throw new Error('Untrusted IPC sender');
  }
  await callDaemon('/api/v1/account/sync', 'POST');
});
ipcMain.on('kairos:notify', (event, payload) => {
  if (!isTrustedIpcSender(event)) return;
  const validated = validateNotifyPayload(payload);
  if (!validated) return;
  showNotification(validated.id, validated.title, validated.body, validated.symbol);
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
    session.defaultSession.protocol.handle(APP_PROTOCOL_SCHEME, (request) => {
      const filePath = resolveAppAssetPath(request.url, trustedUiTarget.distDir);
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404 });
      }
      return net.fetch(pathToFileURL(filePath).href);
    });

    while (!isQuitting) {
      try {
        deskConfig = await daemonSupervisor.start();
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[kairos-desk] failed to start kairosd:', err);
        const res = await dialog.showMessageBox({
          type: 'error',
          title: 'Kairos Failed to Start',
          message: 'Unable to start the Kairos background daemon (kairosd).',
          detail: message,
          buttons: ['Retry', 'Quit'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (res.response !== 0) {
          isQuitting = true;
          await stopDaemonGracefully();
          app.exit(1);
          return;
        }
      }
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
