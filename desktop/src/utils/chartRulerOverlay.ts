import type { Time } from 'lightweight-charts';
import { t } from '../i18n';
import type { ChartDrawingItem, ChartDrawingPoint } from '../types/kairos';
import type { ChartTheme } from './chartTheme';
import { withAlpha } from './chartTheme';
import { fmtDateTimeWithSec, fmtDurationSec, fmtPrice } from './format';

export type RulerCorner = {
  time: Time;
  price: number;
  x: number;
  y: number;
  logical?: number;
};

export type RulerMeasure = {
  priceDelta: number;
  pricePct: number;
  bars: number;
  durationSec: number;
};

export type Point2D = { x: number; y: number };

export type DrawingVisualState = 'normal' | 'hover' | 'selected' | 'preview';
export type DrawingHitPart = 'p0' | 'p1' | 'p01' | 'p10' | 'body';

export interface DrawingHitResult {
  drawing: ChartDrawingItem;
  part: DrawingHitPart;
}

const HANDLE_HIT_RADIUS_PX = 10;
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function distToRay(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, ((px - x1) * dx + (py - y1) * dy) / lenSq);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function extendRayToBounds(a: Point2D, b: Point2D, width: number, height: number): Point2D {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 1e-3) return b;
  const span = Math.max(width, height, 1000) * 2 + Math.hypot(a.x, a.y);
  return {
    x: a.x + (dx / len) * span,
    y: a.y + (dy / len) * span,
  };
}

export function timeToUnixSec(t: Time): number | null {
  if (typeof t === 'number' && Number.isFinite(t)) return t;
  if (typeof t === 'object' && t && 'year' in t) {
    const { year, month, day } = t;
    return Math.floor(Date.UTC(year, month - 1, day) / 1000);
  }
  return null;
}

export function measureRuler(
  a: RulerCorner,
  b: RulerCorner,
  stepSec: number,
): RulerMeasure {
  const pa = a.price;
  const pb = b.price;
  const priceDelta = pb - pa;
  const pricePct = pa !== 0 ? (priceDelta / pa) * 100 : 0;
  const ta = timeToUnixSec(a.time);
  const tb = timeToUnixSec(b.time);
  let durationSec = 0;
  if (ta != null && tb != null) {
    durationSec = Math.abs(tb - ta);
  }
  let bars = 0;
  if (
    a.logical != null &&
    b.logical != null &&
    Number.isFinite(a.logical) &&
    Number.isFinite(b.logical)
  ) {
    bars = Math.round(Math.abs(b.logical - a.logical));
  } else if (stepSec > 0) {
    bars = Math.round(durationSec / stepSec);
  }
  return { priceDelta, pricePct, bars, durationSec };
}

export function syncOverlayCanvasSize(
  canvas: HTMLCanvasElement,
  container: HTMLElement,
): { width: number; height: number } {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const width = Math.max(1, container.clientWidth);
  const height = Math.max(1, container.clientHeight);
  const targetW = Math.floor(width * dpr);
  const targetH = Math.floor(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  return { width, height };
}

export function clearRulerCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  tipX: number,
  tipY: number,
  ux: number,
  uy: number,
  size = 5,
): void {
  const px = -uy;
  const py = ux;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - ux * size + px * (size * 0.55), tipY - uy * size + py * (size * 0.55));
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - ux * size - px * (size * 0.55), tipY - uy * size - py * (size * 0.55));
  ctx.stroke();
}

