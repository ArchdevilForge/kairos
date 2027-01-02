import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyReviewKeyEvent,
  doesBarWindowCoverTimestamp,
  filterAnomaliesInWindow,
  resolveAnomalyJump,
} from '../src/utils/eventNavigation.ts';

test('classifyReviewKeyEvent identifies in-window same-symbol events', () => {
  const res = classifyReviewKeyEvent(
    { time: 1700005000, symbol: 'BTC/USDT:USDT' },
    'BTC/USDT:USDT',
    { fromSec: 1700000000, toSec: 1700010000 },
  );
  assert.deepEqual(res, {
    isOutOfWindow: false,
    isCrossSymbol: false,
    needsOnDemandFetch: false,
  });
});

test('classifyReviewKeyEvent flags out-of-window events (before or after loaded window)', () => {
  const before = classifyReviewKeyEvent(
    { time: 1699990000 },
    'BTC/USDT:USDT',
    { fromSec: 1700000000, toSec: 1700010000 },
  );
  assert.equal(before.isOutOfWindow, true);
  assert.equal(before.isCrossSymbol, false);
  assert.equal(before.needsOnDemandFetch, true);

  const after = classifyReviewKeyEvent(
    { time: 1700020000 },
    'BTC/USDT:USDT',
    { fromSec: 1700000000, toSec: 1700010000 },
  );
  assert.equal(after.isOutOfWindow, true);
  assert.equal(after.needsOnDemandFetch, true);
});

test('classifyReviewKeyEvent flags cross-symbol events even when timestamp is in window', () => {
  const res = classifyReviewKeyEvent(
    { time: 1700005000, symbol: 'ETH/USDT:USDT' },
    'BTC/USDT:USDT',
    { fromSec: 1700000000, toSec: 1700010000 },
  );
  assert.deepEqual(res, {
    isOutOfWindow: false,
    isCrossSymbol: true,
    needsOnDemandFetch: true,
  });
});

test('doesBarWindowCoverTimestamp rejects empty or non-overlapping fetched windows', () => {
  assert.equal(doesBarWindowCoverTimestamp([], 1722816000, 900), false);
  assert.equal(
    doesBarWindowCoverTimestamp([{ time: 1750000000 }, { time: 1750090000 }], 1722816000, 900),
    false,
  );
  assert.equal(
    doesBarWindowCoverTimestamp([{ time: 1722780000 }, { time: 1722850000 }], 1722816000, 900),
    true,
  );
});

test('filterAnomaliesInWindow restricts anomalies and ticket signals to [firstBarTime, lastBarTime]', () => {
  const anomalies = [
    { symbol: 'BTC/USDT:USDT', timestamp: 900 },
    { symbol: 'BTC/USDT:USDT', timestamp: 1000 },
    { symbol: 'ETH/USDT:USDT', timestamp: 1500 },
    { symbol: 'BTC/USDT:USDT', timestamp: 2000 },
    { symbol: 'BTC/USDT:USDT', timestamp: 2500 },
  ];
  const tickets = [
    { ticket: { symbol: 'BTC/USDT:USDT', signal_at: 800 } },
    { ticket: { symbol: 'BTC/USDT:USDT', signal_at: 1600 } },
    { ticket: { symbol: 'BTC/USDT:USDT', signal_at: 2000 } },
    { ticket: { symbol: 'BTC/USDT:USDT', signal_at: 3000 } },
  ];

  const result = filterAnomaliesInWindow(anomalies, tickets, 'BTC/USDT:USDT', 1000, 2000);
  assert.deepEqual(result, [1000, 1600, 2000]);
});

test('resolveAnomalyJump keeps cursorTs at or above firstBarTime + tfStepSec so chartBars is never empty', () => {
  const firstBarTime = 1000;
  const tfStepSec = 300;
  const anomalyTimes = [1000, 1650, 2200];

  // Jump backward from 1650 -> hits anomaly at 1000, cursorTs must be >= 1300
  const prev = resolveAnomalyJump(anomalyTimes, 1650, -1, firstBarTime, tfStepSec);
  assert.deepEqual(prev, { anchorTs: 1000, cursorTs: 1300 });

  // Verify chartBars filter (b.time + tfStepSec <= cursorTs) keeps first bar visible
  const bars = [{ time: 1000 }, { time: 1300 }, { time: 1600 }];
  const visible = bars.filter((b) => b.time + tfStepSec <= prev.cursorTs);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].time, 1000);

  // Jump forward from 1300 -> hits 1650
  const next = resolveAnomalyJump(anomalyTimes, prev.cursorTs, 1, firstBarTime, tfStepSec);
  assert.deepEqual(next, { anchorTs: 1650, cursorTs: 1650 });

  // Jump forward past last anomaly -> returns null
  const none = resolveAnomalyJump(anomalyTimes, 2200, 1, firstBarTime, tfStepSec);
  assert.equal(none, null);
});
