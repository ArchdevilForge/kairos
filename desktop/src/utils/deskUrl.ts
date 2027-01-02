export const LEGACY_TOKEN_STORAGE_KEY = 'kairos.desk.token';
export const API_URL_STORAGE_KEY = 'kairos.desk.apiUrl';
export const WS_URL_STORAGE_KEY = 'kairos.desk.wsUrl';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const HTTP_LOOPBACK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
export const WS_LOOPBACK_PROTOCOLS: ReadonlySet<string> = new Set(['ws:', 'wss:']);
export const ALL_LOOPBACK_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ws:',
  'wss:',
]);

/**
 * Validates that a URL targets a loopback host (127.0.0.1, localhost, or [::1])
 * using an allowed protocol and contains no embedded credentials, query, or hash.
 * Returns the normalized URL without trailing slashes, or null if invalid.
 */
export function validateLoopbackUrl(
  raw: string | null | undefined,
  allowedProtocols: ReadonlySet<string> = ALL_LOOPBACK_PROTOCOLS,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!allowedProtocols.has(parsed.protocol)) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  if (parsed.search || parsed.hash) {
    return null;
  }

  return parsed.href.replace(/\/+$/, '');
}

export function validateLoopbackHttpUrl(raw: string | null | undefined): string | null {
  return validateLoopbackUrl(raw, HTTP_LOOPBACK_PROTOCOLS);
}

export function validateLoopbackWsUrl(raw: string | null | undefined): string | null {
  return validateLoopbackUrl(raw, WS_LOOPBACK_PROTOCOLS);
}

export interface StorageLike {
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

export interface WindowEnvLike {
  location: {
    search: string;
    pathname: string;
    hash: string;
  };
  history?: {
    state?: unknown;
    replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void;
  };
  localStorage?: StorageLike;
}

function safeStorageGet(storage: StorageLike | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function clearLegacyTokenStorage(storage: StorageLike | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

/**
 * Extracts token, api, and ws query parameters from window.location.search and
 * immediately scrubs them from the URL via history.replaceState.
 */
export function scrubSensitiveSearchParams(win: WindowEnvLike): {
  token: string | null;
  api: string | null;
  ws: string | null;
} {
  const params = new URLSearchParams(win.location.search);
  const hasToken = params.has('token');
  const hasApi = params.has('api');
  const hasWs = params.has('ws');

  const token = params.get('token');
  const api = params.get('api');
  const ws = params.get('ws');

  if (hasToken || hasApi || hasWs) {
    params.delete('token');
    params.delete('api');
    params.delete('ws');
    const nextSearch = params.toString();
    const nextUrl = `${win.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${win.location.hash}`;
    try {
      win.history?.replaceState?.(win.history.state, '', nextUrl);
    } catch {
      // ignore history errors in restricted environments
    }
  }

  return { token, api, ws };
}

/**
 * Resolves daemon connection settings from the browser environment:
 * - Removes any legacy plaintext kairos.desk.token from localStorage.
 * - Scrubs token, api, and ws from window.location.search.
 * - Never reads tokens from localStorage (keeps tokens in memory only).
 * - Validates api and ws URLs against loopback hosts only.
 */
export function resolveEnvironmentEndpoints(win: WindowEnvLike): {
  baseUrl: string;
  wsUrl: string;
  token: string;
} {
  clearLegacyTokenStorage(win.localStorage);
  const { token, api, ws } = scrubSensitiveSearchParams(win);

  const storedApi = safeStorageGet(win.localStorage, API_URL_STORAGE_KEY);
  const storedWs = safeStorageGet(win.localStorage, WS_URL_STORAGE_KEY);

  const baseUrl = validateLoopbackHttpUrl(api ?? storedApi) ?? '';
  const wsUrl = validateLoopbackWsUrl(ws ?? storedWs) ?? '';

  return {
    baseUrl,
    wsUrl,
    token: (token ?? '').trim(),
  };
}
