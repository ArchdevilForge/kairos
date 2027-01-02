import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  screen,
  session,
} from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  clampWindowBounds,
  createDefaultShellState,
  formatInPlayNotification,
  formatLegacyAnomalyNotification,
  formatNoticeNotification,
  formatPulseNotification,
  formatTicketNotification,
  getApplicationMenuTemplate,
  getTrayHideNotice,
  getTrayMenuLabels,
  isNotificationSilent,
  loadShellState,
  normalizeShellPreferences,
  saveShellStateAtomic,
  shouldShowNotification,
} from './shellState.mjs';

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
let shellStateFilePath = '';
let shellState = createDefaultShellState();
let boundsSaveTimer = null;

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

function pulseDirection(state) {
  if (state === 'IMPULSE_UP' || state === 'TRENDING_UP' || state === 'STRESS_UP') {
    return 'up';
  }
  if (state === 'IMPULSE_DOWN' || state === 'TRENDING_DOWN' || state === 'STRESS_DOWN') {
    return 'down';
  }
  return '';
}

function persistShellState() {
  if (!shellStateFilePath) return;
  saveShellStateAtomic(shellStateFilePath, shellState);
}

function captureCurrentWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) {
    return;
  }
  const normal = mainWindow.getNormalBounds();
  shellState = {
    ...shellState,
    windowBounds: {
      x: Math.round(normal.x),
      y: Math.round(normal.y),
      width: Math.round(normal.width),
      height: Math.round(normal.height),
      isMaximized: mainWindow.isMaximized(),
    },
  };
}

function scheduleWindowStateSave() {
  captureCurrentWindowBounds();
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
  }
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    persistShellState();
  }, 250);
}

function persistWindowStateNow() {
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
  }
  captureCurrentWindowBounds();
  persistShellState();
}

function isMainWindowFocused() {
  return Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      mainWindow.isFocused(),
  );
}

