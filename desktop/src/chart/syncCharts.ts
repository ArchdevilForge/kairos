import type { IChartApi, ISeriesApi, MouseEventParams, Time } from 'lightweight-charts';
import type { Bar } from '../types/kairos';
import { findBarByTime } from '../utils/chartMagnet';

export const RIGHT_PRICE_SCALE_MIN_WIDTH = 72;

/**
 * Exact-range sync refuses targets whose visible window would span more bars
 * than this. Without the cap, syncing a 4h pane against a 5m pane asks for tens
 * of thousands of bars and triggers runaway history fetching.
 */
const EXACT_SYNC_MAX_TARGET_BARS = 12000;

export interface SyncChartHandle {
  id: string;
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  getBars: () => readonly Bar[];
  getTimeframeSec: () => number;
  requestHistoryBefore?: (tsSec: number) => void;
  applyLiveBar: (bar: Bar, tfSec: number) => boolean;
}

/**
 * Convert a possibly fractional logical index (including left/right whitespace)
 * into a Unix-second timestamp on the given candle series.
 */
export function logicalToTimestamp(
  bars: readonly Bar[],
  tfSec: number,
  logicalIdx: number,
): number | null {
  if (bars.length === 0 || !Number.isFinite(logicalIdx)) return null;
  const step = tfSec > 0 ? tfSec : 300;
  if (logicalIdx <= 0) {
    return bars[0].time + logicalIdx * step;
  }
  const lastIdx = bars.length - 1;
  if (logicalIdx >= lastIdx) {
    return bars[lastIdx].time + (logicalIdx - lastIdx) * step;
  }
  const lo = Math.floor(logicalIdx);
  const hi = Math.min(lastIdx, lo + 1);
  const frac = logicalIdx - lo;
  return bars[lo].time + frac * (bars[hi].time - bars[lo].time);
}

/**
 * Inverse of logicalToTimestamp: map a Unix-second timestamp onto a target
 * chart's fractional logical coordinate space (supporting whitespace extrapolation).
 */
export function timestampToLogical(
  bars: readonly Bar[],
  tfSec: number,
  tsSec: number,
): number | null {
  if (bars.length === 0 || !Number.isFinite(tsSec)) return null;
  const step = tfSec > 0 ? tfSec : 300;
  if (tsSec <= bars[0].time) {
    return (tsSec - bars[0].time) / step;
  }
  const lastIdx = bars.length - 1;
  if (tsSec >= bars[lastIdx].time) {
    return lastIdx + (tsSec - bars[lastIdx].time) / step;
  }

  let lo = 0;
  let hi = lastIdx;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= tsSec) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, Math.min(lastIdx - 1, hi));
  const span = bars[idx + 1].time - bars[idx].time || step;
  return idx + (tsSec - bars[idx].time) / span;
}

export interface SyncChartGroupOptions {
  syncRange?: boolean;
  syncRangeMode?: 'exact' | 'proportional';
}

/**
 * Synchronize visible time range and crosshair across charts.
 * - 'exact' locks visible timestamps across charts (ideal for split-compare).
 * - 'proportional' preserves pixel bar density and anchors right-edge timestamps
 *   across mixed timeframes (e.g. 1h / 15m / 5m) so zoom/pan stay smooth.
 */
