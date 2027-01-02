import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, verifyPackagedResources } from './smoke-package.mjs';

function makeTempResourcesDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-smoke-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutableStub(filePath, scriptBody) {
  fs.writeFileSync(filePath, scriptBody, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

test('parseArgs parses --resources-dir and --bin-name and rejects invalid flags', () => {
  const parsed = parseArgs([
    '--resources-dir',
    'desktop/release/linux-unpacked/resources',
    '--bin-name',
    'kairosd',
  ]);
  assert.equal(parsed.resourcesDir, 'desktop/release/linux-unpacked/resources');
  assert.equal(parsed.binName, 'kairosd');

  assert.throws(() => parseArgs([]), /Missing required argument: --resources-dir/);
  assert.throws(() => parseArgs(['--unknown', 'value']), /Unknown or incomplete argument/);
});

test('verifyPackagedResources passes when kairosd -h exits 0 and config example exists', (t) => {
  const resourcesDir = makeTempResourcesDir(t);
  const binPath = path.join(resourcesDir, 'kairosd');
  writeExecutableStub(
    binPath,
    '#!/bin/sh\necho "Usage of kairosd:" >&2\necho "  -config string" >&2\necho "  -desk-listen string" >&2\nexit 0\n',
  );
  fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(resourcesDir, 'config', 'config.yaml.example'),
    'exchanges:\n  primary: binance\n',
  );

  const result = verifyPackagedResources({ resourcesDir, binName: 'kairosd' });
  assert.equal(result.binPath, binPath);
  assert.equal(result.configExamplePath, path.join(resourcesDir, 'config', 'config.yaml.example'));
  assert.ok(result.configBytes > 0);
});

test('verifyPackagedResources fails when resources directory is missing', () => {
  assert.throws(
    () =>
      verifyPackagedResources({
        resourcesDir: '/nonexistent/kairos-resources',
        binName: 'kairosd',
      }),
    /Packaged resources directory not found/,
  );
});

test('verifyPackagedResources fails when kairosd binary is missing', (t) => {
  const resourcesDir = makeTempResourcesDir(t);
  fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'config', 'config.yaml.example'), 'exchanges:\n');

  assert.throws(
    () => verifyPackagedResources({ resourcesDir, binName: 'kairosd' }),
    /Bundled kairosd binary not found/,
  );
});

test('verifyPackagedResources fails when config/config.yaml.example is missing or empty', (t) => {
  const resourcesDir = makeTempResourcesDir(t);
  const binPath = path.join(resourcesDir, 'kairosd');
  writeExecutableStub(binPath, '#!/bin/sh\necho "-config -desk-listen" >&2\nexit 0\n');

  assert.throws(
    () => verifyPackagedResources({ resourcesDir, binName: 'kairosd' }),
    /Bundled config example not found/,
  );

  fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'config', 'config.yaml.example'), '');
  assert.throws(
    () => verifyPackagedResources({ resourcesDir, binName: 'kairosd' }),
    /Bundled config example is empty/,
  );
});

test('verifyPackagedResources fails when kairosd -h exits non-zero or lacks expected flags', (t) => {
  const resourcesDir = makeTempResourcesDir(t);
  const binPath = path.join(resourcesDir, 'kairosd');
  fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'config', 'config.yaml.example'), 'exchanges:\n');

  writeExecutableStub(binPath, '#!/bin/sh\necho "boom" >&2\nexit 2\n');
  assert.throws(
    () => verifyPackagedResources({ resourcesDir, binName: 'kairosd' }),
    /Expected .* -h to exit 0, got status=2/,
  );

  writeExecutableStub(binPath, '#!/bin/sh\necho "unrelated help" >&2\nexit 0\n');
  assert.throws(
    () => verifyPackagedResources({ resourcesDir, binName: 'kairosd' }),
    /did not include expected flag '-config'/,
  );
});
