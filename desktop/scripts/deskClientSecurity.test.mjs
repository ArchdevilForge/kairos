import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_URL_STORAGE_KEY,
  LEGACY_TOKEN_STORAGE_KEY,
  WS_URL_STORAGE_KEY,
  resolveEnvironmentEndpoints,
  scrubSensitiveSearchParams,
  validateLoopbackHttpUrl,
  validateLoopbackUrl,
  validateLoopbackWsUrl,
} from '../src/utils/deskUrl.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');

function createMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    has(key) {
      return map.has(key);
    },
  };
}

test('validateLoopbackUrl allows only 127.0.0.1, localhost, and [::1] for http/https/ws/wss', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:9530/'), 'http://127.0.0.1:9530');
  assert.equal(validateLoopbackUrl('https://localhost:9530'), 'https://localhost:9530');
  assert.equal(validateLoopbackUrl('http://[::1]:9530/'), 'http://[::1]:9530');
  assert.equal(
    validateLoopbackUrl('ws://127.0.0.1:9530/api/v1/ws'),
    'ws://127.0.0.1:9530/api/v1/ws',
  );
  assert.equal(
    validateLoopbackUrl('wss://localhost:9530/api/v1/ws'),
    'wss://localhost:9530/api/v1/ws',
  );
  assert.equal(validateLoopbackUrl('ws://[::1]:9530/api/v1/ws'), 'ws://[::1]:9530/api/v1/ws');

  assert.equal(validateLoopbackHttpUrl('http://127.0.0.1:9530'), 'http://127.0.0.1:9530');
  assert.equal(validateLoopbackHttpUrl('ws://127.0.0.1:9530/api/v1/ws'), null);
  assert.equal(
    validateLoopbackWsUrl('ws://127.0.0.1:9530/api/v1/ws'),
    'ws://127.0.0.1:9530/api/v1/ws',
  );
  assert.equal(validateLoopbackWsUrl('http://127.0.0.1:9530'), null);
});

test('validateLoopbackUrl rejects remote hosts, suffix spoofing, credentials, query strings, and non-loopback schemes', () => {
  const invalid = [
    'https://evil.example.com',
    'http://127.0.0.1.evil.com:9530',
    'http://localhost.evil.com:9530',
    'http://192.168.1.5:9530',
    'http://0.0.0.0:9530',
    'ws://attacker.example.com/api/v1/ws',
    'http://user:pass@127.0.0.1:9530',
    'ws://127.0.0.1:9530/api/v1/ws?token=leak',
    'http://127.0.0.1:9530/#frag',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not-a-url',
    '',
    '   ',
    null,
    undefined,
  ];
  for (const candidate of invalid) {
    assert.equal(
      validateLoopbackUrl(candidate),
      null,
      `expected ${String(candidate)} to be rejected`,
    );
  }
});

test('scrubSensitiveSearchParams strips token, api, and ws while preserving other query params and hash', () => {
  const replaced = [];
  const win = {
    location: {
      pathname: '/desk',
      search:
        '?view=watch&token=secret123&api=http%3A%2F%2F127.0.0.1%3A9530&ws=ws%3A%2F%2F127.0.0.1%3A9530%2Fapi%2Fv1%2Fws&tab=1',
      hash: '#chart',
    },
    history: {
      state: { from: 'test' },
      replaceState(state, unused, url) {
        replaced.push({ state, unused, url });
      },
    },
  };

  const extracted = scrubSensitiveSearchParams(win);
  assert.deepEqual(extracted, {
    token: 'secret123',
    api: 'http://127.0.0.1:9530',
    ws: 'ws://127.0.0.1:9530/api/v1/ws',
  });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].url, '/desk?view=watch&tab=1#chart');
});

test('resolveEnvironmentEndpoints removes legacy kairos.desk.token and never reads token from localStorage', () => {
  const storage = createMockStorage({
    [LEGACY_TOKEN_STORAGE_KEY]: 'stale-persisted-token',
    [API_URL_STORAGE_KEY]: 'http://127.0.0.1:9530/',
    [WS_URL_STORAGE_KEY]: 'ws://[::1]:9530/api/v1/ws',
  });

  const win = {
    location: { pathname: '/', search: '', hash: '' },
    history: { state: null, replaceState() {} },
    localStorage: storage,
  };

  const resolved = resolveEnvironmentEndpoints(win);
  assert.equal(
    storage.has(LEGACY_TOKEN_STORAGE_KEY),
    false,
    'legacy token must be removed on startup',
  );
  assert.equal(resolved.token, '', 'token must not be read from localStorage');
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:9530');
  assert.equal(resolved.wsUrl, 'ws://[::1]:9530/api/v1/ws');
});

test('resolveEnvironmentEndpoints drops non-loopback api/ws URLs from query or localStorage', () => {
  const storage = createMockStorage({
    [API_URL_STORAGE_KEY]: 'https://evil.example.com',
    [WS_URL_STORAGE_KEY]: 'wss://evil.example.com/ws',
  });

  const replaced = [];
  const win = {
    location: {
      pathname: '/',
      search: '?token=mem-only-tok&api=https://attacker.test&ws=wss://attacker.test/ws',
      hash: '',
    },
    history: {
      state: null,
      replaceState(_s, _u, url) {
        replaced.push(url);
      },
    },
    localStorage: storage,
  };

  const resolved = resolveEnvironmentEndpoints(win);
  assert.equal(resolved.token, 'mem-only-tok');
  assert.equal(resolved.baseUrl, '');
  assert.equal(resolved.wsUrl, '');
  assert.deepEqual(replaced, ['/']);
});

test('deskClient.ts and electron/main.mjs do not append ?token= to WebSocket URLs or persist kairos.desk.token', () => {
  const deskClientSrc = fs.readFileSync(
    path.join(DESKTOP_ROOT, 'src/services/deskClient.ts'),
    'utf8',
  );
  const mainSrc = fs.readFileSync(path.join(DESKTOP_ROOT, 'electron/main.mjs'), 'utf8');
  const appSrc = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/App.tsx'), 'utf8');

  assert.equal(deskClientSrc.includes('token=${encodeURIComponent'), false);
  assert.equal(mainSrc.includes('token=${encodeURIComponent'), false);
  assert.equal(appSrc.includes("localStorage.setItem('kairos.desk.token'"), false);
  assert.equal(deskClientSrc.includes("localStorage.getItem('kairos.desk.token'"), false);
});
