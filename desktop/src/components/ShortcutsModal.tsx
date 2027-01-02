import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Command, Keyboard, Search, X } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { useI18n } from '../i18n';
import {
  getShortcutHelpGroups,
  SHORTCUT_SCOPE_META,
  SHORTCUT_SCOPES,
  type ShortcutKeyToken,
  type ShortcutScope,
} from '../utils/shortcutRegistry';
import type { WorkspaceTab } from './TopStatusBar';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
  activeView?: WorkspaceTab;
}

type ScopeFilter = 'all' | ShortcutScope;

function activeScopeFromView(view?: WorkspaceTab): ShortcutScope | null {
  if (view === 'watch' || view === 'review' || view === 'train') return view;
  return null;
}

function renderKeyCapContent(token: ShortcutKeyToken): React.ReactNode {
  switch (token) {
    case 'CMD_OR_CTRL':
      return (
        <span className="inline-flex items-center gap-0.5">
          <Command className="h-2.5 w-2.5" aria-hidden="true" />
          <span>/Ctrl</span>
        </span>
      );
    case 'CTRL_OR_CMD':
      return (
        <span className="inline-flex items-center gap-0.5">
          <span>Ctrl/</span>
          <Command className="h-2.5 w-2.5" aria-hidden="true" />
        </span>
      );
    case 'ARROW_LEFT':
      return <ArrowLeft className="h-2.5 w-2.5" aria-hidden="true" />;
    case 'ARROW_RIGHT':
      return <ArrowRight className="h-2.5 w-2.5" aria-hidden="true" />;
    case 'SHIFT_ARROW_RIGHT':
      return (
        <span className="inline-flex items-center gap-0.5">
          <span>Shift+</span>
          <ArrowRight className="h-2.5 w-2.5" aria-hidden="true" />
        </span>
      );
    default:
      return token;
  }
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({
  open,
  onClose,
  activeView,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const activeScope = activeScopeFromView(activeView);
  const allGroups = useMemo(() => getShortcutHelpGroups(), []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setScopeFilter('all');
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 10);
    return () => {
      window.clearTimeout(timer);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allGroups
      .filter((group) => scopeFilter === 'all' || group.scope === scopeFilter)
      .map((group) => {
        if (!q) return group;
        const groupTitle = t(group.titleKey).toLowerCase();
        const rows = group.rows.filter((row) => {
          const label = t(row.labelKey).toLowerCase();
          if (label.includes(q) || groupTitle.includes(q)) return true;
          if (row.searchTokens.some((tok) => tok.includes(q))) return true;
          return row.keyCaps.some((cap) => cap.toLowerCase().includes(q));
        });
        return { ...group, rows };
      })
      .filter((group) => group.rows.length > 0);
  }, [allGroups, query, scopeFilter, t]);

  if (!open) return null;

  const filterPills: ReadonlyArray<{ id: ScopeFilter; label: string }> = [
    { id: 'all', label: t('shortcuts.filter.all') },
    ...SHORTCUT_SCOPES.map((scope) => ({
      id: scope,
      label: t(SHORTCUT_SCOPE_META[scope].filterLabelKey),
    })),
  ];

  const subHeader = (
    <div
      className="flex shrink-0 flex-col gap-2.5 border-b px-5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="relative w-full sm:w-64">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
          style={{ color: 'var(--text-muted)' }}
        />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('shortcuts.searchPlaceholder')}
          aria-label={t('shortcuts.searchPlaceholder')}
          autoComplete="off"
          className="w-full rounded-[7px] border py-1.5 pr-7 pl-8 text-[12px] outline-none transition-colors"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        />
        {query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              searchInputRef.current?.focus();
            }}
            aria-label={t('shortcuts.clearSearchAria')}
            className="absolute top-1/2 right-2 grid h-4 w-4 -translate-y-1/2 place-items-center rounded transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </div>

      <nav
        aria-label={t('shortcuts.title')}
        className="flex flex-wrap items-center gap-1"
      >
        {filterPills.map((pill) => {
          const selected = scopeFilter === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              onClick={() => setScopeFilter(pill.id)}
              aria-pressed={selected}
              className="rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors"
              style={
                selected
                  ? {
                      backgroundColor: 'var(--accent-brand-soft)',
                      borderColor: 'var(--accent-brand-glow)',
                      color: 'var(--accent-brand-text)',
                    }
                  : {
                      backgroundColor: 'transparent',
                      borderColor: 'transparent',
                      color: 'var(--text-muted)',
                    }
              }
            >
              {pill.label}
            </button>
          );
        })}
      </nav>
    </div>
  );

  return (
    <ModalShell
      onClose={onClose}
      title={t('shortcuts.title')}
      subtitle={t('shortcuts.subtitle')}
      icon={<Keyboard className="h-4 w-4" />}
      closeAriaLabel={t('shortcuts.closeAria')}
      closeBtnRef={closeBtnRef}
      size="lg"
      subHeader={subHeader}
      bodyClassName="p-5"
    >
      {filteredGroups.length === 0 ? (
        <div
          className="py-12 text-center text-[13px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {t('shortcuts.empty')}
        </div>
      ) : (
        <div
          className={`grid grid-cols-1 items-start gap-3.5 ${
            filteredGroups.length > 1 ? 'md:grid-cols-2' : ''
          }`}
        >
          {filteredGroups.map((group) => {
            const isActiveWorkspace = activeScope === group.scope;
            return (
              <section
                key={group.scope}
                data-scope={group.scope}
                className="rounded-[10px] border p-3.5 transition-colors"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: isActiveWorkspace
                    ? 'var(--accent-brand-glow)'
                    : 'var(--border-hairline)',
                }}
              >
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <h3
                    className="text-[10.5px] font-semibold uppercase tracking-[0.07em]"
                    style={{
                      color: isActiveWorkspace
                        ? 'var(--accent-brand-text)'
                        : 'var(--text-muted)',
                    }}
                  >
                    {t(group.titleKey)}
                  </h3>
                  {isActiveWorkspace ? (
                    <span
                      className="rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none"
                      style={{
                        backgroundColor: 'var(--accent-brand-soft)',
                        borderColor: 'var(--accent-brand-glow)',
                        color: 'var(--accent-brand-text)',
                      }}
                    >
                      {t('shortcuts.activeWorkspace')}
                    </span>
                  ) : null}
                </div>

                <div className="space-y-2">
                  {group.rows.map((row) => (
                    <div
                      key={row.id}
                      className="flex items-center justify-between gap-3 py-0.5 text-[12.5px]"
                    >
                      <span
                        className="leading-snug"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {t(row.labelKey)}
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {row.keyCaps.map((k, idx) =>
                          k === 'RANGE_DASH' || k === '/' ? (
                            <span
                              key={idx}
                              className="text-[10.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {k === 'RANGE_DASH' ? '–' : '/'}
                            </span>
                          ) : (
                            <kbd key={idx} className="kairos-kbd">
                              {renderKeyCapContent(k)}
                            </kbd>
                          ),
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </ModalShell>
  );
};
