import type { Bar } from '../types/kairos';

export type SmcDirection = 'bull' | 'bear';
export type SmcTier = 'swing' | 'internal';

export interface SmcStructureBreak {
  kind: 'BOS' | 'CHoCH';
  tier: SmcTier;
  direction: SmcDirection;
  level: number;
  startTime: number;
  endTime: number;
}

export interface SmcOrderBlock {
  tier: SmcTier;
  direction: SmcDirection;
  top: number;
  bottom: number;
  startTime: number;
}

export interface SmcEqualLevel {
  kind: 'EQH' | 'EQL';
  level: number;
  startTime: number;
  endTime: number;
}

export interface SmcOverlayData {
  breaks: SmcStructureBreak[];
  orderBlocks: SmcOrderBlock[];
  equalLevels: SmcEqualLevel[];
}

interface ActivePivot {
  index: number;
  time: number;
  level: number;
  crossed: boolean;
}

interface InternalOrderBlock extends SmcOrderBlock {
  createdBreakIdx: number;
}

interface InternalEqualLevel extends SmcEqualLevel {
  sweepBound: number;
  confirmedIdx: number;
}

const SWING_LENGTH = 50;
const INTERNAL_LENGTH = 5;
const EQ_LENGTH = 3;
const EQ_ATR_THRESHOLD = 0.1;
const ATR_PERIOD = 200;
const MAX_ACTIVE_ORDER_BLOCKS = 5;
const MAX_SWING_ORDER_BLOCKS = 3;
const MAX_SWING_BREAKS = 8;
const MAX_INTERNAL_BREAKS = 16;
const MAX_EQUAL_LEVELS = 3;

interface RingDeque {
  buf: Int32Array;
  mask: number;
  head: number;
  tail: number;
}

function createRingDeque(size: number): RingDeque {
  let cap = 4;
  while (cap < size + 2) cap <<= 1;
  return {
    buf: new Int32Array(cap),
    mask: cap - 1,
    head: 0,
    tail: 0,
  };
}

interface LegWindowState {
  size: number;
  maxDeque: RingDeque;
  minDeque: RingDeque;
  leg: -1 | 0 | 1;
}

function createLegWindowState(size: number): LegWindowState {
  return {
    size,
    maxDeque: createRingDeque(size),
    minDeque: createRingDeque(size),
    leg: -1,
  };
}

/**
 * Advances a monotonic sliding-window leg(size) tracker by one bar at index i.
 * Equivalent to scanning [i - size + 1 .. i] in O(1) amortized time per bar.
 */
function stepCausalLeg(
  state: LegWindowState,
  highs: readonly number[],
  lows: readonly number[],
  i: number,
): { nextLeg: -1 | 0 | 1; pivotIdx: number } {
  const { size, maxDeque, minDeque } = state;
  const curHigh = highs[i];
  const curLow = lows[i];

  // Maintain decreasing deque of highs for sliding window max.
  while (maxDeque.head !== maxDeque.tail) {
    const backIdx = (maxDeque.tail - 1) & maxDeque.mask;
    if (highs[maxDeque.buf[backIdx]] <= curHigh) {
      maxDeque.tail = backIdx;
    } else {
      break;
    }
  }
  maxDeque.buf[maxDeque.tail] = i;
  maxDeque.tail = (maxDeque.tail + 1) & maxDeque.mask;

  // Maintain increasing deque of lows for sliding window min.
  while (minDeque.head !== minDeque.tail) {
    const backIdx = (minDeque.tail - 1) & minDeque.mask;
    if (lows[minDeque.buf[backIdx]] >= curLow) {
      minDeque.tail = backIdx;
    } else {
      break;
    }
  }
  minDeque.buf[minDeque.tail] = i;
  minDeque.tail = (minDeque.tail + 1) & minDeque.mask;

  const p = i - size;
  if (p < 0) return { nextLeg: state.leg, pivotIdx: -1 };

  // Evict elements outside (p, i].
  while (maxDeque.head !== maxDeque.tail && maxDeque.buf[maxDeque.head] <= p) {
    maxDeque.head = (maxDeque.head + 1) & maxDeque.mask;
  }
  while (minDeque.head !== minDeque.tail && minDeque.buf[minDeque.head] <= p) {
    minDeque.head = (minDeque.head + 1) & minDeque.mask;
  }

  const maxAfter = highs[maxDeque.buf[maxDeque.head]];
  const minAfter = lows[minDeque.buf[minDeque.head]];

  if (highs[p] > maxAfter) return { nextLeg: 0, pivotIdx: p };
  if (lows[p] < minAfter) return { nextLeg: 1, pivotIdx: p };
  return { nextLeg: state.leg, pivotIdx: p };
}

