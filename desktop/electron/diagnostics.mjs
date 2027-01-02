import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_LOG_FILES = 2;

const REDACTED = '[REDACTED]';

/**
 * Redacts bearer tokens, API keys/secrets/passphrases, query tokens, and proxy
 * credentials from arbitrary log or diagnostics text.
 */
export function redactSensitive(input) {
  let text = String(input ?? '');
  if (!text) return text;

  // Authorization headers & Bearer tokens
  text = text.replace(
    /(\bAuthorization\s*:\s*Bearer\s+)[^\s'",;}\]]+/gi,
    `$1${REDACTED}`,
  );
  text = text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`);

  // Exchange / auth headers (Binance, Bybit, OKX, generic API key headers)
  text = text.replace(
    /(\b(?:X-MBX-APIKEY|X-BAPI-API-KEY|X-BAPI-SIGN|OK-ACCESS-KEY|OK-ACCESS-SIGN|OK-ACCESS-PASSPHRASE|X-API-KEY)\s*:\s*)[^\s'",;}\]]+/gi,
    `$1${REDACTED}`,
  );

  // Proxy / URL embedded credentials: scheme://user:pass@host
  text = text.replace(
    /((?:https?|socks5h?|socks4a?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    `$1${REDACTED}:${REDACTED}@`,
  );

  // URL query parameters containing sensitive values
  text = text.replace(
    /([?&](?:token|access_token|api_key|apikey|api_secret|secret|passphrase|password|signature)=)[^&\s'"#]+/gi,
    `$1${REDACTED}`,
  );

  // JSON string fields for tokens, secrets, keys, passphrases, passwords
  text = text.replace(
    /("(?:[a-z0-9_]*?(?:token|api_key|api_secret|passphrase|secret|password|private_key)[a-z0-9_]*)"\s*:\s*")([^"]*)(")/gi,
    (_m, prefix, val, suffix) => (val ? `${prefix}${REDACTED}${suffix}` : `${prefix}${suffix}`),
  );

  // Env / key=value style secrets (e.g. BYBIT_READONLY_API_KEY=..., KAIROS_DESK_TOKEN=...)
  text = text.replace(
    /(\b[A-Z0-9_]*(?:TOKEN|API_KEY|API_SECRET|PASSPHRASE|SECRET|PASSWORD)\s*=\s*)([^\s'",;}\]]+)/gi,
    `$1${REDACTED}`,
  );

  return text;
}

/**
 * Rotating file logger capped at `maxFiles` files of `maxBytes` each
 * (default: 2 files x 2 MiB = 4 MiB max).
 */
export function createRotatingLogger({
  logDir,
  fileName = 'kairos-desktop.log',
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxFiles = DEFAULT_MAX_LOG_FILES,
}) {
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_LOG_BYTES);
  const safeMaxFiles = Math.max(1, Math.min(2, Number(maxFiles) || DEFAULT_MAX_LOG_FILES));
  const currentPath = path.join(logDir, fileName);
  const backupPath = `${currentPath}.1`;

  let ensured = false;
  function ensureDir() {
    if (ensured) return true;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      ensured = true;
      return true;
    } catch {
      return false;
    }
  }

  function currentFileSize() {
    try {
      return fs.statSync(currentPath).size;
    } catch {
      return 0;
    }
  }

  function rotateIfNeeded(incomingBytes) {
    if (currentFileSize() + incomingBytes <= safeMaxBytes) return;
    try {
      if (safeMaxFiles <= 1) {
        fs.truncateSync(currentPath, 0);
        return;
      }
      if (fs.existsSync(backupPath)) {
        fs.unlinkSync(backupPath);
      }
      if (fs.existsSync(currentPath)) {
        fs.renameSync(currentPath, backupPath);
      }
    } catch {
      // Ignore rotation error; subsequent write will attempt best-effort append.
    }
  }

  function write(level, source, message) {
    if (!ensureDir()) return;
    const rawLines = String(message ?? '').replace(/\r\n/g, '\n').split('\n');
    const ts = new Date().toISOString();
    const formatted = rawLines
      .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''))
      .map((line) => `${ts} [${String(level || 'INFO').toUpperCase()}] [${source || 'host'}] ${redactSensitive(line)}\n`)
      .join('');
    if (!formatted) return;

    const bytes = Buffer.byteLength(formatted, 'utf8');
    rotateIfNeeded(bytes);
    try {
      fs.appendFileSync(currentPath, formatted, 'utf8');
    } catch {
      // Ignore disk write failures so logging never crashes the host process.
    }
  }

  function readRecentLines(maxLines = 120) {
    const limit = Math.max(1, Number(maxLines) || 120);
    const collected = [];
    const readLinesFromFile = (filePath) => {
      try {
        if (!fs.existsSync(filePath)) return [];
        const raw = fs.readFileSync(filePath, 'utf8');
        return raw.split('\n').filter((line) => line.length > 0);
      } catch {
        return [];
      }
    };

    const currentLines = readLinesFromFile(currentPath);
    if (currentLines.length >= limit) {
      return currentLines.slice(-limit).map(redactSensitive);
    }
    const needed = limit - currentLines.length;
    const backupLines = safeMaxFiles > 1 ? readLinesFromFile(backupPath) : [];
    if (backupLines.length > 0) {
      collected.push(...backupLines.slice(-needed));
    }
    collected.push(...currentLines);
    return collected.slice(-limit).map(redactSensitive);
  }

  return {
    logPath: currentPath,
    backupPath,
    write,
    info: (source, message) => write('INFO', source, message),
    warn: (source, message) => write('WARN', source, message),
    error: (source, message) => write('ERROR', source, message),
    readRecentLines,
  };
}

export function formatDiagnosticsReport({
  appVersion = 'unknown',
  electronVersion = process.versions?.electron || 'unknown',
  nodeVersion = process.versions?.node || 'unknown',
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  configPath = '',
  logPath = '',
  daemonStatus = null,
  recentLogs = [],
  extraContext = '',
}) {
  const lines = [
    '=== Kairos Desktop Diagnostics ===',
    `Generated: ${new Date().toISOString()}`,
    `App Version: ${appVersion}`,
    `Electron: ${electronVersion} | Node: ${nodeVersion}`,
    `OS: ${platform} ${arch}${osRelease ? ` (${osRelease})` : ''}`,
    `Config Path: ${configPath || 'N/A'}`,
    `Log Path: ${logPath || 'N/A'}`,
  ];

  if (daemonStatus) {
    lines.push(
      `Daemon State: ${daemonStatus.state || 'unknown'} (restarts=${daemonStatus.restartCount ?? 0}/${daemonStatus.maxRestarts ?? 3}, external=${Boolean(daemonStatus.external)})`,
    );
    if (daemonStatus.lastExitCode !== null && daemonStatus.lastExitCode !== undefined) {
      lines.push(
        `Last Exit: code=${daemonStatus.lastExitCode}, signal=${daemonStatus.lastExitSignal || 'none'}`,
      );
    }
    if (daemonStatus.lastError) {
      lines.push(`Last Error: ${daemonStatus.lastError}`);
    }
  }

  if (extraContext) {
    lines.push('', '--- Renderer Context ---', String(extraContext));
  }

  lines.push('', '--- Recent Logs (Redacted) ---');
  if (Array.isArray(recentLogs) && recentLogs.length > 0) {
    lines.push(...recentLogs);
  } else {
    lines.push('(no recent log entries)');
  }

  return redactSensitive(lines.join('\n'));
}
