import { describe, expect, it } from 'vitest';
import type { Bar } from '../types/kairos';
import { computeSmcOverlay } from './smc';

function makeBar(index: number, open: number, high: number, low: number, close: number): Bar {
  return {
    time: 1_700_000_000 + index * 300,
    open,
    high,
    low,
    close,
    volume: 100,
    quote_vol: 100 * close,
  };
}

function buildOscillatingBars(count: number): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < count; i += 1) {
    // Smooth trend + oscillation so internal (length 5) and swing (length 50) pivots form and break.
    const trend = Math.floor(i / 60) % 2 === 0 ? i * 0.35 : (count - i) * 0.35;
    const wave = Math.sin(i * 0.45) * 12 + Math.cos(i * 0.12) * 20;
    const base = 100 + trend + wave;
    const open = base;
    const close = base + Math.sin(i * 0.7) * 2;
    const high = Math.max(open, close) + 2;
    const low = Math.min(open, close) - 2;
    bars.push(makeBar(i, open, high, low, close));
  }
  return bars;
}

describe('computeSmcOverlay', () => {
  it('returns empty overlay when fewer than 15 bars are provided', () => {
    const shortBars = buildOscillatingBars(14);
    expect(computeSmcOverlay(shortBars)).toEqual({
      breaks: [],
      orderBlocks: [],
      equalLevels: [],
    });
  });

  it('detects internal BOS/CHoCH structure breaks and creates active order blocks', () => {
    // Craft a clear sequence: peak -> pullback -> bull break (BOS) -> deeper selloff -> bear break (CHoCH).
    const closes = [
      100,
      102,
      105,
      108,
      112,
      115, // bar 5: local high at 117
      113,
      110,
      107,
      104,
      102,
      101, // bars 6..11: lower highs confirm pivot high at bar 5
      103,
      106,
      110,
      114,
      119,
      122, // bar 16: close 119 > 117 => bull BOS
      120,
      118,
      115,
      111,
      108,
      106, // pullback
      109,
      112,
      114,
      113,
      110,
      105, // lower high
      101,
      98,
      95,
      93,
      91,
      90, // breaks prior pivot low => bear CHoCH
    ];
    const bars = closes.map((c, idx) => makeBar(idx, c - 0.5, c + 2, c - 2, c));
    const result = computeSmcOverlay(bars);

    expect(result.breaks.length).toBeGreaterThan(0);
    expect(result.breaks.some((b) => b.direction === 'bull' && b.tier === 'internal')).toBe(true);
    expect(result.breaks.some((b) => b.direction === 'bear' && b.tier === 'internal')).toBe(true);
    expect(result.breaks.some((b) => b.kind === 'CHoCH')).toBe(true);

    // Breaks must be sorted by endTime ascending.
    for (let i = 1; i < result.breaks.length; i += 1) {
      expect(result.breaks[i].endTime).toBeGreaterThanOrEqual(result.breaks[i - 1].endTime);
    }
  });

  it('is strictly causal: truncating future bars does not alter past structure breaks', () => {
    const fullBars = buildOscillatingBars(180);
    const cutoff = 90;
    const cutoffTime = fullBars[cutoff - 1].time;

    const prefixResult = computeSmcOverlay(fullBars.slice(0, cutoff));
    const fullResult = computeSmcOverlay(fullBars);

    // Every break that ended before or at cutoffTime in the full run that survives slicing caps
    // must also exist with identical properties in the prefix run.
    const fullUpToCutoff = fullResult.breaks.filter((b) => b.endTime <= cutoffTime);
    for (const brk of fullUpToCutoff) {
      expect(prefixResult.breaks).toContainEqual(brk);
    }
  });

  it('enforces maximum caps on breaks, active order blocks, and equal levels', () => {
    const bars = buildOscillatingBars(320);
    const result = computeSmcOverlay(bars);

    const swingBreaks = result.breaks.filter((b) => b.tier === 'swing');
    const internalBreaks = result.breaks.filter((b) => b.tier === 'internal');
    expect(swingBreaks.length).toBeLessThanOrEqual(8);
    expect(internalBreaks.length).toBeLessThanOrEqual(16);
    expect(result.orderBlocks.length).toBeLessThanOrEqual(5);
    expect(result.equalLevels.length).toBeLessThanOrEqual(3);

    for (const ob of result.orderBlocks) {
      expect(ob.top).toBeGreaterThan(ob.bottom);
      expect(ob.bottom).toBeGreaterThan(0);
    }
  });

  it('detects equal highs (EQH) and sweeps them when price trades above sweepBound', () => {
    // Two swing highs at ~120 separated by a dip, with EQ_LENGTH = 3 confirmation bars after each.
    const highs = [
      105,
      108,
      112,
      116,
      120.0, // idx 4: first high
      115,
      110,
      106,
      102, // idx 8: dip (confirms idx 4 at idx 7)
      107,
      112,
      116,
      120.02, // idx 12: second equal high within 0.1 * ATR
      115,
      110,
      108,
      109,
      110, // idx 15 confirms idx 12; stays below 120.02
    ];
    const bars = highs.map((h, idx) => makeBar(idx, h - 3, h, h - 5, h - 2));
    const unswept = computeSmcOverlay(bars);
    expect(unswept.equalLevels.some((eq) => eq.kind === 'EQH')).toBe(true);

    // Appending a bar that wicks above 120.02 sweeps the EQH level.
    const sweptBars = [...bars, makeBar(bars.length, 118, 125, 117, 124)];
    const swept = computeSmcOverlay(sweptBars);
    expect(swept.equalLevels.some((eq) => eq.kind === 'EQH')).toBe(false);
  });
});
