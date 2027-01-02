import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import type { SymbolCatalogItem } from '../types/kairos';

export interface SymbolSearchComboboxProps {
  value: string;
  options: readonly string[];
  catalog?: readonly SymbolCatalogItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (symbol: string) => void;
  ariaLabel: string;
  placeholder: string;
  emptyLabel: string;
  disabled?: boolean;
}

interface SearchableSymbolItem {
  symbol: string;
  label: string;
  hint: string;
  searchText: string;
  tickerKey: string;
  underlyingKey: string;
  fullNameKey: string;
}

function stripQuoteSuffix(sym: string): string {
  return sym.replace(/:USDT$/i, '');
}

function assetTypeAliases(symbolType: string | undefined): string {
  switch ((symbolType ?? '').toLowerCase()) {
    case 'stock':
      return 'stock stocks equity us 美股 股票 科技股';
    case 'etf':
      return 'etf fund index 美股 指数 基金';
    case 'commodity':
      return 'commodity commodities metal gold oil 大宗 商品 黄金';
    case 'forex':
      return 'forex fx currency 外汇 汇率';
    case 'index':
      return 'index 指数';
    case 'tradfi':
      return 'tradfi 美股 传统金融';
    default:
      return '';
  }
}

/** Matches the symbol ranking tiers in CommandPalette.tsx. */
function scoreSymbolItem(item: SearchableSymbolItem, q: string): number {
  const ticker = item.tickerKey;
  const underlying = item.underlyingKey;
  const fullName = item.fullNameKey;
  if (ticker === q || underlying === q) return 0;
  if (fullName === q) return 1;
  if (ticker.startsWith(q) || underlying.startsWith(q)) return 2;
  if (fullName.startsWith(q)) return 3;
  if (fullName.includes(` ${q}`)) return 4;
  if (item.label.toLowerCase().includes(q)) return 5;
  if (fullName.includes(q)) return 6;
  return 7;
}

export const SymbolSearchCombobox: React.FC<SymbolSearchComboboxProps> = ({
  value,
  options,
  catalog,
  open,
  onOpenChange,
  onSelect,
  ariaLabel,
  placeholder,
  emptyLabel,
  disabled = false,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  const catalogBySymbol = useMemo(() => {
    const map = new Map<string, SymbolCatalogItem>();
    for (const entry of catalog ?? []) {
      if (entry?.symbol) {
        map.set(entry.symbol.toUpperCase(), entry);
      }
    }
    return map;
  }, [catalog]);

  const searchableItems = useMemo<SearchableSymbolItem[]>(() => {
    return options.map((sym) => {
      const meta = catalogBySymbol.get(sym.toUpperCase());
      const label = stripQuoteSuffix(sym);
      const baseTicker = sym.replace(/\/USDT(:USDT)?$/i, '').replace(/:USDT$/i, '');
      const hintParts: string[] = [];
      if (meta?.full_name) hintParts.push(meta.full_name);
      if (meta?.underlying_ticker && meta.underlying_ticker.toUpperCase() !== baseTicker.toUpperCase()) {
        hintParts.push(meta.underlying_ticker);
      }
      const searchParts = [
        sym,
        label,
        baseTicker,
        `${baseTicker}usdt`,
        meta?.full_name ?? '',
        meta?.underlying_ticker ?? '',
        meta?.symbol_type ?? '',
        assetTypeAliases(meta?.symbol_type),
      ];
      return {
        symbol: sym,
        label,
        hint: hintParts.join(' · '),
        searchText: searchParts.filter(Boolean).join(' ').toLowerCase(),
        tickerKey: baseTicker.toLowerCase(),
        underlyingKey: (meta?.underlying_ticker ?? '').toLowerCase(),
        fullNameKey: (meta?.full_name ?? '').toLowerCase(),
      };
    });
  }, [catalogBySymbol, options]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return searchableItems;
    return searchableItems
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.hint.toLowerCase().includes(q) ||
          item.searchText.includes(q),
      )
      .sort((a, b) => scoreSymbolItem(a, q) - scoreSymbolItem(b, q));
  }, [query, searchableItems]);

  const updatePos = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 264;
    const margin = 8;
    setPos({
      top: Math.min(window.innerHeight - 320, rect.bottom + 5),
      left: Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left)),
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const currentIdx = options.indexOf(value);
    setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
    updatePos();
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (popoverRef.current && target && popoverRef.current.contains(target)) ||
        (triggerRef.current && target && triggerRef.current.contains(target))
      ) {
        return;
      }
      onOpenChange(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onOpenChange(false);
        triggerRef.current?.focus();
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
  }, [open, onOpenChange, options, updatePos, value]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const node = optionRefs.current.get(activeIndex);
    node?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const commitSelection = useCallback(
    (sym: string) => {
      onOpenChange(false);
      if (sym !== value) {
        onSelect(sym);
      }
      triggerRef.current?.focus();
    },
    [onOpenChange, onSelect, value],
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredItems.length === 0) return;
      setActiveIndex((prev) => (prev + 1) % filteredItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredItems.length === 0) return;
      setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredItems[activeIndex] ?? filteredItems[0];
      if (target) {
        commitSelection(target.symbol);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onOpenChange(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="flex cursor-pointer items-center gap-1 rounded-[5px] px-2 py-1 font-mono text-[12px] font-semibold whitespace-nowrap outline-none transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        style={{
          backgroundColor: open ? 'var(--bg-active)' : 'transparent',
          color: 'var(--text-primary)',
        }}
      >
        <span>{stripQuoteSuffix(value)}</span>
        <ChevronDown className="h-3 w-3 opacity-70" />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={popoverRef}
              className="kairos-floating kairos-animate-popover fixed z-[80] w-[264px] overflow-hidden rounded-[9px]"
              style={{ top: pos.top, left: pos.left }}
            >
              <div
                className="flex items-center gap-2 border-b px-2.5 py-2"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  ref={inputRef}
                  type="text"
                  role="combobox"
                  aria-label={ariaLabel}
                  aria-expanded={open}
                  aria-autocomplete="list"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={handleInputKeyDown}
                  placeholder={placeholder}
                  className="min-w-0 flex-1 bg-transparent text-[12px] outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>

              <div
                role="listbox"
                aria-label={ariaLabel}
                className="max-h-[280px] overflow-y-auto py-1"
              >
                {filteredItems.length === 0 ? (
                  <div
                    className="px-3 py-4 text-center text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {emptyLabel}
                  </div>
                ) : (
                  filteredItems.slice(0, 120).map((item, idx) => {
                    const isHighlighted = idx === activeIndex;
                    const isSelected = item.symbol === value;
                    return (
                      <button
                        key={item.symbol}
                        ref={(node) => {
                          if (node) optionRefs.current.set(idx, node);
                          else optionRefs.current.delete(idx);
                        }}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => commitSelection(item.symbol)}
                        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors"
                        style={{
                          backgroundColor: isHighlighted ? 'var(--bg-hover)' : 'transparent',
                          color: isSelected || isHighlighted ? 'var(--text-primary)' : 'var(--text-secondary)',
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-[12px] font-medium">
                            {item.label}
                          </div>
                          {item.hint ? (
                            <div
                              className="truncate text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {item.hint}
                            </div>
                          ) : null}
                        </div>
                        {isSelected ? (
                          <Check
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: 'var(--accent-brand)' }}
                          />
                        ) : null}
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
};
