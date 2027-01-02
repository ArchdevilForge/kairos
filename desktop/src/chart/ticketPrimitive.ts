import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  Time,
} from 'lightweight-charts';
import type { CycleDirection } from '../types/kairos';
import { type ChartTheme, readChartTheme, withAlpha } from '../utils/chartTheme';
import { fmtPrice } from '../utils/format';
import type { SmcOverlayData } from '../utils/smc';

type DrawTarget = Parameters<IPrimitivePaneRenderer['draw']>[0];

export interface TradeSegmentSpec {
  entryBarTime: number;
  entryPrice: number;
  exitBarTime?: number | null;
  exitPrice?: number | null;
  profitable?: boolean;
  side?: 'long' | 'short';
  roiPct?: number | null;
  entryLabel?: string;
  exitLabel?: string;
}

export interface BackgroundTradeSegmentSpec {
  id: string;
  entryBarTime: number;
  entryPrice: number;
  exitBarTime?: number | null;
  exitPrice?: number | null;
  profitable?: boolean;
  side: 'long' | 'short';
  roiPct?: number | null;
  leverage?: number | null;
  realizedPnl?: number | null;
  entryLabel?: string;
  exitLabel?: string;
}

interface PillBox {
  x: number;
  y: number;
  w: number;
  h: number;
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
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function computePillBox(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  anchorY: number,
  label: string,
  placeAbove: boolean,
  opts: {
    hRatio: number;
    vRatio: number;
    width: number;
    height: number;
    offsetY: number;
    fontSize: number;
  },
): PillBox {
  const padX = 6 * opts.hRatio;
  const h = Math.round(opts.fontSize + 7 * opts.vRatio);
  const w = Math.ceil(ctx.measureText(label).width + padX * 2);
  const rawX = anchorX - w / 2;
  const x = Math.max(4 * opts.hRatio, Math.min(opts.width - w - 4 * opts.hRatio, rawX));
  const rawY = placeAbove ? anchorY - opts.offsetY - h : anchorY + opts.offsetY;
  const y = Math.max(4 * opts.vRatio, Math.min(opts.height - h - 4 * opts.vRatio, rawY));
  return { x, y, w, h };
}

function boxesOverlap(a: PillBox, b: PillBox, pad: number): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function paintPillBadge(
  ctx: CanvasRenderingContext2D,
  box: PillBox,
  anchorX: number,
  anchorY: number,
  label: string,
  opts: {
    bg: string;
    border: string;
    text: string;
    halo?: string;
    accentBar?: string;
    hRatio: number;
    vRatio: number;
    nodeRadius: number;
    borderWidth?: number;
    solid?: boolean;
  },
): void {
  // Subtle stem connecting beacon node to callout pill
  const targetX = Math.max(box.x, Math.min(box.x + box.w, anchorX));
  const targetY =
    anchorY < box.y ? box.y : anchorY > box.y + box.h ? box.y + box.h : box.y + box.h / 2;
  const dx = targetX - anchorX;
  const dy = targetY - anchorY;
  const dist = Math.hypot(dx, dy);
  if (dist > opts.nodeRadius + 2 * opts.vRatio) {
    const startX = anchorX + (dx / dist) * opts.nodeRadius;
    const startY = anchorY + (dy / dist) * opts.nodeRadius;
    if (opts.halo) {
      ctx.strokeStyle = withAlpha(opts.halo, 0.85);
      ctx.lineWidth = Math.max(2, 3 * opts.vRatio);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(targetX, targetY);
      ctx.stroke();
    }
    ctx.strokeStyle = withAlpha(opts.border, opts.solid ? 0.95 : 0.78);
    ctx.lineWidth = Math.max(1.2, (opts.solid ? 1.8 : 1.3) * opts.vRatio);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();
  }

  drawRoundedRectPath(ctx, box.x, box.y, box.w, box.h, 4.5 * opts.vRatio);
  ctx.fillStyle = opts.solid ? opts.bg : withAlpha(opts.bg, 0.95);
  ctx.fill();

  if (opts.accentBar) {
    ctx.save();
    drawRoundedRectPath(ctx, box.x, box.y, box.w, box.h, 4.5 * opts.vRatio);
    ctx.clip();
    ctx.fillStyle = opts.accentBar;
    ctx.fillRect(box.x, box.y, 3 * opts.hRatio, box.h);
    ctx.restore();
    drawRoundedRectPath(ctx, box.x, box.y, box.w, box.h, 4.5 * opts.vRatio);
  }

  ctx.strokeStyle = opts.solid
    ? withAlpha(opts.halo ?? opts.border, 0.92)
    : withAlpha(opts.border, 0.9);
  ctx.lineWidth = Math.max(1, (opts.borderWidth ?? 1.25) * opts.vRatio);
  ctx.stroke();

  const barShift = opts.accentBar ? 1.5 * opts.hRatio : 0;
  ctx.fillStyle = opts.text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, box.x + box.w / 2 + barShift, box.y + box.h / 2 + 0.5 * opts.vRatio);
}

