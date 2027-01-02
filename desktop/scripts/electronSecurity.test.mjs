import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  APP_PROTOCOL_ENTRY_URL,
  APP_PROTOCOL_ORIGIN,
  NOTIFY_LIMITS,
  attachNavigationGuards,
  configureSessionPermissions,
  createTrustedUiTarget,
  isTrustedIpcEvent,
  isTrustedUiUrl,
  resolveAppAssetPath,
  resolveDevUiUrl,
  validateNotifyPayload,
} from '../electron/security.mjs';

test('resolveDevUiUrl allows loopback http/https only when unpackaged', () => {
  assert.equal(resolveDevUiUrl('http://127.0.0.1:5173', false), 'http://127.0.0.1:5173/');
  assert.equal(resolveDevUiUrl('https://localhost:5173/app', false), 'https://localhost:5173/app');
  assert.equal(resolveDevUiUrl('http://[::1]:5173', false), 'http://[::1]:5173/');

  // Packaged builds always ignore KAIROS_UI_DEV_URL.
  assert.equal(resolveDevUiUrl('http://127.0.0.1:5173', true), null);
  assert.equal(resolveDevUiUrl('http://localhost:5173', true), null);
  assert.equal(resolveDevUiUrl('http://[::1]:5173', true), null);
});

test('resolveDevUiUrl rejects remote origins, non-http schemes, credentials, and malformed URLs', () => {
  assert.equal(resolveDevUiUrl('https://evil.example.com', false), null);
  assert.equal(resolveDevUiUrl('http://127.0.0.1.evil.com:5173', false), null);
  assert.equal(resolveDevUiUrl('http://localhost.evil.com:5173', false), null);
  assert.equal(resolveDevUiUrl('http://192.168.1.10:5173', false), null);
  assert.equal(resolveDevUiUrl('file:///etc/passwd', false), null);
  assert.equal(resolveDevUiUrl('javascript:alert(1)', false), null);
  assert.equal(resolveDevUiUrl('data:text/html,<h1>hi</h1>', false), null);
  assert.equal(resolveDevUiUrl('http://user:pass@localhost:5173', false), null);
  assert.equal(resolveDevUiUrl('not-a-url', false), null);
  assert.equal(resolveDevUiUrl('', false), null);
  assert.equal(resolveDevUiUrl(undefined, false), null);
});

test('isTrustedUiUrl enforces kairos-app://desk origin in app mode and rejects file://', () => {
  const distIndex = path.resolve('/tmp/kairos/desktop/dist/index.html');
  const target = createTrustedUiTarget({
    distIndexPath: distIndex,
    devUrl: 'https://evil.example.com',
    isPackaged: false,
  });

  assert.equal(target.mode, 'app');
  assert.equal(target.origin, APP_PROTOCOL_ORIGIN);
  assert.equal(target.url, APP_PROTOCOL_ENTRY_URL);
  assert.equal(isTrustedUiUrl(APP_PROTOCOL_ENTRY_URL, target), true);
  assert.equal(isTrustedUiUrl(`${APP_PROTOCOL_ORIGIN}/`, target), true);
  assert.equal(isTrustedUiUrl(`${APP_PROTOCOL_ENTRY_URL}#chart`, target), true);
  assert.equal(isTrustedUiUrl(`${APP_PROTOCOL_ENTRY_URL}?view=desk`, target), true);

  // Reject other paths, other hosts, file:// URLs, and non-app schemes.
  assert.equal(isTrustedUiUrl(`${APP_PROTOCOL_ORIGIN}/other.html`, target), false);
  assert.equal(isTrustedUiUrl('kairos-app://evil/index.html', target), false);
  assert.equal(isTrustedUiUrl(pathToFileURL(distIndex).href, target), false);
  assert.equal(isTrustedUiUrl(pathToFileURL('/etc/passwd').href, target), false);
  assert.equal(isTrustedUiUrl('https://evil.example.com/', target), false);
  assert.equal(isTrustedUiUrl('http://127.0.0.1:5173/', target), false);
  assert.equal(isTrustedUiUrl('about:blank', target), false);
  assert.equal(isTrustedUiUrl('data:text/html,hi', target), false);
});

