/**
 * Pure trade interaction guards for TrainWorkspace:
 * - Opt-in chart price-picking state transitions
 * - Stop-loss and take-profit direction validation against mark price
 */

export type PickTarget = 'none' | 'sl' | 'tp';

export type SlTpErrorKey =
  | 'train.err.invalidSlLong'
  | 'train.err.invalidSlShort'
  | 'train.err.invalidTpLong'
  | 'train.err.invalidTpShort';

export function togglePickTarget(
  current: PickTarget,
  requested: 'sl' | 'tp',
): PickTarget {
  return current === requested ? 'none' : requested;
}

export function resolvePickTargetAfterPick(): PickTarget {
  return 'none';
}

export function isPricePickActive(drawMode: string, pickTarget: PickTarget): boolean {
  return drawMode === 'none' && pickTarget !== 'none';
}

export function validateSlDirection(
  side: 'long' | 'short',
  sl: number,
  referencePrice: number,
): SlTpErrorKey | null {
  if (!Number.isFinite(sl) || sl <= 0 || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return null;
  }
  if (side === 'long' && sl >= referencePrice) {
    return 'train.err.invalidSlLong';
  }
  if (side === 'short' && sl <= referencePrice) {
    return 'train.err.invalidSlShort';
  }
  return null;
}

export function validateTpDirection(
  side: 'long' | 'short',
  tp: number,
  referencePrice: number,
): SlTpErrorKey | null {
  if (!Number.isFinite(tp) || tp <= 0 || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return null;
  }
  if (side === 'long' && tp <= referencePrice) {
    return 'train.err.invalidTpLong';
  }
  if (side === 'short' && tp >= referencePrice) {
    return 'train.err.invalidTpShort';
  }
  return null;
}

export function validateSlTpDirection(
  side: 'long' | 'short',
  sl: number,
  tp: number,
  referencePrice: number,
): SlTpErrorKey | null {
  return (
    validateSlDirection(side, sl, referencePrice) ??
    validateTpDirection(side, tp, referencePrice)
  );
}
