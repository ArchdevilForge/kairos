import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Maximize2, Search } from 'lucide-react';
import KairosChart from '../chart/KairosChart';
import type { SyncChartHandle } from '../chart/syncCharts';
import { useI18n } from '../i18n';
import type { DeskClient } from '../services/deskClient';
import {
  TIMEFRAMES,
  type Bar,
  type SymbolCatalogItem,
  type Timeframe,
} from '../types/kairos';
import { normalizeSymbolKey, sameSymbol } from '../utils/doctrine';
import { createKlineCoalescer, type KlineCoalescer } from '../utils/klineCoalescer';
import type { SymbolLeaderBadge } from './WatchSymbolTabs';
import { TIMEFRAME_SECONDS } from '../utils/format';

export interface WatchMultiSymbolGridProps {
  client: DeskClient;
  symbols: readonly [string, string, string, string];
  tfs: readonly [Timeframe, Timeframe, Timeframe, Timeframe];
  availableSymbols: readonly string[];
  symbolCatalog?: readonly SymbolCatalogItem[];
  leaderBadges?: ReadonlyMap<string, SymbolLeaderBadge>;
  onChangeSlotSymbol: (slotIdx: number, symbol: string) => void;
  onChangeSlotTf: (slotIdx: number, tf: Timeframe) => void;
  onMaximizeSlot: (symbol: string, tf: Timeframe) => void;
}

interface SlotState {
  bars: Bar[];
  loading: boolean;
  error: string | null;
}

const EMPTY_SLOT: SlotState = { bars: [], loading: true, error: null };
const EMPTY_ANOMALIES: never[] = [];
const EMPTY_NOTICES: never[] = [];
const EMPTY_DRAWINGS: never[] = [];
const MAX_BARS = 10000;

