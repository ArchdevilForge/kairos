import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterBlindReviewDrawings,
  isDrawingVisibleInBlindReview,
} from '../src/utils/blindReviewDrawings.ts';

const CURSOR_TS = 1_700_000_000;
const WALL_CLOCK_NOW = 1_800_000_000;

test('keeps drawings whose anchor points are all at or before cursorTs regardless of wall-clock created_at', () => {
  const historicalHline = {
    id: 1,
    points: [{ time: CURSOR_TS - 3600, price: 100 }],
    created_at: WALL_CLOCK_NOW,
  };
  const boundaryTrendline = {
    id: 2,
    points: [
      { time: CURSOR_TS - 900, price: 98 },
      { time: CURSOR_TS, price: 105 },
    ],
    created_at: WALL_CLOCK_NOW,
  };

  assert.equal(isDrawingVisibleInBlindReview(historicalHline, CURSOR_TS), true);
  assert.equal(isDrawingVisibleInBlindReview(boundaryTrendline, CURSOR_TS), true);
});

test('hides pre-existing drawings when any anchor point is strictly after cursorTs', () => {
  const futureSinglePoint = {
    id: 3,
    points: [{ time: CURSOR_TS + 1, price: 110 }],
    created_at: CURSOR_TS - 1000,
  };
  const straddlingTrendline = {
    id: 4,
    points: [
      { time: CURSOR_TS - 600, price: 99 },
      { time: CURSOR_TS + 60, price: 112 },
    ],
    created_at: CURSOR_TS - 1000,
  };

  assert.equal(isDrawingVisibleInBlindReview(futureSinglePoint, CURSOR_TS), false);
  assert.equal(isDrawingVisibleInBlindReview(straddlingTrendline, CURSOR_TS), false);
});

test('falls back to created_at only when points is empty', () => {
  const emptyNoCreatedAt = {
    id: 5,
    points: [],
    created_at: 0,
  };
  const emptyHistoricalCreatedAt = {
    id: 6,
    points: [],
    created_at: CURSOR_TS,
  };
  const emptyFutureCreatedAt = {
    id: 7,
    points: [],
    created_at: CURSOR_TS + 1,
  };

  assert.equal(isDrawingVisibleInBlindReview(emptyNoCreatedAt, CURSOR_TS), true);
  assert.equal(isDrawingVisibleInBlindReview(emptyHistoricalCreatedAt, CURSOR_TS), true);
  assert.equal(isDrawingVisibleInBlindReview(emptyFutureCreatedAt, CURSOR_TS), false);
});

test('keeps active session drawings visible even when anchors land in right-hand whitespace past cursorTs', () => {
  const sessionIds = new Set([-101, 42]);
  const optimisticWhitespaceDrawing = {
    id: -101,
    points: [
      { time: CURSOR_TS - 300, price: 100 },
      { time: CURSOR_TS + 1800, price: 120 },
    ],
    created_at: WALL_CLOCK_NOW,
  };
  const persistedWhitespaceDrawing = {
    id: 42,
    points: [{ time: CURSOR_TS + 3600, price: 125 }],
    created_at: WALL_CLOCK_NOW,
  };
  const nonSessionWhitespaceDrawing = {
    id: 43,
    points: [{ time: CURSOR_TS + 3600, price: 125 }],
    created_at: WALL_CLOCK_NOW,
  };

  assert.equal(
    isDrawingVisibleInBlindReview(optimisticWhitespaceDrawing, CURSOR_TS, sessionIds),
    true,
  );
  assert.equal(
    isDrawingVisibleInBlindReview(persistedWhitespaceDrawing, CURSOR_TS, sessionIds),
    true,
  );
  assert.equal(
    isDrawingVisibleInBlindReview(nonSessionWhitespaceDrawing, CURSOR_TS, sessionIds),
    false,
  );
});

test('filterBlindReviewDrawings preserves order and filters mixed drawings accurately', () => {
  const sessionIds = new Set([10]);
  const drawings = [
    {
      id: 1,
      points: [{ time: CURSOR_TS - 120, price: 100 }],
      created_at: WALL_CLOCK_NOW,
    },
    {
      id: 2,
      points: [
        { time: CURSOR_TS - 120, price: 100 },
        { time: CURSOR_TS + 120, price: 105 },
      ],
      created_at: CURSOR_TS - 120,
    },
    {
      id: 10,
      points: [{ time: CURSOR_TS + 900, price: 115 }],
      created_at: WALL_CLOCK_NOW,
    },
    {
      id: 11,
      points: [],
      created_at: CURSOR_TS - 10,
    },
    {
      id: 12,
      points: [],
      created_at: CURSOR_TS + 10,
    },
  ];

  const visible = filterBlindReviewDrawings(drawings, CURSOR_TS, sessionIds);
  assert.deepEqual(
    visible.map((d) => d.id),
    [1, 10, 11],
  );
});
