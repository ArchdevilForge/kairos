const GITHUB_ISSUES_NEW_URL = 'https://github.com/ArchdevilForge/kairos/issues/new';
const REDACTED = '[REDACTED]';

/**
 * Client-side defense-in-depth redaction for renderer diagnostics & issue links.
 */
export function redactClientText(input: string): string {
  let text = String(input ?? '');
  if (!text) return text;
  text = text.replace(
    /(\bAuthorization\s*:\s*Bearer\s+)[^\s'",;}\]]+/gi,
    `$1${REDACTED}`,
  );
  text = text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`);
  text = text.replace(
    /((?:https?|socks5h?|socks4a?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    `$1${REDACTED}:${REDACTED}@`,
  );
  text = text.replace(
    /([?&](?:token|access_token|api_key|apikey|api_secret|secret|passphrase|password|signature)=)[^&\s'"#]+/gi,
    `$1${REDACTED}`,
  );
  text = text.replace(
    /("(?:[a-z0-9_]*?(?:token|api_key|api_secret|passphrase|secret|password|private_key)[a-z0-9_]*)"\s*:\s*")([^"]*)(")/gi,
    (_m, prefix: string, val: string, suffix: string) =>
      val ? `${prefix}${REDACTED}${suffix}` : `${prefix}${suffix}`,
  );
  text = text.replace(
    /(\b[A-Z0-9_]*(?:TOKEN|API_KEY|API_SECRET|PASSPHRASE|SECRET|PASSWORD)\s*=\s*)([^\s'",;}\]]+)/gi,
    `$1${REDACTED}`,
  );
  return text;
}

async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export interface CopyDiagnosticsResult {
  ok: boolean;
  report: string;
  logPath?: string;
}

export async function copyDiagnosticsReport(
  extraContext?: string,
): Promise<CopyDiagnosticsResult> {
  const safeContext = extraContext ? redactClientText(extraContext) : '';
  let report = '';
  let logPath: string | undefined;

  if (typeof window !== 'undefined' && window.kairosDesktop?.getDiagnostics) {
    try {
      const payload = await window.kairosDesktop.getDiagnostics(safeContext);
      report = redactClientText(payload.report);
      logPath = payload.logPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      report = redactClientText(
        [
          '=== Kairos Desktop Diagnostics (Fallback) ===',
          `Generated: ${new Date().toISOString()}`,
          `UserAgent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`,
          `IPC Error: ${msg}`,
          ...(safeContext ? ['', '--- Renderer Context ---', safeContext] : []),
        ].join('\n'),
      );
    }
  } else {
    report = redactClientText(
      [
        '=== Kairos Web Diagnostics ===',
        `Generated: ${new Date().toISOString()}`,
        `URL: ${typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : 'unknown'}`,
        `UserAgent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`,
        ...(safeContext ? ['', '--- Renderer Context ---', safeContext] : []),
      ].join('\n'),
    );
  }

  const ok = await writeClipboardText(report);
  return { ok, report, logPath };
}

export function buildIssueReportUrl(summary?: string, details?: string): string {
  const cleanTitle = redactClientText(summary || 'Kairos Desktop Issue').slice(0, 120);
  const cleanDetails = redactClientText(details || '').slice(0, 1200);
  const body = [
    '### Summary',
    cleanDetails || '_Describe what happened and how to reproduce it._',
    '',
    '### Diagnostics',
    '_Paste the redacted diagnostics copied via "Copy Diagnostics" below:_',
    '```text',
    '',
    '```',
  ].join('\n');

  const params = new URLSearchParams({
    title: cleanTitle,
    body,
  });
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
}

export async function openIssueReport(
  summary?: string,
  details?: string,
): Promise<void> {
  const url = buildIssueReportUrl(summary, details);
  if (typeof window !== 'undefined' && window.kairosDesktop?.openExternal) {
    try {
      const opened = await window.kairosDesktop.openExternal(url);
      if (opened) return;
    } catch {
      // Fall through to window.open.
    }
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
