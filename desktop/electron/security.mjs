import path from 'node:path';

const ALLOWED_DEV_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_DEV_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const APP_PROTOCOL_SCHEME = 'kairos-app';
export const APP_PROTOCOL_HOST = 'desk';
export const APP_PROTOCOL_ORIGIN = `${APP_PROTOCOL_SCHEME}://${APP_PROTOCOL_HOST}`;
export const APP_PROTOCOL_ENTRY_URL = `${APP_PROTOCOL_ORIGIN}/index.html`;

export const NOTIFY_LIMITS = Object.freeze({
  id: 128,
  title: 200,
  body: 1000,
  symbol: 64,
});

const guardedWebContents = new WeakSet();

/**
 * Validates KAIROS_UI_DEV_URL. Only allowed in unpackaged builds and only for
 * loopback http/https origins (127.0.0.1, localhost, [::1]).
 */
export function resolveDevUiUrl(rawUrl, isPackaged) {
  if (isPackaged || typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ALLOWED_DEV_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!ALLOWED_DEV_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed.href;
}

/**
 * Computes the single trusted UI target for the desktop shell.
 */
export function createTrustedUiTarget({ distIndexPath, devUrl, isPackaged }) {
  const resolvedIndexPath = path.resolve(distIndexPath);
  const distDir = path.dirname(resolvedIndexPath);
  const validatedDevUrl = resolveDevUiUrl(devUrl, isPackaged);
  if (validatedDevUrl) {
    const parsed = new URL(validatedDevUrl);
    return {
      mode: 'dev',
      url: validatedDevUrl,
      origin: parsed.origin,
      distDir,
      filePath: resolvedIndexPath,
    };
  }
  return {
    mode: 'app',
    url: APP_PROTOCOL_ENTRY_URL,
    origin: APP_PROTOCOL_ORIGIN,
    distDir,
    filePath: resolvedIndexPath,
  };
}

/**
 * Resolves a kairos-app://desk/... request URL to a file strictly inside distDir.
 * Returns null if the scheme/host is invalid or if path traversal escapes distDir.
 */
export function resolveAppAssetPath(requestUrl, distDir) {
  if (typeof requestUrl !== 'string' || !requestUrl || typeof distDir !== 'string' || !distDir) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== `${APP_PROTOCOL_SCHEME}:` ||
    parsed.host.toLowerCase() !== APP_PROTOCOL_HOST ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  // Reject explicit dot-dot traversal segments in the raw URL before WHATWG normalization.
  const rawAfterScheme = requestUrl.slice(`${APP_PROTOCOL_SCHEME}://`.length);
  const slashIdx = rawAfterScheme.indexOf('/');
  if (slashIdx >= 0) {
    const rawPathPart = rawAfterScheme.slice(slashIdx).split(/[?#]/)[0];
    let decodedRawPath;
    try {
      decodedRawPath = decodeURIComponent(rawPathPart);
    } catch {
      return null;
    }
    if (
      decodedRawPath.includes('\0') ||
      decodedRawPath.split(/[\\/]/).some((seg) => seg === '..')
    ) {
      return null;
    }
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname || '/');
  } catch {
    return null;
  }
  if (decodedPath.includes('\0') || decodedPath.split(/[\\/]/).some((seg) => seg === '..')) {
    return null;
  }
  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolvedDist = path.resolve(distDir);
  const candidate = path.resolve(resolvedDist, relPath);
  const rel = path.relative(resolvedDist, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

/**
 * Checks whether a candidate URL matches the trusted Kairos UI origin.
 */
export function isTrustedUiUrl(candidateUrl, trustedTarget) {
  if (typeof candidateUrl !== 'string' || !candidateUrl || !trustedTarget) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return false;
  }

  if (trustedTarget.mode === 'dev') {
    if (!ALLOWED_DEV_PROTOCOLS.has(parsed.protocol)) {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return parsed.origin === trustedTarget.origin;
  }

  if (trustedTarget.mode === 'app') {
    if (parsed.protocol !== `${APP_PROTOCOL_SCHEME}:`) {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (parsed.host.toLowerCase() !== APP_PROTOCOL_HOST) {
      return false;
    }
    return parsed.pathname === '/' || parsed.pathname === '/index.html';
  }

  return false;
}

/**
 * Verifies that an IPC event originated from the trusted top-level UI frame of
 * the main BrowserWindow.
 */
export function isTrustedIpcEvent(
  event,
  { mainWindow, trustedTarget, platform: _platform = process.platform },
) {
  if (
    !event ||
    !mainWindow ||
    (typeof mainWindow.isDestroyed === 'function' && mainWindow.isDestroyed())
  ) {
    return false;
  }

  const webContents = mainWindow.webContents;
  if (!webContents || event.sender !== webContents) {
    return false;
  }

  const frame = event.senderFrame;
  if (!frame || typeof frame.url !== 'string') {
    return false;
  }

  // Must be the top-level main frame, never an iframe or detached subframe.
  if (frame.parent != null) {
    return false;
  }
  if ('top' in frame && frame.top && frame.top !== frame) {
    return false;
  }
  if (webContents.mainFrame && frame !== webContents.mainFrame) {
    return false;
  }

  return isTrustedUiUrl(frame.url, trustedTarget);
}

/**
 * Validates and normalizes the payload for `kairos:notify`.
 * Rejects non-object payloads, non-string fields, empty titles, and oversized strings.
 */
export function validateNotifyPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const { id, title, body, symbol } = payload;

  if (typeof title !== 'string') {
    return null;
  }
  const trimmedTitle = title.trim();
  if (trimmedTitle.length === 0 || title.length > NOTIFY_LIMITS.title) {
    return null;
  }

  let safeBody = '';
  if (body !== undefined) {
    if (typeof body !== 'string' || body.length > NOTIFY_LIMITS.body) {
      return null;
    }
    safeBody = body;
  }

  let safeId;
  if (id !== undefined) {
    if (typeof id !== 'string' || id.length > NOTIFY_LIMITS.id) {
      return null;
    }
    safeId = id.length > 0 ? id : undefined;
  }

  let safeSymbol;
  if (symbol !== undefined) {
    if (typeof symbol !== 'string' || symbol.length > NOTIFY_LIMITS.symbol) {
      return null;
    }
    safeSymbol = symbol.length > 0 ? symbol : undefined;
  }

  return {
    id: safeId,
    title: trimmedTitle,
    body: safeBody,
    symbol: safeSymbol,
  };
}

/**
 * Registers navigation, redirect, popup, and webview guards on a WebContents.
 */
export function attachNavigationGuards(webContents, isAllowedUrl) {
  if (!webContents) return;

  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (guardedWebContents.has(webContents)) {
    return;
  }
  guardedWebContents.add(webContents);

  webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedUrl(navigationUrl)) {
      event.preventDefault();
    }
  });

  webContents.on('will-redirect', (event, navigationUrl) => {
    if (!isAllowedUrl(navigationUrl)) {
      event.preventDefault();
    }
  });

  webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

/**
 * Configures default-deny Chromium permission handlers on an Electron Session.
 */
export function configureSessionPermissions(targetSession) {
  if (!targetSession) return;
  targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  targetSession.setPermissionCheckHandler(() => false);
}

/**
 * Builds the HTTP Content-Security-Policy header value for the Electron shell.
 * Relaxes script-src only when explicitly requested for a trusted local Vite dev server.
 */
export function buildContentSecurityPolicy({ allowInlineScript = false } = {}) {
  const scriptSrc = allowInlineScript ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'";
  return (
    [
      "default-src 'self'",
      scriptSrc,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* http://[::1]:* ws://[::1]:*",
      "img-src 'self' data: blob:",
    ].join('; ') + ';'
  );
}

function isDevServerResponseUrl(rawUrl, trustedTarget) {
  if (!trustedTarget || trustedTarget.mode !== 'dev' || !trustedTarget.origin) {
    return false;
  }
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === trustedTarget.origin;
  } catch {
    return false;
  }
}

/**
 * Attaches an HTTP Content-Security-Policy response header (including frame-ancestors 'none')
 * to all session responses via webRequest.onHeadersReceived.
 */
export function configureSessionCsp(targetSession, trustedTarget) {
  if (!targetSession?.webRequest?.onHeadersReceived) return;
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    const allowInlineScript = isDevServerResponseUrl(details?.url, trustedTarget);
    const csp = buildContentSecurityPolicy({ allowInlineScript });
    const nextHeaders = {};
    const existingHeaders = details?.responseHeaders || {};
    for (const [key, value] of Object.entries(existingHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') {
        continue;
      }
      nextHeaders[key] = value;
    }
    nextHeaders['Content-Security-Policy'] = [csp];
    callback({ responseHeaders: nextHeaders });
  });
}
