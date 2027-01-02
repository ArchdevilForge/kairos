import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { DeskClient } from '../services/deskClient';
import type { Bar, CycleMap, MetricsPoint, Timeframe } from '../types/kairos';
import { sameSymbol } from '../utils/doctrine';
import { TIMEFRAME_SECONDS } from '../utils/format';

export const FRESH_CACHE_MS = 90_000;
export const FAST_PAINT_LIMIT = 240;
export const BACKFILL_LIMIT = 560;
export const MULTI_BACKFILL_LIMIT = 260;
export const FULL_BARS_THRESHOLD = 500;

export type ChartSliceErrorKey = 'watch.error.loadBars' | 'watch.error.loadCompareBars';

export interface ChartSliceState {
  bars: Bar[];
  metrics: MetricsPoint[];
  marketCycle: CycleMap | null;
  symbolCycle: CycleMap | null;
  loading: boolean;
  loadingMore?: boolean;
  error: string | null;
  errorKey?: ChartSliceErrorKey | null;
}

export const EMPTY_SLICE: ChartSliceState = {
  bars: [],
  metrics: [],
  marketCycle: null,
  symbolCycle: null,
  loading: false,
  loadingMore: false,
  error: null,
  errorKey: null,
};

export interface HistoryLoadGuard {
  key: string;
  inFlight: boolean;
  exhausted: boolean;
}

export type SliceUpdater = (updater: (prev: ChartSliceState) => ChartSliceState) => void;