test('resolveAppAssetPath confines kairos-app://desk requests strictly inside distDir', () => {
  const distDir = path.resolve('/tmp/kairos/desktop/dist');
  assert.equal(
    resolveAppAssetPath('kairos-app://desk/', distDir),
    path.join(distDir, 'index.html'),
  );
  assert.equal(
    resolveAppAssetPath('kairos-app://desk/assets/app.js', distDir),
    path.join(distDir, 'assets', 'app.js'),
  );

  // Reject traversal, wrong scheme/host, credentials, and null bytes.
  assert.equal(resolveAppAssetPath('kairos-app://desk/../package.json', distDir), null);
  assert.equal(resolveAppAssetPath('kairos-app://desk/%2e%2e/package.json', distDir), null);
  assert.equal(resolveAppAssetPath('kairos-app://evil/index.html', distDir), null);
  assert.equal(resolveAppAssetPath('file:///etc/passwd', distDir), null);
  assert.equal(resolveAppAssetPath('kairos-app://user:pass@desk/index.html', distDir), null);
  assert.equal(resolveAppAssetPath('kairos-app://desk/index.html%00.js', distDir), null);
});

test('isTrustedUiUrl enforces exact origin in dev mode', () => {
  const distIndex = path.resolve('/tmp/kairos/desktop/dist/index.html');
  const target = createTrustedUiTarget({
    distIndexPath: distIndex,
    devUrl: 'http://127.0.0.1:5173',
    isPackaged: false,
  });

  assert.equal(target.mode, 'dev');
  assert.equal(isTrustedUiUrl('http://127.0.0.1:5173/', target), true);
  assert.equal(isTrustedUiUrl('http://127.0.0.1:5173/index.html?x=1', target), true);

  // Different port, host, or protocol must be rejected.
  assert.equal(isTrustedUiUrl('http://127.0.0.1:5174/', target), false);
  assert.equal(isTrustedUiUrl('https://127.0.0.1:5173/', target), false);
  assert.equal(isTrustedUiUrl('http://localhost:5173/', target), false);
  assert.equal(isTrustedUiUrl('https://evil.example.com/', target), false);
  assert.equal(isTrustedUiUrl(pathToFileURL(distIndex).href, target), false);
});

test('isTrustedIpcEvent allows only the trusted top-level mainWindow frame', () => {
  const distIndex = path.resolve('/tmp/kairos/desktop/dist/index.html');
  const trustedUrl = APP_PROTOCOL_ENTRY_URL;
  const target = createTrustedUiTarget({
    distIndexPath: distIndex,
    devUrl: undefined,
    isPackaged: true,
  });

  const mainFrame = { url: trustedUrl, parent: null };
  mainFrame.top = mainFrame;

  const webContents = { mainFrame };
  const mainWindow = {
    isDestroyed: () => false,
    webContents,
  };

  assert.equal(
    isTrustedIpcEvent({ sender: webContents, senderFrame: mainFrame }, { mainWindow, trustedTarget: target }),
    true,
  );

  // Missing senderFrame
  assert.equal(
    isTrustedIpcEvent({ sender: webContents, senderFrame: null }, { mainWindow, trustedTarget: target }),
    false,
  );

  // Subframe / iframe (parent != null)
  const iframe = { url: trustedUrl, parent: mainFrame, top: mainFrame };
  assert.equal(
    isTrustedIpcEvent({ sender: webContents, senderFrame: iframe }, { mainWindow, trustedTarget: target }),
    false,
  );

  // Untrusted origin on mainFrame
  const evilFrame = { url: 'https://evil.example.com/', parent: null };
  evilFrame.top = evilFrame;
  const evilWindow = { isDestroyed: () => false, webContents: { mainFrame: evilFrame } };
  assert.equal(
    isTrustedIpcEvent(
      { sender: evilWindow.webContents, senderFrame: evilFrame },
      { mainWindow: evilWindow, trustedTarget: target },
    ),
    false,
  );

  // Different webContents
  assert.equal(
    isTrustedIpcEvent({ sender: {}, senderFrame: mainFrame }, { mainWindow, trustedTarget: target }),
    false,
  );

  // Destroyed mainWindow
  const destroyedWindow = { isDestroyed: () => true, webContents };
  assert.equal(
    isTrustedIpcEvent(
      { sender: webContents, senderFrame: mainFrame },
      { mainWindow: destroyedWindow, trustedTarget: target },
    ),
    false,
  );
});

