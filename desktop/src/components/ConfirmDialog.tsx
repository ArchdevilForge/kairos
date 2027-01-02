import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle } from 'lucide-react';

export type ConfirmDialogTone = 'danger' | 'warn' | 'brand';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  tone?: ConfirmDialogTone;
  zIndexClass?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  zIndexClass = 'z-[80]',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => {
      cancelBtnRef.current?.focus();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => prev.focus());
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCancel();
        return;
      }
      if (e.key === 'Tab') {
        const focusables = [cancelBtnRef.current, confirmBtnRef.current].filter(
          (el): el is HTMLButtonElement => el !== null && !el.disabled,
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !focusables.includes(active as HTMLButtonElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !focusables.includes(active as HTMLButtonElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [open, onCancel]);

  if (!open) return null;

  const iconBg =
    tone === 'danger'
      ? 'var(--candle-bear-soft)'
      : tone === 'warn'
        ? 'var(--state-warn-soft)'
        : 'var(--accent-brand-soft)';
  const iconColor =
    tone === 'danger'
      ? 'var(--pnl-neg)'
      : tone === 'warn'
        ? 'var(--state-warn)'
        : 'var(--accent-brand-text)';
  const confirmBg =
    tone === 'danger'
      ? 'var(--candle-bear)'
      : tone === 'warn'
        ? 'var(--state-warn)'
        : 'var(--accent-brand-solid)';

  const content = (
    <div
      className={`kairos-glass-backdrop kairos-animate-backdrop fixed inset-0 ${zIndexClass} flex items-center justify-center p-4`}
      onClick={(e) => {
        e.stopPropagation();
        onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="kairos-floating kairos-animate-modal w-full max-w-[420px] overflow-hidden rounded-[12px]"
        style={{ backgroundColor: 'var(--bg-surface)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 pt-5 pb-4">
          <div
            aria-hidden="true"
            className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-[8px]"
            style={{ backgroundColor: iconBg, color: iconColor }}
          >
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id={titleId}
              className="text-[14.5px] font-semibold tracking-[-0.015em] leading-snug"
              style={{ color: 'var(--text-primary)' }}
            >
              {title}
            </h2>
            <p
              id={descId}
              className="mt-1.5 text-[12.5px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {description}
            </p>
          </div>
        </div>

        <div
          className="flex items-center justify-end gap-2 border-t px-5 py-3"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            className="kairos-btn rounded-[6px] border px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            onClick={onConfirm}
            className="kairos-press rounded-[6px] px-3.5 py-1.5 text-[12px] font-semibold hover:brightness-105"
            style={{
              backgroundColor: confirmBg,
              color: 'var(--bg-canvas)',
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
