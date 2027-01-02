export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export const COMMON_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'UTC',
  'America/New_York',
  'Europe/London',
  'Asia/Tokyo',
];

export type ChartTickKind = 'year' | 'month' | 'day' | 'time' | 'timeWithSeconds';

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface FormatterBundle {
  dateTimeSec: Intl.DateTimeFormat;
  dateTimeFull: Intl.DateTimeFormat;
  hm: Intl.DateTimeFormat;
  parts: Intl.DateTimeFormat;
}

const formatterCache = new Map<string, FormatterBundle>();
const listeners = new Set<() => void>();
let activeTimeZone: string = DEFAULT_TIMEZONE;
let cachedAllTimeZones: readonly string[] | null = null;

function pad2(n: number): string {
  return n < 10 && n >= 0 ? `0${n}` : String(n);
}

/** Check whether a string is a valid IANA timezone identifier supported by Intl. */
export function isValidTimeZone(tz: string | null | undefined): boolean {
  const trimmed = (tz ?? '').trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

/** Normalize a timezone identifier, falling back to Asia/Shanghai if empty or invalid. */
export function normalizeTimeZone(tz: string | null | undefined): string {
  const trimmed = (tz ?? '').trim();
  if (trimmed && isValidTimeZone(trimmed)) {
    return trimmed;
  }
  return DEFAULT_TIMEZONE;
}

/** Detect the current browser / OS IANA timezone with safe fallback. */
export function detectSystemTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidTimeZone(resolved)) {
      return resolved;
    }
  } catch {
    // Ignore environments without Intl timezone detection.
  }
  return DEFAULT_TIMEZONE;
}

/** Return all supported IANA timezones, placing common trading presets first. */
export function getAllTimeZones(): readonly string[] {
  if (cachedAllTimeZones) return cachedAllTimeZones;
  const seen = new Set<string>();
  const result: string[] = [];

  for (const preset of COMMON_TIMEZONES) {
    if (!seen.has(preset) && isValidTimeZone(preset)) {
      seen.add(preset);
      result.push(preset);
    }
  }

  try {
    const intlWithSupported = Intl as unknown as {
      supportedValuesOf?: (key: string) => string[];
    };
    if (typeof intlWithSupported.supportedValuesOf === 'function') {
      const supported = intlWithSupported.supportedValuesOf('timeZone');
      for (const tz of supported) {
        if (!seen.has(tz)) {
          seen.add(tz);
          result.push(tz);
        }
      }
    }
  } catch {
    // Fallback to common presets only.
  }

  cachedAllTimeZones = result;
  return result;
}

/** Read the currently active display IANA timezone. */
export function getTimezone(): string {
  return activeTimeZone;
}

/** Update the active display IANA timezone and notify subscribers when it changes. */
export function setTimezone(tz: string | null | undefined): string {
  const next = normalizeTimeZone(tz);
  if (next === activeTimeZone) return activeTimeZone;
  activeTimeZone = next;
  for (const listener of listeners) {
    listener();
  }
  return activeTimeZone;
}

