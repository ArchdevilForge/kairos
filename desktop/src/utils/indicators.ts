import type { Bar } from '../types/kairos';

export interface IndicatorPoint {
  time: number;
  value: number;
}

export interface ChartIndicatorsState {
  ema20: boolean;
  ema50: boolean;
  vwap: boolean;
  rsi14: boolean;
}

export const DEFAULT_INDICATORS_STATE: ChartIndicatorsState = {
  ema20: false,
  ema50: false,
  vwap: false,
  rsi14: false,
};

const INDICATORS_STORAGE_KEY = 'kairos.desk.chart.indicators';

export function loadIndicatorsState(): ChartIndicatorsState {
  if (typeof window === 'undefined') return DEFAULT_INDICATORS_STATE;
  try {
    const raw = window.localStorage.getItem(INDICATORS_STORAGE_KEY);
    if (!raw) return DEFAULT_INDICATORS_STATE;
    const parsed = JSON.parse(raw) as Partial<ChartIndicatorsState>;
    return {
      ema20: Boolean(parsed.ema20),
      ema50: Boolean(parsed.ema50),
      vwap: Boolean(parsed.vwap),
      rsi14: Boolean(parsed.rsi14),
    };
  } catch {
    return DEFAULT_INDICATORS_STATE;
  }
}

export function saveIndicatorsState(state: ChartIndicatorsState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(INDICATORS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage error
  }
}

/**
 * Exponential Moving Average computed strictly from cached bars.
 * Seeds with the SMA of the first `period` closes.
 */
export function computeEMA(bars: readonly Bar[], period: number): IndicatorPoint[] {
  if (period <= 0 || bars.length < period) return [];
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += bars[i].close;
  }
  let ema = sum / period;
  const out: IndicatorPoint[] = [{ time: bars[period - 1].time, value: ema }];
  for (let i = period; i < bars.length; i += 1) {
    ema = bars[i].close * k + ema * (1 - k);
    out.push({ time: bars[i].time, value: ema });
  }
  return out;
}

/**
 * Session-anchored VWAP (resets at 00:00 UTC each day) computed strictly from cached bars.
 */
export function computeVWAP(bars: readonly Bar[]): IndicatorPoint[] {
  if (bars.length === 0) return [];
  const out: IndicatorPoint[] = [];
  let curDay = -1;
  let cumPV = 0;
  let cumVol = 0;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const day = Math.floor(b.time / 86400);
    if (day !== curDay) {
      curDay = day;
      cumPV = 0;
      cumVol = 0;
    }
    const typical = (b.high + b.low + b.close) / 3;
    const vol = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    cumPV += typical * vol;
    cumVol += vol;
    const value = cumVol > 0 ? cumPV / cumVol : typical;
    if (Number.isFinite(value)) {
      out.push({ time: b.time, value });
    }
  }
  return out;
}

/**
 * Wilder's Relative Strength Index (0..100) computed strictly from cached bars.
 */
export function computeRSI(bars: readonly Bar[], period = 14): IndicatorPoint[] {
  if (period <= 0 || bars.length <= period) return [];
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = bars[i].close - bars[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  const toRsi = (ag: number, al: number): number => {
    if (al === 0) return ag === 0 ? 50 : 100;
    const rs = ag / al;
    return 100 - 100 / (1 + rs);
  };

  const out: IndicatorPoint[] = [
    { time: bars[period].time, value: toRsi(avgGain, avgLoss) },
  ];

  for (let i = period + 1; i < bars.length; i += 1) {
    const diff = bars[i].close - bars[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out.push({ time: bars[i].time, value: toRsi(avgGain, avgLoss) });
  }
  return out;
}
