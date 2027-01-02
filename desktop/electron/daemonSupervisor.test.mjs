import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { createDaemonSupervisor } from './daemonSupervisor.mjs';
import { attachWindowRecoveryHandlers } from './windowRecovery.mjs';

function waitFor(predicate, timeoutMs = 4_000, intervalMs = 10) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      try {
        if (predicate()) {
          resolve();
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function createMockDaemonScript({
  port,
  token,
  exitImmediately = false,
  exitAfterMs = null,
}) {
  if (exitImmediately) {
    return `process.stderr.write('boom\\n'); process.exit(2);`;
  }
  const ready = JSON.stringify({
    url: `http://127.0.0.1:${port}`,
    ws_url: `ws://127.0.0.1:${port}/api/v1/ws`,
    token,
  });
  return `
    console.log('KAIROSD_DESK_READY ' + ${JSON.stringify(ready)});
    process.on('SIGTERM', () => process.exit(0));
    ${exitAfterMs !== null ? `setTimeout(() => process.exit(1), ${exitAfterMs});` : 'setInterval(() => {}, 1000);'}
  `;
}

const silentLogger = { log: () => {}, error: () => {} };

describe('createDaemonSupervisor', () => {
  it('restarts crashed kairosd mid-session with refreshed ephemeral credentials', async () => {
    let spawnCount = 0;
    const transitions = [];

    const supervisor = createDaemonSupervisor({
      env: {},
      resolveBinaryFn: () => process.execPath,
      resolveConfigPathFn: () => '/tmp/unused.yaml',
      buildSpawnArgs: () => {
        spawnCount += 1;
        return [
          '-e',
          createMockDaemonScript({
            port: 19000 + spawnCount,
            token: `tok-${spawnCount}`,
          }),
        ];
      },
      baseDelayMs: 25,
      maxDelayMs: 100,
      maxAttempts: 3,
      stabilityWindowMs: 500,
      logger: silentLogger,
    });

    supervisor.onHealthChange((h) => transitions.push(h));

    try {
      const initial = await supervisor.start();
      assert.equal(initial.url, 'http://127.0.0.1:19001');
      assert.equal(initial.token, 'tok-1');
      assert.equal(supervisor.getHealth().status, 'running');

      const firstPid = supervisor.getActivePid();
      assert.ok(firstPid);
      process.kill(firstPid, 'SIGKILL');

      await waitFor(
        () =>
          supervisor.getHealth().status === 'running' &&
          supervisor.getConfig()?.token === 'tok-2',
      );

      const statuses = transitions.map((t) => t.status);
      assert.ok(statuses.includes('restarting'), `expected restarting in ${statuses.join(',')}`);
      assert.equal(supervisor.getConfig().url, 'http://127.0.0.1:19002');
      assert.equal(supervisor.getConfig().wsUrl, 'ws://127.0.0.1:19002/api/v1/ws');
      assert.equal(supervisor.getConfig().token, 'tok-2');
      assert.equal(supervisor.getHealth().attempt, 1);
    } finally {
      await supervisor.stop();
    }
  });

  it('enters failed state after maxAttempts consecutive crashes and recovers on manual restart()', async () => {
    let spawnCount = 0;
    let shouldFail = false;

    const supervisor = createDaemonSupervisor({
      env: {},
      resolveBinaryFn: () => process.execPath,
      resolveConfigPathFn: () => '/tmp/unused.yaml',
      buildSpawnArgs: () => {
        spawnCount += 1;
        return [
          '-e',
          createMockDaemonScript({
            port: 19100 + spawnCount,
            token: `tok-${spawnCount}`,
            exitImmediately: shouldFail,
          }),
        ];
      },
      baseDelayMs: 15,
      maxDelayMs: 40,
      maxAttempts: 2,
      stabilityWindowMs: 500,
      logger: silentLogger,
    });

    try {
      await supervisor.start();
      shouldFail = true;
      const pid = supervisor.getActivePid();
      assert.ok(pid);
      process.kill(pid, 'SIGKILL');

      await waitFor(() => supervisor.getHealth().status === 'failed');
      const failedHealth = supervisor.getHealth();
      assert.equal(failedHealth.attempt, 2);
      assert.equal(failedHealth.maxAttempts, 2);
      assert.ok(failedHealth.lastError);

      // Ensure no further auto-spawns occur after reaching failed state.
      const spawnsAtFailure = spawnCount;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(spawnCount, spawnsAtFailure);

      // Manual restart resets retry counter and recovers.
      shouldFail = false;
      const recovered = await supervisor.restart();
      assert.equal(recovered.status, 'running');
      assert.equal(recovered.attempt, 0);
      assert.equal(recovered.lastError, null);
      assert.equal(recovered.config.token, `tok-${spawnCount}`);
    } finally {
      await supervisor.stop();
    }
  });

  it('resets retry counter only after stabilityWindowMs of healthy uptime', async () => {
    let spawnCount = 0;

    const supervisor = createDaemonSupervisor({
      env: {},
      resolveBinaryFn: () => process.execPath,
      resolveConfigPathFn: () => '/tmp/unused.yaml',
      buildSpawnArgs: () => {
        spawnCount += 1;
        return [
          '-e',
          createMockDaemonScript({
            port: 19200 + spawnCount,
            token: `tok-${spawnCount}`,
          }),
        ];
      },
      baseDelayMs: 15,
      maxDelayMs: 50,
      maxAttempts: 5,
      stabilityWindowMs: 120,
      logger: silentLogger,
    });

    try {
      await supervisor.start();

      // Crash #1 -> recovers with attempt = 1
      process.kill(supervisor.getActivePid(), 'SIGKILL');
      await waitFor(
        () =>
          supervisor.getHealth().status === 'running' &&
          supervisor.getConfig()?.token === 'tok-2',
      );
      assert.equal(supervisor.getHealth().attempt, 1);

      // Wait for stability window to reset attempt -> 0
      await waitFor(() => supervisor.getHealth().attempt === 0);

      // Crash #2 after stability window should start back at attempt = 1
      process.kill(supervisor.getActivePid(), 'SIGKILL');
      await waitFor(
        () =>
          supervisor.getHealth().status === 'running' &&
          supervisor.getConfig()?.token === 'tok-3',
      );
      assert.equal(supervisor.getHealth().attempt, 1);
    } finally {
      await supervisor.stop();
    }
  });

  it('cancels pending backoff timers on stop() and leaves zero orphan child processes', async () => {
    let spawnCount = 0;

    const supervisor = createDaemonSupervisor({
      env: {},
      resolveBinaryFn: () => process.execPath,
      resolveConfigPathFn: () => '/tmp/unused.yaml',
      buildSpawnArgs: () => {
        spawnCount += 1;
        return [
          '-e',
          createMockDaemonScript({
            port: 19300 + spawnCount,
            token: `tok-${spawnCount}`,
          }),
        ];
      },
      baseDelayMs: 250,
      maxDelayMs: 500,
      maxAttempts: 5,
      stabilityWindowMs: 500,
      logger: silentLogger,
    });

    await supervisor.start();
    assert.equal(spawnCount, 1);

    process.kill(supervisor.getActivePid(), 'SIGKILL');
    await waitFor(() => supervisor.getHealth().status === 'restarting');

    await supervisor.stop();
    assert.equal(supervisor.getHealth().status, 'stopped');
    assert.equal(supervisor.getActivePid(), null);

    // Wait longer than baseDelayMs to prove timer was cancelled and no child spawned.
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(spawnCount, 1);
    assert.equal(supervisor.getActivePid(), null);
  });

  it('disables spawning and automatic restarts when external env overrides are active', async () => {
    let spawnCount = 0;
    const supervisor = createDaemonSupervisor({
      env: {
        KAIROS_DESK_URL: 'http://127.0.0.1:9530/',
        KAIROS_DESK_TOKEN: 'external-token',
      },
      spawnFn: () => {
        spawnCount += 1;
        throw new Error('should not spawn');
      },
      logger: silentLogger,
    });

    const cfg = await supervisor.start();
    assert.deepEqual(cfg, {
      url: 'http://127.0.0.1:9530',
      wsUrl: 'ws://127.0.0.1:9530/api/v1/ws',
      token: 'external-token',
    });
    assert.equal(spawnCount, 0);
    assert.equal(supervisor.getHealth().managed, false);
    assert.equal(supervisor.getHealth().status, 'running');
    await supervisor.stop();
  });
});

describe('attachWindowRecoveryHandlers', () => {
  function createMockWindow() {
    const webContents = new EventEmitter();
    let visible = false;
    let destroyed = false;
    return {
      webContents,
      isVisible: () => visible,
      isDestroyed: () => destroyed,
      show: () => {
        visible = true;
      },
      destroy: () => {
        destroyed = true;
      },
    };
  }

  it('ignores ERR_ABORTED (-3) and subframe did-fail-load events', () => {
    const win = createMockWindow();
    let reloads = 0;
    let dialogs = 0;

    attachWindowRecoveryHandlers({
      win,
      loadContent: () => {
        reloads += 1;
      },
      showRecoveryDialog: async () => {
        dialogs += 1;
        return 'retry';
      },
      onQuit: () => {},
      isQuitting: () => false,
      maxAutoReloads: 2,
      logger: silentLogger,
    });

    win.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://localhost', true);
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost/frame', false);

    assert.equal(reloads, 0);
    assert.equal(dialogs, 0);
    assert.equal(win.isVisible(), false);
  });

  it('caps auto-reloads on did-fail-load, reveals window, and prompts recovery dialog', async () => {
    const win = createMockWindow();
    let reloads = 0;
    let dialogCalls = 0;
    let quitCalls = 0;
    let nextChoice = 'retry';

    attachWindowRecoveryHandlers({
      win,
      loadContent: () => {
        reloads += 1;
      },
      showRecoveryDialog: async () => {
        dialogCalls += 1;
        return nextChoice;
      },
      onQuit: () => {
        quitCalls += 1;
      },
      isQuitting: () => false,
      maxAutoReloads: 2,
      logger: silentLogger,
    });

    // First 2 failures trigger auto-reload and reveal window
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173', true);
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173', true);
    assert.equal(reloads, 2);
    assert.equal(dialogCalls, 0);
    assert.equal(win.isVisible(), true);

    // Third failure hits cap -> shows dialog; user picks retry -> resets count and reloads
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173', true);
    await waitFor(() => dialogCalls === 1 && reloads === 3);

    // did-finish-load resets counter
    win.webContents.emit('did-finish-load');
    nextChoice = 'quit';
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
    await waitFor(() => dialogCalls === 2 && quitCalls === 1);
  });
});