export function drawRulerOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  a: RulerCorner,
  b: RulerCorner,
  measure: RulerMeasure,
  theme: ChartTheme,
): void {
  const left = Math.min(a.x, b.x);
  const right = Math.max(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const bottom = Math.max(a.y, b.y);

  const isUp = measure.priceDelta >= 0;
  const tone = isUp ? theme.candleBull : theme.candleBear;

  ctx.save();
  ctx.fillStyle = withAlpha(tone, 0.14);
  ctx.strokeStyle = withAlpha(tone, 0.72);
  ctx.lineWidth = 1;
  ctx.fillRect(left, top, right - left, bottom - top);
  ctx.strokeRect(left, top, right - left, bottom - top);

  const midX = (a.x + b.x) / 2;
  const midY = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;

  // TradingView-style horizontal & vertical measurement cross-axes with arrowheads
  ctx.strokeStyle = tone;
  ctx.setLineDash([4, 3]);
  if (Math.abs(dx) >= 4) {
    ctx.beginPath();
    ctx.moveTo(a.x, midY);
    ctx.lineTo(b.x, midY);
    ctx.stroke();
    if (Math.abs(dx) >= 14) {
      ctx.setLineDash([]);
      drawArrowHead(ctx, b.x, midY, Math.sign(dx), 0);
      ctx.setLineDash([4, 3]);
    }
  }
  if (Math.abs(dy) >= 4) {
    ctx.beginPath();
    ctx.moveTo(midX, a.y);
    ctx.lineTo(midX, b.y);
    ctx.stroke();
    if (Math.abs(dy) >= 14) {
      ctx.setLineDash([]);
      drawArrowHead(ctx, midX, b.y, 0, Math.sign(dy));
    }
  }
  ctx.setLineDash([]);

  for (const pt of [a, b]) {
    ctx.fillStyle = theme.bgCanvas;
    ctx.strokeStyle = tone;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  const sign = isUp ? '+' : '-';
  const deltaText = `${sign}${fmtPrice(Math.abs(measure.priceDelta))}`;
  const pctText = `${isUp ? '+' : ''}${measure.pricePct.toFixed(2)}%`;
  const label = `${deltaText} (${pctText}) · ${t('chart.rulerBars', { count: measure.bars })} · ${fmtDurationSec(measure.durationSec)}`;

  ctx.font = `11px ${theme.fontMono}`;
  const padX = 8;
  const tw = ctx.measureText(label).width;
  const boxW = tw + padX * 2;
  const boxH = 20;
  const lx = Math.min(Math.max(4, left + 4), Math.max(4, width - boxW - 4));
  const ly = top > boxH + 6 ? top - boxH - 4 : Math.min(height - boxH - 4, bottom + 4);

  ctx.fillStyle = theme.bgElevated;
  ctx.strokeStyle = withAlpha(tone, 0.55);
  ctx.lineWidth = 1;
  ctx.fillRect(lx, ly, boxW, boxH);
  ctx.strokeRect(lx, ly, boxW, boxH);

  ctx.fillStyle = theme.textPrimary;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, lx + padX, ly + boxH / 2);
  ctx.restore();
}

function drawHandle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  strokeColor: string,
  theme: ChartTheme,
): void {
  ctx.fillStyle = theme.bgCanvas;
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.75;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(x, y, 4.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

export function drawPersistedDrawing(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  drawing: Pick<ChartDrawingItem, 'kind' | 'points' | 'label'>,
  mapPoint: (p: ChartDrawingPoint) => Point2D | null,
  priceToY: (price: number) => number | null,
  theme: ChartTheme,
  state: DrawingVisualState = 'normal',
  stepSec = 300,
): void {
  const isPreview = state === 'preview';
  const showHandles = state === 'hover' || state === 'selected' || isPreview;
  const strokeColor =
    state === 'selected' || isPreview
      ? theme.accentBrand
      : state === 'hover'
        ? theme.textPrimary
        : theme.accentInfo;

  ctx.save();

  if (drawing.kind === 'hline' && drawing.points.length >= 1) {
    const y = priceToY(drawing.points[0].price);
    if (y == null || !Number.isFinite(y)) {
      ctx.restore();
      return;
    }
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = state === 'selected' ? 2 : 1.35;
    ctx.setLineDash(isPreview ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();

    if (showHandles) {
      drawHandle(ctx, width * 0.5, y, strokeColor, theme);
    }

    const text = drawing.label
      ? `${drawing.label} ${fmtPrice(drawing.points[0].price)}`
      : fmtPrice(drawing.points[0].price);
    ctx.font = `10px ${theme.fontMono}`;
    const tw = ctx.measureText(text).width;
    const py = Math.max(2, y - 16);
    ctx.fillStyle = theme.bgElevated;
    ctx.fillRect(8, py, tw + 10, 14);
    ctx.fillStyle = strokeColor;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 13, py + 7);
    ctx.restore();
    return;
  }

  const pts = drawing.points.map(mapPoint);
  if (pts.length < 2 || !pts[0] || !pts[1]) {
    ctx.restore();
    return;
  }
  const [a, b] = pts;

  if (drawing.kind === 'ruler') {
    const aCorner: RulerCorner = {
      time: drawing.points[0].time as Time,
      price: drawing.points[0].price,
      x: a.x,
      y: a.y,
    };
    const bCorner: RulerCorner = {
      time: drawing.points[1].time as Time,
      price: drawing.points[1].price,
      x: b.x,
      y: b.y,
    };
    drawRulerOnCanvas(
      ctx,
      width,
      height,
      aCorner,
      bCorner,
      measureRuler(aCorner, bCorner, stepSec),
      theme,
    );
    if (showHandles) {
      drawHandle(ctx, a.x, a.y, theme.accentBrand, theme);
      drawHandle(ctx, b.x, b.y, theme.accentBrand, theme);
    }
    ctx.restore();
    return;
  }

  if (drawing.kind === 'trend' || drawing.kind === 'ray') {
    const endPt = drawing.kind === 'ray' ? extendRayToBounds(a, b, width, height) : b;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = state === 'selected' ? 2 : 1.5;
    ctx.setLineDash(isPreview ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(endPt.x, endPt.y);
    ctx.stroke();

    if (showHandles) {
      drawHandle(ctx, a.x, a.y, strokeColor, theme);
      drawHandle(ctx, b.x, b.y, strokeColor, theme);
    }
    ctx.restore();
    return;
  }

  if (drawing.kind === 'region') {
    const left = Math.min(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const rectW = Math.abs(b.x - a.x);
    const rectH = Math.abs(b.y - a.y);
    ctx.fillStyle = withAlpha(strokeColor, isPreview ? 0.14 : 0.1);
    ctx.fillRect(left, top, rectW, rectH);
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = state === 'selected' ? 1.75 : 1.25;
    ctx.setLineDash(isPreview ? [5, 4] : []);
    ctx.strokeRect(left, top, rectW, rectH);

    if (showHandles) {
      drawHandle(ctx, a.x, a.y, strokeColor, theme);
      drawHandle(ctx, b.x, b.y, strokeColor, theme);
      drawHandle(ctx, a.x, b.y, strokeColor, theme);
      drawHandle(ctx, b.x, a.y, strokeColor, theme);
    }
    ctx.restore();
    return;
  }

  if (drawing.kind === 'fib') {
    const p0Price = drawing.points[0].price;
    const p1Price = drawing.points[1].price;
    const diff = p1Price - p0Price;
    const xLeft = Math.min(a.x, b.x);
    const xRight = Math.max(a.x + 48, Math.max(a.x, b.x));

    // Anchor diagonal guide
    ctx.strokeStyle = withAlpha(strokeColor, 0.45);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    // Subtle shading for golden retracement zone (0.382 - 0.618)
    const y382 = priceToY(p1Price - diff * 0.382);
    const y618 = priceToY(p1Price - diff * 0.618);
    if (y382 != null && Number.isFinite(y382) && y618 != null && Number.isFinite(y618)) {
      const zoneTop = Math.min(y382, y618);
      const zoneH = Math.abs(y618 - y382);
      ctx.fillStyle = withAlpha(strokeColor, 0.08);
      ctx.fillRect(xLeft, zoneTop, xRight - xLeft, zoneH);
    }

    ctx.font = `10px ${theme.fontMono}`;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'right';
    ctx.lineWidth = state === 'selected' ? 1.5 : 1;
    for (const lv of FIB_LEVELS) {
      const lvPrice = p1Price - diff * lv;
      const ly = priceToY(lvPrice);
      if (ly == null || !Number.isFinite(ly)) continue;
      const isEdge = lv === 0 || lv === 0.5 || lv === 0.618 || lv === 1;
      ctx.strokeStyle = isEdge ? strokeColor : withAlpha(strokeColor, 0.65);
      ctx.setLineDash(isPreview || !isEdge ? [4, 3] : []);
      ctx.beginPath();
      ctx.moveTo(xLeft, ly);
      ctx.lineTo(xRight, ly);
      ctx.stroke();

      ctx.fillStyle = isEdge ? strokeColor : withAlpha(strokeColor, 0.82);
      ctx.fillText(`${lv} (${fmtPrice(lvPrice)})`, Math.min(width - 4, xRight) - 4, ly - 2);
    }
    ctx.textAlign = 'left';

    if (showHandles) {
      drawHandle(ctx, a.x, a.y, strokeColor, theme);
      drawHandle(ctx, b.x, b.y, strokeColor, theme);
    }
    ctx.restore();
    return;
  }

  ctx.restore();
}

function hitTestSingleDrawing(
  d: ChartDrawingItem,
  x: number,
  y: number,
  isSelected: boolean,
  mapPoint: (p: ChartDrawingPoint) => Point2D | null,
  priceToY: (price: number) => number | null,
  tolerancePx: number,
): DrawingHitPart | null {
  if (d.kind === 'hline' && d.points.length >= 1) {
    const ly = priceToY(d.points[0].price);
    return ly != null && Math.abs(y - ly) <= tolerancePx ? 'body' : null;
  }
  if (d.points.length < 2) return null;
  const a = mapPoint(d.points[0]);
  const b = mapPoint(d.points[1]);
  if (!a || !b) return null;

  if (Math.hypot(x - a.x, y - a.y) <= HANDLE_HIT_RADIUS_PX) return 'p0';
  if (Math.hypot(x - b.x, y - b.y) <= HANDLE_HIT_RADIUS_PX) return 'p1';

  if (d.kind === 'ruler' || d.kind === 'region') {
    if (Math.hypot(x - a.x, y - b.y) <= HANDLE_HIT_RADIUS_PX) return 'p01';
    if (Math.hypot(x - b.x, y - a.y) <= HANDLE_HIT_RADIUS_PX) return 'p10';
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const bottom = Math.max(a.y, b.y);
    if (
      x < left - tolerancePx ||
      x > right + tolerancePx ||
      y < top - tolerancePx ||
      y > bottom + tolerancePx
    ) {
      return null;
    }
    if (isSelected) return 'body';
    const nearHoriz = Math.abs(y - top) <= tolerancePx || Math.abs(y - bottom) <= tolerancePx;
    const nearVert = Math.abs(x - left) <= tolerancePx || Math.abs(x - right) <= tolerancePx;
    return nearHoriz || nearVert ? 'body' : null;
  }

  if (d.kind === 'trend') {
    return distToSegment(x, y, a.x, a.y, b.x, b.y) <= tolerancePx ? 'body' : null;
  }

  if (d.kind === 'ray') {
    return distToRay(x, y, a.x, a.y, b.x, b.y) <= tolerancePx ? 'body' : null;
  }

  if (d.kind === 'fib') {
    if (distToSegment(x, y, a.x, a.y, b.x, b.y) <= tolerancePx) return 'body';
    const xLeft = Math.min(a.x, b.x);
    const xRight = Math.max(a.x + 48, Math.max(a.x, b.x));
    if (x >= xLeft - tolerancePx && x <= xRight + tolerancePx) {
      const p0Price = d.points[0].price;
      const diff = d.points[1].price - p0Price;
      for (const lv of FIB_LEVELS) {
        const ly = priceToY(d.points[1].price - diff * lv);
        if (ly != null && Number.isFinite(ly) && Math.abs(y - ly) <= tolerancePx) {
          return 'body';
        }
      }
    }
    return null;
  }

  return null;
}

/** Hit-test persisted drawings and identify whether a corner/endpoint handle or body was hit. */
export function hitTestDrawingDetailed(
  x: number,
  y: number,
  _width: number,
  drawings: readonly ChartDrawingItem[],
  mapPoint: (p: ChartDrawingPoint) => Point2D | null,
  priceToY: (price: number) => number | null,
  selectedId: number | null = null,
  tolerancePx = 8,
): DrawingHitResult | null {
  if (selectedId != null) {
    const sel = drawings.find((d) => d.id === selectedId);
    if (sel) {
      const part = hitTestSingleDrawing(sel, x, y, true, mapPoint, priceToY, tolerancePx);
      if (part) return { drawing: sel, part };
    }
  }
  for (let i = drawings.length - 1; i >= 0; i -= 1) {
    const d = drawings[i];
    if (d.id === selectedId) continue;
    const part = hitTestSingleDrawing(d, x, y, false, mapPoint, priceToY, tolerancePx);
    if (part) return { drawing: d, part };
  }
  return null;
}

export function drawReplayCursor(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  x: number,
  cursorTs: number,
  theme: ChartTheme,
): void {
  if (!Number.isFinite(x)) return;
  ctx.save();
  ctx.strokeStyle = theme.accentBrand;
  ctx.lineWidth = 1.25;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x + 0.5, 0);
  ctx.lineTo(x + 0.5, height);
  ctx.stroke();
  ctx.setLineDash([]);

  const label = fmtDateTimeWithSec(cursorTs);
  ctx.font = `11px ${theme.fontMono}`;
  const tw = ctx.measureText(label).width;
  const pillW = tw + 14;
  const pillH = 18;
  const lx = Math.min(Math.max(4, x - pillW / 2), Math.max(4, width - pillW - 4));
  const ly = Math.max(4, height - pillH - 4);

  ctx.fillStyle = theme.accentBrand;
  ctx.fillRect(lx, ly, pillW, pillH);
  ctx.fillStyle = theme.bgCanvas;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, lx + 7, ly + pillH / 2);
  ctx.restore();
}

export function drawPriceDragPreview(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  title: string,
  price: number,
  color: string,
  theme: ChartTheme,
  referencePrice?: number | null,
  alpha = 1,
): void {
  if (!Number.isFinite(y)) return;
  ctx.save();
  if (alpha < 1) {
    ctx.globalAlpha = alpha;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = alpha < 1 ? 1 : 1.5;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.moveTo(0, y + 0.5);
  ctx.lineTo(width, y + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  const pct =
    referencePrice != null && Number.isFinite(referencePrice) && referencePrice > 0
      ? ((price - referencePrice) / referencePrice) * 100
      : null;
  const pctStr =
    pct != null && Number.isFinite(pct)
      ? ` (${pct > 0 ? '+' : ''}${pct.toFixed(2)}%)`
      : '';
  const label = `${title} ${fmtPrice(price)}${pctStr}`;
  ctx.font = `11px ${theme.fontMono}`;
  const tw = ctx.measureText(label).width;
  const boxW = tw + 14;
  const boxH = 18;
  const ly = Math.max(4, y - boxH / 2);

  ctx.fillStyle = theme.bgElevated;
  ctx.strokeStyle = color;
  ctx.fillRect(8, ly, boxW, boxH);
  ctx.strokeRect(8, ly, boxW, boxH);
  ctx.fillStyle = theme.textPrimary;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 15, ly + boxH / 2);
  ctx.restore();
}

export interface TimeAnnotationRenderSpec {
  x: number;
  title: string;
  tone: 'info' | 'warn' | 'bear' | 'bull';
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/** Draw historical key-event vertical markers and compact non-overlapping pills near top of plot. */
export function drawTimeAnnotations(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  items: readonly TimeAnnotationRenderSpec[],
  theme: ChartTheme,
): void {
  if (items.length === 0 || width <= 0 || height <= 0) return;
  const sorted = [...items]
    .filter((item) => Number.isFinite(item.x) && item.x >= 0 && item.x <= width)
    .sort((a, b) => a.x - b.x);
  if (sorted.length === 0) return;

  ctx.save();
  ctx.font = `10px ${theme.fontMono}`;
  const rowRightEdges = [-Infinity, -Infinity, -Infinity];
  const pillH = 16;

  for (const item of sorted) {
    const toneColor =
      item.tone === 'bear'
        ? theme.candleBear
        : item.tone === 'bull'
          ? theme.candleBull
          : item.tone === 'warn'
            ? theme.stateWarn
            : theme.accentInfo;

    const shortTitle =
      item.title.length > 14 ? `${item.title.slice(0, 13)}…` : item.title;
    const tw = ctx.measureText(shortTitle).width;
    const pillW = Math.min(Math.max(32, tw + 12), Math.max(32, width - 8));
    const lx = Math.min(Math.max(4, item.x - pillW / 2), Math.max(4, width - pillW - 4));

    let rowIdx = 0;
    for (let r = 0; r < rowRightEdges.length; r += 1) {
      if (lx > rowRightEdges[r] + 4) {
        rowIdx = r;
        break;
      }
      if (r === rowRightEdges.length - 1) {
        rowIdx = r;
      }
    }
    rowRightEdges[rowIdx] = Math.max(rowRightEdges[rowIdx], lx + pillW);
    const ly = 6 + rowIdx * (pillH + 3);

    // Subtle vertical event line from pill down to bottom of pane
    ctx.strokeStyle = withAlpha(toneColor, 0.45);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(item.x + 0.5, ly + pillH);
    ctx.lineTo(item.x + 0.5, height);
    ctx.stroke();

    // Compact tag pill
    ctx.setLineDash([]);
    ctx.fillStyle = withAlpha(theme.bgElevated, 0.92);
    ctx.strokeStyle = withAlpha(toneColor, 0.72);
    ctx.lineWidth = 1;
    drawRoundedRectPath(ctx, lx, ly, pillW, pillH, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = toneColor;
    ctx.textBaseline = 'middle';
    ctx.fillText(shortTitle, lx + 6, ly + pillH / 2);
  }
  ctx.restore();
}
