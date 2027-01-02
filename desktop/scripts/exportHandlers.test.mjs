import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  handleCopyImageToClipboard,
  handleOpenJsonFile,
  handleSaveFile,
} from '../electron/exportHandlers.mjs';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

test('handleCopyImageToClipboard writes decoded PNG image to clipboard', async () => {
  let writtenImg = null;
  const fakeImg = { isEmpty: () => false, tag: 'png' };
  const res = await handleCopyImageToClipboard(TINY_PNG_DATA_URL, {
    nativeImage: {
      createFromDataURL: (url) => {
        assert.equal(url, TINY_PNG_DATA_URL);
        return fakeImg;
      },
    },
    clipboard: {
      writeImage: (img) => {
        writtenImg = img;
      },
    },
  });
  assert.deepEqual(res, { ok: true });
  assert.equal(writtenImg, fakeImg);
});

test('handleCopyImageToClipboard rejects malformed or empty data URL', async () => {
  const badPrefix = await handleCopyImageToClipboard('not-a-png', {
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
    clipboard: { writeImage: () => {} },
  });
  assert.equal(badPrefix.ok, false);

  const emptyImg = await handleCopyImageToClipboard(TINY_PNG_DATA_URL, {
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
    clipboard: { writeImage: () => {} },
  });
  assert.equal(emptyImg.ok, false);
});

test('handleSaveFile writes UTF-8 CSV and base64 PNG files and handles cancel', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kairos-ipc-test-'));
  try {
    const csvPath = path.join(tmpDir, 'trades.csv');
    const csvRes = await handleSaveFile(
      { defaultName: 'trades.csv', content: '\uFEFFa,b\r\n1,2\r\n', encoding: 'utf8' },
      {
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: csvPath }) },
      },
    );
    assert.deepEqual(csvRes, { saved: true, canceled: false, filePath: csvPath });
    assert.equal(await fs.readFile(csvPath, 'utf8'), '\uFEFFa,b\r\n1,2\r\n');

    const pngPath = path.join(tmpDir, 'chart.png');
    const pngRes = await handleSaveFile(
      { defaultName: 'chart.png', content: TINY_PNG_DATA_URL, encoding: 'base64' },
      {
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: pngPath }) },
      },
    );
    assert.deepEqual(pngRes, { saved: true, canceled: false, filePath: pngPath });
    const bytes = await fs.readFile(pngPath);
    assert.equal(bytes.subarray(0, 4).toString('hex'), '89504e47');

    const canceledRes = await handleSaveFile(
      { defaultName: 'trades.csv', content: 'x', encoding: 'utf8' },
      {
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
      },
    );
    assert.deepEqual(canceledRes, { saved: false, canceled: true });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('handleOpenJsonFile reads chosen JSON file and handles cancellation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kairos-ipc-open-'));
  try {
    const jsonPath = path.join(tmpDir, 'backup.kairos-backup.json');
    await fs.writeFile(jsonPath, '{"schema_version":1}', 'utf8');

    const okRes = await handleOpenJsonFile(
      {},
      {
        dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [jsonPath] }) },
      },
    );
    assert.deepEqual(okRes, {
      canceled: false,
      filePath: jsonPath,
      content: '{"schema_version":1}',
    });

    const cancelRes = await handleOpenJsonFile(
      {},
      {
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      },
    );
    assert.deepEqual(cancelRes, { canceled: true });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
