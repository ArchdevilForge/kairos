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
    hRatio: number;
    vRatio: number;
    nodeRadius: number;
  },
): void {
  // Subtle stem connecting ringed node to callout pill
  const targetX = Math.max(box.x, Math.min(box.x + box.w, anchorX));
  const targetY = anchorY < box.y ? box.y : anchorY > box.y + box.h ? box.y + box.h : box.y + box.h / 2;
  const dx = targetX - anchorX;
  const dy = targetY - anchorY;
  const dist = Math.hypot(dx, dy);
  if (dist > opts.nodeRadius + 2 * opts.vRatio) {
    const startX = anchorX + (dx / dist) * opts.nodeRadius;
    const startY = anchorY + (dy / dist) * opts.nodeRadius;
    ctx.strokeStyle = withAlpha(opts.border, 0.55);
    ctx.lineWidth = Math.max(1, 1.1 * opts.vRatio);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();
  }

  drawRoundedRectPath(ctx, box.x, box.y, box.w, box.h, 4 * opts.vRatio);
  ctx.fillStyle = withAlpha(opts.bg, 0.94);
  ctx.fill();
  ctx.strokeStyle = withAlpha(opts.border, 0.72);
  ctx.lineWidth = Math.max(1, opts.vRatio);
  ctx.stroke();

  ctx.fillStyle = opts.text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, box.x + box.w / 2, box.y + box.h / 2 + 0.5 * opts.vRatio);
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
          ctx.strokeStyle = withAlpha(outcomeColor, 0.5);
          ctx.lineWidth = Math.max(1, 1.3 * vRatio);
          ctx.setLineDash([3 * hRatio, 3 * hRatio]);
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

        // Subtle semi-transparent holding zone ONLY when both entry and exit are revealed
        if (hasEntry && hasExit) {
          const zoneLeft = Math.min(x1, x2);
          const zoneTop = Math.min(y1, y2);
          const zoneW = Math.max(2 * hRatio, Math.abs(x2 - x1));
          const zoneH = Math.max(2 * vRatio, Math.abs(y2 - y1));

          ctx.fillStyle = withAlpha(outcomeColor, 0.09);
          ctx.fillRect(zoneLeft, zoneTop, zoneW, zoneH);
          ctx.strokeStyle = withAlpha(outcomeColor, 0.25);
          ctx.lineWidth = Math.max(1, vRatio);
          ctx.setLineDash([]);
          ctx.strokeRect(zoneLeft, zoneTop, zoneW, zoneH);

          // Bold 2.4px connector line across the holding zone
          ctx.strokeStyle = outcomeColor;
          ctx.lineWidth = Math.max(2, 2.4 * vRatio);
          ctx.setLineDash([6 * hRatio, 4 * hRatio]);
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
        Math.min(
          width,
          xForTime(this.spec.signalAt ?? this.spec.firstBarTime, 0),
        ),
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
          this.spec.direction === 'down' ||
          (this.spec.direction !== 'up' && stop > entry);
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
          ctx.fillText(lbl, Math.max(anchorX + 4 * hRatio, endX - tw - 10 * hRatio), yLv - 2 * vRatio);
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

      // Draw restrained background trade dots above candles (under the active highlighted trade).
      if (bgList && bgList.length > 0) {
        const hoveredId = this.spec.hoveredBackgroundTradeId ?? null;
        const marginPx = 28 * hRatio;
        let hoveredSpec: {
          seg: BackgroundTradeSegmentSpec;
          x1: number;
          y1: number;
          hasExit: boolean;
          x2: number;
          y2: number;
        } | null = null;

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

          if (hoveredId != null && bseg.id === hoveredId && hasBEntry) {
            hoveredSpec = { seg: bseg, x1: bx1, y1: by1, hasExit: hasBExit, x2: bx2, y2: by2 ?? by1 };
            continue;
          }

          const bEntryColor = bseg.side === 'short' ? this.theme.candleBear : this.theme.candleBull;
          const bOutcomeColor =
            bseg.profitable === false
              ? this.theme.candleBear
              : bseg.profitable === true
                ? this.theme.candleBull
                : this.theme.textMuted;

          if (hasBEntry) {
            ctx.fillStyle = withAlpha(this.theme.bgCanvas, 0.85);
            ctx.strokeStyle = withAlpha(bEntryColor, 0.86);
            ctx.lineWidth = Math.max(1.2, 1.5 * vRatio);
            ctx.beginPath();
            ctx.arc(bx1, by1, 3.4 * vRatio, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          if (hasBExit) {
            ctx.fillStyle = withAlpha(bOutcomeColor, 0.82);
            ctx.strokeStyle = withAlpha(this.theme.bgCanvas, 0.9);
            ctx.lineWidth = Math.max(1, 1.1 * vRatio);
            ctx.beginPath();
            ctx.arc(bx2, by2, 2.7 * vRatio, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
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
            ctx.strokeStyle = withAlpha(hOutcomeColor, 0.9);
            ctx.lineWidth = Math.max(1.5, 1.8 * vRatio);
            ctx.setLineDash([4 * hRatio, 3 * hRatio]);
            ctx.beginPath();
            ctx.moveTo(hx1, hy1);
            ctx.lineTo(hx2, hy2);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          ctx.fillStyle = this.theme.bgCanvas;
          ctx.strokeStyle = hEntryColor;
          ctx.lineWidth = Math.max(1.5, 1.9 * vRatio);
          ctx.beginPath();
          ctx.arc(hx1, hy1, 4.4 * vRatio, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          if (hHasExit) {
            ctx.fillStyle = hOutcomeColor;
            ctx.strokeStyle = this.theme.bgCanvas;
            ctx.lineWidth = Math.max(1, 1.3 * vRatio);
            ctx.beginPath();
            ctx.arc(hx2, hy2, 3.6 * vRatio, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }

          const dirSym = hseg.side === 'short' ? '↓' : '↑';
          const roiTxt =
            hseg.roiPct != null && Number.isFinite(hseg.roiPct)
              ? ` ${hseg.roiPct >= 0 ? '+' : ''}${hseg.roiPct.toFixed(1)}%`
              : '';
          const hoverLabel = `${dirSym}${roiTxt}`;
          const fontSize = Math.round(9.5 * vRatio);
          ctx.font = `600 ${fontSize}px ${this.theme.fontMono}`;
          const box = computePillBox(ctx, hx1, hy1, hoverLabel, hseg.side === 'short', {
            hRatio,
            vRatio,
            width,
            height,
            offsetY: 14 * vRatio,
            fontSize,
          });
          paintPillBadge(ctx, box, hx1, hy1, hoverLabel, {
            bg: this.theme.bgElevated,
            border: hHasExit ? hOutcomeColor : hEntryColor,
            text: this.theme.textPrimary,
            hRatio,
            vRatio,
            nodeRadius: 4.4 * vRatio,
          });
        }
      }

      if (!seg) {
        ctx.restore();
        return;
      }

      const c1 = timeScale.timeToCoordinate(seg.entryBarTime as Time);
      const y1 = yForPrice(seg.entryPrice);
      const c2 =
        seg.exitBarTime != null ? timeScale.timeToCoordinate(seg.exitBarTime as Time) : null;
      const y2 = seg.exitPrice != null ? yForPrice(seg.exitPrice) : null;
      const hasEntry = c1 != null && y1 != null && Number.isFinite(c1);
      const hasExit = c2 != null && y2 != null && Number.isFinite(c2);
      if (!hasEntry && !hasExit) {
        ctx.restore();
        return;
      }

      const x1 = hasEntry ? c1 * hRatio : 0;
      const x2 = hasExit ? c2 * hRatio : 0;
      const entryColor =
        seg.side === 'short'
          ? this.theme.candleBear
          : seg.side === 'long'
            ? this.theme.candleBull
            : this.theme.accentBrand;
      const entryTextColor =
        seg.side === 'short'
          ? this.theme.candleBearWick
          : seg.side === 'long'
            ? this.theme.candleBullWick
            : this.theme.textPrimary;
      const outcomeColor =
        seg.profitable === false ? this.theme.candleBear : this.theme.candleBull;
      const outcomeTextColor =
        seg.profitable === false ? this.theme.candleBearWick : this.theme.candleBullWick;

      const nodeRadius = 5.5 * vRatio;
      if (hasEntry) {
        ctx.fillStyle = this.theme.bgCanvas;
        ctx.strokeStyle = entryColor;
        ctx.lineWidth = Math.max(2, 2.2 * vRatio);
        ctx.beginPath();
        ctx.arc(x1, y1, nodeRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      if (hasExit) {
        ctx.fillStyle = this.theme.bgCanvas;
        ctx.strokeStyle = outcomeColor;
        ctx.lineWidth = Math.max(2, 2.2 * vRatio);
        ctx.beginPath();
        ctx.arc(x2, y2, nodeRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      const fontSize = Math.round(10 * vRatio);
      ctx.font = `600 ${fontSize}px ${this.theme.fontMono}`;
      const badgeOpts = {
        hRatio,
        vRatio,
        width,
        height,
        offsetY: 22 * vRatio,
        fontSize,
      };
      const entryAbove = seg.side === 'short';
      const exitAbove = !entryAbove;

      const entryBox =
        hasEntry && seg.entryLabel
          ? computePillBox(ctx, x1, y1, seg.entryLabel, entryAbove, badgeOpts)
          : null;
      let exitBox =
        hasExit && seg.exitLabel
          ? computePillBox(ctx, x2, y2, seg.exitLabel, exitAbove, badgeOpts)
          : null;

      if (entryBox && exitBox && y2 != null && seg.exitLabel && boxesOverlap(entryBox, exitBox, 4 * vRatio)) {
        const flipped = computePillBox(ctx, x2, y2, seg.exitLabel, !exitAbove, badgeOpts);
        if (!boxesOverlap(entryBox, flipped, 4 * vRatio)) {
          exitBox = flipped;
        } else {
          const shiftedY = exitAbove
            ? Math.max(4 * vRatio, entryBox.y - exitBox.h - 6 * vRatio)
            : Math.min(height - exitBox.h - 4 * vRatio, entryBox.y + entryBox.h + 6 * vRatio);
          exitBox = { ...exitBox, y: shiftedY };
        }
      }

      if (entryBox && hasEntry && seg.entryLabel) {
        paintPillBadge(ctx, entryBox, x1, y1, seg.entryLabel, {
          bg: this.theme.bgElevated,
          border: entryColor,
          text: entryTextColor,
          hRatio,
          vRatio,
          nodeRadius,
        });
      }
      if (exitBox && hasExit && seg.exitLabel) {
        paintPillBadge(ctx, exitBox, x2, y2, seg.exitLabel, {
          bg: this.theme.bgElevated,
          border: outcomeColor,
          text: outcomeTextColor,
          hRatio,
          vRatio,
          nodeRadius,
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
