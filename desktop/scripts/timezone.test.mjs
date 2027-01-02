import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMON_TIMEZONES,
  DEFAULT_TIMEZONE,
  formatChartCrosshairSec,
  formatChartTickSec,
  formatDateTimeSec,
  formatDateTimeWithSec,
  formatIsoDateTime,
  formatTimeHm,
  formatTimezonePreview,
  formatUtcOffset,
  getAllTimeZones,
  getTimezone,
  isValidTimeZone,
  normalizeTimeZone,
  setTimezone,
  subscribeTimezone,
} from '../src/utils/timezone.ts';

// 2027-01-15T15:30:45Z (Northern hemisphere winter -> America/New_York is EST = UTC-5)
const WINTER_UTC_SEC = Math.floor(Date.UTC(2027, 0, 15, 15, 30, 45) / 1000);
// 2027-07-15T15:30:45Z (Northern hemisphere summer -> America/New_York is EDT = UTC-4)
const SUMMER_UTC_SEC = Math.floor(Date.UTC(2027, 6, 15, 15, 30, 45) / 1000);

test('timezone validation and safe fallback to Asia/Shanghai', () => {
  assert.equal(isValidTimeZone('Asia/Shanghai'), true);
  assert.equal(isValidTimeZone('UTC'), true);
  assert.equal(isValidTimeZone('America/New_York'), true);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone('   '), false);
  assert.equal(isValidTimeZone('Invalid/Zone'), false);
  assert.equal(isValidTimeZone('UTC+8'), false);

  assert.equal(normalizeTimeZone(''), DEFAULT_TIMEZONE);
  assert.equal(normalizeTimeZone('Invalid/Zone'), DEFAULT_TIMEZONE);
  assert.equal(normalizeTimeZone('  America/New_York  '), 'America/New_York');
});

test('reactive timezone store notifies subscribers and ignores no-op updates', () => {
  setTimezone('Asia/Shanghai');
  assert.equal(getTimezone(), 'Asia/Shanghai');

  const events = [];
  const unsub = subscribeTimezone(() => events.push(getTimezone()));

  setTimezone('Asia/Shanghai');
  assert.deepEqual(events, []);

  setTimezone('America/New_York');
  assert.equal(getTimezone(), 'America/New_York');
  assert.deepEqual(events, ['America/New_York']);

  setTimezone('Not/A_Zone');
  assert.equal(getTimezone(), DEFAULT_TIMEZONE);
  assert.deepEqual(events, ['America/New_York', DEFAULT_TIMEZONE]);

  unsub();
  setTimezone('UTC');
  assert.equal(getTimezone(), 'UTC');
  assert.deepEqual(events, ['America/New_York', DEFAULT_TIMEZONE]);

  setTimezone(DEFAULT_TIMEZONE);
});

test('formatDateTimeSec, formatDateTimeWithSec, formatIsoDateTime, and formatTimeHm across zones and DST', () => {
  // Asia/Shanghai (UTC+8, no DST)
  assert.equal(formatDateTimeSec(WINTER_UTC_SEC, 'Asia/Shanghai'), '2027-01-15 23:30');
  assert.equal(formatDateTimeWithSec(WINTER_UTC_SEC, 'Asia/Shanghai'), '01-15 23:30:45');
  assert.equal(formatTimeHm(WINTER_UTC_SEC, 'Asia/Shanghai'), '23:30');
  assert.equal(formatDateTimeSec(SUMMER_UTC_SEC, 'Asia/Shanghai'), '2027-07-15 23:30');

  // UTC (UTC+0)
  assert.equal(formatDateTimeSec(WINTER_UTC_SEC, 'UTC'), '2027-01-15 15:30');
  assert.equal(formatDateTimeWithSec(WINTER_UTC_SEC, 'UTC'), '01-15 15:30:45');
  assert.equal(formatTimeHm(WINTER_UTC_SEC, 'UTC'), '15:30');
  assert.equal(formatIsoDateTime('2027-01-15T15:30:45Z', 'UTC'), '01-15 15:30:45');

  // America/New_York: winter EST (UTC-5) vs summer EDT (UTC-4)
  assert.equal(formatDateTimeSec(WINTER_UTC_SEC, 'America/New_York'), '2027-01-15 10:30');
  assert.equal(formatDateTimeWithSec(WINTER_UTC_SEC, 'America/New_York'), '01-15 10:30:45');
  assert.equal(formatTimeHm(WINTER_UTC_SEC, 'America/New_York'), '10:30');
  assert.equal(formatIsoDateTime('2027-01-15T15:30:45Z', 'America/New_York'), '01-15 10:30:45');

  assert.equal(formatDateTimeSec(SUMMER_UTC_SEC, 'America/New_York'), '2027-07-15 11:30');
  assert.equal(formatDateTimeWithSec(SUMMER_UTC_SEC, 'America/New_York'), '07-15 11:30:45');
  assert.equal(formatTimeHm(SUMMER_UTC_SEC, 'America/New_York'), '11:30');
  assert.equal(formatIsoDateTime('2027-07-15T15:30:45Z', 'America/New_York'), '07-15 11:30:45');

  // Millisecond timestamps in formatTimeHm
  assert.equal(formatTimeHm(WINTER_UTC_SEC * 1000, 'America/New_York'), '10:30');
});