interface StructureTierState {
  tier: SmcTier;
  legWindow: LegWindowState;
  trend: -1 | 0 | 1;
  pivotHigh: ActivePivot | null;
  pivotLow: ActivePivot | null;
  breaks: SmcStructureBreak[];
  breakKeys: Set<string> | null;
  activeObs: InternalOrderBlock[];
}

function createStructureTierState(size: number, tier: SmcTier, trackKeys: boolean): StructureTierState {
  return {
    tier,
    legWindow: createLegWindowState(size),
    trend: 0,
    pivotHigh: null,
    pivotLow: null,
    breaks: [],
    breakKeys: trackKeys ? new Set<string>() : null,
    activeObs: [],
  };
}

function stepStructureTier(
  st: StructureTierState,
  i: number,
  bar: Bar,
  times: readonly number[],
  highs: readonly number[],
  lows: readonly number[],
  parsedHigh: readonly number[],
  parsedLow: readonly number[],
): void {
  // High/Low wick mitigation for blocks created on earlier bars (in-place compaction).
  const activeObs = st.activeObs;
  if (activeObs.length > 0) {
    let write = 0;
    for (let j = 0; j < activeObs.length; j += 1) {
      const ob = activeObs[j];
      if (
        ob.createdBreakIdx >= i ||
        (ob.direction === 'bull' ? bar.low >= ob.bottom : bar.high <= ob.top)
      ) {
        activeObs[write] = ob;
        write += 1;
      }
    }
    activeObs.length = write;
  }

  const { nextLeg, pivotIdx } = stepCausalLeg(st.legWindow, highs, lows, i);
  if (pivotIdx >= 0 && nextLeg !== st.legWindow.leg && nextLeg !== -1) {
    if (nextLeg === 1) {
      st.pivotLow = {
        index: pivotIdx,
        time: times[pivotIdx],
        level: lows[pivotIdx],
        crossed: false,
      };
    } else {
      st.pivotHigh = {
        index: pivotIdx,
        time: times[pivotIdx],
        level: highs[pivotIdx],
        crossed: false,
      };
    }
    st.legWindow.leg = nextLeg;
  }

  const pivotHigh = st.pivotHigh;
  if (pivotHigh && !pivotHigh.crossed && i > pivotHigh.index && bar.close > pivotHigh.level) {
    const kind: 'BOS' | 'CHoCH' = st.trend === -1 ? 'CHoCH' : 'BOS';
    st.trend = 1;
    pivotHigh.crossed = true;
    const brk: SmcStructureBreak = {
      kind,
      tier: st.tier,
      direction: 'bull',
      level: pivotHigh.level,
      startTime: pivotHigh.time,
      endTime: bar.time,
    };
    st.breaks.push(brk);
    if (st.breakKeys) st.breakKeys.add(`${brk.startTime}:${brk.level}`);

    let minIdx = pivotHigh.index;
    for (let k = pivotHigh.index + 1; k <= i; k += 1) {
      if (parsedLow[k] < parsedLow[minIdx]) minIdx = k;
    }
    const top = Math.max(parsedHigh[minIdx], parsedLow[minIdx]);
    const bottom = Math.min(parsedHigh[minIdx], parsedLow[minIdx]);
    if (top > bottom && bottom > 0) {
      activeObs.push({
        tier: st.tier,
        direction: 'bull',
        top,
        bottom,
        startTime: times[minIdx],
        createdBreakIdx: i,
      });
      if (activeObs.length > 12) activeObs.shift();
    }
  }

  const pivotLow = st.pivotLow;
  if (pivotLow && !pivotLow.crossed && i > pivotLow.index && bar.close < pivotLow.level) {
    const kind: 'BOS' | 'CHoCH' = st.trend === 1 ? 'CHoCH' : 'BOS';
    st.trend = -1;
    pivotLow.crossed = true;
    const brk: SmcStructureBreak = {
      kind,
      tier: st.tier,
      direction: 'bear',
      level: pivotLow.level,
      startTime: pivotLow.time,
      endTime: bar.time,
    };
    st.breaks.push(brk);
    if (st.breakKeys) st.breakKeys.add(`${brk.startTime}:${brk.level}`);

    let maxIdx = pivotLow.index;
    for (let k = pivotLow.index + 1; k <= i; k += 1) {
      if (parsedHigh[k] > parsedHigh[maxIdx]) maxIdx = k;
    }
    const top = Math.max(parsedHigh[maxIdx], parsedLow[maxIdx]);
    const bottom = Math.min(parsedHigh[maxIdx], parsedLow[maxIdx]);
    if (top > bottom && bottom > 0) {
      activeObs.push({
        tier: st.tier,
        direction: 'bear',
        top,
        bottom,
        startTime: times[maxIdx],
        createdBreakIdx: i,
      });
      if (activeObs.length > 12) activeObs.shift();
    }
  }
}