/** Subscribe to active timezone changes. Returns an unsubscribe callback. */
export function subscribeTimezone(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getFormatterBundle(tz?: string): FormatterBundle {
  const resolved = tz ? normalizeTimeZone(tz) : activeTimeZone;
  let bundle = formatterCache.get(resolved);
  if (bundle) return bundle;

  bundle = {
    dateTimeSec: new Intl.DateTimeFormat('zh-CN', {
      timeZone: resolved,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }),
    dateTimeFull: new Intl.DateTimeFormat('zh-CN', {
      timeZone: resolved,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }),
    hm: new Intl.DateTimeFormat('zh-CN', {
      timeZone: resolved,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }),
    parts: new Intl.DateTimeFormat('en-US', {
      timeZone: resolved,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }),
  };

  formatterCache.set(resolved, bundle);
  return bundle;
}

/** Extract DST-accurate calendar & clock parts for a Unix millisecond timestamp in the given timezone. */
export function getZonedPartsMs(ms: number, tz?: string): ZonedDateParts | null {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;

  const parts = getFormatterBundle(tz).parts.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour': {
        const parsed = Number(part.value);
        hour = parsed === 24 ? 0 : parsed;
        break;
      }
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/** Format Unix timestamp (seconds) as YYYY-MM-DD HH:mm in the active or override timezone. */
export function formatDateTimeSec(sec: number | null | undefined, tz?: string): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '—';
  const p = getZonedPartsMs(sec * 1000, tz);
  if (!p) return '—';
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Format Unix seconds with seconds precision (MM-DD HH:mm:ss) in the active or override timezone. */
export function formatDateTimeWithSec(sec: number | null | undefined, tz?: string): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '—';
  const p = getZonedPartsMs(sec * 1000, tz);
  if (!p) return '—';
  return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/** Format ISO-8601 timestamp string into MM-DD HH:mm:ss in the active or override timezone. */
export function formatIsoDateTime(iso: string | null | undefined, tz?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const p = getZonedPartsMs(ms, tz);
  if (!p) return iso;
  return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/** Format Unix timestamp (seconds or milliseconds) as HH:mm in the active or override timezone. */
export function formatTimeHm(epochSecOrMs: number | null | undefined, tz?: string): string {
  if (epochSecOrMs == null || !Number.isFinite(epochSecOrMs) || epochSecOrMs <= 0) return '—';
  const ms = epochSecOrMs > 1e12 ? epochSecOrMs : epochSecOrMs * 1000;
  const p = getZonedPartsMs(ms, tz);
  if (!p) return '—';
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Format chart X-axis tick mark in the active or override timezone using DST-aware Intl parts. */
export function formatChartTickSec(
  sec: number | null | undefined,
  kind: ChartTickKind,
  tz?: string,
): string {
  if (sec == null || !Number.isFinite(sec)) return '';
  const p = getZonedPartsMs(sec * 1000, tz);
  if (!p) return '';
  if (kind === 'year') {
    return String(p.year);
  }
  if (kind === 'month') {
    return `${p.year}-${pad2(p.month)}`;
  }
  if (p.hour === 0 && p.minute === 0 && p.second === 0) {
    return `${pad2(p.month)}-${pad2(p.day)}`;
  }
  if (kind === 'day') {
    return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  }
  if (kind === 'timeWithSeconds') {
    return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
  }
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Format chart crosshair time label in the active or override timezone using DST-aware Intl parts. */
export function formatChartCrosshairSec(sec: number | null | undefined, tz?: string): string {
  if (sec == null || !Number.isFinite(sec)) return '';
  const p = getZonedPartsMs(sec * 1000, tz);
  if (!p) return '';
  const base = `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  return p.second !== 0 ? `${base}:${pad2(p.second)}` : base;
}

/** Format the UTC offset for a timezone at a given instant (e.g. UTC+8, UTC+0, UTC-5, UTC+5:30). */
export function formatUtcOffset(tz: string, date: Date = new Date()): string {
  const resolved = normalizeTimeZone(tz);
  const roundedMs = Math.floor(date.getTime() / 1000) * 1000;
  const p = getZonedPartsMs(roundedMs, resolved);
  if (!p) return 'UTC+0';
  const zonedAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offsetMinutes = Math.round((zonedAsUtcMs - roundedMs) / 60000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absMin = Math.abs(offsetMinutes);
  const h = Math.floor(absMin / 60);
  const m = absMin % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${pad2(m)}`;
}

/** Format a live clock preview string: "YYYY-MM-DD HH:mm (UTC±X)". */
export function formatTimezonePreview(tz: string, date: Date = new Date()): string {
  const resolved = normalizeTimeZone(tz);
  const sec = Math.floor(date.getTime() / 1000);
  const formatted = formatDateTimeSec(sec, resolved);
  const offset = formatUtcOffset(resolved, date);
  return `${formatted} (${offset})`;
}
