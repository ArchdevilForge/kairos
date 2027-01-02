import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  COMMON_TIMEZONES,
  detectSystemTimeZone,
  formatUtcOffset,
  getAllTimeZones,
  normalizeTimeZone,
} from '../utils/timezone';

export interface TimezoneSelectorProps {
  value: string;
  onChange: (tz: string) => void;
  referenceDate: Date;
}

interface TimezoneOption {
  tz: string;
  offset: string;
  searchKey: string;
  isPreset: boolean;
}

const PRESET_SET = new Set<string>(COMMON_TIMEZONES);

export const TimezoneSelector: React.FC<TimezoneSelectorProps> = ({
  value,
  onChange,
  referenceDate,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const selectedTz = normalizeTimeZone(value);
  const minuteBucket = Math.floor(referenceDate.getTime() / 60_000);

  const allOptions = useMemo<readonly TimezoneOption[]>(() => {
    const snapDate = new Date(minuteBucket * 60_000);
    return getAllTimeZones().map((tz) => {
      const offset = formatUtcOffset(tz, snapDate);
      return {
        tz,
        offset,
        searchKey: `${tz} ${offset}`.toLowerCase(),
        isPreset: PRESET_SET.has(tz),
      };
    });
  }, [minuteBucket]);

  const selectedOffset = useMemo(
    () => formatUtcOffset(selectedTz, new Date(minuteBucket * 60_000)),
    [selectedTz, minuteBucket],
  );

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allOptions;
    return allOptions.filter((opt) => opt.searchKey.includes(q));
  }, [allOptions, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const idx = allOptions.findIndex((o) => o.tz === selectedTz);
    setHighlightedIndex(idx >= 0 ? idx : 0);
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open, allOptions, selectedTz]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDownCapture, { capture: true });
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDownCapture, { capture: true });
    };
  }, [open]);

  const handleSelect = (tz: string) => {
    onChange(tz);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleSelectLocal = () => {
    const localTz = detectSystemTimeZone();
    onChange(localTz);
    setOpen(false);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredOptions.length === 0) return;
      setHighlightedIndex((prev) => {
        const next = Math.min(filteredOptions.length - 1, prev + 1);
        const child = listRef.current?.children[next] as HTMLElement | undefined;
        child?.scrollIntoView({ block: 'nearest' });
        return next;
      });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredOptions.length === 0) return;
      setHighlightedIndex((prev) => {
        const next = Math.max(0, prev - 1);
        const child = listRef.current?.children[next] as HTMLElement | undefined;
        child?.scrollIntoView({ block: 'nearest' });
        return next;
      });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredOptions[highlightedIndex];
      if (target) {
        handleSelect(target.tz);
      }
    }
  };

  return (
    <div ref={rootRef} className="relative flex items-center gap-2">
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={t('settings.timezoneLabel')}
          onClick={() => setOpen((prev) => !prev)}
          className="flex h-9 w-[232px] items-center justify-between rounded-[7px] border px-3 text-[12.5px] outline-none transition-colors hover:border-[var(--border-hover)] focus-visible:border-[var(--accent-brand)]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: open ? 'var(--accent-brand)' : 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          <span className="flex min-w-0 items-center gap-2 truncate">
            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
              {selectedTz}
            </span>
            <span
              className="shrink-0 font-mono text-[11.5px] tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              {selectedOffset}
            </span>
          </span>
          <ChevronDown
            className={`ml-2 h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            style={{ color: 'var(--text-muted)' }}
          />
        </button>

        {open ? (
          <div
            data-kairos-popover="true"
            className="absolute left-0 top-[calc(100%+6px)] z-30 w-[264px] overflow-hidden rounded-[9px] border"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              boxShadow: 'var(--shadow-floating)',
            }}
          >
            <div
              className="border-b p-2"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <div className="relative flex items-center">
                <Search
                  className="pointer-events-none absolute left-2.5 h-3.5 w-3.5"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t('settings.timezoneSearchPlaceholder')}
                  className="h-8 w-full rounded-[6px] border pl-8 pr-2.5 text-[12px] outline-none transition-colors focus:border-[var(--accent-brand)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>
            </div>

            <ul
              ref={listRef}
              role="listbox"
              aria-label={t('settings.timezoneListAria')}
              className="max-h-[210px] overflow-y-auto py-1"
            >
              {filteredOptions.length === 0 ? (
                <li
                  className="px-3 py-3 text-center text-[12px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('settings.timezoneNoMatch')}
                </li>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const isSelected = opt.tz === selectedTz;
                  const isHighlighted = idx === highlightedIndex;
                  const showDivider =
                    !query.trim() && idx === COMMON_TIMEZONES.length;

                  return (
                    <React.Fragment key={opt.tz}>
                      {showDivider ? (
                        <li
                          role="separator"
                          className="my-1 border-t"
                          style={{ borderColor: 'var(--border-hairline)' }}
                        />
                      ) : null}
                      <li
                        role="option"
                        aria-selected={isSelected}
                        onMouseEnter={() => setHighlightedIndex(idx)}
                        onClick={() => handleSelect(opt.tz)}
                        className="flex cursor-pointer items-center justify-between px-3 py-2 text-[12.5px] transition-colors"
                        style={{
                          backgroundColor: isSelected
                            ? 'var(--accent-brand-soft)'
                            : isHighlighted
                              ? 'var(--bg-hover)'
                              : 'transparent',
                          color: isSelected
                            ? 'var(--accent-brand-text)'
                            : 'var(--text-secondary)',
                          fontWeight: isSelected ? 500 : 400,
                        }}
                      >
                        <span className="truncate pr-2">{opt.tz}</span>
                        <span
                          className="shrink-0 font-mono text-[11.5px] tabular-nums"
                          style={{
                            color: isSelected
                              ? 'var(--accent-brand-text)'
                              : 'var(--text-muted)',
                          }}
                        >
                          {opt.offset}
                        </span>
                      </li>
                    </React.Fragment>
                  );
                })
              )}
            </ul>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        onClick={handleSelectLocal}
        title={t('settings.timezoneLocalTitle', { tz: detectSystemTimeZone() })}
        className="kairos-btn h-9 whitespace-nowrap rounded-[7px] border px-2.5 text-[12px] font-medium transition-colors hover:border-[var(--border-hover)]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-secondary)',
        }}
      >
        {t('settings.timezoneLocalBtn')}
      </button>
    </div>
  );
};