interface EqualLevelsState {
  legWindow: LegWindowState;
  prevHigh: { time: number; level: number } | null;
  prevLow: { time: number; level: number } | null;
  active: InternalEqualLevel[];
}

function createEqualLevelsState(): EqualLevelsState {
  return {
    legWindow: createLegWindowState(EQ_LENGTH),
    prevHigh: null,
    prevLow: null,
    active: [],
  };
}

function stepEqualLevels(
  st: EqualLevelsState,
  i: number,
  bar: Bar,
  atrVal: number,
  times: readonly number[],
  highs: readonly number[],
  lows: readonly number[],
): void {
  const active = st.active;
  if (active.length > 0) {
    let write = 0;
    for (let j = 0; j < active.length; j += 1) {
      const eq = active[j];
      if (
        eq.confirmedIdx >= i ||
        (eq.kind === 'EQH' ? bar.high <= eq.sweepBound : bar.low >= eq.sweepBound)
      ) {
        active[write] = eq;
        write += 1;
      }
    }
    active.length = write;
  }

  const { nextLeg, pivotIdx } = stepCausalLeg(st.legWindow, highs, lows, i);
  if (pivotIdx < 0 || nextLeg === st.legWindow.leg || nextLeg === -1) return;
  st.legWindow.leg = nextLeg;

  const pTime = times[pivotIdx];
  const pHigh = highs[pivotIdx];
  const pLow = lows[pivotIdx];
  const tol = EQ_ATR_THRESHOLD * atrVal;
  if (nextLeg === 0) {
    if (st.prevHigh && Math.abs(pHigh - st.prevHigh.level) < tol) {
      active.push({
        kind: 'EQH',
        level: (pHigh + st.prevHigh.level) / 2,
        startTime: st.prevHigh.time,
        endTime: pTime,
        sweepBound: Math.max(pHigh, st.prevHigh.level),
        confirmedIdx: i,
      });
    }
    st.prevHigh = { time: pTime, level: pHigh };
  } else {
    if (st.prevLow && Math.abs(pLow - st.prevLow.level) < tol) {
      active.push({
        kind: 'EQL',
        level: (pLow + st.prevLow.level) / 2,
        startTime: st.prevLow.time,
        endTime: pTime,
        sweepBound: Math.min(pLow, st.prevLow.level),
        confirmedIdx: i,
      });
    }
    st.prevLow = { time: pTime, level: pLow };
  }
}