function drawBeaconNode(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  kind: 'entryLong' | 'entryShort' | 'exit',
  fill: string,
  outline: string,
  radius: number,
  vRatio: number,
  haloRing = false,
): void {
  if (haloRing) {
    ctx.save();
    ctx.strokeStyle = withAlpha(fill, 0.35);
    ctx.lineWidth = Math.max(2, 3 * vRatio);
    ctx.beginPath();
    ctx.arc(x, y, radius + 3.2 * vRatio, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = fill;
  ctx.strokeStyle = outline;
  ctx.lineWidth = Math.max(1.3, 1.8 * vRatio);
  ctx.setLineDash([]);
  ctx.beginPath();
  if (kind === 'entryLong') {
    // Filled upward triangle pointing up into entry price.
    ctx.moveTo(x, y - radius * 1.15);
    ctx.lineTo(x + radius * 1.05, y + radius * 0.85);
    ctx.lineTo(x - radius * 1.05, y + radius * 0.85);
    ctx.closePath();
  } else if (kind === 'entryShort') {
    // Filled downward triangle pointing down into entry price.
    ctx.moveTo(x, y + radius * 1.15);
    ctx.lineTo(x + radius * 1.05, y - radius * 0.85);
    ctx.lineTo(x - radius * 1.05, y - radius * 0.85);
    ctx.closePath();
  } else {
    // Filled diamond marking exit price cleanly apart from entries.
    const d = radius * 1.08;
    ctx.moveTo(x, y - d);
    ctx.lineTo(x + d, y);
    ctx.lineTo(x, y + d);
    ctx.lineTo(x - d, y);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

function findNonOverlappingPillBox(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  anchorY: number,
  label: string,
  preferAbove: boolean,
  placed: PillBox[],
  opts: {
    hRatio: number;
    vRatio: number;
    width: number;
    height: number;
    baseOffsetY: number;
    fontSize: number;
    pad?: number;
    maxAttempts?: number;
    force?: boolean;
  },
): PillBox | null {
  const pad = opts.pad ?? 3 * opts.vRatio;
  const step = Math.round(opts.fontSize + 10 * opts.vRatio);
  const maxAttempts = opts.maxAttempts ?? 4;
  const dirs: readonly boolean[] = [preferAbove, !preferAbove];
  for (let tier = 0; tier < maxAttempts; tier += 1) {
    const offsetY = opts.baseOffsetY + tier * step;
    for (const above of dirs) {
      const candidate = computePillBox(ctx, anchorX, anchorY, label, above, {
        hRatio: opts.hRatio,
        vRatio: opts.vRatio,
        width: opts.width,
        height: opts.height,
        offsetY,
        fontSize: opts.fontSize,
      });
      if (!placed.some((p) => boxesOverlap(candidate, p, pad))) {
        return candidate;
      }
    }
  }
  if (!opts.force) return null;
  return computePillBox(ctx, anchorX, anchorY, label, preferAbove, {
    hRatio: opts.hRatio,
    vRatio: opts.vRatio,
    width: opts.width,
    height: opts.height,
    offsetY: opts.baseOffsetY,
    fontSize: opts.fontSize,
  });
}

export interface TicketOverlaySpec {
  smc?: SmcOverlayData | null;
  zoneLow?: number | null;
  zoneHigh?: number | null;
  signalAt?: number | null;
  entryPrice?: number | null;
  stopPrice?: number | null;
  targetPrice?: number | null;
  direction?: CycleDirection;
  lastBarTime?: number | null;
  firstBarTime?: number | null;
  tradeSegment?: TradeSegmentSpec | null;
  backgroundSegments?: readonly BackgroundTradeSegmentSpec[] | null;
  hoveredBackgroundTradeId?: string | null;
}

function drawSmcOverlay(
  ctx: CanvasRenderingContext2D,
  smc: SmcOverlayData,
  opts: {
    timeScale: ReturnType<SeriesAttachedParameter<Time>['chart']['timeScale']>;
    yForPrice: (p: number | null | undefined) => number | null;
    hRatio: number;
    vRatio: number;
    width: number;
    height: number;
    firstBarTime: number | null | undefined;
    lastBarTime: number | null | undefined;
    theme: ChartTheme;
  },
): void {
  const { timeScale, yForPrice, hRatio, vRatio, width, height, firstBarTime, lastBarTime, theme } =
    opts;

  // 1. Unmitigated Order Blocks (Swing & Internal, capped <= 5)
  const rawLast =
    lastBarTime != null && lastBarTime > 0 ? timeScale.timeToCoordinate(lastBarTime as Time) : null;
  const endX =
    rawLast != null && Number.isFinite(rawLast)
      ? Math.min(width, rawLast * hRatio + 18 * hRatio)
      : width;

  for (const ob of smc.orderBlocks) {
    const yTop = yForPrice(ob.top);
    const yBot = yForPrice(ob.bottom);
    if (yTop == null || yBot == null) continue;
    const topY = Math.min(yTop, yBot);
    const botY = Math.max(yTop, yBot);
    if (botY < 0 || topY > height) continue;

    const rawStart = timeScale.timeToCoordinate(ob.startTime as Time);
    let leftX: number;
    if (rawStart != null && Number.isFinite(rawStart)) {
      leftX = rawStart * hRatio;
    } else if (firstBarTime != null && ob.startTime <= firstBarTime) {
      leftX = 0;
    } else {
      continue;
    }
    if (leftX >= width) continue;

    const bx = Math.max(0, leftX);
    const rightX = Math.min(width, Math.max(bx + 8 * hRatio, endX));
    const bw = rightX - bx;
    if (bw <= 0) continue;

    const bh = Math.max(2 * vRatio, botY - topY);
    const baseColor = ob.direction === 'bull' ? theme.candleBull : theme.candleBear;
    const isSwing = ob.tier === 'swing';

    ctx.fillStyle = withAlpha(baseColor, isSwing ? 0.14 : 0.08);
    ctx.fillRect(bx, topY, bw, bh);

    ctx.strokeStyle = withAlpha(baseColor, isSwing ? 0.52 : 0.36);
    ctx.lineWidth = Math.max(1, vRatio);
    ctx.setLineDash(isSwing ? [] : [3 * hRatio, 3 * hRatio]);
    ctx.beginPath();
    ctx.moveTo(bx, topY);
    ctx.lineTo(rightX, topY);
    ctx.moveTo(bx, topY + bh);
    ctx.lineTo(rightX, topY + bh);
    ctx.stroke();

    if (bh >= 11 * vRatio && bw >= 36 * hRatio) {
      ctx.font = `${Math.round(9 * vRatio)}px ${theme.fontMono}`;
      ctx.fillStyle = withAlpha(baseColor, 0.85);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(isSwing ? 'OB' : 'iOB', rightX - 4 * hRatio, topY + bh / 2);
    }
  }

  // 2. BOS / CHoCH structure breaks
  for (const br of smc.breaks) {
    const c1 = timeScale.timeToCoordinate(br.startTime as Time);
    const c2 = timeScale.timeToCoordinate(br.endTime as Time);
    const y = yForPrice(br.level);
    if (c1 == null || c2 == null || y == null || !Number.isFinite(c1) || !Number.isFinite(c2)) {
      continue;
    }
    if (y < 0 || y > height) continue;
    const x1 = c1 * hRatio;
    const x2 = c2 * hRatio;
    if (x2 < 0 || x1 > width) continue;

    const cx1 = Math.max(0, x1);
    const cx2 = Math.min(width, x2);
    const color = br.direction === 'bull' ? theme.candleBull : theme.candleBear;
    const isSwing = br.tier === 'swing';

    ctx.strokeStyle = withAlpha(color, isSwing ? 0.85 : 0.68);
    ctx.lineWidth = Math.max(1, (isSwing ? 1.2 : 1) * vRatio);
    ctx.setLineDash(isSwing ? [] : [3 * hRatio, 3 * hRatio]);
    ctx.beginPath();
    ctx.moveTo(cx1, y);
    ctx.lineTo(cx2, y);
    ctx.stroke();

    if (cx2 - cx1 >= 26 * hRatio) {
      ctx.font = `${Math.round((isSwing ? 10 : 9) * vRatio)}px ${theme.fontMono}`;
      ctx.fillStyle = withAlpha(color, 0.9);
      ctx.textAlign = 'center';
      if (br.direction === 'bull') {
        ctx.textBaseline = 'bottom';
        ctx.fillText(br.kind, (cx1 + cx2) / 2, y - 3 * vRatio);
      } else {
        ctx.textBaseline = 'top';
        ctx.fillText(br.kind, (cx1 + cx2) / 2, y + 3 * vRatio);
      }
    }
  }

  // 3. EQH / EQL liquidity pools
  for (const eq of smc.equalLevels) {
    const c1 = timeScale.timeToCoordinate(eq.startTime as Time);
    const c2 = timeScale.timeToCoordinate(eq.endTime as Time);
    const y = yForPrice(eq.level);
    if (c1 == null || c2 == null || y == null || !Number.isFinite(c1) || !Number.isFinite(c2)) {
      continue;
    }
    if (y < 0 || y > height) continue;
    const x1 = c1 * hRatio;
    const x2 = c2 * hRatio;
    if (x2 < 0 || x1 > width) continue;

    const cx1 = Math.max(0, x1);
    const cx2 = Math.min(width, x2);
    ctx.strokeStyle = withAlpha(theme.stateWarn, 0.85);
    ctx.lineWidth = Math.max(1, vRatio);
    ctx.setLineDash([2 * hRatio, 3 * hRatio]);
    ctx.beginPath();
    ctx.moveTo(cx1, y);
    ctx.lineTo(cx2, y);
    ctx.stroke();

    if (cx2 - cx1 >= 22 * hRatio) {
      ctx.font = `${Math.round(9 * vRatio)}px ${theme.fontMono}`;
      ctx.fillStyle = withAlpha(theme.stateWarn, 0.92);
      ctx.textAlign = 'center';
      if (eq.kind === 'EQH') {
        ctx.textBaseline = 'bottom';
        ctx.fillText('EQH', (cx1 + cx2) / 2, y - 2 * vRatio);
      } else {
        ctx.textBaseline = 'top';
        ctx.fillText('EQL', (cx1 + cx2) / 2, y + 2 * vRatio);
      }
    }
  }

  ctx.setLineDash([]);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

class KairosOverlayRenderer implements IPrimitivePaneRenderer {
  private readonly spec: TicketOverlaySpec;
  private readonly param: SeriesAttachedParameter<Time> | null;
  private readonly theme: ChartTheme;

  constructor(
    spec: TicketOverlaySpec,
    param: SeriesAttachedParameter<Time> | null,
    theme: ChartTheme,
  ) {
    this.spec = spec;
    this.param = param;
    this.theme = theme;
  }

  draw(target: DrawTarget): void {
    const param = this.param;
    if (!param) return;
    const { chart, series } = param;
    const timeScale = chart.timeScale();

    // biome-ignore lint/correctness/useHookAtTopLevel: Lightweight Charts canvas coordinate API, not a React hook
    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context;
      const hRatio = scope.horizontalPixelRatio;
      const vRatio = scope.verticalPixelRatio;
      const width = scope.bitmapSize.width;
      const height = scope.bitmapSize.height;

      const xForTime = (tsSec: number | null | undefined, fallbackX: number): number => {
        if (tsSec == null || !Number.isFinite(tsSec) || tsSec <= 0) return fallbackX;
        const coord = timeScale.timeToCoordinate(tsSec as Time);
        if (coord == null || !Number.isFinite(coord)) return fallbackX;
        return coord * hRatio;
      };

      const yForPrice = (p: number | null | undefined): number | null => {
        if (p == null || !Number.isFinite(p) || p <= 0) return null;
        const coord = series.priceToCoordinate(p);
        if (coord == null || !Number.isFinite(coord)) return null;
        return coord * vRatio;
      };

      ctx.save();

      if (this.spec.smc) {
        drawSmcOverlay(ctx, this.spec.smc, {
          timeScale,
          yForPrice,
          hRatio,
          vRatio,
          width,
          height,
          firstBarTime: this.spec.firstBarTime,
          lastBarTime: this.spec.lastBarTime,
          theme: this.theme,
        });
      }

      if (this.spec.backgroundSegments && this.spec.backgroundSegments.length > 0) {
        const hoveredId = this.spec.hoveredBackgroundTradeId ?? null;
        const marginPx = 28 * hRatio;
        for (let i = 0; i < this.spec.backgroundSegments.length; i += 1) {
          const seg = this.spec.backgroundSegments[i];
          if (hoveredId != null && seg.id === hoveredId) continue;
          const c1 = timeScale.timeToCoordinate(seg.entryBarTime as Time);
          const y1 = yForPrice(seg.entryPrice);
          const c2 =
            seg.exitBarTime != null ? timeScale.timeToCoordinate(seg.exitBarTime as Time) : null;
          const y2 = seg.exitPrice != null ? yForPrice(seg.exitPrice) : null;
          if (
            c1 == null ||
            y1 == null ||
            c2 == null ||
            y2 == null ||
            !Number.isFinite(c1) ||
            !Number.isFinite(c2)
          ) {
            continue;
          }
          const x1 = c1 * hRatio;
          const x2 = c2 * hRatio;
          if (Math.max(x1, x2) < -marginPx || Math.min(x1, x2) > width + marginPx) continue;
          const outcomeColor =
            seg.profitable === false
              ? this.theme.candleBear
              : seg.profitable === true
                ? this.theme.candleBull
                : this.theme.textMuted;
          // High-contrast halo behind dashed entry->exit pairing line.
          ctx.strokeStyle = withAlpha(this.theme.bgCanvas, 0.72);
          ctx.lineWidth = Math.max(2.6, 3.2 * vRatio);
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          ctx.strokeStyle = withAlpha(outcomeColor, 0.86);
          ctx.lineWidth = Math.max(1.6, 1.9 * vRatio);
          ctx.setLineDash([5 * hRatio, 3.5 * hRatio]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      if (this.spec.tradeSegment) {
        const seg = this.spec.tradeSegment;
        const c1 = timeScale.timeToCoordinate(seg.entryBarTime as Time);
        const y1 = yForPrice(seg.entryPrice);
        const c2 =
          seg.exitBarTime != null ? timeScale.timeToCoordinate(seg.exitBarTime as Time) : null;
        const y2 = seg.exitPrice != null ? yForPrice(seg.exitPrice) : null;

        const hasEntry = c1 != null && y1 != null && Number.isFinite(c1);
        const hasExit = c2 != null && y2 != null && Number.isFinite(c2);
        const x1 = hasEntry ? c1 * hRatio : 0;
        const x2 = hasExit ? c2 * hRatio : 0;

        const outcomeColor =
          seg.profitable === false ? this.theme.candleBear : this.theme.candleBull;

        // Visible semi-transparent holding zone when both entry and exit are revealed
        if (hasEntry && hasExit) {
          const zoneLeft = Math.min(x1, x2);
          const zoneTop = Math.min(y1, y2);
          const zoneW = Math.max(2 * hRatio, Math.abs(x2 - x1));
          const zoneH = Math.max(2 * vRatio, Math.abs(y2 - y1));

          ctx.fillStyle = withAlpha(outcomeColor, 0.14);
          ctx.fillRect(zoneLeft, zoneTop, zoneW, zoneH);
          ctx.strokeStyle = withAlpha(outcomeColor, 0.42);
          ctx.lineWidth = Math.max(1, 1.2 * vRatio);
          ctx.setLineDash([]);
          ctx.strokeRect(zoneLeft, zoneTop, zoneW, zoneH);

          // Halo + bold 2.8px dashed connector line across the holding zone
          ctx.strokeStyle = withAlpha(this.theme.bgCanvas, 0.78);
          ctx.lineWidth = Math.max(4, 4.8 * vRatio);
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          ctx.strokeStyle = outcomeColor;
          ctx.lineWidth = Math.max(2.4, 2.8 * vRatio);
          ctx.setLineDash([7 * hRatio, 4 * hRatio]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Anchor X for EntryZone & 1R/2R/3R projections
      const anchorX = Math.max(
        0,
        Math.min(width, xForTime(this.spec.signalAt ?? this.spec.firstBarTime, 0)),
      );
      const endX = width;

      // 2. EntryZone shading
      const zLow = this.spec.zoneLow;
      const zHigh = this.spec.zoneHigh;
      if (zLow != null && zHigh != null && zLow > 0 && zHigh > 0) {
        const y1 = yForPrice(Math.max(zLow, zHigh));
        const y2 = yForPrice(Math.min(zLow, zHigh));
        if (y1 != null && y2 != null) {
          const topY = Math.min(y1, y2);
          const bandH = Math.max(2 * vRatio, Math.abs(y2 - y1));
          ctx.fillStyle = withAlpha(this.theme.accentBrand, 0.11);
          ctx.fillRect(anchorX, topY, Math.max(1, endX - anchorX), bandH);

          ctx.strokeStyle = withAlpha(this.theme.accentBrand, 0.45);
          ctx.lineWidth = Math.max(1, vRatio);
          ctx.setLineDash([3 * hRatio, 3 * hRatio]);
          ctx.strokeRect(anchorX, topY, Math.max(1, endX - anchorX), bandH);
          ctx.setLineDash([]);
        }
      }

      // 3. Risk box (Entry <-> Stop) + 1R / 2R / 3R reward guide projections
      const entry = this.spec.entryPrice;
      const stop = this.spec.stopPrice;
      if (entry != null && stop != null && entry > 0 && stop > 0 && entry !== stop) {
        const yEntry = yForPrice(entry);
        const yStop = yForPrice(stop);
        const oneR = Math.abs(entry - stop);
        const isShort =
          this.spec.direction === 'down' || (this.spec.direction !== 'up' && stop > entry);
        const dirSign = isShort ? -1 : 1;

        if (yEntry != null && yStop != null) {
          const rTop = Math.min(yEntry, yStop);
          const rH = Math.max(2 * vRatio, Math.abs(yStop - yEntry));
          ctx.fillStyle = withAlpha(this.theme.candleBear, 0.08);
          ctx.fillRect(anchorX, rTop, Math.max(1, endX - anchorX), rH);
        }

        // Shade reward zone between entry & 1R/target if targetPrice provided
        const targetP = this.spec.targetPrice;
        if (targetP != null && targetP > 0) {
          const yTarget = yForPrice(targetP);
          if (yEntry != null && yTarget != null) {
            const pTop = Math.min(yEntry, yTarget);
            const pH = Math.max(2 * vRatio, Math.abs(yTarget - yEntry));
            ctx.fillStyle = withAlpha(this.theme.candleBull, 0.07);
            ctx.fillRect(anchorX, pTop, Math.max(1, endX - anchorX), pH);
          }
        }

        ctx.font = `${Math.round(10 * vRatio)}px ${this.theme.fontMono}`;
        ctx.textBaseline = 'bottom';
        for (const mult of [1, 2, 3]) {
          const levelPrice = entry + dirSign * oneR * mult;
          if (levelPrice <= 0) continue;
          const yLv = yForPrice(levelPrice);
          if (yLv == null || yLv < 0 || yLv > height) continue;

          ctx.strokeStyle = withAlpha(this.theme.candleBull, mult === 2 ? 0.55 : 0.35);
          ctx.lineWidth = Math.max(1, vRatio);
          ctx.setLineDash([4 * hRatio, 4 * hRatio]);
          ctx.beginPath();
          ctx.moveTo(anchorX, yLv);
          ctx.lineTo(endX, yLv);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = withAlpha(this.theme.candleBull, 0.9);
          const lbl = `${mult}R ${fmtPrice(levelPrice)}`;
          const tw = ctx.measureText(lbl).width;
          ctx.fillText(
            lbl,
            Math.max(anchorX + 4 * hRatio, endX - tw - 10 * hRatio),
            yLv - 2 * vRatio,
          );
        }
      }

      ctx.restore();
    });
  }
}

class TradeSegmentCalloutRenderer implements IPrimitivePaneRenderer {
  private readonly spec: TicketOverlaySpec;
  private readonly param: SeriesAttachedParameter<Time> | null;
  private readonly theme: ChartTheme;

  constructor(
    spec: TicketOverlaySpec,
    param: SeriesAttachedParameter<Time> | null,
    theme: ChartTheme,
  ) {
    this.spec = spec;
    this.param = param;
    this.theme = theme;
  }

  draw(target: DrawTarget): void {
    const param = this.param;
    const seg = this.spec.tradeSegment;
    const bgList = this.spec.backgroundSegments;
    if (!param || (!seg && (!bgList || bgList.length === 0))) return;
    const { chart, series } = param;
    const timeScale = chart.timeScale();

    // biome-ignore lint/correctness/useHookAtTopLevel: Lightweight Charts canvas coordinate API, not a React hook
    target.useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context;
      const hRatio = scope.horizontalPixelRatio;
      const vRatio = scope.verticalPixelRatio;
      const width = scope.bitmapSize.width;
      const height = scope.bitmapSize.height;

      const yForPrice = (p: number | null | undefined): number | null => {
        if (p == null || !Number.isFinite(p) || p <= 0) return null;
        const coord = series.priceToCoordinate(p);
        if (coord == null || !Number.isFinite(coord)) return null;
        return coord * vRatio;
      };

      ctx.save();
      const placedBoxes: PillBox[] = [];

      // Pre-compute active trade callout boxes first so background labels never collide with them.
      const activeDraw = (() => {
        if (!seg) return null;
        const c1 = timeScale.timeToCoordinate(seg.entryBarTime as Time);
        const y1 = yForPrice(seg.entryPrice);
        const c2 =
          seg.exitBarTime != null ? timeScale.timeToCoordinate(seg.exitBarTime as Time) : null;
        const y2 = seg.exitPrice != null ? yForPrice(seg.exitPrice) : null;
        const hasEntry = c1 != null && y1 != null && Number.isFinite(c1);
        const hasExit = c2 != null && y2 != null && Number.isFinite(c2);
        if (!hasEntry && !hasExit) return null;
        const x1 = hasEntry ? c1 * hRatio : 0;
        const x2 = hasExit ? c2 * hRatio : 0;
        const activeFontSize = Math.round(11 * vRatio);
        ctx.font = `700 ${activeFontSize}px ${this.theme.fontMono}`;
        const entryAbove = seg.side === 'short';
        const exitAbove = !entryAbove;
        const hitsCornerHud = (box: PillBox) =>
          box.x + box.w > width - 225 * hRatio && box.y < 175 * vRatio;
        const tryActiveBox = (
          ax: number,
          ay: number,
          lbl: string,
          preferAbove: boolean,
        ): PillBox | null => {
          const first = findNonOverlappingPillBox(ctx, ax, ay, lbl, preferAbove, placedBoxes, {
            hRatio,
            vRatio,
            width,
            height,
            baseOffsetY: 20 * vRatio,
            fontSize: activeFontSize,
            pad: 4 * vRatio,
            force: true,
          });
          if (!first || !hitsCornerHud(first)) return first;
          const shiftedX = Math.max(4 * hRatio, width - 225 * hRatio - first.w - 6 * hRatio);
          const shifted: PillBox = { ...first, x: shiftedX };
          if (!placedBoxes.some((p) => boxesOverlap(shifted, p, 4 * vRatio))) return shifted;
          const flipped = findNonOverlappingPillBox(ctx, ax, ay, lbl, !preferAbove, placedBoxes, {
            hRatio,
            vRatio,
            width,
            height,
            baseOffsetY: 20 * vRatio,
            fontSize: activeFontSize,
            pad: 4 * vRatio,
            force: true,
          });
          return flipped ?? shifted;
        };
        const entryBox =
          hasEntry && seg.entryLabel ? tryActiveBox(x1, y1, seg.entryLabel, entryAbove) : null;
        if (entryBox) placedBoxes.push(entryBox);
        const exitBox =
          hasExit && seg.exitLabel ? tryActiveBox(x2, y2, seg.exitLabel, exitAbove) : null;
        if (exitBox) placedBoxes.push(exitBox);
        return {
          seg,
          hasEntry,
          hasExit,
          x1,
          y1: y1 ?? 0,
          x2,
          y2: y2 ?? 0,
          entryBox,
          exitBox,
          activeFontSize,
        };
      })();

      // Draw visible background trades with high-contrast triangles/diamonds + collision-free pills.
      if (bgList && bgList.length > 0) {
        const hoveredId = this.spec.hoveredBackgroundTradeId ?? null;
        const marginPx = 32 * hRatio;
        type VisibleBg = {
          seg: BackgroundTradeSegmentSpec;
          hasEntry: boolean;
          x1: number;
          y1: number;
          hasExit: boolean;
          x2: number;
          y2: number;
        };
        const visibleBgs: VisibleBg[] = [];
        let hoveredSpec: VisibleBg | null = null;

        for (let i = 0; i < bgList.length; i += 1) {
          const bseg = bgList[i];
          const bc1 = timeScale.timeToCoordinate(bseg.entryBarTime as Time);
          const by1 = yForPrice(bseg.entryPrice);
          const hasBEntry = bc1 != null && by1 != null && Number.isFinite(bc1);
          const bc2 =
            bseg.exitBarTime != null ? timeScale.timeToCoordinate(bseg.exitBarTime as Time) : null;
          const by2 = bseg.exitPrice != null ? yForPrice(bseg.exitPrice) : null;
          const hasBExit = bc2 != null && by2 != null && Number.isFinite(bc2);
          if (!hasBEntry && !hasBExit) continue;

          const bx1 = hasBEntry ? bc1 * hRatio : 0;
          const bx2 = hasBExit ? bc2 * hRatio : bx1;
          const minX = hasBEntry && hasBExit ? Math.min(bx1, bx2) : hasBEntry ? bx1 : bx2;
          const maxX = hasBEntry && hasBExit ? Math.max(bx1, bx2) : hasBEntry ? bx1 : bx2;
          if (maxX < -marginPx || minX > width + marginPx) continue;

          const entry: VisibleBg = {
            seg: bseg,
            hasEntry: hasBEntry,
            x1: bx1,
            y1: by1 ?? 0,
            hasExit: hasBExit,
            x2: bx2,
            y2: by2 ?? by1 ?? 0,
          };
          if (hoveredId != null && bseg.id === hoveredId && hasBEntry) {
            hoveredSpec = entry;
            continue;
          }
          visibleBgs.push(entry);
        }

        // First paint all beacons so lines/markers always sit cleanly on screen regardless of density.
        for (const item of visibleBgs) {
          const { seg: bseg, hasEntry, x1, y1, hasExit, x2, y2 } = item;
          const bEntryColor = bseg.side === 'short' ? this.theme.candleBear : this.theme.candleBull;
          const bOutcomeColor =
            bseg.profitable === false
              ? this.theme.candleBear
              : bseg.profitable === true
                ? this.theme.candleBull
                : this.theme.textMuted;
          if (hasEntry) {
            drawBeaconNode(
              ctx,
              x1,
              y1,
              bseg.side === 'short' ? 'entryShort' : 'entryLong',
              bEntryColor,
              this.theme.bgCanvas,
              5.2 * vRatio,
              vRatio,
            );
          }
          if (hasExit) {
            drawBeaconNode(
              ctx,
              x2,
              y2,
              'exit',
              bOutcomeColor,
              this.theme.bgCanvas,
              4.6 * vRatio,
              vRatio,
            );
          }
        }

        // Boxed pills for background entries & exits (cluster same-bar same-role badges when crowded).
        const showBgPills = visibleBgs.length <= 28;
        if (showBgPills) {
          const bgFontSize = Math.round(9.5 * vRatio);
          ctx.font = `700 ${bgFontSize}px ${this.theme.fontMono}`;
          type ClusterPill = {
            x: number;
            y: number;
            above: boolean;
            border: string;
            text: string;
            label: string;
            count: number;
            nodeRadius: number;
          };
          const clusters = new Map<string, ClusterPill>();
          const pushCluster = (
            x: number,
            y: number,
            role: string,
            above: boolean,
            border: string,
            text: string,
            label: string,
            nodeRadius: number,
          ) => {
            const bx = Math.round(x / (10 * hRatio));
            const key = `${bx}|${role}`;
            const prev = clusters.get(key);
            if (!prev) {
              clusters.set(key, { x, y, above, border, text, label, count: 1, nodeRadius });
              return;
            }
            prev.count += 1;
            if (above ? y < prev.y : y > prev.y) {
              prev.x = x;
              prev.y = y;
            }
          };

          for (const item of visibleBgs) {
            const { seg: bseg, hasEntry, x1, y1, hasExit, x2, y2 } = item;
            if (hasEntry && bseg.entryLabel) {
              pushCluster(
                x1,
                y1,
                bseg.side === 'short' ? 'entryS' : 'entryL',
                bseg.side === 'short',
                bseg.side === 'short' ? this.theme.candleBear : this.theme.candleBull,
                bseg.side === 'short' ? this.theme.candleBearWick : this.theme.candleBullWick,
                bseg.entryLabel,
                5.2 * vRatio,
              );
            }
            if (hasExit && bseg.exitLabel) {
              const isWin = bseg.profitable !== false;
              pushCluster(
                x2,
                y2,
                isWin ? 'exitW' : 'exitL',
                bseg.side !== 'short',
                isWin ? this.theme.candleBull : this.theme.candleBear,
                isWin ? this.theme.candleBullWick : this.theme.candleBearWick,
                bseg.exitLabel,
                4.6 * vRatio,
              );
            }
          }

          for (const cl of clusters.values()) {
            const finalLabel = cl.count > 1 ? `${cl.label} ×${cl.count}` : cl.label;
            const box = findNonOverlappingPillBox(
              ctx,
              cl.x,
              cl.y,
              finalLabel,
              cl.above,
              placedBoxes,
              {
                hRatio,
                vRatio,
                width,
                height,
                baseOffsetY: 14 * vRatio,
                fontSize: bgFontSize,
                pad: 3 * vRatio,
                maxAttempts: 4,
              },
            );
            if (!box) continue;
            placedBoxes.push(box);
            paintPillBadge(ctx, box, cl.x, cl.y, finalLabel, {
              bg: this.theme.bgCanvas,
              border: cl.border,
              text: cl.text,
              halo: this.theme.bgCanvas,
              accentBar: cl.border,
              hRatio,
              vRatio,
              nodeRadius: cl.nodeRadius,
              borderWidth: 1.35,
            });
          }
        }

        if (hoveredSpec) {
          const { seg: hseg, x1: hx1, y1: hy1, hasExit: hHasExit, x2: hx2, y2: hy2 } = hoveredSpec;
          const hEntryColor = hseg.side === 'short' ? this.theme.candleBear : this.theme.candleBull;
          const hOutcomeColor =
            hseg.profitable === false
              ? this.theme.candleBear
              : hseg.profitable === true
                ? this.theme.candleBull
                : this.theme.textSecondary;

          if (hHasExit) {
            ctx.strokeStyle = withAlpha(this.theme.bgCanvas, 0.85);
            ctx.lineWidth = Math.max(3.6, 4.4 * vRatio);
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(hx1, hy1);
            ctx.lineTo(hx2, hy2);
            ctx.stroke();

            ctx.strokeStyle = hOutcomeColor;
            ctx.lineWidth = Math.max(2.2, 2.6 * vRatio);
            ctx.setLineDash([6 * hRatio, 3.5 * hRatio]);
            ctx.beginPath();
            ctx.moveTo(hx1, hy1);
            ctx.lineTo(hx2, hy2);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          drawBeaconNode(
            ctx,
            hx1,
            hy1,
            hseg.side === 'short' ? 'entryShort' : 'entryLong',
            hEntryColor,
            this.theme.bgCanvas,
            6.6 * vRatio,
            vRatio,
            true,
          );
          if (hHasExit) {
            drawBeaconNode(
              ctx,
              hx2,
              hy2,
              'exit',
              hOutcomeColor,
              this.theme.bgCanvas,
              6 * vRatio,
              vRatio,
              true,
            );
          }

          const parts: string[] = [];
          if (hseg.entryLabel) parts.push(`${hseg.entryLabel} @ ${fmtPrice(hseg.entryPrice)}`);
          else parts.push(`${hseg.side === 'short' ? '↓' : '↑'} @ ${fmtPrice(hseg.entryPrice)}`);
          if (hHasExit && hseg.exitLabel) parts.push(`→ ${hseg.exitLabel}`);
          else if (hseg.roiPct != null && Number.isFinite(hseg.roiPct)) {
            parts.push(`→ ${hseg.roiPct >= 0 ? '+' : ''}${hseg.roiPct.toFixed(1)}%`);
          }
          const hoverLabel = parts.join(' ');
          const fontSize = Math.round(10.5 * vRatio);
          ctx.font = `700 ${fontSize}px ${this.theme.fontMono}`;
          const box = computePillBox(ctx, hx1, hy1, hoverLabel, hseg.side === 'short', {
            hRatio,
            vRatio,
            width,
            height,
            offsetY: 18 * vRatio,
            fontSize,
          });
          paintPillBadge(ctx, box, hx1, hy1, hoverLabel, {
            bg: this.theme.bgElevated,
            border: hHasExit ? hOutcomeColor : hEntryColor,
            text: this.theme.textPrimary,
            halo: this.theme.bgCanvas,
            accentBar: hHasExit ? hOutcomeColor : hEntryColor,
            hRatio,
            vRatio,
            nodeRadius: 6.6 * vRatio,
            borderWidth: 1.6,
          });
        }
      }

      if (!activeDraw) {
        ctx.restore();
        return;
      }

      const {
        seg: aSeg,
        hasEntry,
        hasExit,
        x1,
        y1,
        x2,
        y2,
        entryBox,
        exitBox,
        activeFontSize,
      } = activeDraw;
      const entryColor =
        aSeg.side === 'short'
          ? this.theme.candleBear
          : aSeg.side === 'long'
            ? this.theme.candleBull
            : this.theme.accentBrand;
      const outcomeColor =
        aSeg.profitable === false ? this.theme.candleBear : this.theme.candleBull;

      const nodeRadius = 6.8 * vRatio;
      if (hasEntry) {
        drawBeaconNode(
          ctx,
          x1,
          y1,
          aSeg.side === 'short' ? 'entryShort' : 'entryLong',
          entryColor,
          this.theme.bgCanvas,
          nodeRadius,
          vRatio,
          true,
        );
      }
      if (hasExit) {
        drawBeaconNode(
          ctx,
          x2,
          y2,
          'exit',
          outcomeColor,
          this.theme.bgCanvas,
          nodeRadius * 0.92,
          vRatio,
          true,
        );
      }

      ctx.font = `700 ${activeFontSize}px ${this.theme.fontMono}`;
      if (entryBox && hasEntry && aSeg.entryLabel) {
        paintPillBadge(ctx, entryBox, x1, y1, aSeg.entryLabel, {
          bg: entryColor,
          border: entryColor,
          text: this.theme.bgCanvas,
          halo: this.theme.bgCanvas,
          hRatio,
          vRatio,
          nodeRadius,
          borderWidth: 1.6,
          solid: true,
        });
      }
      if (exitBox && hasExit && aSeg.exitLabel) {
        paintPillBadge(ctx, exitBox, x2, y2, aSeg.exitLabel, {
          bg: outcomeColor,
          border: outcomeColor,
          text: this.theme.bgCanvas,
          halo: this.theme.bgCanvas,
          hRatio,
          vRatio,
          nodeRadius,
          borderWidth: 1.6,
          solid: true,
        });
      }
      ctx.restore();
    });
  }
}

class TradeSegmentTopPaneView implements IPrimitivePaneView {
  private readonly getSpec: () => TicketOverlaySpec;
  private readonly getParam: () => SeriesAttachedParameter<Time> | null;
  private readonly getTheme: () => ChartTheme;

  constructor(
    getSpec: () => TicketOverlaySpec,
    getParam: () => SeriesAttachedParameter<Time> | null,
    getTheme: () => ChartTheme,
  ) {
    this.getSpec = getSpec;
    this.getParam = getParam;
    this.getTheme = getTheme;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'top';
  }

  renderer(): IPrimitivePaneRenderer {
    return new TradeSegmentCalloutRenderer(this.getSpec(), this.getParam(), this.getTheme());
  }
}

class KairosOverlayPaneView implements IPrimitivePaneView {
  private readonly getSpec: () => TicketOverlaySpec;
  private readonly getParam: () => SeriesAttachedParameter<Time> | null;
  private readonly getTheme: () => ChartTheme;

  constructor(
    getSpec: () => TicketOverlaySpec,
    getParam: () => SeriesAttachedParameter<Time> | null,
    getTheme: () => ChartTheme,
  ) {
    this.getSpec = getSpec;
    this.getParam = getParam;
    this.getTheme = getTheme;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'bottom';
  }

  renderer(): IPrimitivePaneRenderer {
    return new KairosOverlayRenderer(this.getSpec(), this.getParam(), this.getTheme());
  }
}

/**
 * Single reusable ISeriesPrimitive for EntryZone and 1R/2R/3R projections.
 * Mutate via `setData()` which triggers `requestUpdate()` without detach/attach churn.
 */
export class KairosOverlayPrimitive implements ISeriesPrimitive<Time> {
  private _param: SeriesAttachedParameter<Time> | null = null;
  private _spec: TicketOverlaySpec = {};
  private _theme: ChartTheme = readChartTheme();
  private readonly _views: readonly IPrimitivePaneView[];

  constructor() {
    this._views = [
      new KairosOverlayPaneView(
        () => this._spec,
        () => this._param,
        () => this._theme,
      ),
      new TradeSegmentTopPaneView(
        () => this._spec,
        () => this._param,
        () => this._theme,
      ),
    ];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this._param = param;
  }

  detached(): void {
    this._param = null;
  }

  setData(spec: TicketOverlaySpec, theme?: ChartTheme): void {
    this._spec = spec;
    if (theme) this._theme = theme;
    this._param?.requestUpdate();
  }

  setHoveredBackgroundTradeId(id: string | null): void {
    if ((this._spec.hoveredBackgroundTradeId ?? null) === id) return;
    this._spec = { ...this._spec, hoveredBackgroundTradeId: id };
    this._param?.requestUpdate();
  }

  refreshTheme(theme: ChartTheme): void {
    this._theme = theme;
    this._param?.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this._views;
  }
}
