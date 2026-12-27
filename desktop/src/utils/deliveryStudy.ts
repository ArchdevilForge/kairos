import type { Bar, TraderDelivery, TraderSource } from '../types/kairos';
import { DEFAULT_LEVERAGE, calcTranchePlan } from './positionSizing';

export type StoryboardAct = 'before' | 'during' | 'reveal';

export type StudyChecklistKey = 'trend' | 'pullback' | 'hold' | 'copyable';

export const STUDY_CHECKLIST_KEYS: readonly StudyChecklistKey[] = [
  'trend',
  'pullback',
  'hold',
  'copyable',
];

export interface DeliveryStudyNote {
  checklist: Record<StudyChecklistKey, boolean>;
  takeaway: string;
  updatedAt: number;
}

const STUDY_NOTES_STORAGE_KEY = 'kairos.review.studyNotes.v1';
const MAX_STORED_NOTES = 400;

export function toEpochSec(ts: number | null | undefined): number {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
}

/**
 * Single source of truth for anti-spoiler masking on public trader deliveries.
 * Returns true while zero-lookahead replay is active and the close time has not been reached.
 */
export function isDeliveryOutcomeMasked(
  delivery: Pick<TraderDelivery, 'open_time' | 'close_time'>,
  hideFuture: boolean,
  cursorTs: number,
): boolean {
  if (!hideFuture) return false;
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (closeSec <= 0 || closeSec <= openSec) return true;
  return cursorTs < closeSec;
}

/**
 * Derives the active storyboard act directly from replay state so act pills,
 * keyboard shortcuts, and scrub-bar position stay synchronized without drift.
 */
export function resolveEffectiveStoryboardAct(
  delivery: Pick<TraderDelivery, 'open_time' | 'close_time'>,
  hideFuture: boolean,
  cursorTs: number,
  preferredAct: StoryboardAct,
): StoryboardAct {
  if (!hideFuture) return 'reveal';
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (closeSec > openSec && cursorTs >= closeSec) return 'reveal';
  if (cursorTs > openSec) return 'during';
  if (preferredAct === 'during' && cursorTs >= openSec && openSec <= 0) return 'during';
  return 'before';
}

export function emptyStudyNote(): DeliveryStudyNote {
  return {
    checklist: {
      trend: false,
      pullback: false,
      hold: false,
      copyable: false,
    },
    takeaway: '',
    updatedAt: 0,
  };
}

