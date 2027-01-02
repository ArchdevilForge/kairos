import type { ChartDrawingItem } from '../types/kairos';

export type BlindReviewDrawingCandidate = Pick<
  ChartDrawingItem,
  'id' | 'points' | 'created_at'
>;

/**
 * Determines whether a chart drawing should be visible in Blind Review
 * (`hideFuture === true`) at the given historical replay `cursorTs`.
 *
 * Mirrors `drawingAllPointsAtOrBefore` in `internal/cache/store.go` by checking
 * anchor point timestamps (`p.time <= cursorTs`) instead of wall-clock `created_at`,
 * while always keeping drawings created in the active Blind Review session visible
 * (even when an anchor point lands in right-hand chart whitespace past `cursorTs`).
 * Falls back to `!created_at || created_at <= cursorTs` only when `points` is empty.
 */
export function isDrawingVisibleInBlindReview(
  drawing: BlindReviewDrawingCandidate,
  cursorTs: number,
  sessionDrawingIds?: ReadonlySet<number>,
): boolean {
  if (sessionDrawingIds?.has(drawing.id)) {
    return true;
  }
  if (!drawing.points || drawing.points.length === 0) {
    return !drawing.created_at || drawing.created_at <= cursorTs;
  }
  return drawing.points.every((point) => point.time <= cursorTs);
}

/**
 * Filters drawings for Blind Review zero-lookahead rendering.
 */
export function filterBlindReviewDrawings<T extends BlindReviewDrawingCandidate>(
  drawings: readonly T[],
  cursorTs: number,
  sessionDrawingIds?: ReadonlySet<number>,
): T[] {
  return drawings.filter((drawing) =>
    isDrawingVisibleInBlindReview(drawing, cursorTs, sessionDrawingIds),
  );
}