export function syncChartGroup(
  handles: SyncChartHandle[],
  options: SyncChartGroupOptions = {},
): () => void {
  if (handles.length < 2) {
    return () => {};
  }

  const syncRange = options.syncRange ?? true;
  const syncRangeMode = options.syncRangeMode ?? 'exact';
  let activeSourceId: string | null = null;
  const pendingRangeFrames = new Map<string, number>();
  const originalMinBarSpacing = new Map<SyncChartHandle, number>();
  const cleanups: Array<() => void> = [];

  const applyTargetRange = (target: SyncChartHandle, from: number, to: number) => {
    try {
      const scale = target.chart.timeScale();
      const cur = scale.getVisibleLogicalRange();
      if (
        cur &&
        Math.abs(cur.from - from) < 0.15 &&
        Math.abs(cur.to - to) < 0.15
      ) {
        return;
      }
      if (syncRangeMode === 'exact') {
        // lightweight-charts uses an inclusive range to calculate bar spacing.
        // Its default 0.5 px floor clips normal 4h -> 5m windows.
        const spacing = scale.width() / (to - from + 1);
        const minSpacing = scale.options().minBarSpacing;
        if (spacing > 0 && spacing < minSpacing) {
          if (!originalMinBarSpacing.has(target)) originalMinBarSpacing.set(target, minSpacing);
          scale.applyOptions({ minBarSpacing: spacing });
        }
      }
      scale.setVisibleLogicalRange({ from, to });
      // The library applies the range on its next animation frame. It may clamp
      // an out-of-history range, so comparing the emitted coordinates is unsafe.
      const previousFrame = pendingRangeFrames.get(target.id);
      if (previousFrame !== undefined) cancelAnimationFrame(previousFrame);
      pendingRangeFrames.set(
        target.id,
        requestAnimationFrame(() => pendingRangeFrames.delete(target.id)),
      );
    } catch {
      // Ignore transient disposal or unmounted chart state.
    }
  };

  const propagateRange = (source: SyncChartHandle) => {
    const srcBars = source.getBars();
    if (srcBars.length === 0) return;
    let srcLogical: { from: number; to: number } | null = null;
    try {
      srcLogical = source.chart.timeScale().getVisibleLogicalRange();
    } catch {
      return;
    }
    if (!srcLogical || !Number.isFinite(srcLogical.from) || !Number.isFinite(srcLogical.to)) {
      return;
    }

    const srcTf = source.getTimeframeSec();

    if (syncRangeMode === 'proportional') {
      const srcSpan = Math.max(10, srcLogical.to - srcLogical.from);
      const srcWidth = Math.max(1, source.chart.timeScale().width());
      const lastSrcIdx = srcBars.length - 1;
      const hasRightMargin = srcLogical.to >= lastSrcIdx;
      const rightFrac = hasRightMargin ? (srcLogical.to - lastSrcIdx) / srcSpan : 0;
      const rightTs = hasRightMargin
        ? null
        : logicalToTimestamp(srcBars, srcTf, srcLogical.to);
      if (!hasRightMargin && rightTs == null) return;

      activeSourceId = source.id;
      try {
        for (const target of handles) {
          if (target.id === source.id) continue;
          const targetBars = target.getBars();
          if (targetBars.length === 0) continue;
          const targetTf = target.getTimeframeSec();
          const targetWidth = Math.max(1, target.chart.timeScale().width());
          const targetSpan = Math.max(10, srcSpan * (targetWidth / srcWidth));
          const lastTargetIdx = targetBars.length - 1;

          let tTo: number;
          if (hasRightMargin) {
            tTo = lastTargetIdx + rightFrac * targetSpan;
          } else {
            const anchor = timestampToLogical(targetBars, targetTf, rightTs as number);
            if (anchor == null) continue;
            tTo = anchor;
          }
          const tFrom = tTo - targetSpan;

          applyTargetRange(target, tFrom, tTo);

          if (tFrom < 120) {
            target.requestHistoryBefore?.(targetBars[0].time);
          }
        }
      } finally {
        activeSourceId = null;
      }
      return;
    }

    const fromTs = logicalToTimestamp(srcBars, srcTf, srcLogical.from);
    const toTs = logicalToTimestamp(srcBars, srcTf, srcLogical.to);
    if (fromTs == null || toTs == null || toTs <= fromTs) return;

    activeSourceId = source.id;
    try {
      for (const target of handles) {
        if (target.id === source.id) continue;
        const targetBars = target.getBars();
        if (targetBars.length === 0) continue;
        const targetTf = target.getTimeframeSec();
        const targetTfSec = targetTf > 0 ? targetTf : 300;
        // Skip panes that would need an unreasonable number of bars to cover the
        // source window (e.g. 4h vs 5m). Avoids runaway history fetching.
        if ((toTs - fromTs) / targetTfSec > EXACT_SYNC_MAX_TARGET_BARS) continue;
        const tFrom = timestampToLogical(targetBars, targetTf, fromTs);
        const tTo = timestampToLogical(targetBars, targetTf, toTs);
        if (tFrom == null || tTo == null) continue;
        if (!Number.isFinite(tFrom) || !Number.isFinite(tTo)) continue;
        if (tTo <= tFrom) continue;

        try {
          applyTargetRange(target, tFrom, tTo);

          if (fromTs < targetBars[0].time + targetTfSec * 30) {
            target.requestHistoryBefore?.(targetBars[0].time);
          }
        } catch {
          // Never let one misbehaving target break sync for the rest of the group.
        }
      }
    } finally {
      activeSourceId = null;
    }
  };

  for (const source of handles) {
    const onVisibleLogicalRangeChange = () => {
      if (activeSourceId !== null || pendingRangeFrames.has(source.id)) return;
      propagateRange(source);
    };

    const onCrosshairMove = (param: MouseEventParams<Time>) => {
      if (activeSourceId !== null && activeSourceId !== source.id) return;
      activeSourceId = source.id;
      try {
        if (param.time == null || !param.point) {
          for (const target of handles) {
            if (target.id === source.id) continue;
            try {
              target.chart.clearCrosshairPosition();
            } catch {
              // Ignore disposed target.
            }
          }
          return;
        }

        const timeSec = typeof param.time === 'number' ? param.time : Number(param.time);
        if (!Number.isFinite(timeSec)) return;

        for (const target of handles) {
          if (target.id === source.id) continue;
          const targetBars = target.getBars();
          const targetTfSec = target.getTimeframeSec();
          const outOfRange =
            targetBars.length === 0 ||
            timeSec < targetBars[0].time ||
            timeSec > targetBars[targetBars.length - 1].time + targetTfSec - 1;
          const bar = outOfRange ? null : findBarByTime(targetBars, timeSec, false);
          const inMissingGap =
            bar != null && targetTfSec > 0 && timeSec - bar.time >= targetTfSec;
          if (!bar || inMissingGap) {
            try {
              target.chart.clearCrosshairPosition();
            } catch {
              // Ignore.
            }
            continue;
          }
          try {
            target.chart.setCrosshairPosition(
              bar.close,
              bar.time as Time,
              target.series,
            );
          } catch {
            // Ignore when target series has no plotted point at timestamp.
          }
        }
      } finally {
        activeSourceId = null;
      }
    };

    if (syncRange) {
      source.chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleLogicalRangeChange);
    }
    source.chart.subscribeCrosshairMove(onCrosshairMove);

    cleanups.push(() => {
      try {
        if (syncRange) {
          source.chart
            .timeScale()
            .unsubscribeVisibleLogicalRangeChange(onVisibleLogicalRangeChange);
        }
        source.chart.unsubscribeCrosshairMove(onCrosshairMove);
      } catch {
        // Chart already disposed.
      }
    });
  }

  if (syncRange) {
    // Align comparison chart immediately to the primary chart on mount.
    propagateRange(handles[0]);
  }

  return () => {
    for (const fn of cleanups) fn();
    for (const frame of pendingRangeFrames.values()) cancelAnimationFrame(frame);
    pendingRangeFrames.clear();
    for (const [target, minBarSpacing] of originalMinBarSpacing) {
      try {
        target.chart.timeScale().applyOptions({ minBarSpacing });
      } catch {
        // Chart already disposed.
      }
    }
  };
}