export function mergeBarsAscending(older: Bar[], current: Bar[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const b of older) byTime.set(b.time, b);
  for (const b of current) byTime.set(b.time, b);
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

export function mergeLatestBars(
  prev: Bar[] | undefined,
  loaded: Bar[],
  tfSec: number,
): Bar[] {
  if (!prev || prev.length === 0 || loaded.length === 0) return loaded;
  const prevLast = prev[prev.length - 1];
  if (tfSec > 0 && loaded[0].time - prevLast.time > tfSec * 1.5) {
    return loaded;
  }
  return mergeBarsAscending(prev, loaded);
}

interface BaseMarketBarStreamOptions {
  client: DeskClient;
  enabled: boolean;
  symbol: string;
  backfillLimit: number;
  errorKey: ChartSliceErrorKey;
  onCanonicalSymbol?: (resolvedSymbol: string) => void;
  shouldSkip?: () => boolean;
}

export interface SingleMarketBarStreamOptions extends BaseMarketBarStreamOptions {
  mode: 'single';
  tf: Timeframe;
  includeCycle?: boolean;
}

export interface MultiMarketBarStreamOptions extends BaseMarketBarStreamOptions {
  mode: 'multi';
  timeframes: readonly Timeframe[];
  timeframesKey: string;
}

export type MarketBarStreamOptions = SingleMarketBarStreamOptions | MultiMarketBarStreamOptions;

export interface SingleMarketBarStreamResult {
  slice: ChartSliceState;
  sliceRef: RefObject<ChartSliceState>;
  updateSlice: SliceUpdater;
  historyRef: RefObject<HistoryLoadGuard>;
}

export interface MultiMarketBarStreamResult {
  slices: Partial<Record<Timeframe, ChartSliceState>>;
  slicesRef: RefObject<Partial<Record<Timeframe, ChartSliceState>>>;
  makeSliceUpdater: (tf: Timeframe) => SliceUpdater;
  historyMapRef: RefObject<Map<string, HistoryLoadGuard>>;
}

export function useMarketBarStream(
  options: SingleMarketBarStreamOptions,
): SingleMarketBarStreamResult;
export function useMarketBarStream(
  options: MultiMarketBarStreamOptions,
): MultiMarketBarStreamResult;
export function useMarketBarStream(
  options: MarketBarStreamOptions,
): SingleMarketBarStreamResult | MultiMarketBarStreamResult {
  const {
    client,
    mode,
    enabled,
    symbol,
    backfillLimit,
    errorKey,
    onCanonicalSymbol,
    shouldSkip,
  } = options;

  const includeCycle = mode === 'single' ? (options.includeCycle ?? true) : false;
  const tfKey = mode === 'single' ? options.tf : options.timeframesKey;

  const [singleSlice, setSingleSlice] = useState<ChartSliceState>(EMPTY_SLICE);
  const singleSliceRef = useRef<ChartSliceState>(singleSlice);
  singleSliceRef.current = singleSlice;

  const [multiSlices, setMultiSlices] = useState<Partial<Record<Timeframe, ChartSliceState>>>({});
  const multiSlicesRef = useRef<Partial<Record<Timeframe, ChartSliceState>>>(multiSlices);
  multiSlicesRef.current = multiSlices;

  const historyRef = useRef<HistoryLoadGuard>({ key: '', inFlight: false, exhausted: false });
  const historyMapRef = useRef<Map<string, HistoryLoadGuard>>(new Map());

  const timeframesRef = useRef<readonly Timeframe[]>(
    mode === 'single' ? [options.tf] : options.timeframes,
  );
  timeframesRef.current = mode === 'single' ? [options.tf] : options.timeframes;

  const onCanonicalSymbolRef = useRef(onCanonicalSymbol);
  onCanonicalSymbolRef.current = onCanonicalSymbol;

  const shouldSkipRef = useRef(shouldSkip);
  shouldSkipRef.current = shouldSkip;

  const updateSlice = useCallback<SliceUpdater>((updater) => {
    const next = updater(singleSliceRef.current);
    singleSliceRef.current = next;
    setSingleSlice(next);
  }, []);

  const makeSliceUpdater = useCallback(
    (tf: Timeframe): SliceUpdater =>
      (updater) => {
        const next = updater(multiSlicesRef.current[tf] ?? EMPTY_SLICE);
        multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: next };
        setMultiSlices((prev) => ({
          ...prev,
          [tf]: next,
        }));
      },
    [],
  );

  useEffect(() => {
    if (!enabled) return;
    if (shouldSkipRef.current?.()) return;

    let cancelled = false;
    let canonicalNotified = false;
    const ac = new AbortController();
    const targetTfs = timeframesRef.current;

    const getGuard = (tf: Timeframe): HistoryLoadGuard | undefined => {
      if (mode === 'single') return historyRef.current;
      return historyMapRef.current.get(`${symbol}|${tf}`);
    };

    const getCurrentSlice = (tf: Timeframe): ChartSliceState => {
      if (mode === 'single') return singleSliceRef.current;
      return multiSlicesRef.current[tf] ?? EMPTY_SLICE;
    };

    const applySlice = (tf: Timeframe, nextSlice: ChartSliceState) => {
      if (mode === 'single') {
        singleSliceRef.current = nextSlice;
        setSingleSlice(nextSlice);
      } else {
        multiSlicesRef.current = { ...multiSlicesRef.current, [tf]: nextSlice };
        setMultiSlices((prev) => ({ ...prev, [tf]: nextSlice }));
      }
    };

    const initial: Partial<Record<Timeframe, ChartSliceState>> = {};
    const skipFetch = new Set<Timeframe>();

    targetTfs.forEach((tf, idx) => {
      const key = `${symbol}|${tf}`;
      const nextGuard: HistoryLoadGuard = { key, inFlight: false, exhausted: false };
      if (mode === 'single') {
        historyRef.current = nextGuard;
      } else {
        historyMapRef.current.set(key, nextGuard);
      }

      const cached = client.getCachedBars(symbol, tf);
      const hasCached = Boolean(cached && cached.bars.length > 0);
      if (cached && cached.bars.length > 0) {
        initial[tf] = {
          bars: cached.bars,
          metrics: [],
          marketCycle: cached.marketCycle,
          symbolCycle: cached.symbolCycle,
          loading: false,
          loadingMore: false,
          error: null,
          errorKey: null,
        };
        const hasCycle =
          mode === 'single'
            ? true
            : idx > 0 || Boolean(cached.marketCycle || cached.symbolCycle);
        if (
          hasCached &&
          hasCycle &&
          Date.now() - cached.updatedAt < FRESH_CACHE_MS &&
          (cached.fullLoaded || cached.bars.length >= FULL_BARS_THRESHOLD)
        ) {
          skipFetch.add(tf);
        }
      } else {
        initial[tf] = { ...EMPTY_SLICE, loading: true };
      }
    });

    if (mode === 'single') {
      const singleTf = targetTfs[0];
      if (singleTf && initial[singleTf]) {
        const nextSlice = initial[singleTf];
        singleSliceRef.current = nextSlice;
        setSingleSlice(nextSlice);
      }
    } else {
      multiSlicesRef.current = { ...multiSlicesRef.current, ...initial };
      setMultiSlices((prev) => ({ ...prev, ...initial }));
    }

    const silentBackfill = (targetSym: string, tf: Timeframe, oldestTime: number) => {
      const guard = getGuard(tf);
      if (oldestTime <= 0 || guard?.exhausted) return;
      client
        .getMarketBars({
          symbol: targetSym,
          tf,
          limit: backfillLimit,
          beforeTs: oldestTime,
          includeCycle: false,
          signal: ac.signal,
        })
        .then((histRes) => {
          if (cancelled) return;
          const older = (histRes.bars ?? []).filter((b) => b.time < oldestTime);
          if (guard && older.length < 2) {
            guard.exhausted = true;
          }
          const latestCached =
            client.getCachedBars(targetSym, tf) ?? client.getCachedBars(symbol, tf);
          const mergedAll =
            older.length > 0 && latestCached
              ? mergeBarsAscending(older, latestCached.bars)
              : latestCached?.bars ?? older;
          if (mergedAll.length === 0) return;
          const nextEntry = {
            bars: mergedAll,
            marketCycle: latestCached?.marketCycle ?? null,
            symbolCycle: latestCached?.symbolCycle ?? null,
            fullLoaded: true,
          };
          client.setCachedBars(symbol, tf, nextEntry);
          if (!sameSymbol(targetSym, symbol)) {
            client.setCachedBars(targetSym, tf, nextEntry);
          }
          applySlice(tf, {
            ...getCurrentSlice(tf),
            bars: mergedAll,
          });
        })
        .catch(() => {
          // Non-fatal: first-paint bars remain visible.
        });
    };

    targetTfs.forEach((tf, idx) => {
      if (skipFetch.has(tf)) return;
      const includeCycleForTf = mode === 'multi' ? idx === 0 : includeCycle;
      client
        .getMarketBars({
          symbol,
          tf,
          limit: FAST_PAINT_LIMIT,
          includeCycle: includeCycleForTf,
          signal: ac.signal,
        })
        .then((res) => {
          if (cancelled) return;
          const loaded = res.bars ?? [];
          const resolvedSym = res.symbol?.trim();
          const canonicalChanged = Boolean(resolvedSym && !sameSymbol(resolvedSym, symbol));
          const targetSym = canonicalChanged && resolvedSym ? resolvedSym : symbol;
          const guard = getGuard(tf);
          if (guard && loaded.length < 2) {
            guard.exhausted = true;
          }
          const prevCached = client.getCachedBars(symbol, tf);
          const mergedBars = mergeLatestBars(
            prevCached?.bars,
            loaded,
            TIMEFRAME_SECONDS[tf] ?? 300,
          );
          const marketCycle = res.market_cycle ?? prevCached?.marketCycle ?? null;
          const symbolCycle = res.symbol_cycle ?? prevCached?.symbolCycle ?? null;
          const needBackfill =
            loaded.length >= FAST_PAINT_LIMIT - 2 &&
            !guard?.exhausted &&
            !prevCached?.fullLoaded &&
            mergedBars.length < FULL_BARS_THRESHOLD;

          const cacheEntry = {
            bars: mergedBars,
            marketCycle,
            symbolCycle,
            fullLoaded:
              prevCached?.fullLoaded || mergedBars.length >= FULL_BARS_THRESHOLD || !needBackfill,
          };
          client.setCachedBars(symbol, tf, cacheEntry);
          if (canonicalChanged && resolvedSym) {
            client.setCachedBars(resolvedSym, tf, cacheEntry);
            if (!canonicalNotified) {
              canonicalNotified = true;
              onCanonicalSymbolRef.current?.(resolvedSym);
            }
          }
          applySlice(tf, {
            bars: mergedBars,
            metrics: res.metrics ?? [],
            marketCycle,
            symbolCycle,
            loading: false,
            loadingMore: false,
            error: null,
            errorKey: null,
          });
          if (needBackfill && loaded.length > 0) {
            silentBackfill(targetSym, tf, loaded[0].time);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          applySlice(tf, {
            ...getCurrentSlice(tf),
            loading: false,
            error: err instanceof Error ? err.message : null,
            errorKey: err instanceof Error ? null : errorKey,
          });
        });
    });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [client, mode, enabled, symbol, tfKey, includeCycle, backfillLimit, errorKey]);

  if (mode === 'single') {
    return {
      slice: singleSlice,
      sliceRef: singleSliceRef,
      updateSlice,
      historyRef,
    };
  }
  return {
    slices: multiSlices,
    slicesRef: multiSlicesRef,
    makeSliceUpdater,
    historyMapRef,
  };
}
