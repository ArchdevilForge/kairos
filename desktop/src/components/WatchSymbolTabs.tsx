import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  LayoutGrid,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Star,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { SymbolCatalogItem } from '../types/kairos';
import { useCombobox, useMenuKeyboard } from '../utils/a11y';
import { normalizeSymbolKey, sameSymbol } from '../utils/doctrine';
import { fmtPrice } from '../utils/format';

export interface SymbolLeaderBadge {
  tier: 'true_leader' | 'emerging' | 'follower';
  sector?: string;
  isNew?: boolean;
  isSectorLeader?: boolean;
}

export interface SymbolTabMeta {
  price?: number;
  change24hPct?: number;
  rsVsBtc24hPct?: number;
  recTier?: 'top' | 'watch' | 'avoid';
  fitScore?: number;
  sector?: string;
}

export interface WatchSymbolTabsProps {
  tabs: readonly string[];
  pinnedKeys?: readonly string[];
  recentlyClosed?: readonly string[];
  activeSymbol: string;
  availableSymbols: readonly string[];
  symbolCatalog?: readonly SymbolCatalogItem[];
  leaderBadges?: ReadonlyMap<string, SymbolLeaderBadge>;
  tabMeta?: ReadonlyMap<string, SymbolTabMeta>;
  watchlistKeys?: ReadonlySet<string>;
  onSelectTab: (symbol: string) => void;
  onAddTab: (symbol: string) => void;
  onCloseTab: (symbol: string) => void;
  onCloseOtherTabs?: (symbol: string) => void;
  onCloseRightTabs?: (symbol: string) => void;
  onTogglePinTab?: (symbol: string) => void;
  onReorderTabs?: (fromSymbol: string, toSymbol: string) => void;
  onReopenClosed?: (symbol?: string) => void;
  onToggleWatchlist?: (symbol: string) => void;
  onSendToGrid?: (symbol: string) => void;
  onCopySymbol?: (symbol: string) => void;
}

function shortTicker(sym: string): string {
  return sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
}

