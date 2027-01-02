import { execFileSync, spawn as defaultSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 16_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_STABILITY_WINDOW_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;

export function findInPath(exeName, env = process.env) {
  const pathEnv = env.PATH || '';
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

export function resolveConfigPath({ repoRoot, env = process.env } = {}) {
  if (env.KAIROS_CONFIG) {
    return env.KAIROS_CONFIG;
  }
  const candidates = [
    repoRoot ? path.join(repoRoot, 'config', 'config.yaml') : null,
    path.join(os.homedir(), '.config', 'kairos', 'config.yaml'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(os.homedir(), '.config', 'kairos', 'config.yaml');
}

export function resolveExternalDeskConfig(env = process.env) {
  if (env.KAIROS_DESK_URL && env.KAIROS_DESK_TOKEN) {
    const url = env.KAIROS_DESK_URL.replace(/\/+$/, '');
    const wsUrl =
      env.KAIROS_DESK_WS_URL ||
      `${url.replace(/^http/i, 'ws')}/api/v1/ws`;
    return {
      url,
      wsUrl,
      token: env.KAIROS_DESK_TOKEN,
    };
  }
  return null;
}

export function createDaemonSupervisor(options = {}) {
  const {
    repoRoot = process.cwd(),
    env = process.env,
    resourcesPath = process.resourcesPath,
    spawnFn = defaultSpawn,
    resolveBinaryFn,
    resolveConfigPathFn,
    buildSpawnArgs,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    stabilityWindowMs = DEFAULT_STABILITY_WINDOW_MS,
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    logger = console,
  } = options;

  let status = 'stopped';
  let attempt = 0;
  let nextRetryMs = null;
  let lastError = null;
  let config = null;
  let managed = !resolveExternalDeskConfig(env);
  let updatedAt = Date.now();

  let daemonProc = null;
  let tempBuiltBin = null;
  let stopping = false;
  let stopped = false;
  let restartTimer = null;
  let stabilityTimer = null;
  let inFlightRestart = null;
  let activeGeneration = 0;

  const listeners = new Set();

  function getHealth() {
    return {
      status,
      attempt,
      maxAttempts,
      nextRetryMs,
      lastError,
      config: config ? { ...config } : null,
      managed,
      updatedAt,
    };
  }

  function emitHealth() {
    updatedAt = Date.now();
    const snapshot = getHealth();
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        logger.error?.('[kairos-supervisor] health listener error:', err);
      }
    }
    return snapshot;
  }

  function setHealth(patch) {
    if (patch.status !== undefined) status = patch.status;
    if (patch.attempt !== undefined) attempt = patch.attempt;
    if (patch.nextRetryMs !== undefined) nextRetryMs = patch.nextRetryMs;
    if (patch.lastError !== undefined) lastError = patch.lastError;
    if (patch.config !== undefined) config = patch.config ? { ...patch.config } : null;
    if (patch.managed !== undefined) managed = patch.managed;
    return emitHealth();
  }

  function clearRestartTimer() {
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function clearStabilityTimer() {
    if (stabilityTimer !== null) {
      clearTimeout(stabilityTimer);
      stabilityTimer = null;
    }
  }

  function computeBackoffMs(nextAttempt) {
    const exp = Math.max(0, nextAttempt - 1);
    return Math.min(maxDelayMs, baseDelayMs * Math.pow(2, exp));
  }

  function resolveKairosdBinary() {
    if (typeof resolveBinaryFn === 'function') {
      return resolveBinaryFn();
    }
    const exeName = process.platform === 'win32' ? 'kairosd.exe' : 'kairosd';
    const candidates = [
      env.KAIROSD_BIN,
      resourcesPath ? path.join(resourcesPath, exeName) : null,
      path.join(repoRoot, exeName),
      path.join(repoRoot, 'bin', exeName),
      findInPath(exeName, env),
    ].filter(Boolean);

    for (const c of candidates) {
      try {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      } catch {
        // continue
      }
    }

    const goMod = path.join(repoRoot, 'go.mod');
    const goBin = findInPath(process.platform === 'win32' ? 'go.exe' : 'go', env);
    if (fs.existsSync(goMod) && goBin) {
      const outBin = path.join(
        os.tmpdir(),
        `kairosd-desk-${process.pid}${process.platform === 'win32' ? '.exe' : ''}`,
      );
      execFileSync(goBin, ['build', '-o', outBin, './cmd/kairosd'], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
      tempBuiltBin = outBin;
      return outBin;
    }

    throw new Error(
      'Unable to locate kairosd binary. Build it with `go build -o kairosd ./cmd/kairosd` or set KAIROSD_BIN.',
    );
  }

  async function terminateProc(proc) {
    if (!proc) return;
    if (proc.exitCode !== null || proc.signalCode !== null) return;

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, killTimeoutMs);

      proc.once('exit', finish);
      try {
        proc.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  function startStabilityWindow(generation) {
    clearStabilityTimer();
    if (attempt <= 0 || stopped || stopping) return;
    stabilityTimer = setTimeout(() => {
      stabilityTimer = null;
      if (stopped || stopping || generation !== activeGeneration || status !== 'running') {
        return;
      }
      if (attempt !== 0) {
        setHealth({ attempt: 0, nextRetryMs: null, lastError: null });
      }
    }, stabilityWindowMs);
    if (typeof stabilityTimer.unref === 'function') {
      stabilityTimer.unref();
    }
  }

  function scheduleBackoffRestart(reasonMessage) {
    clearStabilityTimer();
    clearRestartTimer();

    if (stopped || stopping || !managed) {
      return;
    }

    const nextAttempt = attempt + 1;
    if (nextAttempt > maxAttempts) {
      setHealth({
        status: 'failed',
        attempt: maxAttempts,
        nextRetryMs: null,
        lastError: reasonMessage,
      });
      return;
    }

    const delayMs = computeBackoffMs(nextAttempt);
    setHealth({
      status: 'restarting',
      attempt: nextAttempt,
      nextRetryMs: delayMs,
      lastError: reasonMessage,
    });

    const scheduledGeneration = activeGeneration;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopped || stopping || scheduledGeneration !== activeGeneration) {
        return;
      }
      void runRestartAttempt(scheduledGeneration);
    }, delayMs);
  }

  async function runRestartAttempt(expectedGeneration) {
    if (stopped || stopping || expectedGeneration !== activeGeneration) {
      return;
    }
    try {
      const nextConfig = await spawnOnce(expectedGeneration);
      if (stopped || stopping || expectedGeneration !== activeGeneration) {
        return;
      }
      setHealth({
        status: 'running',
        nextRetryMs: null,
        lastError: null,
        config: nextConfig,
      });
      startStabilityWindow(expectedGeneration);
    } catch (err) {
      if (stopped || stopping || expectedGeneration !== activeGeneration) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.error?.(`[kairos-supervisor] restart attempt ${attempt}/${maxAttempts} failed:`, message);
      scheduleBackoffRestart(message);
    }
  }

  function spawnOnce(generation) {
    const external = resolveExternalDeskConfig(env);
    if (external) {
      managed = false;
      return Promise.resolve(external);
    }
    managed = true;

    const binPath = resolveKairosdBinary();
    const cfgPath =
      typeof resolveConfigPathFn === 'function'
        ? resolveConfigPathFn()
        : resolveConfigPath({ repoRoot, env });
    const spawnArgs =
      typeof buildSpawnArgs === 'function'
        ? buildSpawnArgs({ binPath, cfgPath })
        : ['--desk-listen', '127.0.0.1:0', '--config', cfgPath];

    return new Promise((resolve, reject) => {
      if (stopped || stopping || generation !== activeGeneration) {
        reject(new Error('Daemon supervisor stopped before spawn'));
        return;
      }

      let proc;
      try {
        proc = spawnFn(binPath, spawnArgs, {
          cwd: repoRoot,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      daemonProc = proc;
      let settled = false;
      let rl = null;

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          rl?.close();
          if (daemonProc === proc) {
            daemonProc = null;
          }
          try {
            proc.kill('SIGTERM');
          } catch {
            // ignore
          }
          reject(new Error('Timed out waiting for KAIROSD_DESK_READY'));
        }
      }, startTimeoutMs);

      if (proc.stdout) {
        rl = readline.createInterface({ input: proc.stdout });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!settled && trimmed.startsWith('KAIROSD_DESK_READY ')) {
            try {
              const raw = trimmed.slice('KAIROSD_DESK_READY '.length);
              const parsed = JSON.parse(raw);
              settled = true;
              clearTimeout(timeout);
              if (stopped || stopping || generation !== activeGeneration) {
                rl?.close();
                void terminateProc(proc);
                reject(new Error('Daemon supervisor stopped during startup'));
                return;
              }
              resolve({
                url: String(parsed.url || '').replace(/\/+$/, ''),
                wsUrl: String(parsed.ws_url || parsed.wsUrl || ''),
                token: String(parsed.token || ''),
              });
            } catch (err) {
              settled = true;
              clearTimeout(timeout);
              rl?.close();
              reject(
                new Error(
                  `Invalid KAIROSD_DESK_READY JSON: ${err instanceof Error ? err.message : String(err)}`,
                ),
              );
            }
          } else {
            logger.log?.(`[kairosd] ${line}`);
          }
        });
      }

      proc.stderr?.on('data', (chunk) => {
        process.stderr.write(`[kairosd] ${chunk}`);
      });

      proc.on('error', (err) => {
        if (daemonProc === proc) {
          daemonProc = null;
        }
        rl?.close();
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err instanceof Error ? err : new Error(String(err)));
        } else if (!stopped && !stopping && generation === activeGeneration) {
          const message = `kairosd process error: ${err instanceof Error ? err.message : String(err)}`;
          logger.error?.(message);
          scheduleBackoffRestart(message);
        }
      });

      proc.on('exit', (code, signal) => {
        if (daemonProc === proc) {
          daemonProc = null;
        }
        rl?.close();
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`kairosd exited early (code=${code}, signal=${signal})`));
        } else if (!stopped && !stopping && generation === activeGeneration) {
          const message = `kairosd terminated unexpectedly (code=${code}, signal=${signal})`;
          logger.error?.(message);
          scheduleBackoffRestart(message);
        }
      });
    });
  }

  async function start() {
    stopped = false;
    stopping = false;
    clearRestartTimer();
    clearStabilityTimer();
    activeGeneration += 1;
    const generation = activeGeneration;

    const external = resolveExternalDeskConfig(env);
    if (external) {
      managed = false;
      setHealth({
        status: 'running',
        attempt: 0,
        nextRetryMs: null,
        lastError: null,
        config: external,
        managed: false,
      });
      return external;
    }

    managed = true;
    setHealth({
      status: 'starting',
      attempt: 0,
      nextRetryMs: null,
      lastError: null,
      managed: true,
    });

    try {
      const nextConfig = await spawnOnce(generation);
      if (stopped || stopping || generation !== activeGeneration) {
        throw new Error('Daemon supervisor stopped during startup');
      }
      setHealth({
        status: 'running',
        attempt: 0,
        nextRetryMs: null,
        lastError: null,
        config: nextConfig,
      });
      return nextConfig;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!stopped && !stopping && generation === activeGeneration) {
        setHealth({
          status: 'failed',
          nextRetryMs: null,
          lastError: message,
        });
      }
      throw err;
    }
  }

  async function restart() {
    if (stopped || stopping) {
      return getHealth();
    }
    if (inFlightRestart) {
      return inFlightRestart;
    }

    inFlightRestart = (async () => {
      clearRestartTimer();
      clearStabilityTimer();
      activeGeneration += 1;
      const generation = activeGeneration;

      const external = resolveExternalDeskConfig(env);
      if (external) {
        managed = false;
        return setHealth({
          status: 'running',
          attempt: 0,
          nextRetryMs: null,
          lastError: null,
          config: external,
          managed: false,
        });
      }

      managed = true;
      const prevProc = daemonProc;
      daemonProc = null;
      if (prevProc) {
        await terminateProc(prevProc);
      }

      if (stopped || stopping || generation !== activeGeneration) {
        return getHealth();
      }

      setHealth({
        status: 'restarting',
        attempt: 0,
        nextRetryMs: null,
        lastError: null,
        managed: true,
      });

      try {
        const nextConfig = await spawnOnce(generation);
        if (stopped || stopping || generation !== activeGeneration) {
          return getHealth();
        }
        const snap = setHealth({
          status: 'running',
          attempt: 0,
          nextRetryMs: null,
          lastError: null,
          config: nextConfig,
        });
        return snap;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error?.('[kairos-supervisor] manual restart failed:', message);
        if (!stopped && !stopping && generation === activeGeneration) {
          scheduleBackoffRestart(message);
        }
        return getHealth();
      }
    })();

    try {
      return await inFlightRestart;
    } finally {
      inFlightRestart = null;
    }
  }

  async function stop() {
    stopping = true;
    stopped = true;
    activeGeneration += 1;
    clearRestartTimer();
    clearStabilityTimer();

    const proc = daemonProc;
    daemonProc = null;
    if (proc) {
      await terminateProc(proc);
    }

    if (tempBuiltBin && fs.existsSync(tempBuiltBin)) {
      try {
        fs.unlinkSync(tempBuiltBin);
      } catch {
        // ignore
      }
      tempBuiltBin = null;
    }

    setHealth({
      status: 'stopped',
      nextRetryMs: null,
    });
  }

  function onHealthChange(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    start,
    restart,
    stop,
    getHealth,
    getConfig: () => (config ? { ...config } : null),
    getActivePid: () => daemonProc?.pid ?? null,
    onHealthChange,
  };
}
