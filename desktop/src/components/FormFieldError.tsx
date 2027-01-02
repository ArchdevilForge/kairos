import React, { useId, type CSSProperties, type ReactNode } from 'react';

export interface UseFormFieldA11yOptions {
  /** Whether the associated control is currently in an invalid state. */
  invalid?: boolean;
  /** Additional element IDs (e.g. shared alert banner or hint) to include in aria-describedby. */
  describedBy?: ReadonlyArray<string | false | null | undefined>;
}

export interface FormFieldInputA11yProps {
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

export interface UseFormFieldA11yResult {
  /** Stable ID for an inline error message associated with this field. */
  errorId: string;
  /** Stable ID for an inline hint or warning associated with this field. */
  hintId: string;
  /** Combined space-separated ID list for aria-describedby, or undefined if none are active. */
  ariaDescribedBy: string | undefined;
  /** Spread onto the form control (<input>, <select>, <textarea>) to bind ARIA state. */
  inputProps: FormFieldInputA11yProps;
}

/**
 * Generates stable React `useId`-backed ARIA bindings (`aria-invalid` and `aria-describedby`)
 * for form inputs so screen readers programmatically associate controls with inline errors,
 * warnings, hints, or shared alert banners (WCAG 2.2 SC 3.3.1 / SC 4.1.2).
 */
export function useFormFieldA11y(
  options: UseFormFieldA11yOptions = {},
): UseFormFieldA11yResult {
  const { invalid = false, describedBy = [] } = options;
  const baseId = useId();
  const errorId = `${baseId}-err`;
  const hintId = `${baseId}-hint`;

  const ids = describedBy.filter((v): v is string => typeof v === 'string' && v.length > 0);
  const ariaDescribedBy = ids.length > 0 ? ids.join(' ') : undefined;

  const inputProps: FormFieldInputA11yProps = {};
  if (invalid) {
    inputProps['aria-invalid'] = true;
  }
  if (ariaDescribedBy) {
    inputProps['aria-describedby'] = ariaDescribedBy;
  }

  return {
    errorId,
    hintId,
    ariaDescribedBy,
    inputProps,
  };
}

export type FormFieldMessageTone = 'error' | 'warn' | 'info';
export type FormFieldMessageLive = 'alert' | 'polite' | 'off';
export type FormFieldMessageVariant = 'inline' | 'banner';

export interface FormFieldMessageProps {
  id?: string;
  tone?: FormFieldMessageTone;
  live?: FormFieldMessageLive;
  variant?: FormFieldMessageVariant;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

/**
 * Shared accessible validation/hint message component.
 * Uses `role="alert"` for error states and `role="status"` + `aria-live="polite"` for
 * warnings or hints, styled strictly with theme CSS custom properties.
 */
export const FormFieldMessage: React.FC<FormFieldMessageProps> = ({
  id,
  tone = 'error',
  live,
  variant = 'inline',
  className = '',
  style,
  children,
}) => {
  if (children == null || children === false || children === '') {
    return null;
  }

  const resolvedLive: FormFieldMessageLive =
    live ?? (tone === 'error' ? 'alert' : 'polite');

  const role =
    resolvedLive === 'alert'
      ? 'alert'
      : resolvedLive === 'polite'
        ? 'status'
        : undefined;
  const ariaLive = resolvedLive === 'polite' ? 'polite' : undefined;

  const baseClass =
    variant === 'banner'
      ? 'rounded-[6px] border px-3 py-2 text-[11.5px] leading-snug'
      : 'text-[10.5px] leading-snug';

  const toneStyle: CSSProperties =
    variant === 'banner'
      ? tone === 'error'
        ? {
            backgroundColor: 'var(--candle-bear-soft)',
            borderColor: 'var(--candle-bear)',
            color: 'var(--pnl-neg)',
          }
        : tone === 'warn'
          ? {
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--state-warn)',
              color: 'var(--state-warn)',
            }
          : {
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }
      : {
          color:
            tone === 'error'
              ? 'var(--pnl-neg)'
              : tone === 'warn'
                ? 'var(--state-warn)'
                : 'var(--text-muted)',
        };

  return (
    <div
      id={id}
      role={role}
      aria-live={ariaLive}
      className={`${baseClass} ${className}`.trim()}
      style={{ ...toneStyle, ...style }}
    >
      {children}
    </div>
  );
};
