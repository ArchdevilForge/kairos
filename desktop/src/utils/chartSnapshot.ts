import type { ChartTheme } from './chartTheme';

export interface ComposeChartSnapshotOptions {
  chartCanvas: HTMLCanvasElement;
  overlayCanvas?: HTMLCanvasElement | null;
  symbol: string;
  timeframe: string;
  capturedAt?: Date;
  theme: Pick<ChartTheme, 'bgCanvas' | 'bgSurface' | 'borderHairline' | 'textPrimary' | 'textMuted' | 'accentBrand'>;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a local timestamp with timezone abbreviation or UTC offset for snapshot watermarks.
 */
export function formatSnapshotTimestamp(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());

  let tz = '';
  try {
    const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(date);
    tz = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch {
    tz = '';
  }
  if (!tz) {
    const offsetMin = -date.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    tz = `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }

  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} ${tz}`;
}

/**
 * Builds a filesystem-safe PNG filename for a chart snapshot.
 */
export function buildSnapshotFilename(
  symbol: string,
  timeframe: string,
  date: Date = new Date(),
): string {
  const cleanSym = (symbol || 'CHART')
    .replace(/:USDT$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'CHART';
  const cleanTf = (timeframe || 'tf').replace(/[^A-Za-z0-9_-]+/g, '') || 'tf';
  const stamp = [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    '-',
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join('');
  return `kairos-${cleanSym}-${cleanTf}-${stamp}.png`;
}

/**
 * Composites Lightweight Charts' screenshot canvas and the sibling drawing overlay canvas
 * onto a single offscreen canvas at device pixel ratio, adding a compact watermark footer.
 */
export function composeChartSnapshotCanvas(
  opts: ComposeChartSnapshotOptions,
): HTMLCanvasElement {
  const { chartCanvas, overlayCanvas, symbol, timeframe, theme } = opts;
  const capturedAt = opts.capturedAt ?? new Date();

  const srcW = chartCanvas.width;
  const srcH = chartCanvas.height;
  if (srcW <= 0 || srcH <= 0) {
    throw new Error('Chart canvas has zero dimensions');
  }

  const cssW = chartCanvas.clientWidth || (overlayCanvas?.clientWidth ?? 0);
  const dpr =
    cssW > 0
      ? Math.max(1, Math.min(4, srcW / cssW))
      : typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? Math.max(1, Math.min(4, window.devicePixelRatio))
        : 1;

  const footerCssH = 28;
  const footerPxH = Math.round(footerCssH * dpr);

  const out = document.createElement('canvas');
  out.width = srcW;
  out.height = srcH + footerPxH;

  const ctx = out.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire 2D canvas context');
  }

  // Base background fill in case chart canvas has transparent corners.
  ctx.fillStyle = theme.bgCanvas;
  ctx.fillRect(0, 0, out.width, out.height);

  // 1. Draw candles, volume, series markers, price lines, and primitives from takeScreenshot().
  ctx.drawImage(chartCanvas, 0, 0, srcW, srcH);

  // 2. Composite persisted drawings, rulers, replay cursors, and time annotations.
  if (overlayCanvas && overlayCanvas.width > 0 && overlayCanvas.height > 0) {
    ctx.drawImage(overlayCanvas, 0, 0, overlayCanvas.width, overlayCanvas.height, 0, 0, srcW, srcH);
  }

  // 3. Compact footer watermark with active symbol, timeframe, and local timestamp.
  ctx.fillStyle = theme.bgSurface;
  ctx.fillRect(0, srcH, srcW, footerPxH);

  ctx.fillStyle = theme.borderHairline;
  ctx.fillRect(0, srcH, srcW, Math.max(1, Math.round(dpr)));

  const padX = Math.round(12 * dpr);
  const centerY = srcH + Math.round(footerPxH / 2);
  const fontSize = Math.round(11 * dpr);

  ctx.textBaseline = 'middle';
  ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;

  const displaySymbol = (symbol || 'CHART').replace(/:USDT$/i, '');
  const leftBrand = 'KAIROS';
  const leftMeta = `  ${displaySymbol} · ${timeframe}`;

  ctx.textAlign = 'left';
  ctx.fillStyle = theme.accentBrand;
  ctx.fillText(leftBrand, padX, centerY);

  const brandWidth = ctx.measureText(leftBrand).width;
  ctx.fillStyle = theme.textPrimary;
  ctx.fillText(leftMeta, padX + brandWidth, centerY);

  ctx.textAlign = 'right';
  ctx.font = `500 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.fillStyle = theme.textMuted;
  ctx.fillText(formatSnapshotTimestamp(capturedAt), srcW - padX, centerY);

  return out;
}
