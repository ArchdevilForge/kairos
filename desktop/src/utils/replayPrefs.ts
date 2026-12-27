export const STEP_BAR_OPTIONS = [1, 2, 3, 5, 10] as const;
export type StepBarOption = (typeof STEP_BAR_OPTIONS)[number];

export const REPLAY_SPEED_OPTIONS = [0.5, 1, 2, 5, 10] as const;
export type ReplaySpeedOption = (typeof REPLAY_SPEED_OPTIONS)[number];

export const REPLAY_STEP_BARS_STORAGE_KEY = 'kairos.replay.stepBars';

export function normalizeReplayStepBars(raw: unknown): StepBarOption {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if ((STEP_BAR_OPTIONS as readonly number[]).includes(n)) {
    return n as StepBarOption;
  }
  return 1;
}

export function loadReplayStepBars(
  storage?: Pick<Storage, 'getItem'> | null,
): StepBarOption {
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!store) return 1;
  try {
    return normalizeReplayStepBars(store.getItem(REPLAY_STEP_BARS_STORAGE_KEY));
  } catch {
    return 1;
  }
}

export function saveReplayStepBars(
  value: number,
  storage?: Pick<Storage, 'setItem'> | null,
): StepBarOption {
  const normalized = normalizeReplayStepBars(value);
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (store) {
    try {
      store.setItem(REPLAY_STEP_BARS_STORAGE_KEY, String(normalized));
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }
  return normalized;
}

export interface FloatingPnlSnapshot {
  markPrice: number;
  priceMovePct: number;
  roePct: number;
  pnlUsd: number | null;
}

/**
 * Mark-to-close-of-current-bar floating PnL/ROE with zero lookahead.
 * Uses only the last visible candle's close relative to entry price.
 */
export function computeFloatingPnl(input: {
  side: 'long' | 'short';
  entryPrice: number;
  markClose: number;
  leverage: number;
  marginUsd?: number | null;
  qty?: number | null;
}): FloatingPnlSnapshot | null {
  const { side, entryPrice, markClose, leverage, marginUsd, qty } = input;
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(markClose) ||
    markClose <= 0
  ) {
    return null;
  }
  const dirSign = side === 'short' ? -1 : 1;
  const priceMovePct = ((markClose - entryPrice) / entryPrice) * 100 * dirSign;
  const effLev = Number.isFinite(leverage) && leverage > 0 ? leverage : 1;
  const roePct = priceMovePct * effLev;

  let pnlUsd: number | null = null;
  if (qty != null && Number.isFinite(qty) && Math.abs(qty) > 0) {
    pnlUsd = (markClose - entryPrice) * Math.abs(qty) * dirSign;
  } else if (marginUsd != null && Number.isFinite(marginUsd) && marginUsd > 0) {
    pnlUsd = marginUsd * (roePct / 100);
  }

  return {
    markPrice: markClose,
    priceMovePct,
    roePct,
    pnlUsd,
  };
}