test('chart tick and crosshair formatters respect active store and DST transitions', () => {
  setTimezone('America/New_York');

  // Winter EST (UTC-5): 15:30:45Z -> 10:30:45
  assert.equal(formatChartTickSec(WINTER_UTC_SEC, 'time'), '10:30');
  assert.equal(formatChartTickSec(WINTER_UTC_SEC, 'timeWithSeconds'), '10:30:45');
  assert.equal(formatChartTickSec(WINTER_UTC_SEC, 'day'), '01-15 10:30');
  assert.equal(formatChartTickSec(WINTER_UTC_SEC, 'month'), '2027-01');
  assert.equal(formatChartTickSec(WINTER_UTC_SEC, 'year'), '2027');
  assert.equal(formatChartCrosshairSec(WINTER_UTC_SEC), '2027-01-15 10:30:45');

  // Summer EDT (UTC-4): 15:30:45Z -> 11:30:45
  assert.equal(formatChartTickSec(SUMMER_UTC_SEC, 'time'), '11:30');
  assert.equal(formatChartCrosshairSec(SUMMER_UTC_SEC), '2027-07-15 11:30:45');

  // Midnight in America/New_York during EST: 2027-01-15T05:00:00Z -> 01-15 00:00 -> tick shows MM-DD
  const nyWinterMidnight = Math.floor(Date.UTC(2027, 0, 15, 5, 0, 0) / 1000);
  assert.equal(formatChartTickSec(nyWinterMidnight, 'time'), '01-15');
  assert.equal(formatChartCrosshairSec(nyWinterMidnight), '2027-01-15 00:00');

  // Midnight in America/New_York during EDT: 2027-07-15T04:00:00Z -> 07-15 00:00 -> tick shows MM-DD
  const nySummerMidnight = Math.floor(Date.UTC(2027, 6, 15, 4, 0, 0) / 1000);
  assert.equal(formatChartTickSec(nySummerMidnight, 'time'), '07-15');
  assert.equal(formatChartCrosshairSec(nySummerMidnight), '2027-07-15 00:00');

  setTimezone(DEFAULT_TIMEZONE);
});

test('formatUtcOffset and formatTimezonePreview reflect standard and DST offsets', () => {
  const winterDate = new Date(WINTER_UTC_SEC * 1000);
  const summerDate = new Date(SUMMER_UTC_SEC * 1000);

  assert.equal(formatUtcOffset('Asia/Shanghai', winterDate), 'UTC+8');
  assert.equal(formatUtcOffset('UTC', winterDate), 'UTC+0');
  assert.equal(formatUtcOffset('America/New_York', winterDate), 'UTC-5');
  assert.equal(formatUtcOffset('America/New_York', summerDate), 'UTC-4');

  assert.equal(
    formatTimezonePreview('America/New_York', winterDate),
    '2027-01-15 10:30 (UTC-5)',
  );
  assert.equal(
    formatTimezonePreview('America/New_York', summerDate),
    '2027-07-15 11:30 (UTC-4)',
  );
});

test('getAllTimeZones places common trading presets first without duplicates', () => {
  const all = getAllTimeZones();
  assert.ok(all.length >= COMMON_TIMEZONES.length);
  assert.deepEqual(all.slice(0, COMMON_TIMEZONES.length), [...COMMON_TIMEZONES]);
  assert.equal(new Set(all).size, all.length);
});
