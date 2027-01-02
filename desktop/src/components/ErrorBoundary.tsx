import React from 'react';
import { AlertTriangle, Check, Copy, ExternalLink, RotateCcw } from 'lucide-react';
import { t as i18nT } from '../i18n';
import { copyDiagnosticsReport, openIssueReport } from '../utils/diagnostics';

export interface ErrorBoundaryProps {
  scope?: 'app' | 'workspace';
  title?: string;
  resetKey?: string | number;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  componentStack: string;
  copied: boolean;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      componentStack: '',
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const stack = info.componentStack || '';
    this.setState({ componentStack: stack });
    console.error('[kairos-ui] ErrorBoundary caught render error:', error, stack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({
        hasError: false,
        error: null,
        componentStack: '',
        copied: false,
      });
    }
  }

  private buildContextSummary(): string {
    const scope = this.props.scope ?? 'app';
    const err = this.state.error;
    const parts = [
      `Scope: ${scope}${this.props.title ? ` (${this.props.title})` : ''}`,
      `Error: ${err ? `${err.name}: ${err.message}` : 'Unknown render error'}`,
    ];
    if (err?.stack) {
      parts.push('', 'Stack:', err.stack.split('\n').slice(0, 12).join('\n'));
    }
    if (this.state.componentStack) {
      parts.push(
        '',
        'Component Stack:',
        this.state.componentStack.trim().split('\n').slice(0, 12).join('\n'),
      );
    }
    return parts.join('\n');
  }

  private handleResetView = () => {
    this.setState({
      hasError: false,
      error: null,
      componentStack: '',
      copied: false,
    });
  };

  private handleReloadUi = () => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  private handleCopyDiagnostics = async () => {
    const res = await copyDiagnosticsReport(this.buildContextSummary());
    if (res.ok) {
      this.setState({ copied: true });
      window.setTimeout(() => {
        this.setState({ copied: false });
      }, 2500);
    }
  };

  private handleReportIssue = () => {
    const err = this.state.error;
    const title = err?.message
      ? `UI crash (${this.props.scope ?? 'app'}): ${err.message}`
      : 'UI crash in Kairos Desktop';
    void openIssueReport(title, this.buildContextSummary());
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isWorkspace = this.props.scope === 'workspace';
    const errMsg = this.state.error?.message || i18nT('errorBoundary.unknownError');

    return (
      <div
        role="alert"
        className="flex h-full w-full items-center justify-center p-6"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
      >
        <div
          className="kairos-floating w-full max-w-[520px] rounded-[12px] border p-5"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="mb-2.5 flex items-center gap-2">
            <AlertTriangle
              className="h-4 w-4 shrink-0"
              style={{ color: 'var(--candle-bear)' }}
            />
            <h2 className="font-editorial text-[17px] font-medium">
              {isWorkspace
                ? i18nT('errorBoundary.workspaceTitle', {
                    name: this.props.title || i18nT('errorBoundary.workspaceDefault'),
                  })
                : i18nT('errorBoundary.appTitle')}
            </h2>
          </div>

          <p
            className="mb-3 text-[12px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {isWorkspace
              ? i18nT('errorBoundary.workspaceDesc')
              : i18nT('errorBoundary.appDesc')}
          </p>

          <div
            className="mb-4 max-h-[140px] overflow-auto rounded-[6px] border px-3 py-2 font-mono text-[11px] break-words"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
              color: 'var(--pnl-neg)',
            }}
          >
            {errMsg}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void this.handleCopyDiagnostics()}
              className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              {this.state.copied ? (
                <Check className="h-3.5 w-3.5" style={{ color: 'var(--pnl-pos)' }} />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>
                {this.state.copied
                  ? i18nT('diag.copied')
                  : i18nT('diag.copyDiagnostics')}
              </span>
            </button>

            <button
              type="button"
              onClick={this.handleReportIssue}
              className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>{i18nT('diag.reportIssue')}</span>
            </button>

            {isWorkspace ? (
              <button
                type="button"
                onClick={this.handleResetView}
                className="kairos-btn flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{i18nT('errorBoundary.retryView')}</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={this.handleReloadUi}
              className="kairos-press flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-[12px] font-medium hover:brightness-105"
              style={{
                backgroundColor: 'var(--accent-brand-solid)',
                color: 'var(--bg-canvas)',
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{i18nT('errorBoundary.reloadUi')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
