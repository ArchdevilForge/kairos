import type { PositionSnapshot } from '../types/kairos';

/**
 * Determines whether an open position snapshot represents a short position.
 * Checks explicit `position_side` ('SHORT' / 'LONG') first so cached rows with
 * unsigned quantities still resolve accurately, and falls back to `qty < 0`
 * for one-way ('BOTH') or empty `position_side` values.
 */
export function isShortPosition(pos: Pick<PositionSnapshot, 'position_side' | 'qty'>): boolean {
  const sideUpper = (pos.position_side ?? '').trim().toUpperCase();
  if (sideUpper === 'SHORT') return true;
  if (sideUpper === 'LONG') return false;
  return pos.qty < 0;
}
