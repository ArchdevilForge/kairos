import React, { useEffect, useRef } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Command, Keyboard } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { useI18n } from '../i18n';
import { SHORTCUT_CATALOG, type ShortcutKeyToken } from '../utils/shortcutCatalog';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ open, onClose }) => {
  const { t } = useI18n();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => closeBtnRef.current?.focus(), 10);
    return () => {
      window.clearTimeout(timer);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open]);

  if (!open) return null;

  const renderKeyCapContent = (token: ShortcutKeyToken): React.ReactNode => {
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
      case 'ARROW_UP':
        return <ArrowUp className="h-2.5 w-2.5" aria-hidden="true" />;
      case 'ARROW_DOWN':
        return <ArrowDown className="h-2.5 w-2.5" aria-hidden="true" />;
      default:
        return token;
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      title={t('shortcuts.title')}
      subtitle={t('shortcuts.subtitle')}
      icon={<Keyboard className="h-3.5 w-3.5" />}
      closeAriaLabel={t('shortcuts.closeAria')}
      closeBtnRef={closeBtnRef}
      size="lg"
      bodyClassName="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2"
    >
      {SHORTCUT_CATALOG.map((group) => {
        const isChartWide = group.id === 'chart';
        return (
          <div
            key={group.id}
            className={`rounded-[8px] border p-3 ${isChartWide ? 'sm:col-span-2' : ''}`}
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            <div
              className="mb-2 text-[10px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {t(group.titleKey)}
            </div>
            <div className={isChartWide ? 'grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2' : 'space-y-2'}>
              {group.rows.map((row) => (
                <div
                  key={row.id}
                  className="flex items-center justify-between gap-2 text-[12px]"
                >
                  <span
                    className="truncate"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t(row.labelKey)}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {row.keys.map((k, idx) =>
                      k === '...' ? (
                        <span
                          key={idx}
                          className="text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          –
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
          </div>
        );
      })}
    </ModalShell>
  );
};
