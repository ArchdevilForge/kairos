import { TickMarkType, type Time } from 'lightweight-charts';
import { t } from '../i18n';
import type { Timeframe } from '../types/kairos';
import {
  formatChartCrosshairSec,
  formatChartTickSec,
  formatDateTimeSec,
  formatDateTimeWithSec,
  formatIsoDateTime,
  formatTimeHm,
  type ChartTickKind,
} from './timezone';

export const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

/** Adaptive price precision so sub-cent coins stay readable without scientific notation. */
export function fmtPrice(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price)) return '—';
  const abs = Math.abs(price);
  if (abs === 0) return '0.00';
  if (abs >= 1000) return price.toFixed(2);
  if (abs >= 1) return price.toFixed(4);
  if (abs >= 1e-7) {
    const decimals = Math.min(8, Math.max(4, 3 - Math.floor(Math.log10(abs))));
    return price.toFixed(decimals);
  }
  return price.toFixed(8);
}

/** Format USD amount with 2 decimals. */
export function fmtUsd(v: number | null | undefined, signed = false): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const absStr = Math.abs(v).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (v < 0) return `-$${absStr}`;
  if (signed && v > 0) return `+$${absStr}`;
  return `$${absStr}`;
}

/** Format USD notional/margin cleanly with thousands separators (whole dollars >= $100). */
export function fmtUsdSizing(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return '—';
  const decimals = v >= 100 ? 0 : 2;
  return `$${v.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

/** Format USD compactly for narrow strips and list rows (e.g. $11.8K, $588, $1.25M). */
export function fmtCompactUsd(v: number | null | undefined, signed = false): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 100_000) return `${sign}$${(abs / 1_000).toFixed(0)}K`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  if (abs >= 100) return `${sign}$${abs.toFixed(0)}`;
  if (abs > 0 && abs < 1) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}$${Number(abs.toFixed(1))}`;
}

/** Format R-multiple (e.g. +1.85R, -1.00R). */
export function fmtR(v: number | null | undefined, signed = true, decimals = 2): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}R`;
}

/** Format a value already expressed in percentage points (e.g. 0.75 -> 0.75%). */
export function fmtPctPoints(
  v: number | null | undefined,
  decimals = 2,
  signed = true,
): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}%`;
}

/** Format a 0..1 ratio as percentage (e.g. 0.429 -> 42.9%). */
export function fmtRatioPct(
  v: number | null | undefined,
  decimals = 1,
  signed = false,
): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const pct = v * 100;
  const sign = signed && pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(decimals)}%`;
}

/** Format contract quantity with adaptive precision. */
export function fmtQty(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(3);
  return v.toFixed(5);
}

/** Format Unix timestamp (seconds) in the active (or override) IANA timezone as YYYY-MM-DD HH:mm. */
export function fmtDateTimeSec(sec: number | null | undefined, tz?: string): string {
  return formatDateTimeSec(sec, tz);
}

/** Format Unix seconds with seconds precision (MM-DD HH:mm:ss) in the active (or override) IANA timezone. */
export function fmtDateTimeWithSec(sec: number | null | undefined, tz?: string): string {
  return formatDateTimeWithSec(sec, tz);
}

/** Format ISO timestamp string (like Notice.ts) in the active (or override) IANA timezone. */
export function fmtIsoUtc8(iso: string | null | undefined, tz?: string): string {
  return formatIsoDateTime(iso, tz);
}

/** Format Unix timestamp (seconds or milliseconds) as HH:mm in the active (or override) IANA timezone. */
export function fmtTimeHm(epochSec: number | null | undefined, tz?: string): string {
  return formatTimeHm(epochSec, tz);
}

/** Convert a Lightweight Charts Time value into Unix seconds. */
export function toUnixSecFromChartTime(time: Time): number | null {
  if (typeof time === 'number') {
    return Number.isFinite(time) ? time : null;
  }
  if (typeof time === 'string') {
    const ms = Date.parse(time);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (time && typeof time === 'object' && 'year' in time && 'month' in time && 'day' in time) {
    const ms = Date.UTC(time.year, time.month - 1, time.day);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  return null;
}

function toChartTickKind(tickMarkType: TickMarkType): ChartTickKind {
  switch (tickMarkType) {
    case TickMarkType.Year:
      return 'year';
    case TickMarkType.Month:
      return 'month';
    case TickMarkType.DayOfMonth:
      return 'day';
    case TickMarkType.TimeWithSeconds:
      return 'timeWithSeconds';
    default:
      return 'time';
  }
}

/** Format chart X-axis tick mark in the active (or override) IANA timezone using DST-aware parts. */
export function fmtChartTickUtc8(
  time: Time,
  tickMarkType: TickMarkType,
  tz?: string,
): string {
  const sec = toUnixSecFromChartTime(time);
  return formatChartTickSec(sec, toChartTickKind(tickMarkType), tz);
}

/** Format chart crosshair time label in the active (or override) IANA timezone using DST-aware parts. */
export function fmtChartCrosshairUtc8(time: Time, tz?: string): string {
  const sec = toUnixSecFromChartTime(time);
  return formatChartCrosshairSec(sec, tz);
}

/** Format duration in seconds into concise localized text. */
export function fmtDurationSec(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 60) return t('fmt.duration.sec', { s: Math.round(sec) });
  const totalMin = Math.round(sec / 60);
  if (totalMin < 60) return t('fmt.duration.min', { m: totalMin });
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 24) {
    return m > 0 ? t('fmt.duration.hourMin', { h, m }) : t('fmt.duration.hour', { h });
  }
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? t('fmt.duration.dayHour', { d, h: rh }) : t('fmt.duration.day', { d });
}