function applyApplicationMenu() {
  const template = getApplicationMenuTemplate(process.platform);
  if (template) {
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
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

function showNotification(id, title, body, symbol, options = {}) {
  if (!Notification.isSupported()) return;
  if (
    !shouldShowNotification(shellState.preferences, {
      isMainWindowFocused: isMainWindowFocused(),
      bypassGate: Boolean(options.bypassGate),
    })
  ) {
    return;
  }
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
    silent: isNotificationSilent(shellState.preferences, { silent: options.silent }),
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
            const { title, body, symbol } = formatPulseNotification(
              evt.pulse,
              nextState,
              nextDir,
              shellState.preferences.locale,
            );
            showNotification(
              `pulse:${nextState}:${evt.pulse?.updated_at || Date.now()}`,
              title,
              body,
              symbol,
            );
          }
        } else if (evt.type === 'ticket_updated' && evt.bundle?.ticket) {
          const t = evt.bundle.ticket;
          if (t.status === 'open') {
            const { title, body } = formatTicketNotification(t, shellState.preferences.locale);
            showNotification(`ticket:${t.id}:${t.status}`, title, body, t.symbol);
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
                const { title, body } = formatInPlayNotification(
                  a,
                  shellState.preferences.locale,
                );
                showNotification(`anomaly:${evType}:${a.symbol}:${barKey}`, title, body, a.symbol);
              }
            }
          } else if (
            !a.data?.suppressed &&
            (sev === 'HIGH' || sev === 'CRITICAL')
          ) {
            const symKey = `legacy:${evType}:${a.symbol}`;
            if (shouldPassCooldown(symKey, LEGACY_ANOMALY_NOTIFY_COOLDOWN_MS)) {
              const { title, body } = formatLegacyAnomalyNotification(
                a,
                shellState.preferences.locale,
              );
              showNotification(
                `anomaly:${a.event_id || `${evType}:${a.symbol}:${Math.floor(Date.now() / 60_000)}`}`,
                title,
                body,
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
            const { title, body } = formatNoticeNotification(n, shellState.preferences.locale);
            showNotification(`notice:${n.notice_id}`, title, body, n.symbol);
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
  const restored = clampWindowBounds(shellState.windowBounds, screen);
  const windowOpts = {
    width: restored.width,
    height: restored.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'Kairos',
    icon: path.join(__dirname, 'tray-icon.png'),
    backgroundColor: '#141413',
    autoHideMenuBar: process.platform !== 'darwin',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (typeof restored.x === 'number' && typeof restored.y === 'number') {
    windowOpts.x = restored.x;
    windowOpts.y = restored.y;
  }

  mainWindow = new BrowserWindow(windowOpts);
  if (process.platform !== 'darwin') {
    mainWindow.setMenuBarVisibility(false);
  }
  attachNavigationGuards(mainWindow.webContents, (url) =>
    isTrustedUiUrl(url, trustedUiTarget),
  );

  mainWindow.once('ready-to-show', () => {
    if (restored.isMaximized) {
      mainWindow?.maximize();
    }
    mainWindow?.show();
  });

  mainWindow.on('resize', () => scheduleWindowStateSave());
  mainWindow.on('move', () => scheduleWindowStateSave());
  mainWindow.on('maximize', () => scheduleWindowStateSave());
  mainWindow.on('unmaximize', () => scheduleWindowStateSave());

  mainWindow.on('close', (event) => {
    persistWindowStateNow();
    if (!isQuitting) {
      if (shellState.preferences.closeToTray) {
        event.preventDefault();
        mainWindow?.hide();
        if (!shellState.trayNoticeShown) {
          shellState = { ...shellState, trayNoticeShown: true };
          persistShellState();
          const notice = getTrayHideNotice(shellState.preferences.locale);
          showNotification(
            'shell:tray-hide-first-time',
            notice.title,
            notice.body,
            undefined,
            { bypassGate: true, silent: true },
          );
        }
      } else {
        isQuitting = true;
        app.quit();
      }
    }
  });

  mainWindow.loadURL(trustedUiTarget.url);
}

function updateTrayMenu() {
  if (!tray) return;
  const labels = getTrayMenuLabels(shellState.preferences.locale);
  const menu = Menu.buildFromTemplate([
    {
      label: labels.open,
      click: () => showMainWindow(),
    },
    {
      label: labels.syncNow,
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
      label: labels.quit,
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  tray.setToolTip('Kairos');
  updateTrayMenu();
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
ipcMain.on('kairos:sync-preferences', (event, rawPrefs) => {
  if (!isTrustedIpcSender(event)) return;
  if (!rawPrefs || typeof rawPrefs !== 'object') return;
  const prevLocale = shellState.preferences.locale;
  const nextPrefs = normalizeShellPreferences(rawPrefs, shellState.preferences);
  const changed =
    nextPrefs.chimeEnabled !== shellState.preferences.chimeEnabled ||
    nextPrefs.locale !== shellState.preferences.locale ||
    nextPrefs.osNotificationsEnabled !== shellState.preferences.osNotificationsEnabled ||
    nextPrefs.suppressWhenFocused !== shellState.preferences.suppressWhenFocused ||
    nextPrefs.closeToTray !== shellState.preferences.closeToTray;
  if (!changed) return;
  shellState = { ...shellState, preferences: nextPrefs };
  if (nextPrefs.locale !== prevLocale) {
    updateTrayMenu();
  }
  persistShellState();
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
    shellStateFilePath = path.join(app.getPath('userData'), 'shell-state.json');
    shellState = loadShellState(shellStateFilePath);

    try {
      deskConfig = await startDaemon();
    } catch (err) {
      console.error('[kairos-desk] failed to start kairosd:', err);
      app.exit(1);
      return;
    }

    applyApplicationMenu();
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
    persistWindowStateNow();
    await stopDaemonGracefully();
    app.exit(0);
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray until explicit quit.
  });
}
