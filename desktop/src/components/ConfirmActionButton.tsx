import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useI18n } from '../i18n';

export interface ConfirmActionButtonProps {
  /** Destructive callback invoked only on the second explicit activation. */
  onConfirm: () => void;
  /** Content shown in the default (unarmed) state. */
  label: ReactNode;
  /** Content shown while armed and waiting for confirmation. */
  confirmLabel: ReactNode;
  /** Accessible label in the default (unarmed) state. */
  ariaLabel?: string;
  /** Accessible label while armed. */
  confirmAriaLabel?: string;
  /** Screen-reader announcement spoken when entering the armed state. */
  armedAnnouncement?: string;
  /** Tooltip text in the default state. */
  title?: string;
  /** Tooltip text while armed. */
  confirmTitle?: string;
  /** Auto-disarm timeout in milliseconds (default: 4000). */
  timeoutMs?: number;
  disabled?: boolean;
  /** Class name applied in the default state (and as base unless overridden). */
  className?: string;
  /** Extra or replacement class name appended while armed. */
  armedClassName?: string;
  /** Inline style applied in the default state. */
  style?: CSSProperties;
  /** Inline style merged on top of default style while armed. */
  armedStyle?: CSSProperties;
  /** Stop click event propagation to parent rows/containers. */
  stopPropagation?: boolean;
}

const DEFAULT_ARMED_STYLE: CSSProperties = {
  backgroundColor: 'var(--candle-bear-soft)',
  borderColor: 'var(--candle-bear)',
  color: 'var(--pnl-neg)',
};

/**
 * Shared two-step destructive action confirmation button (WCAG 2.2 SC 3.3.4).
 *
 * - First click arms the control without triggering `onConfirm`.
 * - Second click invokes `onConfirm` and disarms.
 * - Pressing `Escape` (captured at window level so parent modals/popovers stay open),
 *   moving focus away (`onBlur`), or letting `timeoutMs` elapse disarms safely.
 * - Announces the armed prompt and cancel hint to screen readers via a polite live region.
 */
export const ConfirmActionButton: React.FC<ConfirmActionButtonProps> = ({
  onConfirm,
  label,
  confirmLabel,
  ariaLabel,
  confirmAriaLabel,
  armedAnnouncement,
  title,
  confirmTitle,
  timeoutMs = 4000,
  disabled = false,
  className = '',
  armedClassName = '',
  style,
  armedStyle,
  stopPropagation = false,
}) => {
  const { t } = useI18n();
  const [armed, setArmed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const disarm = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArmed(false);
  }, []);

  // Disarm if the button becomes disabled or unmounts.
  useEffect(() => {
    if (disabled && armed) {
      disarm();
    }
  }, [disabled, armed, disarm]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  // Capture Escape before ModalShell / popovers / dropdowns so Escape only cancels the armed button.
  useEffect(() => {
    if (!armed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        disarm();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [armed, disarm]);

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) {
      e.stopPropagation();
    }
    if (disabled) return;
    if (armed) {
      disarm();
      onConfirm();
      return;
    }
    setArmed(true);
    buttonRef.current?.focus();
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    if (timeoutMs > 0) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setArmed(false);
      }, timeoutMs);
    }
  };

  const handleBlur = () => {
    if (armed) {
      disarm();
    }
  };

  const resolvedAriaLabel = armed ? (confirmAriaLabel ?? ariaLabel) : ariaLabel;
  const resolvedTitle = armed
    ? (confirmTitle ?? t('confirm.cancelHint'))
    : title;
  const announcementText = armed
    ? (armedAnnouncement ?? confirmAriaLabel ?? t('confirm.cancelHint'))
    : '';

  const mergedStyle: CSSProperties | undefined = armed
    ? { ...style, ...DEFAULT_ARMED_STYLE, ...armedStyle }
    : style;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        aria-pressed={armed}
        title={resolvedTitle}
        onClick={handleClick}
        onBlur={handleBlur}
        className={`${className} ${armed ? armedClassName : ''}`.trim()}
        style={mergedStyle}
      >
        {armed ? confirmLabel : label}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {announcementText}
      </span>
    </>
  );
};
