import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Maximize2, Search } from 'lucide-react';
import KairosChart from '../chart/KairosChart';
import { useI18n } from '../i18n';
import type { DeskClient } from '../services/deskClient';
import {
  TIMEFRAMES,
  type Bar,
  type SymbolCatalogItem,
  type Timeframe,
} from '../types/kairos';
import { normalizeSymbolKey, sameSymbol } from '../utils/doctrine';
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
    return [...bars, incoming];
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
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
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
                className="flex items-center gap-1.5 border-b px-2 py-1.5 focus-within:outline focus-within:outline-2 focus-within:outline-[var(--accent-brand)] focus-within:-outline-offset-2"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Search className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('watch.tabs.searchPlaceholder')}
                  className="focus-ring-delegated w-full bg-transparent font-mono text-[11px]"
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
  const symbolsRef = useRef(symbols);
  symbolsRef.current = symbols;
  const tfsRef = useRef(tfs);
  tfsRef.current = tfs;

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
    const ac = new AbortController();
    for (const pair of uniquePairs) {
      setSlots((prev) => {
        const cur = prev[pair.key];
        if (cur && cur.bars.length > 0 && !cur.error) return prev;
        return { ...prev, [pair.key]: { bars: cur?.bars ?? [], loading: true, error: null } };
      });
      void client
        .getMarketBars({
          symbol: pair.symbol,
          tf: pair.tf,
          limit: 240,
          includeCycle: false,
          useWindowCache: true,
          signal: ac.signal,
        })
        .then((res) => {
          if (ac.signal.aborted) return;
          setSlots((prev) => ({
            ...prev,
            [pair.key]: { bars: res.bars ?? [], loading: false, error: null },
          }));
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
    return () => ac.abort();
  }, [client, uniquePairsKey, t]);

  useEffect(() => {
    const unsub = client.onWsEvent((evt) => {
      if (evt.type === 'kline') {
        const tfSec = TIMEFRAME_SECONDS[evt.tf] ?? 300;
        setSlots((prev) => {
          let changed = false;
          const next = { ...prev };
          for (let i = 0; i < 4; i += 1) {
            if (sameSymbol(symbolsRef.current[i], evt.symbol) && tfsRef.current[i] === evt.tf) {
              const key = `${symbolsRef.current[i]}|${tfsRef.current[i]}`;
              const cur = next[key];
              if (!cur || (cur.loading && cur.bars.length === 0)) continue;
              const updated = upsertBar(cur.bars, evt.bar, tfSec);
              if (updated !== cur.bars) {
                next[key] = { ...cur, bars: updated };
                changed = true;
              }
            }
          }
          return changed ? next : prev;
        });
      } else if (evt.type === 'bars_updated' && evt.bars?.length) {
        setSlots((prev) => {
          let changed = false;
          const next = { ...prev };
          for (let i = 0; i < 4; i += 1) {
            if (sameSymbol(symbolsRef.current[i], evt.symbol) && tfsRef.current[i] === evt.tf) {
              const key = `${symbolsRef.current[i]}|${tfsRef.current[i]}`;
              const cur = next[key];
              if (!cur) continue;
              next[key] = {
                bars: mergeBars(cur.bars, evt.bars),
                loading: false,
                error: null,
              };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => unsub();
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
              onTimeframeChange={(nextTf) => onChangeSlotTf(slotIdx, nextTf)}
              statusSlot={
                <div className="flex items-center gap-1">
                  <SlotSymbolPicker
                    symbol={sym}
                    availableSymbols={availableSymbols}
                    symbolCatalog={symbolCatalog}
                    onSelect={(nextSym) => onChangeSlotSymbol(slotIdx, nextSym)}
                  />
                  {(() => {
                    const badge = leaderBadges?.get(normalizeSymbolKey(sym));
                    if (!badge) return null;
                    return (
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
                    );
                  })()}
                  <button
                    type="button"
                    onClick={() => onMaximizeSlot(sym, tf)}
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
              }
              bars={slot.bars}
              anomalies={EMPTY_ANOMALIES}
              notices={EMPTY_NOTICES}
              drawings={EMPTY_DRAWINGS}
              loading={slot.loading}
              error={slot.error}
              followLatest
            />
          </div>
        );
      })}
    </div>
  );
}