export interface SmcIncrementalState {
  count: number;
  firstBarTime: number;
  lastBarTime: number;
  lastBarOpen: number;
  lastBarHigh: number;
  lastBarLow: number;
  lastBarClose: number;
  sumTr: number;
  lastAtr: number;
  times: number[];
  highs: number[];
  lows: number[];
  parsedHigh: number[];
  parsedLow: number[];
  swing: StructureTierState;
  internal: StructureTierState;
  eq: EqualLevelsState;
  overlay: SmcOverlayData;
}

const EMPTY_SMC_OVERLAY: SmcOverlayData = {
  breaks: [],
  orderBlocks: [],
  equalLevels: [],
};

export function createSmcState(): SmcIncrementalState {
  return {
    count: 0,
    firstBarTime: 0,
    lastBarTime: 0,
    lastBarOpen: 0,
    lastBarHigh: 0,
    lastBarLow: 0,
    lastBarClose: 0,
    sumTr: 0,
    lastAtr: 0,
    times: [],
    highs: [],
    lows: [],
    parsedHigh: [],
    parsedLow: [],
    swing: createStructureTierState(SWING_LENGTH, 'swing', true),
    internal: createStructureTierState(INTERNAL_LENGTH, 'internal', false),
    eq: createEqualLevelsState(),
    overlay: EMPTY_SMC_OVERLAY,
  };
}

function stepSmcState(state: SmcIncrementalState, bar: Bar): void {
  const i = state.count;
  const tr =
    i === 0
      ? bar.high - bar.low
      : Math.max(
          bar.high - bar.low,
          Math.abs(bar.high - state.lastBarClose),
          Math.abs(bar.low - state.lastBarClose),
        );

  let atrVal: number;
  if (i < ATR_PERIOD) {
    state.sumTr += tr;
    atrVal = state.sumTr / (i + 1);
  } else {
    atrVal = (state.lastAtr * (ATR_PERIOD - 1) + tr) / ATR_PERIOD;
  }
  state.lastAtr = atrVal;

  const highVol = bar.high - bar.low >= 2 * atrVal;
  state.times.push(bar.time);
  state.highs.push(bar.high);
  state.lows.push(bar.low);
  state.parsedHigh.push(highVol ? bar.low : bar.high);
  state.parsedLow.push(highVol ? bar.high : bar.low);

  stepStructureTier(
    state.swing,
    i,
    bar,
    state.times,
    state.highs,
    state.lows,
    state.parsedHigh,
    state.parsedLow,
  );
  stepStructureTier(
    state.internal,
    i,
    bar,
    state.times,
    state.highs,
    state.lows,
    state.parsedHigh,
    state.parsedLow,
  );
  stepEqualLevels(state.eq, i, bar, atrVal, state.times, state.highs, state.lows);

  if (i === 0) state.firstBarTime = bar.time;
  state.lastBarTime = bar.time;
  state.lastBarOpen = bar.open;
  state.lastBarHigh = bar.high;
  state.lastBarLow = bar.low;
  state.lastBarClose = bar.close;
  state.count = i + 1;
}

