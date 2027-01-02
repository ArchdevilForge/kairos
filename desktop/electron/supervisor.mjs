export const DEFAULT_MAX_RESTARTS = 3;
export const DEFAULT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_BASE_DELAY_MS = 1500;
export const DEFAULT_MAX_DELAY_MS = 15_000;

/**
 * Bounded daemon supervisor tracking unexpected exits within a sliding window
 * and computing exponential backoff delays.
 */
export function createDaemonSupervisor({
  maxRestarts = DEFAULT_MAX_RESTARTS,
  windowMs = DEFAULT_WINDOW_MS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  now = () => Date.now(),
} = {}) {
  let state = 'idle';
  let external = false;
  let restartTimestamps = [];
  let nextRetryMs = 0;
  let lastError = null;
  let lastExitCode = null;
  let lastExitSignal = null;
  let updatedAt = now();

  function pruneWindow(ts) {
    const cutoff = ts - windowMs;
    restartTimestamps = restartTimestamps.filter((item) => item > cutoff);
  }

  function getStatus() {
    const ts = now();
    pruneWindow(ts);
    return {
      state,
      external,
      restartCount: restartTimestamps.length,
      maxRestarts,
      windowMs,
      nextRetryMs,
      lastError,
      lastExitCode,
      lastExitSignal,
      updatedAt,
    };
  }

  function markStarting({ isExternal = false } = {}) {
    external = Boolean(isExternal);
    state = 'starting';
    nextRetryMs = 0;
    updatedAt = now();
    return getStatus();
  }

  function markRunning({ isExternal = external } = {}) {
    external = Boolean(isExternal);
    state = 'running';
    nextRetryMs = 0;
    lastError = null;
    updatedAt = now();
    return getStatus();
  }

  function markStopped() {
    state = 'stopped';
    nextRetryMs = 0;
    updatedAt = now();
    return getStatus();
  }

  function markHalted(errorMessage) {
    state = 'halted';
    nextRetryMs = 0;
    if (errorMessage) {
      lastError = String(errorMessage);
    }
    updatedAt = now();
    return getStatus();
  }

  function resetWindow() {
    restartTimestamps = [];
    nextRetryMs = 0;
    lastError = null;
    lastExitCode = null;
    lastExitSignal = null;
    updatedAt = now();
    return getStatus();
  }

  function recordUnexpectedExit({ code = null, signal = null, error = null } = {}) {
    const ts = now();
    pruneWindow(ts);
    lastExitCode = code;
    lastExitSignal = signal;
    lastError =
      error ||
      `kairosd exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
    updatedAt = ts;

    if (restartTimestamps.length >= maxRestarts) {
      state = 'halted';
      nextRetryMs = 0;
      return {
        shouldRestart: false,
        delayMs: 0,
        status: getStatus(),
      };
    }

    const attemptIndex = restartTimestamps.length;
    const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attemptIndex);
    restartTimestamps.push(ts);
    state = 'restarting';
    nextRetryMs = delayMs;
    return {
      shouldRestart: true,
      delayMs,
      status: getStatus(),
    };
  }

  return {
    getStatus,
    markStarting,
    markRunning,
    markStopped,
    markHalted,
    resetWindow,
    recordUnexpectedExit,
  };
}
