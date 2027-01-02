import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createRotatingLogger,
  formatDiagnosticsReport,
  redactSensitive,
} from '../diagnostics.mjs';
import { createDaemonSupervisor } from '../supervisor.mjs';

test('redactSensitive strips bearer tokens, query tokens, API secrets, and proxy credentials', () => {
  const raw = [
    'Authorization: Bearer super_secret_bearer_token_12345',
    'ws://127.0.0.1:9530/api/v1/ws?token=ws_token_abcdef123456&foo=bar',
    'KAIROSD_DESK_READY {"url":"http://127.0.0.1:9530","token":"ready_secret_999"}',
    'BYBIT_READONLY_API_KEY=bybit_key_123 BYBIT_READONLY_API_SECRET=bybit_sec_456',
    'OKX_READONLY_API_PASSPHRASE=my_pass_789',
    'proxy=http://alice:superpass@127.0.0.1:7890',
    'socks5://bob:sockspass@proxy.local:1080',
    'X-MBX-APIKEY: binance_header_secret_xyz',
  ].join('\n');

  const redacted = redactSensitive(raw);

  for (const secret of [
    'super_secret_bearer_token_12345',
    'ws_token_abcdef123456',
    'ready_secret_999',
    'bybit_key_123',
    'bybit_sec_456',
    'my_pass_789',
    'alice:superpass',
    'bob:sockspass',
    'binance_header_secret_xyz',
  ]) {
    assert.equal(
      redacted.includes(secret),
      false,
      `Expected secret "${secret}" to be redacted in:\n${redacted}`,
    );
  }

  assert.match(redacted, /http:\/\/\[REDACTED\]:\[REDACTED\]@127\.0\.0\.1:7890/);
  assert.match(redacted, /socks5:\/\/\[REDACTED\]:\[REDACTED\]@proxy\.local:1080/);
  assert.match(redacted, /foo=bar/);
});

test('createRotatingLogger caps at 2 files and returns redacted recent lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-log-test-'));
  try {
    const logger = createRotatingLogger({
      logDir: tmpDir,
      fileName: 'kairos-desktop.log',
      maxBytes: 1024,
      maxFiles: 2,
    });

    for (let i = 0; i < 40; i += 1) {
      logger.info(
        'kairosd',
        `line-${i} Authorization: Bearer secret_token_${i}_abcdef1234567890 payload=${'x'.repeat(40)}`,
      );
    }

    const files = fs.readdirSync(tmpDir);
    assert.ok(files.length <= 2, `Expected <= 2 files, got ${files.join(', ')}`);
    assert.ok(fs.existsSync(logger.logPath));
    assert.ok(fs.existsSync(logger.backupPath));

    const curSize = fs.statSync(logger.logPath).size;
    const bakSize = fs.statSync(logger.backupPath).size;
    assert.ok(curSize <= 1024, `Expected current log <= 1024 bytes, got ${curSize}`);
    assert.ok(bakSize <= 1024, `Expected backup log <= 1024 bytes, got ${bakSize}`);

    const recent = logger.readRecentLines(10);
    assert.equal(recent.length, 10);
    assert.match(recent[recent.length - 1], /line-39/);
    for (const line of recent) {
      assert.equal(line.includes('secret_token_'), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatDiagnosticsReport redacts all fields including extraContext', () => {
  const report = formatDiagnosticsReport({
    appVersion: '0.6.0',
    platform: 'linux',
    arch: 'x64',
    configPath: '/home/user/.config/kairos/config.yaml',
    logPath: '/tmp/kairos.log',
    daemonStatus: {
      state: 'halted',
      restartCount: 3,
      maxRestarts: 3,
      lastError: 'failed with Bearer topsecret_abc12345',
      lastExitCode: 1,
      lastExitSignal: null,
    },
    recentLogs: ['2027-01-01T00:00:00Z [INFO] [kairosd] started'],
    extraContext: 'proxy=http://user:pw123@127.0.0.1:7890',
  });

  assert.match(report, /App Version: 0\.6\.0/);
  assert.match(report, /Daemon State: halted/);
  assert.equal(report.includes('topsecret_abc12345'), false);
  assert.equal(report.includes('pw123'), false);
});

test('createDaemonSupervisor bounds auto-restarts to 3 per 5-minute window with exponential backoff', () => {
  let clock = 1_000_000;
  const sup = createDaemonSupervisor({
    maxRestarts: 3,
    windowMs: 5 * 60 * 1000,
    baseDelayMs: 1500,
    maxDelayMs: 15_000,
    now: () => clock,
  });

  sup.markRunning();
  assert.equal(sup.getStatus().state, 'running');

  const r1 = sup.recordUnexpectedExit({ code: 1, signal: null });
  assert.equal(r1.shouldRestart, true);
  assert.equal(r1.delayMs, 1500);
  assert.equal(r1.status.state, 'restarting');
  assert.equal(r1.status.restartCount, 1);

  clock += 10_000;
  const r2 = sup.recordUnexpectedExit({ code: 1, signal: null });
  assert.equal(r2.shouldRestart, true);
  assert.equal(r2.delayMs, 3000);
  assert.equal(r2.status.restartCount, 2);

  clock += 10_000;
  const r3 = sup.recordUnexpectedExit({ code: null, signal: 'SIGSEGV' });
  assert.equal(r3.shouldRestart, true);
  assert.equal(r3.delayMs, 6000);
  assert.equal(r3.status.restartCount, 3);

  // 4th exit within 5 minutes halts supervision
  clock += 10_000;
  const r4 = sup.recordUnexpectedExit({ code: 2, signal: null });
  assert.equal(r4.shouldRestart, false);
  assert.equal(r4.delayMs, 0);
  assert.equal(r4.status.state, 'halted');
  assert.equal(r4.status.restartCount, 3);

  // After 5-minute window elapses, restarts are allowed again
  clock += 5 * 60 * 1000 + 1;
  const r5 = sup.recordUnexpectedExit({ code: 1, signal: null });
  assert.equal(r5.shouldRestart, true);
  assert.equal(r5.delayMs, 1500);
  assert.equal(r5.status.restartCount, 1);

  // Manual reset clears window and error state
  sup.resetWindow();
  assert.equal(sup.getStatus().restartCount, 0);
  assert.equal(sup.getStatus().lastError, null);
});