test('validateNotifyPayload accepts valid payloads and rejects non-strings or oversized fields', () => {
  assert.deepEqual(
    validateNotifyPayload({
      id: 'notice:1',
      title: 'BTC Breakout',
      body: 'RVOL 3.2x',
      symbol: 'BTC/USDT:USDT',
    }),
    {
      id: 'notice:1',
      title: 'BTC Breakout',
      body: 'RVOL 3.2x',
      symbol: 'BTC/USDT:USDT',
    },
  );

  // Optional fields omitted
  assert.deepEqual(validateNotifyPayload({ title: 'Alert' }), {
    id: undefined,
    title: 'Alert',
    body: '',
    symbol: undefined,
  });

  // Invalid root payloads
  assert.equal(validateNotifyPayload(null), null);
  assert.equal(validateNotifyPayload(undefined), null);
  assert.equal(validateNotifyPayload('string'), null);
  assert.equal(validateNotifyPayload([]), null);

  // Missing or empty title
  assert.equal(validateNotifyPayload({}), null);
  assert.equal(validateNotifyPayload({ title: '   ' }), null);

  // Non-string fields
  assert.equal(validateNotifyPayload({ title: 123 }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', body: { text: 'bad' } }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', id: 42 }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', symbol: ['BTC'] }), null);

  // Oversized fields
  assert.equal(validateNotifyPayload({ title: 'a'.repeat(NOTIFY_LIMITS.title + 1) }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', body: 'b'.repeat(NOTIFY_LIMITS.body + 1) }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', id: 'i'.repeat(NOTIFY_LIMITS.id + 1) }), null);
  assert.equal(validateNotifyPayload({ title: 'ok', symbol: 's'.repeat(NOTIFY_LIMITS.symbol + 1) }), null);

  // Boundary lengths succeed
  assert.ok(
    validateNotifyPayload({
      id: 'i'.repeat(NOTIFY_LIMITS.id),
      title: 't'.repeat(NOTIFY_LIMITS.title),
      body: 'b'.repeat(NOTIFY_LIMITS.body),
      symbol: 's'.repeat(NOTIFY_LIMITS.symbol),
    }),
  );
});

test('attachNavigationGuards blocks external navigations, redirects, popups, and webviews', () => {
  const listeners = new Map();
  let windowOpenHandler = null;
  const fakeWebContents = {
    on(eventName, fn) {
      const list = listeners.get(eventName) || [];
      list.push(fn);
      listeners.set(eventName, list);
    },
    setWindowOpenHandler(fn) {
      windowOpenHandler = fn;
    },
  };

  const allowed = (url) => url === 'http://127.0.0.1:5173/';
  attachNavigationGuards(fakeWebContents, allowed);
  // Idempotent on second call (does not duplicate listeners)
  attachNavigationGuards(fakeWebContents, allowed);

  assert.equal(listeners.get('will-navigate').length, 1);
  assert.equal(listeners.get('will-redirect').length, 1);
  assert.equal(listeners.get('will-attach-webview').length, 1);

  assert.deepEqual(windowOpenHandler({ url: 'https://evil.example.com' }), { action: 'deny' });
  assert.deepEqual(windowOpenHandler({ url: 'http://127.0.0.1:5173/' }), { action: 'deny' });

  let prevented = false;
  listeners.get('will-navigate')[0]({ preventDefault: () => { prevented = true; } }, 'https://evil.example.com');
  assert.equal(prevented, true);

  prevented = false;
  listeners.get('will-navigate')[0]({ preventDefault: () => { prevented = true; } }, 'http://127.0.0.1:5173/');
  assert.equal(prevented, false);

  prevented = false;
  listeners.get('will-redirect')[0]({ preventDefault: () => { prevented = true; } }, 'https://evil.example.com');
  assert.equal(prevented, true);

  prevented = false;
  listeners.get('will-attach-webview')[0]({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
});

test('configureSessionPermissions registers default-deny request and check handlers', () => {
  let reqHandler = null;
  let checkHandler = null;
  const fakeSession = {
    setPermissionRequestHandler(fn) {
      reqHandler = fn;
    },
    setPermissionCheckHandler(fn) {
      checkHandler = fn;
    },
  };

  configureSessionPermissions(fakeSession);

  assert.equal(typeof reqHandler, 'function');
  assert.equal(typeof checkHandler, 'function');

  let granted = null;
  reqHandler({}, 'media', (allowed) => {
    granted = allowed;
  });
  assert.equal(granted, false);
  assert.equal(checkHandler({}, 'notifications', 'https://example.com', {}), false);
});
