import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SHELL_PREFERENCES,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  clampWindowBounds,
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
  saveShellStateAtomic,
  shouldShowNotification,
} from '../electron/shellState.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-shell-state-'));
}

test('loadShellState falls back to defaults when file is missing or malformed', () => {
  const dir = makeTempDir();
  try {
    const missing = loadShellState(path.join(dir, 'does-not-exist.json'));
    assert.deepEqual(missing.preferences, DEFAULT_SHELL_PREFERENCES);
    assert.equal(missing.windowBounds, null);
    assert.equal(missing.trayNoticeShown, false);

    const badFile = path.join(dir, 'malformed.json');
    fs.writeFileSync(badFile, '{not valid json', 'utf8');
    const malformed = loadShellState(badFile);
    assert.deepEqual(malformed.preferences, DEFAULT_SHELL_PREFERENCES);
    assert.equal(malformed.windowBounds, null);
    assert.equal(malformed.trayNoticeShown, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveShellStateAtomic persists preferences, bounds, and trayNoticeShown cleanly', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'nested', 'shell-state.json');
    const ok = saveShellStateAtomic(filePath, {
      preferences: {
        chimeEnabled: false,
        locale: 'en',
        osNotificationsEnabled: false,
        suppressWhenFocused: false,
        closeToTray: false,
      },
      windowBounds: {
        x: 120,
        y: 80,
        width: 1600,
        height: 980,
        isMaximized: true,
      },
      trayNoticeShown: true,
    });
    assert.equal(ok, true);

    const leftoverTmp = fs
      .readdirSync(path.dirname(filePath))
      .filter((name) => name.endsWith('.tmp'));
    assert.equal(leftoverTmp.length, 0);

    const loaded = loadShellState(filePath);
    assert.deepEqual(loaded.preferences, {
      chimeEnabled: false,
      locale: 'en',
      osNotificationsEnabled: false,
      suppressWhenFocused: false,
      closeToTray: false,
    });
    assert.deepEqual(loaded.windowBounds, {
      x: 120,
      y: 80,
      width: 1600,
      height: 980,
      isMaximized: true,
    });
    assert.equal(loaded.trayNoticeShown, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clampWindowBounds defaults to 1480x920 and clamps off-screen or oversized bounds', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const secondary = { workArea: { x: 1920, y: 0, width: 1440, height: 900 } };
  const screenApi = {
    getPrimaryDisplay: () => primary,
    getDisplayMatching: (rect) => (rect.x >= 1920 ? secondary : primary),
  };

  const defaults = clampWindowBounds(null, screenApi);
  assert.deepEqual(defaults, {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    isMaximized: false,
  });

  // Off-screen right edge on secondary display gets clamped inside secondary workArea.
  const offscreen = clampWindowBounds(
    { x: 3200, y: 400, width: 1600, height: 1000, isMaximized: true },
    screenApi,
  );
  assert.deepEqual(offscreen, {
    x: 1920,
    y: 0,
    width: 1440,
    height: 900,
    isMaximized: true,
  });

  // Negative off-screen coordinates get clamped to primary origin.
  const negative = clampWindowBounds(
    { x: -500, y: -200, width: 1280, height: 800, isMaximized: false },
    screenApi,
  );
  assert.deepEqual(negative, {
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    isMaximized: false,
  });
});

test('notification gating respects osNotificationsEnabled, suppressWhenFocused, and chimeEnabled', () => {
  assert.equal(
    shouldShowNotification(
      { osNotificationsEnabled: false, suppressWhenFocused: false },
      { isMainWindowFocused: false },
    ),
    false,
  );
  assert.equal(
    shouldShowNotification(
      { osNotificationsEnabled: true, suppressWhenFocused: true },
      { isMainWindowFocused: true },
    ),
    false,
  );
  assert.equal(
    shouldShowNotification(
      { osNotificationsEnabled: true, suppressWhenFocused: true },
      { isMainWindowFocused: false },
    ),
    true,
  );
  assert.equal(
    shouldShowNotification(
      { osNotificationsEnabled: true, suppressWhenFocused: false },
      { isMainWindowFocused: true },
    ),
    true,
  );
  assert.equal(
    shouldShowNotification(
      { osNotificationsEnabled: false, suppressWhenFocused: true },
      { isMainWindowFocused: true, bypassGate: true },
    ),
    true,
  );

  assert.equal(isNotificationSilent({ chimeEnabled: true }), false);
  assert.equal(isNotificationSilent({ chimeEnabled: false }), true);
  assert.equal(isNotificationSilent({ chimeEnabled: true }, { silent: true }), true);
});

test('localization formats notifications and tray labels in zh and en', () => {
  const pulse = {
    up_breadth_60s: 0.78,
    median_return_60s: 1.25,
    snapshot: { leaders: [{ symbol: 'BTC/USDT:USDT', return_pct: 2.34 }] },
  };
  const pulseZh = formatPulseNotification(pulse, 'IMPULSE_UP', 'up', 'zh');
  assert.match(pulseZh.title, /大盘脉冲上攻/);
  assert.match(pulseZh.body, /60s 中位 \+1\.25% · 广度 78%/);

  const pulseEn = formatPulseNotification(pulse, 'IMPULSE_UP', 'up', 'en');
  assert.match(pulseEn.title, /Broad Rally Impulse/);
  assert.match(pulseEn.body, /60s median \+1\.25% · breadth 78%/);

  const inPlay = {
    symbol: 'SOL/USDT:USDT',
    severity: 'HIGH',
    data: { direction: 'long', factors: ['box_breakout'], box_breakout: true, price: 182.5 },
  };
  const inPlayZh = formatInPlayNotification(inPlay, 'zh');
  assert.match(inPlayZh.title, /强异动 · SOL 上行突破/);
  assert.match(inPlayZh.body, /突破24h高/);
  assert.match(inPlayZh.body, /现价 182\.50/);

  const inPlayEn = formatInPlayNotification(inPlay, 'en');
  assert.match(inPlayEn.title, /Strong Anomaly · SOL Breakout/);
  assert.match(inPlayEn.body, /24h High Break/);
  assert.match(inPlayEn.body, /Price 182\.50/);

  const legacy = { symbol: 'ETH/USDT:USDT', event_type: 'spike', data: { change_pct: -3.2 } };
  assert.equal(formatLegacyAnomalyNotification(legacy, 'zh').title, '异动告警 · ETH');
  assert.equal(formatLegacyAnomalyNotification(legacy, 'en').title, 'Anomaly Alert · ETH');
  assert.equal(formatLegacyAnomalyNotification(legacy, 'en').body, 'Change -3.20%');

  const ticket = { symbol: 'BTC/USDT:USDT', direction: 'long', grade: 'A', playbook_id: 'pb1' };
  assert.match(formatTicketNotification(ticket, 'zh').title, /决策票/);
  assert.match(formatTicketNotification(ticket, 'en').title, /Decision Ticket/);

  const notice = { symbol: 'BTC/USDT:USDT' };
  assert.equal(formatNoticeNotification(notice, 'zh').body, '检测到交易场景');
  assert.equal(formatNoticeNotification(notice, 'en').body, 'Scene detected');

  assert.equal(getTrayMenuLabels('zh').open, '打开 Kairos');
  assert.equal(getTrayMenuLabels('en').open, 'Open Kairos');
  assert.match(getTrayHideNotice('zh').title, /托盘/);
  assert.match(getTrayHideNotice('en').title, /tray/i);
});

test('getApplicationMenuTemplate returns macOS roles on darwin and null on Windows/Linux', () => {
  assert.deepEqual(getApplicationMenuTemplate('darwin'), [
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]);
  assert.equal(getApplicationMenuTemplate('win32'), null);
  assert.equal(getApplicationMenuTemplate('linux'), null);
});
