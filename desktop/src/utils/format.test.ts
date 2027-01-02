import { TickMarkType, type Time } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';
import {
  fmtChartCrosshairUtc8,
  fmtChartTickUtc8,
  fmtCompactUsd,
  fmtDateTimeSec,
  fmtDateTimeWithSec,
  fmtDurationSec,
  fmtIsoUtc8,
  fmtPctPoints,
  fmtPrice,
  fmtQty,
  fmtR,
  fmtRatioPct,
  fmtUsd,
  fmtUsdSizing,
  TIMEFRAME_SECONDS,
  toUnixSecFromChartTime,
} from './format';

describe('TIMEFRAME_SECONDS', () => {
  it('maps every supported timeframe to exact seconds', () => {
    expect(TIMEFRAME_SECONDS).toEqual({
      '1m': 60,
      '5m': 300,
      '15m': 900,
      '1h': 3600,
      '4h': 14400,
      '1d': 86400,
    });
  });
});

describe('numeric and currency formatters', () => {
  it('formats prices adaptively without scientific notation', () => {
    expect(fmtPrice(null)).toBe('—');
    expect(fmtPrice(Number.NaN)).toBe('—');
    expect(fmtPrice(0)).toBe('0.00');
    expect(fmtPrice(68432.5)).toBe('68432.50');
    expect(fmtPrice(12.34567)).toBe('12.3457');
    expect(fmtPrice(0.0001234)).toBe('0.0001234');
    expect(fmtPrice(0.00000001)).toBe('0.00000001');
  });

  it('formats USD values with optional sign', () => {
    expect(fmtUsd(null)).toBe('—');
    expect(fmtUsd(1234.5)).toBe('$1,234.50');
    expect(fmtUsd(1234.5, true)).toBe('+$1,234.50');
    expect(fmtUsd(-42.1, true)).toBe('-$42.10');
    expect(fmtUsd(0, true)).toBe('$0.00');
  });

  it('formats sizing USD with whole dollars >= $100 and 2 decimals below', () => {
    expect(fmtUsdSizing(0)).toBe('—');
    expect(fmtUsdSizing(-10)).toBe('—');
    expect(fmtUsdSizing(50.5)).toBe('$50.50');
    expect(fmtUsdSizing(1500)).toBe('$1,500');
  });

  it('formats compact USD across M, K, hundreds, and sub-dollar magnitudes', () => {
    expect(fmtCompactUsd(undefined)).toBe('—');
    expect(fmtCompactUsd(1_250_000)).toBe('$1.25M');
    expect(fmtCompactUsd(250_000)).toBe('$250K');
    expect(fmtCompactUsd(11_800, true)).toBe('+$11.8K');
    expect(fmtCompactUsd(-588)).toBe('-$588');
    expect(fmtCompactUsd(0.45)).toBe('$0.45');
    expect(fmtCompactUsd(12.34)).toBe('$12.3');
  });

  it('formats R-multiples, percentages, ratios, and quantities', () => {
    expect(fmtR(1.85)).toBe('+1.85R');
    expect(fmtR(-1)).toBe('-1.00R');
    expect(fmtR(1.5, false, 1)).toBe('1.5R');
    expect(fmtR(null)).toBe('—');

    expect(fmtPctPoints(0.75)).toBe('+0.75%');
    expect(fmtPctPoints(-2.5, 1)).toBe('-2.5%');
    expect(fmtPctPoints(0.75, 2, false)).toBe('0.75%');

    expect(fmtRatioPct(0.429)).toBe('42.9%');
    expect(fmtRatioPct(0.125, 1, true)).toBe('+12.5%');

    expect(fmtQty(1250.44)).toBe('1250.4');
    expect(fmtQty(2.3456)).toBe('2.346');
    expect(fmtQty(0.012345)).toBe('0.01235');
    expect(fmtQty(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('UTC+8 date/time and chart tick formatters', () => {
  // 2025-03-15T00:00:00Z => 2025-03-15 08:00:00 UTC+8
  const sampleSec = Date.UTC(2025, 2, 15, 0, 0, 0) / 1000;
  // 2025-03-14T16:00:00Z => 2025-03-15 00:00:00 UTC+8 (midnight UTC+8)
  const midnightUtc8Sec = Date.UTC(2025, 2, 14, 16, 0, 0) / 1000;

  it('formats Unix timestamps and ISO strings in Asia/Shanghai (UTC+8)', () => {
    expect(fmtDateTimeSec(0)).toBe('—');
    expect(fmtDateTimeSec(sampleSec)).toBe('2025-03-15 08:00');
    expect(fmtDateTimeWithSec(sampleSec + 45)).toBe('03-15 08:00:45');
    expect(fmtIsoUtc8('2025-03-15T00:00:45Z')).toBe('03-15 08:00:45');
    expect(fmtIsoUtc8('not-a-date')).toBe('not-a-date');
    expect(fmtIsoUtc8(null)).toBe('—');
  });

  it('converts Lightweight Charts Time variants into Unix seconds', () => {
    expect(toUnixSecFromChartTime(1700000000 as Time)).toBe(1700000000);
    expect(toUnixSecFromChartTime('2025-03-15T00:00:00Z' as Time)).toBe(sampleSec);
    expect(toUnixSecFromChartTime({ year: 2025, month: 3, day: 15 })).toBe(sampleSec);
    expect(toUnixSecFromChartTime(Number.NaN as unknown as Time)).toBeNull();
  });

  it('formats chart ticks and crosshair labels strictly in UTC+8', () => {
    expect(fmtChartTickUtc8(sampleSec as Time, TickMarkType.Year)).toBe('2025');
    expect(fmtChartTickUtc8(sampleSec as Time, TickMarkType.Month)).toBe('2025-03');
    expect(fmtChartTickUtc8(midnightUtc8Sec as Time, TickMarkType.Time)).toBe('03-15');
    expect(fmtChartTickUtc8(sampleSec as Time, TickMarkType.DayOfMonth)).toBe('03-15 08:00');
    expect(fmtChartTickUtc8((sampleSec + 9) as Time, TickMarkType.TimeWithSeconds)).toBe(
      '08:00:09',
    );
    expect(fmtChartTickUtc8(sampleSec as Time, TickMarkType.Time)).toBe('08:00');

    expect(fmtChartCrosshairUtc8(sampleSec as Time)).toBe('2025-03-15 08:00');
    expect(fmtChartCrosshairUtc8((sampleSec + 30) as Time)).toBe('2025-03-15 08:00:30');
  });
});

describe('fmtDurationSec', () => {
  it('formats seconds, minutes, hours, and days and handles invalid values', () => {
    expect(fmtDurationSec(null)).toBe('—');
    expect(fmtDurationSec(-5)).toBe('—');
    expect(fmtDurationSec(45)).toContain('45');
    expect(fmtDurationSec(300)).toContain('5');
    expect(fmtDurationSec(3600)).toContain('1');
    expect(fmtDurationSec(5400)).toMatch(/1.*30/);
    expect(fmtDurationSec(86400)).toContain('1');
    expect(fmtDurationSec(90000)).toMatch(/1.*1/);
  });
});
