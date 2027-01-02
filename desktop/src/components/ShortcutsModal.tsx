import React, { useEffect, useRef } from 'react';
import { ArrowLeft, ArrowRight, Command, Keyboard } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { useI18n } from '../i18n';
import { useDisplayPrefs } from '../utils/displayPrefs';
import { formatShortcutKeyCap } from '../utils/keyboardShortcuts';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  keys: string[];
  label: string;
  singleChar?: boolean;
}

interface ShortcutGroup {
  title: string;
  rows: ShortcutRow[];
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ open, onClose }) => {
  const { t } = useI18n();
  const { shortcutMode } = useDisplayPrefs();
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

  const renderKeyCapContent = (token: string, isSingleChar: boolean): React.ReactNode => {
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
      default:
        return formatShortcutKeyCap(token, shortcutMode, isSingleChar);
    }
  };

  const groups: ShortcutGroup[] = [
    {
      title: t('shortcuts.group.global'),
      rows: [
        { keys: ['CMD_OR_CTRL', 'K'], label: t('shortcuts.item.palette'), singleChar: false },
        { keys: ['?'], label: t('shortcuts.item.help'), singleChar: true },
        { keys: ['Esc'], label: t('shortcuts.item.escape'), singleChar: false },
      ],
    },
    {
      title: t('shortcuts.group.watch'),
      rows: [
        { keys: ['1', '...', '5'], label: t('shortcuts.item.timeframes'), singleChar: true },
        { keys: ['S'], label: t('shortcuts.item.split'), singleChar: true },
        { keys: ['M'], label: t('shortcuts.item.multiTf'), singleChar: true },
        { keys: ['J', 'K'], label: t('shortcuts.item.queueNav'), singleChar: true },
      ],
    },
    {
      title: t('shortcuts.group.chart'),
      rows: [
        { keys: ['Shift', 'Drag'], label: t('shortcuts.item.quickRuler'), singleChar: false },
        { keys: ['CTRL_OR_CMD'], label: t('shortcuts.item.magnetInvert'), singleChar: false },
        { keys: ['Del'], label: t('shortcuts.item.deleteDrawing'), singleChar: false },
      ],
    },
    {
      title: t('shortcuts.group.review'),
      rows: [
        { keys: ['Space'], label: t('shortcuts.item.playPause'), singleChar: true },
        { keys: ['ARROW_LEFT', 'ARROW_RIGHT'], label: t('shortcuts.item.stepCursor'), singleChar: false },
        { keys: ['A', 'N'], label: t('shortcuts.item.jumpAnomaly'), singleChar: true },
      ],
    },
    {
      title: t('shortcuts.group.train'),
      rows: [
        { keys: ['1', '2', '3'], label: t('shortcuts.item.trainSizing'), singleChar: true },
        { keys: ['L', 'S'], label: t('shortcuts.item.trainOpen'), singleChar: true },
        { keys: ['C', 'H'], label: t('shortcuts.item.trainClose'), singleChar: true },
        { keys: ['T', 'E'], label: t('shortcuts.item.trainSlTp'), singleChar: true },
        { keys: ['P', 'F'], label: t('shortcuts.item.trainReplay'), singleChar: true },
        { keys: ['B', 'Shift+B'], label: t('shortcuts.item.trainDock'), singleChar: true },
      ],
    },
  ];

  const subtitle =
    shortcutMode === 'modifier'
      ? t('shortcuts.subtitleModifier')
      : shortcutMode === 'off'
        ? t('shortcuts.subtitleOff')
        : t('shortcuts.subtitle');

  const modeBanner =
    shortcutMode === 'modifier' ? (
      <div
        className="border-b px-4 py-2 text-[11.5px]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--accent-info)',
        }}
      >
        {t('shortcuts.modeBannerModifier')}
      </div>
    ) : shortcutMode === 'off' ? (
      <div
        className="border-b px-4 py-2 text-[11.5px]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--state-warn)',
        }}
      >
        {t('shortcuts.modeBannerOff')}
      </div>
    ) : undefined;

  return (
    <ModalShell
      onClose={onClose}
      title={t('shortcuts.title')}
      subtitle={subtitle}
      subHeader={modeBanner}
      icon={<Keyboard className="h-3.5 w-3.5" />}
      closeAriaLabel={t('shortcuts.closeAria')}
      closeBtnRef={closeBtnRef}
      size="md"
      bodyClassName="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2"
    >
      {groups.map((group) => (
        <div
          key={group.title}
          className="rounded-[8px] border p-3"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div
            className="mb-2 text-[10px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-muted)' }}
          >
            {group.title}
          </div>
          <div className="space-y-2">
            {group.rows.map((row) => {
              const isSingleChar = Boolean(row.singleChar);
              const isDisabled = isSingleChar && shortcutMode === 'off';
              return (
                <div
                  key={row.label}
                  className={`flex items-center justify-between gap-2 text-[12px] ${isDisabled ? 'opacity-55' : ''}`}
                >
                  <span
                    className="truncate"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {row.label}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {isDisabled ? (
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {t('shortcuts.disabledBadge')}
                      </span>
                    ) : (
                      row.keys.map((k, idx) =>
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
                            {renderKeyCapContent(k, isSingleChar)}
                          </kbd>
                        ),
                      )
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </ModalShell>
  );
};
