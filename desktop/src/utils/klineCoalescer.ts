import type { Bar, Timeframe } from '../types/kairos';
import { normalizeSymbolKey } from './doctrine';

export interface CoalescedKline {
  symbol: string;
  tf: Timeframe;
  bar: Bar;
}

export interface KlineCoalescerScheduler {
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
}

export interface KlineCoalescer {
  push: (symbol: string, tf: Timeframe, bar: Bar) => void;
  clear: () => void;
  dispose: () => void;
}

interface BufferedEntry {
  previous: CoalescedKline | null;
  latest: CoalescedKline;
}

function defaultScheduler(): KlineCoalescerScheduler {
  if (
    typeof requestAnimationFrame === 'function' &&
    typeof cancelAnimationFrame === 'function'
  ) {
    return {
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
    };
  }
  return {
    requestFrame: (cb) => Number(setTimeout(cb, 16)),
    cancelFrame: (id) => clearTimeout(id),
  };
}

/**
 * Coalesces high-frequency WebSocket kline ticks to at most one flush per
 * animation frame per (symbol, tf) key.
 *
 * If a candle rollover occurs within the same animation frame (bar.time >
 * buffered.bar.time), the final tick of the previous candle is preserved in
 * `previous` so callers flush it immediately before the new candle open.
 */
export function createKlineCoalescer(
  onFlush: (items: readonly CoalescedKline[]) => void,
  scheduler: KlineCoalescerScheduler = defaultScheduler(),
): KlineCoalescer {
  const buffer = new Map<string, BufferedEntry>();
  let frameId: number | null = null;
  let disposed = false;

  const flush = () => {
    frameId = null;
    if (disposed || buffer.size === 0) return;
    const batch: CoalescedKline[] = [];
    for (const entry of buffer.values()) {
      if (entry.previous) {
        batch.push(entry.previous);
      }
      batch.push(entry.latest);
    }
    buffer.clear();
    onFlush(batch);
  };

  const schedule = () => {
    if (disposed || frameId !== null) return;
    frameId = scheduler.requestFrame(flush);
  };

  const clear = () => {
    if (frameId !== null) {
      scheduler.cancelFrame(frameId);
      frameId = null;
    }
    buffer.clear();
  };

  return {
    push(symbol: string, tf: Timeframe, bar: Bar) {
      if (disposed) return;
      const key = `${normalizeSymbolKey(symbol)}|${tf}`;
      const existing = buffer.get(key);
      if (!existing) {
        buffer.set(key, { previous: null, latest: { symbol, tf, bar } });
      } else if (bar.time > existing.latest.bar.time) {
        existing.previous = existing.latest;
        existing.latest = { symbol, tf, bar };
      } else {
        existing.latest = { symbol, tf, bar };
      }
      schedule();
    },
    clear,
    dispose() {
      disposed = true;
      clear();
    },
  };
}