function fmtChange(pct: number | undefined): string | null {
  if (pct == null || !Number.isFinite(pct)) return null;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${Math.abs(pct) >= 10 ? pct.toFixed(1) : pct.toFixed(1)}%`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function WatchSymbolTabs({
  tabs,
  pinnedKeys = [],
  recentlyClosed = [],
  activeSymbol,
  availableSymbols,
  symbolCatalog,
  leaderBadges,
  tabMeta,
  watchlistKeys,
  onSelectTab,
  onAddTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseRightTabs,
  onTogglePinTab,
  onReorderTabs,
  onReopenClosed,
  onToggleWatchlist,
  onSendToGrid,
  onCopySymbol,
}: WatchSymbolTabsProps) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [pickerPos, setPickerPos] = useState<{ top: number; left: number } | null>(null);
  const [menuState, setMenuState] = useState<{ symbol: string; x: number; y: number } | null>(null);
  const [dragSymbol, setDragSymbol] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });

  const stripRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const contextMenuId = useId();

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const catalogByUpper = useMemo(() => {
    const map = new Map<string, SymbolCatalogItem>();
    for (const item of symbolCatalog ?? []) {
      if (item?.symbol) map.set(item.symbol.toUpperCase(), item);
    }
    return map;
  }, [symbolCatalog]);

  const syncScrollEdges = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    setScrollEdges({
      left: el.scrollLeft > 4,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4,
    });
  }, []);

  useEffect(() => {
    syncScrollEdges();
    const el = stripRef.current;
    if (!el) return;
    const ro = new ResizeObserver(syncScrollEdges);
    ro.observe(el);
    window.addEventListener('resize', syncScrollEdges);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', syncScrollEdges);
    };
  }, [tabs.length, syncScrollEdges]);

  // Keep active tab scrolled into view when switching via keyboard or screener.
  useEffect(() => {
    const node = tabRefs.current.get(normalizeSymbolKey(activeSymbol));
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeSymbol]);

  // Rank candidates for fast trader scanning: Watchlist -> Top recommended -> Leaders -> rest.
  const candidates = useMemo(() => {
    const rawList =
      availableSymbols.length > 0
        ? availableSymbols
        : ['BTC/USDT:USDT', 'ETH/USDT:USDT', 'SOL/USDT:USDT'];
    const q = query.trim().toLowerCase();
    const matched: Array<{ sym: string; rank: number; score: number }> = [];
    for (const sym of rawList) {
      if (!sym || sym.toUpperCase() === 'MARKET') continue;
      if (q) {
        const meta = catalogByUpper.get(sym.toUpperCase());
        const hay = `${sym} ${meta?.full_name ?? ''} ${meta?.underlying_ticker ?? ''} ${meta?.symbol_type ?? ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const norm = normalizeSymbolKey(sym);
      const isWatch = watchlistKeys?.has(norm) ? 1 : 0;
      const tMeta = tabMeta?.get(norm);
      const badge = leaderBadges?.get(norm);
      const isTop = tMeta?.recTier === 'top' ? 1 : 0;
      const isLeader =
        badge?.tier === 'true_leader' ? 2 : badge?.tier === 'emerging' ? 1 : 0;
      const rank = isWatch * 8 + isTop * 4 + isLeader;
      const score = tMeta?.fitScore ?? Math.abs(tMeta?.change24hPct ?? 0);
      matched.push({ sym, rank, score });
    }
    matched.sort((a, b) => b.rank - a.rank || b.score - a.score || a.sym.localeCompare(b.sym));
    return matched.slice(0, 60).map((x) => x.sym);
  }, [availableSymbols, catalogByUpper, query, watchlistKeys, tabMeta, leaderBadges]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [query, pickerOpen]);

  // Global trader shortcuts for fast Watch tab switching without stealing text inputs.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't') {
        if (onReopenClosed && recentlyClosed.length > 0) {
          e.preventDefault();
          onReopenClosed();
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key >= '1' && e.key <= '9') {
          const idx = Number(e.key) - 1;
          if (idx >= 0 && idx < tabs.length) {
            e.preventDefault();
            onSelectTab(tabs[idx]);
          }
          return;
        }
        if (e.key.toLowerCase() === 'w') {
          const norm = normalizeSymbolKey(activeSymbol);
          if (tabs.length > 1 && !pinnedSet.has(norm)) {
            e.preventDefault();
            onCloseTab(activeSymbol);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tabs, activeSymbol, pinnedSet, recentlyClosed.length, onSelectTab, onCloseTab, onReopenClosed]);

  const updatePickerPos = useCallback(() => {
    const el = addBtnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 304;
    const margin = 8;
    setPickerPos({
      top: Math.min(window.innerHeight - 360, rect.bottom + 6),
      left: Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left)),
    });
  }, []);

  const closePicker = useCallback(() => setPickerOpen(false), []);
  const closeContextMenu = useCallback(() => setMenuState(null), []);

  const handleSelectCandidate = useCallback(
    (idx: number) => {
      const sym = candidates[idx];
      if (sym) {
        onAddTab(sym);
        setPickerOpen(false);
      }
    },
    [candidates, onAddTab],
  );

  const addCombobox = useCombobox({
    open: pickerOpen,
    itemCount: candidates.length,
    activeIndex: highlightIdx,
    onActiveIndexChange: setHighlightIdx,
    onSelect: handleSelectCandidate,
    onClose: closePicker,
    triggerRef: addBtnRef,
  });

  const { skipNextFocusRestore: skipContextMenuFocusRestore } = useMenuKeyboard({
    open: Boolean(menuState),
    menuRef,
    triggerRef: menuTriggerRef,
    onClose: closeContextMenu,
  });

  useEffect(() => {
    if (!pickerOpen) return;
    setQuery('');
    updatePickerPos();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (popupRef.current && target && popupRef.current.contains(target)) ||
        (addBtnRef.current && target && addBtnRef.current.contains(target))
      ) {
        return;
      }
      addCombobox.skipNextFocusRestore();
      setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPickerOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', updatePickerPos);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', updatePickerPos);
    };
  }, [pickerOpen, updatePickerPos, addCombobox.skipNextFocusRestore]);

  useEffect(() => {
    if (!menuState) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      skipContextMenuFocusRestore();
      setMenuState(null);
    };
    const onResize = () => {
      skipContextMenuFocusRestore();
      setMenuState(null);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('resize', onResize);
    };
  }, [menuState, skipContextMenuFocusRestore]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = stripRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
      syncScrollEdges();
    }
  };

  const scrollByDir = (dir: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * 220, behavior: 'smooth' });
  };

  const openContextMenu = (e: React.MouseEvent, sym: string) => {
    e.preventDefault();
    e.stopPropagation();
    menuTriggerRef.current =
      tabRefs.current.get(normalizeSymbolKey(sym)) ??
      (e.currentTarget instanceof HTMLElement ? e.currentTarget : null);
    const menuW = 204;
    const menuH = 276;
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX));
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY));
    setMenuState({ symbol: sym, x, y });
  };

  const menuSymbol = menuState?.symbol ?? '';
  const menuNorm = normalizeSymbolKey(menuSymbol);
  const menuPinned = pinnedSet.has(menuNorm);
  const menuStarred = watchlistKeys?.has(menuNorm) ?? false;
  const menuIdx = tabs.findIndex((s) => sameSymbol(s, menuSymbol));
  const closableRightCount =
    menuIdx >= 0
      ? tabs.slice(menuIdx + 1).filter((s) => !pinnedSet.has(normalizeSymbolKey(s))).length
      : 0;
  const closableOtherCount = tabs.filter(
    (s) => !sameSymbol(s, menuSymbol) && !pinnedSet.has(normalizeSymbolKey(s)),
  ).length;

  return (
    <div
      className="flex h-[38px] shrink-0 items-center border-b px-1.5 select-none"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
      title={t('watch.tabs.switchHint')}
    >
      {scrollEdges.left ? (
        <button
          type="button"
          onClick={() => scrollByDir(-1)}
          aria-label={t('watch.tabs.scrollLeftAria')}
          className="kairos-btn mr-0.5 grid h-[28px] w-[24px] shrink-0 place-items-center rounded-[6px] border border-transparent hover:bg-[var(--bg-surface)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      ) : null}

      <div
        ref={stripRef}
        onScroll={syncScrollEdges}
        onWheel={handleWheel}
        className="kairos-no-scrollbar flex h-full min-w-0 items-center gap-1 overflow-x-auto py-1"
        role="tablist"
        aria-label="Symbol tabs"
      >
        {tabs.map((sym, idx) => {
          const active = sameSymbol(sym, activeSymbol);
          const norm = normalizeSymbolKey(sym);
          const isPinned = pinnedSet.has(norm);
          const badge = leaderBadges?.get(norm);
          const meta = tabMeta?.get(norm);
          const changeText = fmtChange(meta?.change24hPct);
          const changeUp = (meta?.change24hPct ?? 0) >= 0;
          const isDragOver = dropTarget != null && sameSymbol(dropTarget, sym) && dragSymbol !== sym;
          const isTopRec = meta?.recTier === 'top';
          const canClose = tabs.length > 1 && !isPinned;

          const tooltipParts = [sym.replace(/:USDT$/i, '')];
          if (meta?.price != null && meta.price > 0) tooltipParts.push(`$${fmtPrice(meta.price)}`);
          if (changeText) tooltipParts.push(`24h ${changeText}`);
          if (meta?.rsVsBtc24hPct != null && Number.isFinite(meta.rsVsBtc24hPct)) {
            tooltipParts.push(`RS ${meta.rsVsBtc24hPct >= 0 ? '+' : ''}${meta.rsVsBtc24hPct.toFixed(1)}%`);
          }
          if (badge?.tier === 'true_leader') tooltipParts.push(t('watch.screener.leaderTrue'));
          else if (badge?.tier === 'emerging') tooltipParts.push(t('watch.screener.leaderEmerging'));
          if (idx < 9) tooltipParts.push(`Alt+${idx + 1}`);
          if (isPinned) tooltipParts.push(t('watch.tabs.pinnedBadge'));

          const isMenuTarget = Boolean(menuState && sameSymbol(menuState.symbol, sym));

          return (
            <div
              key={sym}
              draggable={Boolean(onReorderTabs)}
              onContextMenu={(e) => openContextMenu(e, sym)}
              onDragStart={(e) => {
                if (!onReorderTabs) return;
                setDragSymbol(sym);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', sym);
              }}
              onDragOver={(e) => {
                if (!dragSymbol || dragSymbol === sym) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dropTarget !== sym) setDropTarget(sym);
              }}
              onDragLeave={() => {
                if (dropTarget === sym) setDropTarget(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragSymbol || e.dataTransfer.getData('text/plain');
                if (from && from !== sym && onReorderTabs) {
                  onReorderTabs(from, sym);
                }
                setDragSymbol(null);
                setDropTarget(null);
              }}
              onDragEnd={() => {
                setDragSymbol(null);
                setDropTarget(null);
              }}
              className="group relative flex h-[30px] shrink-0 items-center rounded-[7px] border font-mono transition-colors duration-150"
              style={{
                backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                borderColor: isDragOver
                  ? 'var(--accent-brand)'
                  : active
                    ? 'var(--border-hairline)'
                    : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                opacity: dragSymbol === sym ? 0.5 : 1,
                paddingRight: canClose ? '4px' : '0px',
              }}
            >
              {active ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-2 bottom-0 left-2 h-[2px] rounded-full"
                  style={{ backgroundColor: 'var(--accent-brand)' }}
                />
              ) : null}

              <button
                ref={(el) => {
                  if (el) tabRefs.current.set(norm, el);
                  else tabRefs.current.delete(norm);
                }}
                type="button"
                role="tab"
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                aria-controls={isMenuTarget ? contextMenuId : undefined}
                title={tooltipParts.join(' · ')}
                onClick={() => onSelectTab(sym)}
                onMouseDown={(e) => {
                  if (e.button === 1 && canClose) {
                    e.preventDefault();
                    onCloseTab(sym);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    const next = tabs[(idx + 1) % tabs.length];
                    onSelectTab(next);
                    tabRefs.current.get(normalizeSymbolKey(next))?.focus();
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    const prev = tabs[(idx - 1 + tabs.length) % tabs.length];
                    onSelectTab(prev);
                    tabRefs.current.get(normalizeSymbolKey(prev))?.focus();
                  } else if (e.key === 'Home') {
                    e.preventDefault();
                    const first = tabs[0];
                    if (first) {
                      onSelectTab(first);
                      tabRefs.current.get(normalizeSymbolKey(first))?.focus();
                    }
                  } else if (e.key === 'End') {
                    e.preventDefault();
                    const last = tabs[tabs.length - 1];
                    if (last) {
                      onSelectTab(last);
                      tabRefs.current.get(normalizeSymbolKey(last))?.focus();
                    }
                  }
                }}
                className="flex h-full cursor-pointer items-center gap-1.5 rounded-[7px] bg-transparent pl-2.5 text-left"
                style={{
                  color: 'inherit',
                  paddingRight: canClose ? '4px' : '10px',
                }}
              >
                {isPinned ? (
                  <Pin
                    className="h-3 w-3 shrink-0 opacity-75"
                    style={{ color: 'var(--accent-brand)' }}
                    aria-label={t('watch.tabs.pinnedBadge')}
                  />
                ) : null}

                <span className="text-[12px] font-semibold tracking-[-0.01em] whitespace-nowrap">
                  {shortTicker(sym)}
                </span>

                {changeText ? (
                  <span
                    className="text-[10.5px] font-medium tabular-nums whitespace-nowrap"
                    style={{ color: changeUp ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                  >
                    {changeText}
                  </span>
                ) : null}

                {badge && badge.tier !== 'follower' ? (
                  <span
                    className="shrink-0 rounded px-1 font-sans text-[9px] font-semibold leading-[15px]"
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
                    {t('watch.screener.leaderShort')}
                  </span>
                ) : isTopRec ? (
                  <span
                    className="shrink-0 rounded px-1 font-sans text-[9px] font-semibold leading-[15px]"
                    style={{
                      backgroundColor: 'var(--accent-info-soft)',
                      color: 'var(--accent-info)',
                    }}
                  >
                    {t('watch.tabs.recTop')}
                  </span>
                ) : null}
              </button>

              {canClose ? (
                <button
                  type="button"
                  aria-label={t('watch.tabs.closeAria', { symbol: shortTicker(sym) })}
                  title={t('watch.tabs.closeTitle')}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(sym);
                  }}
                  className="ml-0.5 grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[5px] transition-colors duration-150 hover:bg-[var(--candle-bear-soft)] hover:text-[var(--pnl-neg)]"
                  style={{
                    color: active ? 'var(--text-secondary)' : 'var(--text-muted)',
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {scrollEdges.right ? (
        <button
          type="button"
          onClick={() => scrollByDir(1)}
          aria-label={t('watch.tabs.scrollRightAria')}
          className="kairos-btn mx-0.5 grid h-[28px] w-[24px] shrink-0 place-items-center rounded-[6px] border border-transparent hover:bg-[var(--bg-surface)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      ) : null}

      <div className="ml-1 flex shrink-0 items-center gap-0.5 pl-0.5">
        {onReopenClosed && recentlyClosed.length > 0 ? (
          <button
            type="button"
            onClick={() => onReopenClosed()}
            aria-label={t('watch.tabs.reopenTitle', { symbol: shortTicker(recentlyClosed[0]) })}
            title={t('watch.tabs.reopenTitle', { symbol: shortTicker(recentlyClosed[0]) })}
            className="kairos-btn grid h-[28px] w-[28px] shrink-0 place-items-center rounded-[6px] border border-transparent hover:bg-[var(--bg-surface)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        ) : null}

        <button
          ref={addBtnRef}
          type="button"
          onClick={() => setPickerOpen((v) => !v)}
          aria-expanded={pickerOpen}
          aria-haspopup="listbox"
          aria-controls={pickerOpen ? addCombobox.listboxId : undefined}
          aria-label={t('watch.tabs.addAria')}
          title={t('watch.tabs.addTitle')}
          className="kairos-btn grid h-[28px] w-[28px] shrink-0 place-items-center rounded-[6px] border border-transparent hover:border-[var(--border-hairline)] hover:bg-[var(--bg-surface)]"
          style={{ color: 'var(--text-primary)' }}
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>

      {/* Add-Tab Picker Popover (Watchlist -> Recommended -> Leaders -> Search) */}
      {pickerOpen && pickerPos
        ? createPortal(
            <div
              ref={popupRef}
              className="kairos-floating kairos-animate-popover fixed z-[80] w-[304px] overflow-hidden rounded-[10px]"
              style={{ top: pickerPos.top, left: pickerPos.left }}
            >
              <div
                className="flex items-center gap-2 border-b px-3 py-2"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  ref={inputRef}
                  type="text"
                  {...addCombobox.inputProps}
                  aria-label={t('watch.tabs.searchPlaceholder')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('watch.tabs.searchPlaceholder')}
                  className="w-full bg-transparent font-mono text-[12px] outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>

              {recentlyClosed.length > 0 && onReopenClosed && !query.trim() ? (
                <div
                  className="border-b px-2.5 py-2"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div
                    className="mb-1 flex items-center gap-1 text-[10px] font-medium"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{t('watch.tabs.recentTitle')}</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {recentlyClosed.slice(0, 5).map((sym) => (
                      <button
                        key={sym}
                        type="button"
                        onClick={() => {
                          onReopenClosed(sym);
                          setPickerOpen(false);
                        }}
                        className="kairos-btn rounded-[5px] border px-2 py-1 font-mono text-[11px]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {shortTicker(sym)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <div
                {...addCombobox.listboxProps}
                aria-label={t('watch.tabs.addAria')}
                className="max-h-[268px] overflow-y-auto py-1"
              >
                {candidates.length === 0 ? (
                  <div
                    className="px-3 py-5 text-center text-[12px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {t('watch.tabs.empty')}
                  </div>
                ) : (
                  candidates.map((sym, i) => {
                    const norm = normalizeSymbolKey(sym);
                    const already = tabs.some((x) => sameSymbol(x, sym));
                    const isWatch = watchlistKeys?.has(norm) ?? false;
                    const tMeta = tabMeta?.get(norm);
                    const badge = leaderBadges?.get(norm);
                    const chg = fmtChange(tMeta?.change24hPct);
                    const highlighted = i === highlightIdx;
                    return (
                      <button
                        key={sym}
                        type="button"
                        {...addCombobox.getOptionProps(i, highlighted)}
                        onMouseEnter={() => setHighlightIdx(i)}
                        onClick={() => {
                          onAddTab(sym);
                          setPickerOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left font-mono text-[12px] transition-colors"
                        style={{
                          backgroundColor: highlighted ? 'var(--bg-elevated)' : 'transparent',
                          color: already ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="font-semibold whitespace-nowrap">{shortTicker(sym)}</span>
                          {isWatch ? (
                            <span
                              className="rounded px-1 font-sans text-[9px] font-medium"
                              style={{
                                backgroundColor: 'var(--accent-brand-soft)',
                                color: 'var(--accent-brand-text)',
                              }}
                            >
                              {t('watch.tabs.groupWatchlist')}
                            </span>
                          ) : null}
                          {tMeta?.recTier === 'top' ? (
                            <span
                              className="rounded px-1 font-sans text-[9px] font-medium"
                              style={{
                                backgroundColor: 'var(--accent-info-soft)',
                                color: 'var(--accent-info)',
                              }}
                            >
                              {t('watch.tabs.groupRecommended')}
                            </span>
                          ) : null}
                          {badge && badge.tier !== 'follower' ? (
                            <span
                              className="rounded px-1 font-sans text-[9px] font-medium"
                              style={{
                                backgroundColor: 'var(--candle-bull-soft)',
                                color: 'var(--pnl-pos)',
                              }}
                            >
                              {t('watch.tabs.groupLeaders')}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-2 text-[10.5px] tabular-nums">
                          {chg ? (
                            <span
                              style={{
                                color: (tMeta?.change24hPct ?? 0) >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                              }}
                            >
                              {chg}
                            </span>
                          ) : null}
                          <span style={{ color: 'var(--text-muted)' }}>
                            {already ? t('watch.tabs.openedBadge') : ''}
                          </span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}

      {/* Right-click Tab Context Menu */}
      {menuState
        ? createPortal(
            <div
              ref={menuRef}
              id={contextMenuId}
              role="menu"
              aria-label={shortTicker(menuSymbol)}
              className="kairos-floating kairos-animate-popover fixed z-[90] w-[204px] overflow-hidden rounded-[9px] py-1 text-[12px]"
              style={{ top: menuState.y, left: menuState.x }}
            >
              {onTogglePinTab ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onTogglePinTab(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {menuPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                  <span>{menuPinned ? t('watch.tabs.unpin') : t('watch.tabs.pin')}</span>
                </button>
              ) : null}

              {onToggleWatchlist ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onToggleWatchlist(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Star
                    className="h-3.5 w-3.5"
                    fill={menuStarred ? 'currentColor' : 'none'}
                    style={{ color: menuStarred ? 'var(--accent-brand)' : undefined }}
                  />
                  <span>{menuStarred ? t('watch.tabs.starRemove') : t('watch.tabs.starAdd')}</span>
                </button>
              ) : null}

              {onSendToGrid ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onSendToGrid(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                  <span>{t('watch.tabs.sendToGrid')}</span>
                </button>
              ) : null}

              {onCopySymbol ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onCopySymbol(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>{t('watch.tabs.copySymbol')}</span>
                </button>
              ) : null}

              <div className="my-1 border-t" style={{ borderColor: 'var(--border-hairline)' }} />

              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={tabs.length <= 1 || menuPinned}
                onClick={() => {
                  onCloseTab(menuSymbol);
                  setMenuState(null);
                }}
                className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:opacity-40"
                style={{ color: 'var(--text-primary)' }}
              >
                <X className="h-3.5 w-3.5" />
                <span>{t('watch.tabs.close')}</span>
              </button>

              {onCloseOtherTabs ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={closableOtherCount === 0}
                  onClick={() => {
                    onCloseOtherTabs(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:opacity-40"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="w-3.5" />
                  <span>{t('watch.tabs.closeOthers')}</span>
                </button>
              ) : null}

              {onCloseRightTabs ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={closableRightCount === 0}
                  onClick={() => {
                    onCloseRightTabs(menuSymbol);
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:opacity-40"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="w-3.5" />
                  <span>{t('watch.tabs.closeRight')}</span>
                </button>
              ) : null}

              {onReopenClosed ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={recentlyClosed.length === 0}
                  onClick={() => {
                    onReopenClosed();
                    setMenuState(null);
                  }}
                  className="kairos-row flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:opacity-40"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t('watch.tabs.reopenLast')}</span>
                </button>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