export function loadStudyNotes(): Record<string, DeliveryStudyNote> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STUDY_NOTES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<DeliveryStudyNote>>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, DeliveryStudyNote> = {};
    for (const [id, item] of Object.entries(parsed)) {
      if (!item || typeof item !== 'object') continue;
      const cl = item.checklist;
      out[id] = {
        checklist: {
          trend: Boolean(cl?.trend),
          pullback: Boolean(cl?.pullback),
          hold: Boolean(cl?.hold),
          copyable: Boolean(cl?.copyable),
        },
        takeaway: typeof item.takeaway === 'string' ? item.takeaway : '',
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function persistStudyNotes(notes: Record<string, DeliveryStudyNote>): void {
  if (typeof window === 'undefined') return;
  try {
    const entries = Object.entries(notes);
    if (entries.length > MAX_STORED_NOTES) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_STORED_NOTES));
      window.localStorage.setItem(STUDY_NOTES_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    window.localStorage.setItem(STUDY_NOTES_STORAGE_KEY, JSON.stringify(notes));
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

export function hasStudyNoteContent(note: DeliveryStudyNote | undefined): boolean {
  if (!note) return false;
  if (note.takeaway.trim().length > 0) return true;
  return STUDY_CHECKLIST_KEYS.some((k) => note.checklist[k]);
}

export interface DeliveryMetrics {
  priceMovePct: number | null;
  holdDurationSec: number;
  midpointTs: number;
  equivMargin: number;
  equivNotional5x: number;
  equivPnl5x: number | null;
  equivRoe5xPct: number | null;
}

/**
 * Computes price move %, hold duration, midpoint cursor, and equivalent
 * 1-of-3-tranche 5x PnL strictly from real delivery entry/exit/side prices.
 */
export function computeDeliveryMetrics(
  delivery: TraderDelivery,
  referenceCapital: number,
  tfStepSec = 900,
): DeliveryMetrics {
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  const hasPrices = delivery.entry_price > 0 && delivery.exit_price > 0;
  const dirSign = delivery.side === 'short' ? -1 : 1;
  const priceMovePct = hasPrices
    ? ((delivery.exit_price - delivery.entry_price) / delivery.entry_price) * 100 * dirSign
    : null;

  const holdDurationSec =
    closeSec > openSec && openSec > 0 ? closeSec - openSec : 0;

  const midpointTs =
    holdDurationSec > 0
      ? openSec + Math.floor(holdDurationSec / 2)
      : openSec + Math.max(tfStepSec * 2, 60);

  const plan = calcTranchePlan(referenceCapital, DEFAULT_LEVERAGE);
  const equivMargin = plan.unitMargin;
  const equivNotional5x = plan.unitNotional5x;
  const equivPnl5x =
    priceMovePct != null && equivNotional5x > 0
      ? equivNotional5x * (priceMovePct / 100)
      : null;
  const equivRoe5xPct =
    priceMovePct != null ? priceMovePct * DEFAULT_LEVERAGE : null;

  return {
    priceMovePct,
    holdDurationSec,
    midpointTs,
    equivMargin,
    equivNotional5x,
    equivPnl5x,
    equivRoe5xPct,
  };
}

export interface DeliveryPositionSize {
  marginUsd: number | null;
  notionalUsd: number | null;
}

/**
 * Derives USDT margin and notional position size across Bitlanglang snapshots,
 * exchange API deliveries, and imported CSV/JSON records without fabricating
 * values when source fields are missing.
 */
export function computeDeliveryPositionSize(
  delivery: Pick<TraderDelivery, 'entry_price' | 'leverage' | 'size' | 'margin'>,
): DeliveryPositionSize {
  const lev =
    Number.isFinite(delivery.leverage) && delivery.leverage > 0 ? delivery.leverage : 0;
  const rawMargin =
    Number.isFinite(delivery.margin) && delivery.margin > 0 ? delivery.margin : null;
  const rawNotionalFromSize =
    Number.isFinite(delivery.size) &&
    delivery.size > 0 &&
    Number.isFinite(delivery.entry_price) &&
    delivery.entry_price > 0
      ? Math.abs(delivery.size * delivery.entry_price)
      : null;

  let notionalUsd: number | null = null;
  let marginUsd: number | null = rawMargin;

  if (rawMargin != null && lev > 0) {
    notionalUsd = rawMargin * lev;
  } else if (rawNotionalFromSize != null) {
    notionalUsd = rawNotionalFromSize;
  }

  if (marginUsd == null && notionalUsd != null && lev > 0) {
    marginUsd = notionalUsd / lev;
  }

  return { marginUsd, notionalUsd };
}

export interface DeliveryExcursions {
  /** Best favorable excursion in price % (>= 0). */
  mfePct: number;
  /** Worst adverse excursion in price % (<= 0). */
  maePct: number;
  /** Favorable-to-adverse ratio when adverse excursion is strictly negative. */
  rewardRisk: number | null;
  barCount: number;
}

/**
 * Computes pure-data MAE / MFE strictly from candles intersecting [open_time, close_time].
 * Returns null when delivery prices/timestamps are invalid or no bars overlap the hold window.
 */
export function computeDeliveryExcursions(
  bars: ReadonlyArray<Pick<Bar, 'time' | 'high' | 'low'>>,
  delivery: Pick<TraderDelivery, 'side' | 'entry_price' | 'open_time' | 'close_time'>,
  tfStepSec = 60,
): DeliveryExcursions | null {
  const entry = delivery.entry_price;
  if (!bars || bars.length === 0 || !Number.isFinite(entry) || entry <= 0) {
    return null;
  }
  const openSec = toEpochSec(delivery.open_time);
  const closeSec = toEpochSec(delivery.close_time);
  if (openSec <= 0 || closeSec <= 0 || closeSec < openSec) {
    return null;
  }

  const step = Number.isFinite(tfStepSec) && tfStepSec > 0 ? tfStepSec : 60;
  let maxHigh = -Infinity;
  let minLow = Infinity;
  let barCount = 0;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    if (b.time + step <= openSec || b.time > closeSec) continue;
    if (
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      b.high <= 0 ||
      b.low <= 0
    ) {
      continue;
    }
    if (b.high > maxHigh) maxHigh = b.high;
    if (b.low < minLow) minLow = b.low;
    barCount += 1;
  }

  if (barCount === 0 || !Number.isFinite(maxHigh) || !Number.isFinite(minLow)) {
    return null;
  }

  const rawMfe =
    delivery.side === 'short'
      ? ((entry - minLow) / entry) * 100
      : ((maxHigh - entry) / entry) * 100;
  const rawMae =
    delivery.side === 'short'
      ? ((entry - maxHigh) / entry) * 100
      : ((minLow - entry) / entry) * 100;

  const mfePct = Math.max(0, rawMfe);
  const maePct = Math.min(0, rawMae);
  const rewardRisk = maePct < -1e-9 ? mfePct / Math.abs(maePct) : null;

  return { mfePct, maePct, rewardRisk, barCount };
}

export function shortTraderSource(source: TraderSource): string {
  if (source === 'binance') return 'BN';
  if (source === 'okx') return 'OKX';
  if (source === 'imported') return 'LOCAL';
  if (source === 'snapshot') return 'OKX·SNAP';
  return 'HL';
}
