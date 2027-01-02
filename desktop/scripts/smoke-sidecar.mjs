import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

const READY_TIMEOUT_MS = 20_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

function buildKairosd(tmpDir) {
  if (process.env.KAIROSD_BIN && fs.existsSync(process.env.KAIROSD_BIN)) {
    return process.env.KAIROSD_BIN;
  }
  const exe = process.platform === 'win32' ? 'kairosd.exe' : 'kairosd';
  const outBin = path.join(tmpDir, exe);
  execFileSync('go', ['build', '-o', outBin, './cmd/kairosd'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  return outBin;
}

function startSidecar(binPath, cfgPath, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      binPath,
      ['--desk-listen', '127.0.0.1:0', '--config', cfgPath],
      {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: cwd,
          XDG_CONFIG_HOME: cwd,
        },
      },
    );

    let settled = false;
    let stderrBuf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGKILL');
        reject(new Error(`Timed out after ${READY_TIMEOUT_MS}ms waiting for KAIROSD_DESK_READY.\nstderr:\n${stderrBuf}`));
      }
    }, READY_TIMEOUT_MS);

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!settled && trimmed.startsWith('KAIROSD_DESK_READY ')) {
        try {
          const raw = trimmed.slice('KAIROSD_DESK_READY '.length);
          const parsed = JSON.parse(raw);
          settled = true;
          clearTimeout(timer);
          resolve({ proc, ready: parsed });
        } catch (err) {
          settled = true;
          clearTimeout(timer);
          proc.kill('SIGKILL');
          reject(new Error(`Invalid KAIROSD_DESK_READY JSON: ${err.message} (line=${line})`));
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    proc.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`kairosd exited before KAIROSD_DESK_READY (code=${code}, signal=${signal})\nstderr:\n${stderrBuf}`));
      }
    });
  });
}

async function fetchJSON(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  return { status: res.status, body };
}

function testWebSocketSubscribe(wsUrl, ticket) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, ['kairos-desk.v1', `kairos-ticket.${ticket}`]);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('Timed out waiting for WS subscribed response'));
    }, 5_000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', subs: [{ symbol: 'BTCUSDT', tfs: [] }] }));
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === 'subscribed') {
          clearTimeout(timer);
          assert.equal(msg.symbol, 'BTC/USDT:USDT', `expected canonical symbol, got ${msg.symbol}`);
          assert.ok(Array.isArray(msg.tfs), 'subscribed.tfs must be an array');
          assert.ok(Array.isArray(msg.subs) && msg.subs.length === 1, 'subscribed.subs must contain 1 entry');
          assert.equal(msg.subs[0].symbol, 'BTC/USDT:USDT');
          ws.close();
          resolve(msg);
        }
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error: ${err?.message || 'unknown'}`));
    };
  });
}

function waitForCleanShutdown(proc) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`kairosd did not exit within ${SHUTDOWN_TIMEOUT_MS}ms after SIGTERM`));
    }, SHUTDOWN_TIMEOUT_MS);

    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`kairosd exited uncleanly after SIGTERM (code=${code}, signal=${signal})`));
      }
    });

    proc.kill('SIGTERM');
  });
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-sidecar-smoke-'));
  let proc = null;
  try {
    const binPath = buildKairosd(tmpDir);
    const cfgPath = path.join(tmpDir, 'empty-config.yaml');
    fs.writeFileSync(cfgPath, '', 'utf8');

    const started = await startSidecar(binPath, cfgPath, tmpDir);
    proc = started.proc;
    const { url, ws_url: wsUrl, token } = started.ready;

    assert.equal(typeof url, 'string');
    assert.ok(url.startsWith('http://127.0.0.1:'), `unexpected url: ${url}`);
    assert.equal(typeof wsUrl, 'string');
    assert.ok(wsUrl.startsWith('ws://127.0.0.1:') && wsUrl.endsWith('/api/v1/ws'), `unexpected ws_url: ${wsUrl}`);
    assert.equal(typeof token, 'string');
    assert.ok(token.length >= 16, `unexpected token length: ${token.length}`);

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. GET /api/v1/health (requires Bearer auth)
    const unauthHealth = await fetchJSON(`${url}/api/v1/health`);
    assert.equal(unauthHealth.status, 401);

    const health = await fetchJSON(`${url}/api/v1/health`, { headers: authHeaders });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(typeof health.body.ts, 'number');

    // 2. Auth enforcement + GET /api/v1/bootstrap
    const unauth = await fetchJSON(`${url}/api/v1/bootstrap`);
    assert.equal(unauth.status, 401);

    const bootstrap = await fetchJSON(`${url}/api/v1/bootstrap`, { headers: authHeaders });
    assert.equal(bootstrap.status, 200);
    assert.ok(bootstrap.body.status && typeof bootstrap.body.status.exchange === 'string');
    assert.ok(Array.isArray(bootstrap.body.tickets));
    assert.ok(Array.isArray(bootstrap.body.open_positions));

    // 3. /api/v1/drawings CRUD
    const created = await fetchJSON(`${url}/api/v1/drawings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        symbol: 'BTCUSDT',
        kind: 'hline',
        points: [{ time: 1700000000, price: 65000 }],
        label: 'Smoke Test Line',
      }),
    });
    assert.equal(created.status, 201);
    assert.ok(created.body.id > 0);
    assert.equal(created.body.symbol, 'BTC/USDT:USDT');

    const listed = await fetchJSON(`${url}/api/v1/drawings?symbol=BTCUSDT`, { headers: authHeaders });
    assert.equal(listed.status, 200);
    assert.ok(Array.isArray(listed.body) && listed.body.some((d) => d.id === created.body.id));

    const updated = await fetchJSON(`${url}/api/v1/drawings/${created.body.id}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        points: [{ time: 1700000000, price: 65500 }],
        label: 'Updated Smoke Line',
      }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.label, 'Updated Smoke Line');

    const deleted = await fetch(`${url}/api/v1/drawings/${created.body.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(deleted.status, 204);

    // 4. POST /api/v1/ws/ticket + /api/v1/ws subscribe handshake
    const ticketRes = await fetchJSON(`${url}/api/v1/ws/ticket`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(ticketRes.status, 200);
    assert.equal(typeof ticketRes.body.ticket, 'string');
    assert.ok(ticketRes.body.ticket.length >= 16, 'unexpected ws ticket');

    await testWebSocketSubscribe(wsUrl, ticketRes.body.ticket);

    // 5. Clean SIGTERM shutdown
    await waitForCleanShutdown(proc);
    proc = null;

    console.log(
      `smoke-sidecar OK: KAIROSD_DESK_READY handshake, /health, /bootstrap, /drawings CRUD, /ws subscribe, and SIGTERM exit verified.`,
    );
  } finally {
    if (proc && proc.exitCode === null) {
      proc.kill('SIGKILL');
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('smoke-sidecar FAILED:', err);
  process.exit(1);
});