function shortTicker(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

function upsertBar(bars: Bar[], incoming: Bar, tfSec: number): Bar[] {
  if (!incoming || !Number.isFinite(incoming.time) || incoming.close <= 0) return bars;
  if (bars.length === 0) return [incoming];
  const last = bars[bars.length - 1];
  if (incoming.time === last.time) {
    if (
      last.open === incoming.open &&
      last.high === incoming.high &&
      last.low === incoming.low &&
      last.close === incoming.close &&
      last.volume === incoming.volume
    ) {
      return bars;
    }
    const copy = bars.slice();
    copy[copy.length - 1] = incoming;
    return copy;
  }
  if (incoming.time > last.time && incoming.time - last.time <= tfSec * 2) {
    const next = [...bars, incoming];
    return next.length > MAX_BARS ? next.slice(next.length - MAX_BARS) : next;
  }
  return bars;
}

function mergeBars(existing: Bar[], incoming: Bar[]): Bar[] {
  if (incoming.length === 0) return existing;
  const map = new Map<number, Bar>();
  for (const b of existing) map.set(b.time, b);
  for (const b of incoming) {
    if (b && Number.isFinite(b.time) && b.close > 0) map.set(b.time, b);
  }
  const merged = Array.from(map.values()).sort((a, b) => a.time - b.time);
  return merged.length > MAX_BARS ? merged.slice(merged.length - MAX_BARS) : merged;
}

function SlotSymbolPicker({
  symbol,
  availableSymbols,
  symbolCatalog,
  onSelect,
}: {
  symbol: string;
  availableSymbols: readonly string[];
  symbolCatalog?: readonly SymbolCatalogItem[];
  onSelect: (sym: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const catalogByUpper = useMemo(() => {
    const map = new Map<string, SymbolCatalogItem>();
    for (const item of symbolCatalog ?? []) {
      if (item?.symbol) map.set(item.symbol.toUpperCase(), item);
    }
    return map;
  }, [symbolCatalog]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: string[] = [];
    for (const sym of availableSymbols) {
      if (!sym || sym.toUpperCase() === 'MARKET') continue;
      if (q) {
        const meta = catalogByUpper.get(sym.toUpperCase());
        const hay = `${sym} ${meta?.full_name ?? ''} ${meta?.underlying_ticker ?? ''} ${meta?.symbol_type ?? ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(sym);
      if (out.length >= 60) break;
    }
    return out;
  }, [availableSymbols, catalogByUpper, query]);

  const updatePos = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 236;
    const margin = 8;
    setPos({
      top: Math.min(window.innerHeight - 260, rect.bottom + 4),
      left: Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left)),
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    updatePos();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (popupRef.current && target && popupRef.current.contains(target)) ||
        (btnRef.current && target && btnRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', updatePos);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, updatePos]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={t('watch.multiSym.pickSymbolTitle')}
        className="kairos-btn flex h-[26px] items-center gap-1 rounded-[5px] border px-2 font-mono text-[11px] font-semibold"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-primary)',
        }}
      >
        <span>{shortTicker(symbol)}</span>
        <ChevronDown className="h-3 w-3" style={{ color: 'var(--text-muted)' }} />
      </button>
      {open && pos
        ? createPortal(
            <div
              ref={popupRef}
              className="kairos-floating kairos-animate-popover fixed z-[80] w-[236px] overflow-hidden rounded-[8px]"
              style={{ top: pos.top, left: pos.left }}
            >
              <div
                className="flex items-center gap-1.5 border-b px-2 py-1.5"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Search className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('watch.tabs.searchPlaceholder')}
                  className="w-full bg-transparent font-mono text-[11px] outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
              <div className="max-h-[210px] overflow-y-auto py-1">
                {candidates.length === 0 ? (
                  <div
                    className="px-3 py-4 text-center text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {t('watch.tabs.empty')}
                  </div>
                ) : (
                  candidates.map((sym) => {
                    const active = sameSymbol(sym, symbol);
                    return (
                      <button
                        key={sym}
                        type="button"
                        onClick={() => {
                          onSelect(sym);
                          setOpen(false);
                        }}
                        className="kairos-row flex w-full items-center justify-between px-2.5 py-1.5 text-left font-mono text-[11px]"
                        style={{
                          color: active ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                        }}
                      >
                        <span className="truncate">{shortTicker(sym)}</span>
                        <span className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                          {sym.replace(/:USDT$/i, '')}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

const SlotStatusControls = memo(function SlotStatusControls({
  slotIdx,
  symbol,
  tf,
  availableSymbols,
  symbolCatalog,
  badge,
  onChangeSlotSymbol,
  onMaximizeSlot,
}: {
  slotIdx: number;
  symbol: string;
  tf: Timeframe;
  availableSymbols: readonly string[];
  symbolCatalog?: readonly SymbolCatalogItem[];
  badge?: SymbolLeaderBadge;
  onChangeSlotSymbol: (slotIdx: number, symbol: string) => void;
  onMaximizeSlot: (symbol: string, tf: Timeframe) => void;
}) {
  const { t } = useI18n();
  const handleSelectSymbol = useCallback(
    (nextSym: string) => onChangeSlotSymbol(slotIdx, nextSym),
    [onChangeSlotSymbol, slotIdx],
  );
  const handleMaximize = useCallback(
    () => onMaximizeSlot(symbol, tf),
    [onMaximizeSlot, symbol, tf],
  );

  return (
    <div className="flex items-center gap-1">
      <SlotSymbolPicker
        symbol={symbol}
        availableSymbols={availableSymbols}
        symbolCatalog={symbolCatalog}
        onSelect={handleSelectSymbol}
      />
      {badge ? (
        <>
          {badge.tier === 'true_leader' || badge.tier === 'emerging' ? (
            <span
              className="rounded px-1 py-0.5 text-[8.5px] font-semibold"
              style={{
                backgroundColor:
                  badge.tier === 'true_leader'
                    ? 'var(--accent-brand-soft)'
                    : 'var(--candle-bull-soft)',
                color:
                  badge.tier === 'true_leader'
                    ? 'var(--accent-brand-text)'
                    : 'var(--pnl-pos)',
              }}
            >
              {badge.tier === 'true_leader'
                ? t('watch.screener.leaderTrue')
                : t('watch.screener.leaderEmerging')}
            </span>
          ) : null}
          {badge.isNew ? (
            <span
              className="rounded px-1 py-0.5 text-[8.5px] font-medium"
              style={{
                backgroundColor: 'var(--accent-info-soft)',
                color: 'var(--accent-info)',
              }}
            >
              {t('watch.screener.newListing')}
            </span>
          ) : null}
        </>
      ) : null}
      <button
        type="button"
        onClick={handleMaximize}
        title={t('watch.multiSym.maximizeTitle')}
        aria-label={t('watch.multiSym.maximizeTitle')}
        className="kairos-btn grid h-[26px] w-[26px] place-items-center rounded-[5px] border"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-secondary)',
        }}
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
});

export function WatchMultiSymbolGrid({
  client,
  symbols,
  tfs,
  availableSymbols,
  symbolCatalog,
  leaderBadges,
  onChangeSlotSymbol,
  onChangeSlotTf,
  onMaximizeSlot,
}: WatchMultiSymbolGridProps) {
  const { t } = useI18n();
  const [slots, setSlots] = useState<Record<string, SlotState>>({});
  const slotsRef = useRef<Record<string, SlotState>>(slots);
  slotsRef.current = slots;
  const symbolsRef = useRef(symbols);
  symbolsRef.current = symbols;
  const tfsRef = useRef(tfs);
  tfsRef.current = tfs;
  const slotHandlesRef = useRef<Map<number, SyncChartHandle>>(new Map());
  const coalescerRef = useRef<KlineCoalescer | null>(null);

  const slotTfHandlers = useMemo(
    () =>
      [0, 1, 2, 3].map(
        (slotIdx) => (nextTf: Timeframe) => onChangeSlotTf(slotIdx, nextTf),
      ),
    [onChangeSlotTf],
  );

  const slotChartReadyHandlers = useMemo(
    () =>
      [0, 1, 2, 3].map((slotIdx) => (handle: SyncChartHandle | null) => {
        if (handle) {
          slotHandlesRef.current.set(slotIdx, handle);
        } else {
          slotHandlesRef.current.delete(slotIdx);
        }
      }),
    [],
  );

  const badge0 = leaderBadges?.get(normalizeSymbolKey(symbols[0]));
  const badge1 = leaderBadges?.get(normalizeSymbolKey(symbols[1]));
  const badge2 = leaderBadges?.get(normalizeSymbolKey(symbols[2]));
  const badge3 = leaderBadges?.get(normalizeSymbolKey(symbols[3]));

  const statusSlot0 = useMemo(
    () => (
      <SlotStatusControls
        slotIdx={0}
        symbol={symbols[0]}
        tf={tfs[0]}
        availableSymbols={availableSymbols}
        symbolCatalog={symbolCatalog}
        badge={badge0}
        onChangeSlotSymbol={onChangeSlotSymbol}
        onMaximizeSlot={onMaximizeSlot}
      />
    ),
    [symbols[0], tfs[0], availableSymbols, symbolCatalog, badge0, onChangeSlotSymbol, onMaximizeSlot],
  );
  const statusSlot1 = useMemo(
    () => (
      <SlotStatusControls
        slotIdx={1}
        symbol={symbols[1]}
        tf={tfs[1]}
        availableSymbols={availableSymbols}
        symbolCatalog={symbolCatalog}
        badge={badge1}
        onChangeSlotSymbol={onChangeSlotSymbol}
        onMaximizeSlot={onMaximizeSlot}
      />
    ),
    [symbols[1], tfs[1], availableSymbols, symbolCatalog, badge1, onChangeSlotSymbol, onMaximizeSlot],
  );
  const statusSlot2 = useMemo(
    () => (
      <SlotStatusControls
        slotIdx={2}
        symbol={symbols[2]}
        tf={tfs[2]}
        availableSymbols={availableSymbols}
        symbolCatalog={symbolCatalog}
        badge={badge2}
        onChangeSlotSymbol={onChangeSlotSymbol}
        onMaximizeSlot={onMaximizeSlot}
      />
    ),
    [symbols[2], tfs[2], availableSymbols, symbolCatalog, badge2, onChangeSlotSymbol, onMaximizeSlot],
  );
  const statusSlot3 = useMemo(
    () => (
      <SlotStatusControls
        slotIdx={3}
        symbol={symbols[3]}
        tf={tfs[3]}
        availableSymbols={availableSymbols}
        symbolCatalog={symbolCatalog}
        badge={badge3}
        onChangeSlotSymbol={onChangeSlotSymbol}
        onMaximizeSlot={onMaximizeSlot}
      />
    ),
    [symbols[3], tfs[3], availableSymbols, symbolCatalog, badge3, onChangeSlotSymbol, onMaximizeSlot],
  );
  const statusSlots = [statusSlot0, statusSlot1, statusSlot2, statusSlot3] as const;

  const uniquePairs = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ key: string; symbol: string; tf: Timeframe }> = [];
    for (let i = 0; i < 4; i += 1) {
      const symbol = symbols[i];
      const tf = tfs[i];
      const key = `${symbol}|${tf}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, symbol, tf });
    }
    return out;
  }, [symbols, tfs]);

  const uniquePairsKey = uniquePairs.map((p) => p.key).join(',');

  useEffect(() => {
    coalescerRef.current?.clear();
    const ac = new AbortController();
    for (const pair of uniquePairs) {
      const tfSec = TIMEFRAME_SECONDS[pair.tf] ?? 300;
      const cached = client.getCachedBars(pair.symbol, pair.tf);
      setSlots((prev) => {
        const cur = prev[pair.key];
        if (cur && cur.bars.length > 0 && !cur.error) return prev;
        if (cached && cached.bars.length > 0) {
          return { ...prev, [pair.key]: { bars: [...cached.bars], loading: false, error: null } };
        }
        return { ...prev, [pair.key]: { bars: cur?.bars ?? [], loading: true, error: null } };
      });
      void client
        .getMarketBars({
          symbol: pair.symbol,
          tf: pair.tf,
          limit: 240,
          includeCycle: false,
          useWindowCache: false,
          signal: ac.signal,
        })
        .then((res) => {
          if (ac.signal.aborted) return;
          const loaded = res.bars ?? [];
          setSlots((prev) => {
            const cur = prev[pair.key];
            const curLast = cur && cur.bars.length > 0 ? cur.bars[cur.bars.length - 1] : undefined;
            const resLast = loaded.length > 0 ? loaded[loaded.length - 1] : undefined;
            const nextBars =
              curLast && resLast && curLast.time >= resLast.time
                ? mergeBars(loaded, cur.bars)
                : cur && cur.bars.length > 0
                  ? mergeBars(cur.bars, loaded)
                  : loaded;
            client.mergeCachedBars(pair.symbol, pair.tf, nextBars, tfSec);
            return {
              ...prev,
              [pair.key]: { bars: nextBars, loading: false, error: null },
            };
          });
        })
        .catch((err) => {
          if (ac.signal.aborted) return;
          setSlots((prev) => ({
            ...prev,
            [pair.key]: {
              bars: prev[pair.key]?.bars ?? [],
              loading: false,
              error: err instanceof Error ? err.message : t('watch.error.loadBars'),
            },
          }));
        });
    }
    return () => {
      ac.abort();
      coalescerRef.current?.clear();
    };
  }, [client, uniquePairsKey, t]);

  useEffect(() => {
    const coalescer = createKlineCoalescer((batch) => {
      const stateUpdates: Array<{ key: string; symbol: string; tf: Timeframe; bar: Bar; tfSec: number }> = [];

      for (let bIdx = 0; bIdx < batch.length; bIdx += 1) {
        const item = batch[bIdx];
        const tfSec = TIMEFRAME_SECONDS[item.tf] ?? 300;
        const matchedKeys = new Map<string, number[]>();
        for (let i = 0; i < 4; i += 1) {
          if (sameSymbol(symbolsRef.current[i], item.symbol) && tfsRef.current[i] === item.tf) {
            const key = `${symbolsRef.current[i]}|${tfsRef.current[i]}`;
            const list = matchedKeys.get(key);
            if (list) list.push(i);
            else matchedKeys.set(key, [i]);
          }
        }

        for (const [key, slotIndices] of matchedKeys) {
          const slotSymbol = symbolsRef.current[slotIndices[0]];
          const cur = slotsRef.current[key];
          if (!cur || (cur.loading && cur.bars.length === 0)) continue;
          const last = cur.bars.length > 0 ? cur.bars[cur.bars.length - 1] : undefined;
          if (last && item.bar.time === last.time) {
            if (
              last.open === item.bar.open &&
              last.high === item.bar.high &&
              last.low === item.bar.low &&
              last.close === item.bar.close &&
              last.volume === item.bar.volume
            ) {
              continue;
            }
            const handles: SyncChartHandle[] = [];
            for (let j = 0; j < slotIndices.length; j += 1) {
              const h = slotHandlesRef.current.get(slotIndices[j]);
              if (h) handles.push(h);
            }
            if (handles.length === slotIndices.length && handles.length > 0) {
              cur.bars[cur.bars.length - 1] = item.bar;
              client.upsertCachedBar(slotSymbol, item.tf, item.bar, tfSec);
              let allApplied = true;
              for (let j = 0; j < handles.length; j += 1) {
                if (!handles[j].applyLiveBar(item.bar, tfSec)) {
                  allApplied = false;
                }
              }
              if (allApplied) {
                continue;
              }
            }
          }
          stateUpdates.push({ key, symbol: slotSymbol, tf: item.tf, bar: item.bar, tfSec });
        }
      }

      if (stateUpdates.length === 0) return;

      setSlots((prev) => {
        let changed = false;
        const next = { ...prev };
        for (let i = 0; i < stateUpdates.length; i += 1) {
          const { key, symbol, tf, bar, tfSec } = stateUpdates[i];
          const cur = next[key];
          if (!cur || (cur.loading && cur.bars.length === 0)) continue;
          const updated = upsertBar(cur.bars, bar, tfSec);
          if (updated !== cur.bars) {
            next[key] = { ...cur, bars: updated };
            client.upsertCachedBar(symbol, tf, bar, tfSec);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });

    coalescerRef.current = coalescer;

    const unsub = client.onWsEvent((evt) => {
      if (evt.type === 'kline') {
        for (let i = 0; i < 4; i += 1) {
          if (sameSymbol(symbolsRef.current[i], evt.symbol) && tfsRef.current[i] === evt.tf) {
            coalescer.push(evt.symbol, evt.tf, evt.bar);
            break;
          }
        }
      } else if (evt.type === 'bars_updated' && evt.bars?.length) {
        const tfSec = TIMEFRAME_SECONDS[evt.tf] ?? 300;
        setSlots((prev) => {
          let changed = false;
          const next = { ...prev };
          for (let i = 0; i < 4; i += 1) {
            if (sameSymbol(symbolsRef.current[i], evt.symbol) && tfsRef.current[i] === evt.tf) {
              const slotSymbol = symbolsRef.current[i];
              const key = `${slotSymbol}|${tfsRef.current[i]}`;
              const cur = next[key];
              if (!cur) continue;
              const merged = mergeBars(cur.bars, evt.bars);
              next[key] = {
                bars: merged,
                loading: false,
                error: null,
              };
              client.mergeCachedBars(slotSymbol, evt.tf, merged, tfSec);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => {
      coalescer.dispose();
      if (coalescerRef.current === coalescer) {
        coalescerRef.current = null;
      }
      unsub();
    };
  }, [client]);

  return (
    <div
      className="grid min-h-0 flex-1 grid-cols-1 gap-px overflow-y-auto md:grid-cols-2 md:grid-rows-2 md:overflow-hidden"
      style={{ backgroundColor: 'var(--border-hairline)' }}
    >
      {symbols.map((sym, slotIdx) => {
        const tf = tfs[slotIdx];
        const key = `${sym}|${tf}`;
        const slot = slots[key] ?? EMPTY_SLOT;
        return (
          <div
            key={`multisym-slot-${slotIdx}`}
            className="flex min-h-[260px] min-w-0 flex-col overflow-hidden md:min-h-0"
            style={{ backgroundColor: 'var(--bg-canvas)' }}
          >
            <KairosChart
              chartId={`watch-multisym-${slotIdx}`}
              symbol={sym}
              timeframe={tf}
              availableTimeframes={TIMEFRAMES}
              onTimeframeChange={slotTfHandlers[slotIdx]}
              statusSlot={statusSlots[slotIdx]}
              bars={slot.bars}
              anomalies={EMPTY_ANOMALIES}
              notices={EMPTY_NOTICES}
              drawings={EMPTY_DRAWINGS}
              loading={slot.loading}
              error={slot.error}
              followLatest
              onChartReady={slotChartReadyHandlers[slotIdx]}
            />
          </div>
        );
      })}
    </div>
  );
}
