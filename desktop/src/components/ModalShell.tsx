import { useEffect, type CSSProperties, type FormEventHandler, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useDisplayPrefs, type ModalScale } from '../utils/displayPrefs';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

const MODAL_BASE_WIDTH_PX: Record<ModalSize, number> = {
  sm: 460,
  md: 580,
  lg: 760,
  xl: 840,
};

const MODAL_SCALE_MULT: Record<ModalScale, number> = {
  compact: 0.92,
  standard: 1,
  wide: 1.15,
};

export interface ModalShellProps {
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  titleMeta?: ReactNode;
  ariaLabel?: string;
  icon?: ReactNode;
  headerActions?: ReactNode;
  sidebar?: ReactNode;
  subHeader?: ReactNode;
  footer?: ReactNode;
  closeAriaLabel?: string;
  size?: ModalSize;
  maxHeightClass?: string;
  heightClass?: string;
  zIndexClass?: string;
  panelRef?: Ref<HTMLDivElement>;
  closeBtnRef?: Ref<HTMLButtonElement>;
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
  asFormSubmit?: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
}

export function ModalShell({
  onClose,
  title,
  subtitle,
  titleMeta,
  ariaLabel,
  icon,
  headerActions,
  sidebar,
  subHeader,
  footer,
  closeAriaLabel = 'Close',
  size = 'md',
  maxHeightClass = 'max-h-[90dvh]',
  heightClass = '',
  zIndexClass = 'z-[60]',
  panelRef,
  closeBtnRef,
  bodyClassName = 'p-5',
  bodyStyle,
  asFormSubmit,
  children,
}: ModalShellProps) {
  const { modalScale } = useDisplayPrefs();
  const maxWidthPx = Math.round(MODAL_BASE_WIDTH_PX[size] * MODAL_SCALE_MULT[modalScale]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const body = (
    <div
      className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${bodyClassName}`}
      style={bodyStyle}
    >
      {children}
    </div>
  );

  const footerNode = footer ? (
    <div
      className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {footer}
    </div>
  ) : null;

  const mainColumn = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className="flex min-h-[3.375rem] shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 sm:px-5 sm:py-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {icon ? (
            <span
              aria-hidden="true"
              className="grid h-4 w-4 shrink-0 place-items-center"
              style={{ color: 'var(--text-muted)' }}
            >
              {icon}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2
                className="break-words text-title-sm font-semibold tracking-[-0.015em] leading-snug"
                style={{ color: 'var(--text-primary)' }}
              >
                {title}
              </h2>
              {titleMeta ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-ui-xs" style={{ color: 'var(--text-muted)' }}>
                  {titleMeta}
                </div>
              ) : null}
            </div>
            {subtitle ? (
              <p
                className="mt-0.5 break-words text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                {subtitle}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {headerActions}
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label={closeAriaLabel}
            className="kairos-btn grid h-7 w-7 shrink-0 place-items-center rounded-[6px] border border-transparent transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {subHeader}

      {asFormSubmit ? (
        <form onSubmit={asFormSubmit} className="flex min-h-0 flex-1 flex-col">
          {body}
          {footerNode}
        </form>
      ) : (
        <>
          {body}
          {footerNode}
        </>
      )}
    </div>
  );

  const content = (
    <div
      className={`kairos-glass-backdrop kairos-animate-backdrop fixed inset-0 ${zIndexClass} flex items-center justify-center p-2 sm:p-4`}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}
        className={`kairos-floating kairos-animate-modal kairos-contain-panel flex flex-col md:flex-row ${maxHeightClass} ${heightClass} w-full overflow-hidden rounded-[12px]`}
        style={{ backgroundColor: 'var(--bg-surface)', maxWidth: `${maxWidthPx}px` }}
        onClick={(e) => e.stopPropagation()}
      >
        {sidebar ? (
          <>
            <div
              className="flex w-full shrink-0 flex-col border-b p-2.5 select-none md:w-[204px] md:overflow-y-auto md:border-r md:border-b-0 md:p-3"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              {sidebar}
            </div>
            {mainColumn}
          </>
        ) : (
          mainColumn
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
