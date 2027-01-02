import fs from 'node:fs/promises';

const DATA_URL_PNG_PREFIX = /^data:image\/png;base64,/i;

/**
 * Copies a PNG data URL onto the OS clipboard via Electron nativeImage + clipboard.
 */
export async function handleCopyImageToClipboard(dataUrl, deps) {
  if (typeof dataUrl !== 'string' || !DATA_URL_PNG_PREFIX.test(dataUrl.trim())) {
    return { ok: false, error: 'Invalid PNG data URL' };
  }
  const { clipboard, nativeImage } = deps;
  const img = nativeImage.createFromDataURL(dataUrl.trim());
  if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) {
    return { ok: false, error: 'Failed to decode PNG image' };
  }
  clipboard.writeImage(img);
  return { ok: true };
}

/**
 * Prompts a native save dialog and writes either UTF-8 text or base64 binary data.
 */
export async function handleSaveFile(options, deps) {
  if (!options || typeof options !== 'object') {
    return { saved: false, canceled: false, error: 'Missing save options' };
  }
  const {
    defaultName = 'export.txt',
    content = '',
    encoding = 'utf8',
    filters,
    title,
  } = options;

  if (typeof content !== 'string') {
    return { saved: false, canceled: false, error: 'File content must be a string' };
  }
  if (encoding !== 'utf8' && encoding !== 'base64') {
    return { saved: false, canceled: false, error: `Unsupported encoding: ${encoding}` };
  }

  const { dialog, fsPromises = fs, browserWindow = null } = deps;
  const dialogOptions = {
    title: title || 'Save file',
    defaultPath: String(defaultName || 'export.txt'),
    ...(Array.isArray(filters) && filters.length > 0 ? { filters } : {}),
  };

  const res = browserWindow
    ? await dialog.showSaveDialog(browserWindow, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);

  if (!res || res.canceled || !res.filePath) {
    return { saved: false, canceled: true };
  }

  if (encoding === 'base64') {
    const cleanBase64 = content.replace(/^data:[^;]+;base64,/i, '');
    const buf = Buffer.from(cleanBase64, 'base64');
    await fsPromises.writeFile(res.filePath, buf);
  } else {
    await fsPromises.writeFile(res.filePath, content, 'utf8');
  }

  return { saved: true, canceled: false, filePath: res.filePath };
}

/**
 * Prompts a native open dialog filtered to JSON files and reads the chosen file as UTF-8 text.
 */
export async function handleOpenJsonFile(options, deps) {
  const { dialog, fsPromises = fs, browserWindow = null } = deps;
  const dialogOptions = {
    title: options?.title || 'Open Kairos Backup JSON',
    properties: ['openFile'],
    filters: options?.filters || [
      { name: 'Kairos Backup / JSON', extensions: ['json'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  };

  const res = browserWindow
    ? await dialog.showOpenDialog(browserWindow, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions);

  if (!res || res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
    return { canceled: true };
  }

  const filePath = res.filePaths[0];
  const content = await fsPromises.readFile(filePath, 'utf8');
  return { canceled: false, filePath, content };
}
