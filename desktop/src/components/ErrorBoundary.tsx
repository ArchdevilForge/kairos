import React from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';
import { useI18n } from '../i18n';

export type ErrorBoundaryVariant = 'root' | 'workspace' | 'modal';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  variant?: ErrorBoundaryVariant;
  surfaceName?: string;
  resetKey?: string | number;
  onReset?: () => void;
  onSwitchToWatch?: () => void;
  onClose?: () => void;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

function ErrorFallbackView({
  error,
  variant,
  surfaceName,
  onRetry,
  onSwitchToWatch,
  onClose,
}: {
  error: Error;
  variant: ErrorBoundaryVariant;
  surfaceName?: string;
  onRetry: () => void;
  onSwitchToWatch?: () => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const detail = error.message || String(error);

  const title =
    variant === 'root'
      ? t('boundary.rootTitle')
      : variant === 'modal'
        ? t('boundary.modalTitle', { surface: surfaceName || 'Dialog' })
        : t('boundary.surfaceTitle', { surface: surfaceName || 'Workspace' });

  const description =
    variant === 'root'
      ? t('boundary.rootDesc')
      : variant === 'modal'
        ? t('boundary.modalDesc')
        : t('boundary.surfaceDesc');

  const card = (
    <div
      role="alert"
      className="kairos-floating kairos-animate-modal w-full max-w-[460px] rounded-[12px] border p-5"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-primary)',
      }}
    >
      <div className="mb-2.5 flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <AlertTriangle
            className="h-4 w-4 shrink-0"
            style={{ color: 'var(--candle-bear)' }}
          />
          <h2 className="font-editorial text-[16px] font-medium leading-snug">
            {title}
          </h2>
        </div>
        {variant === 'modal' && onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('boundary.close')}
            className="kairos-press rounded-[6px] p-1 transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      <p
        className="mb-3 text-[12px] leading-relaxed"
        style={{ color: 'var(--text-secondary)' }}
      >
        {description}
      </p>

      <div
        className="mb-4 max-h-[96px] overflow-auto rounded-[6px] border px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-muted)',
        }}
      >
        {detail}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {variant === 'workspace' && onSwitchToWatch ? (
          <button
            type="button"
            onClick={onSwitchToWatch}
            className="kairos-press rounded-[6px] border px-3 py-1.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            {t('boundary.switchToWatch')}
          </button>
        ) : null}

        {variant === 'modal' && onClose ? (
          <button
            type="button"
            onClick={onClose}
            className="kairos-press rounded-[6px] border px-3 py-1.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            {t('boundary.close')}
          </button>
        ) : null}

        {variant === 'root' ? (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="kairos-press rounded-[6px] border px-3 py-1.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            {t('boundary.reloadApp')}
          </button>
        ) : null}

        <button
          type="button"
          onClick={onRetry}
          className="kairos-press inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-[12px] font-medium hover:brightness-105"
          style={{
            backgroundColor: 'var(--accent-brand-solid)',
            color: 'var(--bg-canvas)',
          }}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>{t('boundary.retry')}</span>
        </button>
      </div>
    </div>
  );

  if (variant === 'modal') {
    return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        style={{ backgroundColor: 'var(--bg-overlay)' }}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose?.();
        }}
      >
        {card}
      </div>
    );
  }

  return (
    <div
      className="flex h-full w-full items-center justify-center p-6"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {card}
    </div>
  );
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(
      `[kairos-ui] ErrorBoundary(${this.props.surfaceName ?? this.props.variant ?? 'surface'}) caught error:`,
      error,
      info.componentStack,
    );
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <ErrorFallbackView
          error={this.state.error}
          variant={this.props.variant ?? 'workspace'}
          surfaceName={this.props.surfaceName}
          onRetry={this.handleRetry}
          onSwitchToWatch={this.props.onSwitchToWatch}
          onClose={this.props.onClose}
        />
      );
    }
    return this.props.children;
  }
}