function finalizeSmcOverlay(state: SmcIncrementalState): SmcOverlayData {
  if (state.count < 15) {
    return { breaks: [], orderBlocks: [], equalLevels: [] };
  }

  const swingBreakKeys = state.swing.breakKeys!;
  const internalBreaks = state.internal.breaks;
  const dedupInternalRev: SmcStructureBreak[] = [];
  for (let idx = internalBreaks.length - 1; idx >= 0 && dedupInternalRev.length < MAX_INTERNAL_BREAKS; idx -= 1) {
    const b = internalBreaks[idx];
    if (!swingBreakKeys.has(`${b.startTime}:${b.level}`)) {
      dedupInternalRev.push(b);
    }
  }
  dedupInternalRev.reverse();

  const breaks = [
    ...state.swing.breaks.slice(-MAX_SWING_BREAKS),
    ...dedupInternalRev,
  ].sort((a, b) => a.endTime - b.endTime);

  const swingObs = state.swing.activeObs;
  const swingObKeys = new Set<string>();
  for (let idx = 0; idx < swingObs.length; idx += 1) {
    const ob = swingObs[idx];
    swingObKeys.add(`${ob.startTime}:${ob.top}:${ob.bottom}`);
  }
  const chosenSwingObs: SmcOrderBlock[] = swingObs
    .slice(-MAX_SWING_ORDER_BLOCKS)
    .map(({ tier, direction, top, bottom, startTime }) => ({
      tier,
      direction,
      top,
      bottom,
      startTime,
    }));
  const remainingSlots = Math.max(0, MAX_ACTIVE_ORDER_BLOCKS - chosenSwingObs.length);
  const internalObs = state.internal.activeObs;
  const dedupInternalObsRev: SmcOrderBlock[] = [];
  for (let idx = internalObs.length - 1; idx >= 0 && dedupInternalObsRev.length < remainingSlots; idx -= 1) {
    const ob = internalObs[idx];
    if (!swingObKeys.has(`${ob.startTime}:${ob.top}:${ob.bottom}`)) {
      dedupInternalObsRev.push({
        tier: ob.tier,
        direction: ob.direction,
        top: ob.top,
        bottom: ob.bottom,
        startTime: ob.startTime,
      });
    }
  }
  dedupInternalObsRev.reverse();

  const orderBlocks = [...chosenSwingObs, ...dedupInternalObsRev].sort(
    (a, b) => a.startTime - b.startTime,
  );

  const eqActive = state.eq.active;
  const equalLevels: SmcEqualLevel[] = eqActive
    .slice(-MAX_EQUAL_LEVELS)
    .map(({ kind, level, startTime, endTime }) => ({ kind, level, startTime, endTime }));

  return { breaks, orderBlocks, equalLevels };
}

function canAdvanceIncrementally(state: SmcIncrementalState, bars: readonly Bar[]): boolean {
  if (state.count === 0 || bars.length < state.count) return false;
  if (bars[0].time !== state.firstBarTime) return false;
  const prevLast = bars[state.count - 1];
  return (
    prevLast.time === state.lastBarTime &&
    prevLast.open === state.lastBarOpen &&
    prevLast.high === state.lastBarHigh &&
    prevLast.low === state.lastBarLow &&
    prevLast.close === state.lastBarClose
  );
}

/**
 * Incrementally advances a cached SMC state when closed bars append to the tail.
 * Falls back to a full recomputation whenever bars prepend, shrink, or mutate.
 */
export function updateSmcOverlayIncremental(
  prevState: SmcIncrementalState | null,
  bars: readonly Bar[],
): { state: SmcIncrementalState | null; overlay: SmcOverlayData } {
  if (bars.length < 15) {
    return { state: null, overlay: { breaks: [], orderBlocks: [], equalLevels: [] } };
  }

  if (prevState && canAdvanceIncrementally(prevState, bars)) {
    if (bars.length === prevState.count) {
      return { state: prevState, overlay: prevState.overlay };
    }
    for (let i = prevState.count; i < bars.length; i += 1) {
      stepSmcState(prevState, bars[i]);
    }
    prevState.overlay = finalizeSmcOverlay(prevState);
    return { state: prevState, overlay: prevState.overlay };
  }

  const nextState = createSmcState();
  for (let i = 0; i < bars.length; i += 1) {
    stepSmcState(nextState, bars[i]);
  }
  nextState.overlay = finalizeSmcOverlay(nextState);
  return { state: nextState, overlay: nextState.overlay };
}

/**
 * Compute causal LuxAlgo-compatible Smart Money Concepts overlay from OHLC bars
 * (Swing 50 / Internal 5 / ATR High-Low mitigated Order Blocks / EQH-EQL 3 @ 0.1 ATR).
 * Safe for Hide-Future replay: depends strictly on bars[0..i] at step i.
 */
export function computeSmcOverlay(bars: readonly Bar[]): SmcOverlayData {
  return updateSmcOverlayIncremental(null, bars).overlay;
}
