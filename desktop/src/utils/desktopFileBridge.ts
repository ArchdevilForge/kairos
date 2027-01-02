import type {
  CopyImageResult,
  OpenJsonFileOptions,
  OpenJsonFileResult,
  SaveFileOptions,
  SaveFileResult,
} from '../types/kairos';

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const clean = base64.replace(/^data:[^;]+;base64,/i, '');
  const binary = atob(clean);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Copies a PNG data URL to the system clipboard via Electron IPC when available,
 * falling back to the Web Clipboard API (`ClipboardItem`) in browser mode.
 */
export async function copyPngDataUrlToClipboard(dataUrl: string): Promise<CopyImageResult> {
  if (typeof window !== 'undefined' && window.kairosDesktop?.copyImageToClipboard) {
    return window.kairosDesktop.copyImageToClipboard(dataUrl);
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const bytes = base64ToUint8Array(dataUrl);
      const blob = new Blob([bytes], { type: 'image/png' });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Clipboard image write failed',
      };
    }
  }

  return { ok: false, error: 'Clipboard image copy is not supported in this environment' };
}

/**
 * Saves text or base64 binary content using the Electron native save dialog when available,
 * falling back to a browser Blob download otherwise.
 */
export async function saveDesktopFile(options: SaveFileOptions): Promise<SaveFileResult> {
  if (typeof window !== 'undefined' && window.kairosDesktop?.saveFile) {
    return window.kairosDesktop.saveFile(options);
  }

  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return { saved: false, canceled: false, error: 'File download unavailable in this environment' };
  }

  try {
    const encoding = options.encoding ?? 'utf8';
    const blob =
      encoding === 'base64'
        ? new Blob([base64ToUint8Array(options.content)], {
            type: options.mimeType || 'application/octet-stream',
          })
        : new Blob([options.content], {
            type: options.mimeType || 'text/plain;charset=utf-8',
          });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = options.defaultName || 'export.txt';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { saved: true, canceled: false, filePath: options.defaultName };
  } catch (err) {
    return {
      saved: false,
      canceled: false,
      error: err instanceof Error ? err.message : 'Browser file download failed',
    };
  }
}

/**
 * Opens a JSON file using the Electron native file picker when available,
 * falling back to a hidden `<input type="file" accept=".json">` in browser mode.
 */
export async function openDesktopJsonFile(
  options?: OpenJsonFileOptions,
): Promise<OpenJsonFileResult> {
  if (typeof window !== 'undefined' && window.kairosDesktop?.openJsonFile) {
    return window.kairosDesktop.openJsonFile(options);
  }

  if (typeof document === 'undefined') {
    return { canceled: true, error: 'File picker unavailable in this environment' };
  }

  return new Promise<OpenJsonFileResult>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';

    let settled = false;
    const finish = (result: OpenJsonFileResult) => {
      if (settled) return;
      settled = true;
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
      resolve(result);
    };

    input.addEventListener('cancel', () => finish({ canceled: true }));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) {
        finish({ canceled: true });
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        finish({
          canceled: false,
          filePath: file.name,
          content: typeof reader.result === 'string' ? reader.result : '',
        });
      };
      reader.onerror = () => {
        finish({
          canceled: false,
          error: reader.error?.message || 'Failed to read selected file',
        });
      };
      reader.readAsText(file, 'utf-8');
    });

    document.body.appendChild(input);
    input.click();
  });
}
