import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useDisplayPrefs, type DisplayPrefs } from '../utils/displayPrefs';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Logical,
  type MouseEventParams,
  type SeriesMarker,
  type TickMarkType,
  type Time,
} from 'lightweight-charts';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Magnet,
  Minus,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Ruler,
  SlidersHorizontal,
  Square,
  Table2,
  Trash2,
  TrendingUp,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { SegmentedControl, type SegmentedOption } from '../components/SegmentedControl';
import { CandlestickLoader } from '../components/Skeleton';
import { useI18n, type Locale, type TranslateFn, type TranslationKey } from '../i18n';
import {
  TIMEFRAMES,
  type AnomalyItem,
  type Bar,
  type ChartDrawingItem,
  type ChartDrawingPoint,
  type CycleDirection,
  type DrawingKind,
  type MetricsPoint,
  type Notice,
  type Timeframe,
  type TradeFillItem,
} from '../types/kairos';
import { findBarByTime, snapPriceToOhlc } from '../utils/chartMagnet';
import {
  clearRulerCanvas,
  drawPersistedDrawing,
  drawPriceDragPreview,
  drawReplayCursor,
  drawRulerOnCanvas,
  drawTimeAnnotations,
  hitTestDrawingDetailed,
  measureRuler,
  syncOverlayCanvasSize,
  type DrawingHitPart,
  type DrawingHitResult,
  type DrawingVisualState,
  type Point2D,
  type RulerCorner,
  type TimeAnnotationRenderSpec,
} from '../utils/chartRulerOverlay';
import { type ChartTheme, readChartTheme, withAlpha } from '../utils/chartTheme';
import {
  TIMEFRAME_SECONDS,
  fmtChartCrosshairUtc8,
  fmtChartTickUtc8,
  fmtDateTimeSec,
  fmtIsoUtc8,
  fmtPrice,
  fmtQty,
} from '../utils/format';
import {
  RIGHT_PRICE_SCALE_MIN_WIDTH,
  logicalToTimestamp,
  timestampToLogical,
  type SyncChartHandle,
} from './syncCharts';
import {
  KairosOverlayPrimitive,
  type BackgroundTradeSegmentSpec,
  type TicketOverlaySpec,
} from './ticketPrimitive';
import { computeSmcOverlay } from '../utils/smc';
import {
  computeNextCursorIndex,
  panLogicalRange,
  summarizeBarsRange,
  zoomLogicalRange,
} from './chartA11yUtils';
import { useThrottledAnnouncement } from './useChartA11y';
import {
  KairosChartDataDrawer,
  type RepositionDrawingTarget,
} from './KairosChartDataDrawer';

const INCREMENTAL_UPDATE_MAX_APPEND = 2;

export interface ChartPriceLineSpec {
  id: string;
  price: number;
  title: string;
  /** Base label shown while dragging (avoids duplicating static `%` suffixes). */
  dragTitle?: string;
  /** Reference price used to show signed `%` distance during drag. */
  referencePrice?: number;
  color: string;
  dashed?: boolean;
  draggable?: boolean;
}

export interface ChartPricePickPreviewSpec {
  label: string;
  color: string;
  referencePrice: number;
}

export type ChartDrawMode = 'none' | 'ruler' | 'hline' | 'trend' | 'ray' | 'region' | 'fib';
type DrawMode = ChartDrawMode;
const EMPTY_TIME_ANNOTATIONS: readonly ChartTimeAnnotation[] = [];
const EMPTY_TRADER_DELIVERIES: readonly ChartTraderDelivery[] = [];
const EMPTY_BACKGROUND_TRADES: readonly ChartBackgroundTradeInput[] = [];

export interface ChartBackgroundTradeInput {
  id: string;
  entryTime: number;
  entryPrice: number;
  exitTime?: number | null;
  exitPrice?: number | null;
  profitable?: boolean;
  side: 'long' | 'short';
  roiPct?: number | null;
  leverage?: number | null;
  realizedPnl?: number | null;
  entryLabel?: string;
  exitLabel?: string;
}

export interface ChartVisibleRangeRequest {
  from: Time;
  to: Time;
  requestKey?: number | string;
}

const TWO_POINT_HINT_KEYS: Partial<Record<DrawMode, TranslationKey>> = {
  trend: 'chart.hintTrend',
  ray: 'chart.hintRay',
  region: 'chart.hintRegion',
  fib: 'chart.hintFib',
};

export interface ChartTradeSegmentInput {
  entryTime: number;
  entryPrice: number;
  exitTime?: number | null;
  exitPrice?: number | null;
  profitable?: boolean;
  side?: 'long' | 'short';
  roiPct?: number | null;
  entryLabel?: string;
  exitLabel?: string;
}

export interface ChartTimeAnnotation {
  id: string;
  time: number;
  title: string;
  note?: string;
  tone?: 'info' | 'warn' | 'bear' | 'bull';
}

export interface ChartTraderDelivery {
  id: string;
  traderId: string;
  traderName: string;
  source: string;
  color: string;
  side: 'long' | 'short';
  openTime: number;
  closeTime: number;
  entryPrice: number;
  exitPrice: number;
  leverage: number;
  realizedPnl: number;
  roiPct: number;
  status: string;
  compactReplayBadge?: boolean;
  suppressMarker?: boolean;
}

export interface KairosChartProps {
  chartId?: string;
  symbol: string;
  timeframe: Timeframe;
  availableTimeframes?: readonly Timeframe[];
  bars: Bar[];
  metrics?: MetricsPoint[];
  entryZone?: { low: number; high: number; signalAt?: number | null } | null;
  direction?: CycleDirection;
  priceLines?: ChartPriceLineSpec[];
  tradeSegment?: ChartTradeSegmentInput | null;
  backgroundTrades?: readonly ChartBackgroundTradeInput[];
  onSelectBackgroundTrade?: (id: string) => void;
  onVisibleBackgroundTradeCountChange?: (visibleCount: number) => void;
  viewportOverlayBadge?: string | null;
  coverageWarning?: string | null;
  anomalies?: AnomalyItem[];
  notices?: Notice[];
  fills?: TradeFillItem[];
  ticketSignalAt?: number | null;
  drawings?: ChartDrawingItem[];
  timeAnnotations?: readonly ChartTimeAnnotation[];
  traderDeliveries?: readonly ChartTraderDelivery[];
  loading?: boolean;
  error?: string | null;
  statusSlot?: ReactNode;
  symbolSlot?: ReactNode;
  headerBadge?: string;
  showTimeframeTabs?: boolean;
  showMetricsPane?: boolean;
  visibleRange?: ChartVisibleRangeRequest | null;
  followLatest?: boolean;
  loadingMore?: boolean;
  sessionKey?: number | string;
  hideInlineLoadingPill?: boolean;

  // Replay props (ReviewWorkspace)
  cursorTs?: number | null;
  onCursorDrag?: (tsSec: number) => void;
  onStepCursor?: (delta: 1 | -1) => void;
  playing?: boolean;
  onTogglePlay?: () => void;
  playSpeed?: number;
  onPlaySpeedChange?: (speed: number) => void;
  stepBars?: number;
  onStepBarsChange?: (bars: number) => void;
  hideFuture?: boolean;
  onToggleHideFuture?: () => void;
  futureCount?: { shown: number; total: number } | null;

  // Double-blind training overrides
  tickFormatterOverride?: (time: Time, tickMarkType: TickMarkType) => string;
  timeFormatterOverride?: (time: Time) => string;
  priceFormatterOverride?: (price: number) => string;
  disableAutoShiftRight?: boolean;
  onChartPriceClick?: (price: number) => void;
  pricePickPreview?: ChartPricePickPreviewSpec | null;

  // Callbacks
  onTimeframeChange?: (tf: Timeframe) => void;
  onLoadMoreHistory?: (oldestTimeSec: number) => void;
  onClosePane?: () => void;
  onDragPriceLine?: (id: string, price: number) => void;
  drawMode?: ChartDrawMode;
  onDrawModeChange?: (mode: ChartDrawMode) => void;
  onUserDrawing?: (kind: DrawingKind, points: ChartDrawingPoint[]) => void;
  onUpdateDrawing?: (id: number, points: ChartDrawingPoint[]) => void;
  onDeleteDrawing?: (id: number) => void;
  onEraseDrawings?: () => void;
  onChartReady?: (handle: SyncChartHandle | null) => void;
}

interface ChartBundle {
  chart: IChartApi;
  candleSeries: ISeriesApi<'Candlestick'>;
  volumeSeries: ISeriesApi<'Histogram'>;
  markerApi: ISeriesMarkersPluginApi<Time>;
  primitive: KairosOverlayPrimitive;
}

interface PinTooltipInfo {
  timeSec: number;
  items: string[];
}

function snapTimestampToBars(
  bars: readonly Bar[],
  tsSec: number,
  tfSec = 60,
): number | null {
  if (bars.length === 0 || !Number.isFinite(tsSec) || tsSec <= 0) return null;
  const step = Number.isFinite(tfSec) && tfSec > 0 ? tfSec : 60;
  if (tsSec < bars[0].time - step || tsSec > bars[bars.length - 1].time + step) {
    return null;
  }
  const bar = findBarByTime(bars, tsSec, false);
  return bar ? bar.time : null;
}

function visibleRangeSignature(vr: ChartVisibleRangeRequest | null | undefined): string | null {
  if (!vr || vr.from == null || vr.to == null) return null;
  if (vr.requestKey !== undefined) return `req:${String(vr.requestKey)}`;
  return `ts:${String(vr.from)}:${String(vr.to)}`;
}

function barsOverlapVisibleRange(
  bars: readonly Bar[],
  vr: ChartVisibleRangeRequest,
  tfSec: number,
): boolean {
  if (bars.length === 0) return false;
  const fromSec = Number(vr.from);
  const toSec = Number(vr.to);
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec)) return true;
  const step = Math.max(60, tfSec);
  return bars[0].time <= toSec + step && bars[bars.length - 1].time >= fromSec - step;
}

function distPointToSegment(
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

function resolveThemeColor(colorOrVar: string, theme: ChartTheme): string {
  switch (colorOrVar) {
    case 'var(--accent-info)':
      return theme.accentInfo;
    case 'var(--accent-brand)':
      return theme.accentBrand;
    case 'var(--state-warn)':
      return theme.stateWarn;
    case 'var(--candle-bull)':
    case 'var(--pnl-pos)':
      return theme.candleBull;
    case 'var(--candle-bear)':
    case 'var(--pnl-neg)':
      return theme.candleBear;
    default:
      return colorOrVar.startsWith('var(') ? theme.accentInfo : colorOrVar;
  }
}

function shortTraderTag(name: string): string {
  const clean = name.trim();
  if (!clean) return 'T';
  return clean.length > 7 ? clean.slice(0, 7) : clean;
}

function buildChartMarkers(
  bars: readonly Bar[],
  anomalies: readonly AnomalyItem[],
  notices: readonly Notice[],
  fills: readonly TradeFillItem[],
  ticketSignalAt: number | null | undefined,
  traderDeliveries: readonly ChartTraderDelivery[],
  suppressTraderDeliveryMarkers: boolean,
  theme: ChartTheme,
  translate: TranslateFn,
  tfSec = 60,
): { markers: SeriesMarker<Time>[]; notesByTime: Map<number, string[]> } {
  const markers: SeriesMarker<Time>[] = [];
  const notesByTime = new Map<number, string[]>();

  const pushNote = (timeSec: number, text: string) => {
    const arr = notesByTime.get(timeSec);
    if (arr) arr.push(text);
    else notesByTime.set(timeSec, [text]);
  };

  const eventRankByBar = new Map<number, number>();
  const bumpEventRank = (timeSec: number, rank: number) => {
    const prev = eventRankByBar.get(timeSec) ?? -1;
    if (rank > prev) eventRankByBar.set(timeSec, rank);
  };

  for (const a of anomalies) {
    const snapped = snapTimestampToBars(bars, a.timestamp, tfSec);
    if (snapped == null) continue;
    const rank = a.severity === 'HIGH' ? 3 : a.severity === 'MEDIUM' ? 2 : 1;
    bumpEventRank(snapped, rank);
    pushNote(
      snapped,
      translate('chart.noteAnomaly', {
        severity: a.severity,
        eventType: a.event_type,
        time: fmtDateTimeSec(a.timestamp),
      }),
    );
  }

  for (const n of notices) {
    const tsMs = Date.parse(n.ts);
    if (!Number.isFinite(tsMs)) continue;
    const snapped = snapTimestampToBars(bars, Math.floor(tsMs / 1000), tfSec);
    if (snapped == null) continue;
    bumpEventRank(snapped, 0);
    pushNote(
      snapped,
      translate('chart.noteNotice', {
        summary: n.trigger_facts?.fact_summary || n.trigger_facts?.event_type || '',
        time: fmtIsoUtc8(n.ts),
      }),
    );
  }

  for (const [barTime, rank] of eventRankByBar.entries()) {
    const color =
      rank >= 3
        ? theme.candleBear
        : rank === 2
          ? theme.stateWarn
          : rank === 1
            ? theme.accentInfo
            : theme.accentBrand;
    markers.push({
      time: barTime as Time,
      position: 'aboveBar',
      color,
      shape: 'circle',
    });
  }

  if (ticketSignalAt != null && ticketSignalAt > 0) {
    const snapped = snapTimestampToBars(bars, ticketSignalAt, tfSec);
    if (snapped != null) {
      markers.push({
        time: snapped as Time,
        position: 'aboveBar',
        color: theme.accentBrand,
        shape: 'arrowDown',
        text: 'T',
      });
      pushNote(
        snapped,
        translate('chart.noteTicketSignal', { time: fmtDateTimeSec(ticketSignalAt) }),
      );
    }
  }

  // Group fills on the same bar so markers stay legible.
  const fillsByBar = new Map<number, TradeFillItem[]>();
  for (const f of fills) {
    const sec = Math.floor(f.time_ms / 1000);
    const snapped = snapTimestampToBars(bars, sec, tfSec);
    if (snapped == null) continue;
    const list = fillsByBar.get(snapped);
    if (list) list.push(f);
    else fillsByBar.set(snapped, [f]);
  }
  for (const [barTime, list] of fillsByBar.entries()) {
    const buys = list.filter((f) => f.side.toUpperCase() === 'BUY');
    const sells = list.filter((f) => f.side.toUpperCase() === 'SELL');
    if (buys.length > 0) {
      markers.push({
        time: barTime as Time,
        position: 'belowBar',
        color: theme.candleBull,
        shape: 'arrowUp',
        text: buys.length > 1 ? `B×${buys.length}` : 'B',
      });
    }
    if (sells.length > 0) {
      markers.push({
        time: barTime as Time,
        position: 'aboveBar',
        color: theme.candleBear,
        shape: 'arrowDown',
        text: sells.length > 1 ? `S×${sells.length}` : 'S',
      });
    }
    for (const f of list) {
      pushNote(
        barTime,
        `[${f.side}] ${fmtQty(f.qty)} @ ${fmtPrice(f.price)} (PnL ${f.realized_pnl >= 0 ? '+' : ''}${f.realized_pnl.toFixed(2)})`,
      );
    }
  }

  const compactBuckets = new Map<
    string,
    {
      time: number;
      position: 'aboveBar' | 'belowBar';
      color: string;
      shape: 'arrowUp' | 'arrowDown' | 'circle';
      labels: string[];
      count: number;
    }
  >();
  const pushCompactMarker = (
    time: number,
    position: 'aboveBar' | 'belowBar',
    color: string,
    shape: 'arrowUp' | 'arrowDown' | 'circle',
    text: string,
  ) => {
    const key = `${time}|${position}`;
    const existing = compactBuckets.get(key);
    if (!existing) {
      compactBuckets.set(key, { time, position, color, shape, labels: [text], count: 1 });
      return;
    }
    existing.count += 1;
    existing.labels.push(text);
    existing.color = color;
    existing.shape = 'circle';
  };

  for (const td of traderDeliveries) {
    const markerColor = resolveThemeColor(td.color, theme);
    const tag = shortTraderTag(td.traderName);
    const sideCode = td.side === 'long' ? 'L' : 'S';
    const levText = td.leverage > 0 ? ` ${Math.round(td.leverage)}x` : '';
    const openSnapped = snapTimestampToBars(bars, td.openTime, tfSec);
    if (openSnapped != null) {
      if (!td.suppressMarker && !suppressTraderDeliveryMarkers) {
        if (td.compactReplayBadge) {
          const openColor = resolveThemeColor(td.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)', theme);
          pushCompactMarker(
            openSnapped,
            td.side === 'long' ? 'belowBar' : 'aboveBar',
            openColor,
            td.side === 'long' ? 'arrowUp' : 'arrowDown',
            `${td.side === 'long' ? 'B' : 'S'}${td.leverage > 0 ? ` ${Math.round(td.leverage)}x` : ''}`,
          );
        } else {
          markers.push({
            time: openSnapped as Time,
            position: td.side === 'long' ? 'belowBar' : 'aboveBar',
            color: markerColor,
            shape: td.side === 'long' ? 'arrowUp' : 'arrowDown',
            text: `${tag} ${sideCode}`,
          });
        }
      }
      pushNote(
        openSnapped,
        `[${td.source.toUpperCase()} · ${td.traderName}] ${translate('traders.openAction')} ${sideCode}${levText} @ ${fmtPrice(td.entryPrice)} (${fmtDateTimeSec(td.openTime)})`,
      );
    }
    if (td.closeTime > 0 && td.exitPrice > 0) {
      const closeSnapped = snapTimestampToBars(bars, td.closeTime, tfSec);
      if (closeSnapped != null) {
        const roiSign = td.roiPct >= 0 ? '+' : '';
        const pnlSign = td.realizedPnl >= 0 ? '+' : '';
        if (!td.suppressMarker && !suppressTraderDeliveryMarkers) {
          if (td.compactReplayBadge) {
            const closeColor = resolveThemeColor(td.realizedPnl >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)', theme);
            pushCompactMarker(
              closeSnapped,
              td.side === 'long' ? 'aboveBar' : 'belowBar',
              closeColor,
              'circle',
              `${td.realizedPnl >= 0 ? 'TP' : 'SL'} ${roiSign}${td.roiPct.toFixed(0)}%`,
            );
          } else {
            markers.push({
              time: closeSnapped as Time,
              position: td.side === 'long' ? 'aboveBar' : 'belowBar',
              color: markerColor,
              shape: 'circle',
              text: `${tag} ${roiSign}${td.roiPct.toFixed(0)}%`,
            });
          }
        }
        pushNote(
          closeSnapped,
          `[${td.source.toUpperCase()} · ${td.traderName}] ${translate('traders.closeAction')} ${sideCode}${levText} ${fmtPrice(td.entryPrice)} -> ${fmtPrice(td.exitPrice)} | PnL ${pnlSign}$${td.realizedPnl.toFixed(1)} (${roiSign}${td.roiPct.toFixed(1)}%)`,
        );
      }
    }
  }

  for (const bkt of compactBuckets.values()) {
    markers.push({
      time: bkt.time as Time,
      position: bkt.position,
      color: bkt.color,
      shape: bkt.shape,
      text: bkt.count === 1 ? bkt.labels[0] : `${bkt.labels[0]} ×${bkt.count}`,
    });
  }

  markers.sort((a, b) => Number(a.time) - Number(b.time));
  return { markers, notesByTime };
}

interface ChartFormatOverrides {
  tickFormatter?: (time: Time, tickMarkType: TickMarkType) => string;
  timeFormatter?: (time: Time) => string;
  priceFormatter?: (price: number) => string;
  disableAutoShiftRight?: boolean;
}

function toChartOptions(
  theme: ChartTheme,
  locale: Locale,
  overrides?: ChartFormatOverrides,
  includeInitialViewport = true,
  displayPrefs?: Pick<DisplayPrefs, 'chartFontSize' | 'showChartGrid'>,
) {
  const fontSize = displayPrefs?.chartFontSize ?? 12;
  const gridColor = displayPrefs?.showChartGrid === false ? 'transparent' : theme.gridLine;
  return {
    layout: {
      background: { type: ColorType.Solid, color: theme.bgCanvas },
      textColor: theme.textSecondary,
      fontFamily: theme.fontMono,
      fontSize,
    },
    grid: {
      vertLines: { color: gridColor },
      horzLines: { color: gridColor },
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: {
        color: withAlpha(theme.textSecondary, 0.35),
        width: 1 as const,
        style: LineStyle.Dashed,
        labelBackgroundColor: theme.bgElevated,
      },
      horzLine: {
        color: withAlpha(theme.textSecondary, 0.35),
        width: 1 as const,
        style: LineStyle.Dashed,
        labelBackgroundColor: theme.bgElevated,
      },
    },
    rightPriceScale: {
      borderColor: theme.borderHairline,
      minimumWidth: RIGHT_PRICE_SCALE_MIN_WIDTH,
      scaleMargins: { top: 0.08, bottom: 0.16 },
    },
    timeScale: {
      borderColor: theme.borderHairline,
      timeVisible: true,
      secondsVisible: false,
      ...(includeInitialViewport ? { rightOffset: 6, barSpacing: 8 } : {}),
      minBarSpacing: 0.5,
      shiftVisibleRangeOnNewBar: !overrides?.disableAutoShiftRight,
      tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
        overrides?.tickFormatter
          ? overrides.tickFormatter(time, tickMarkType)
          : fmtChartTickUtc8(time, tickMarkType),
    },
    localization: {
      locale: locale === 'en' ? 'en-US' : 'zh-CN',
      priceFormatter: (price: number) =>
        overrides?.priceFormatter ? overrides.priceFormatter(price) : fmtPrice(price),
      timeFormatter: (time: Time) =>
        overrides?.timeFormatter
          ? overrides.timeFormatter(time)
          : fmtChartCrosshairUtc8(time),
    },
  };
}

const KairosChart = memo(function KairosChart({
  chartId = 'main',
  symbol,
  timeframe,
  availableTimeframes = TIMEFRAMES,
  bars,
  entryZone = null,
  direction,
  priceLines = [],
  tradeSegment = null,
  backgroundTrades = EMPTY_BACKGROUND_TRADES,
  onSelectBackgroundTrade,
  onVisibleBackgroundTradeCountChange,
  viewportOverlayBadge = null,
  coverageWarning = null,
  anomalies = [],
  notices = [],
  fills = [],
  ticketSignalAt = null,
  drawings = [],
  timeAnnotations = EMPTY_TIME_ANNOTATIONS,
  traderDeliveries = EMPTY_TRADER_DELIVERIES,
  loading = false,
  error = null,
  statusSlot,
  symbolSlot,
  headerBadge,
  showTimeframeTabs = true,
  visibleRange = null,
  followLatest = false,
  loadingMore = false,
  sessionKey = '',
  hideInlineLoadingPill = false,
  cursorTs = null,
  onCursorDrag,
  onStepCursor,
  playing = false,
  onTogglePlay,
  playSpeed = 8,
  onPlaySpeedChange,
  stepBars = 1,
  onStepBarsChange,
  hideFuture = false,
  onToggleHideFuture,
  futureCount = null,
  tickFormatterOverride,
  timeFormatterOverride,
  priceFormatterOverride,
  disableAutoShiftRight = false,
  onChartPriceClick,
  pricePickPreview = null,
  onTimeframeChange,
  onLoadMoreHistory,
  onClosePane,
  onDragPriceLine,
  drawMode: drawModeProp,
  onDrawModeChange,
  onUserDrawing,
  onUpdateDrawing,
  onDeleteDrawing,
  onEraseDrawings,
  onChartReady,
}: KairosChartProps) {
  const { t, locale } = useI18n();
  const displayPrefs = useDisplayPrefs();
  const localeRef = useRef<Locale>(locale);
  localeRef.current = locale;

  const formatOverridesRef = useRef<ChartFormatOverrides>({
    tickFormatter: tickFormatterOverride,
    timeFormatter: timeFormatterOverride,
    priceFormatter: priceFormatterOverride,
    disableAutoShiftRight,
  });
  formatOverridesRef.current = {
    tickFormatter: tickFormatterOverride,
    timeFormatter: timeFormatterOverride,
    priceFormatter: priceFormatterOverride,
    disableAutoShiftRight,
  };
  const onChartPriceClickRef = useRef(onChartPriceClick);
  onChartPriceClickRef.current = onChartPriceClick;
  const pricePickPreviewRef = useRef<ChartPricePickPreviewSpec | null>(pricePickPreview);
  pricePickPreviewRef.current = pricePickPreview;
  const pickHoverRef = useRef<{ price: number; y: number } | null>(null);
  const onChartReadyRef = useRef(onChartReady);
  onChartReadyRef.current = onChartReady;
  const overlayHandledPointerRef = useRef(false);
  const suppressChartClickUntilRef = useRef(0);

  const shellRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);

  const bundleRef = useRef<ChartBundle | null>(null);
  const managedPriceLinesRef = useRef<IPriceLine[]>([]);
  const primitiveEmptyRef = useRef(true);
  const barsRef = useRef<Bar[]>(bars);
  barsRef.current = bars;
  const timeframeRef = useRef<Timeframe>(timeframe);
  timeframeRef.current = timeframe;
  const drawingsRef = useRef<ChartDrawingItem[]>(drawings);
  drawingsRef.current = drawings;
  const timeAnnotationsRef = useRef<readonly ChartTimeAnnotation[]>(timeAnnotations);
  timeAnnotationsRef.current = timeAnnotations;
  const priceLinesRef = useRef<ChartPriceLineSpec[]>(priceLines);
  priceLinesRef.current = priceLines;
  const notesByTimeRef = useRef<Map<number, string[]>>(new Map());

  const [theme, setTheme] = useState<ChartTheme>(() => readChartTheme());
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const [magnetEnabled, setMagnetEnabled] = useState(false);
  const magnetRef = useRef(false);
  magnetRef.current = magnetEnabled;

  const [drawMenuOpen, setDrawMenuOpen] = useState(false);
  const [drawMenuPos, setDrawMenuPos] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const drawMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const drawMenuPopupRef = useRef<HTMLDivElement | null>(null);
  const drawMenuItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastPointerRef = useRef<{
    clientX: number;
    clientY: number;
    shiftKey: boolean;
    ctrlOrMeta: boolean;
  } | null>(null);
  const onDeleteDrawingRef = useRef(onDeleteDrawing);
  onDeleteDrawingRef.current = onDeleteDrawing;

  const [selectedDrawingId, setSelectedDrawingId] = useState<number | null>(null);
  const selectedDrawingIdRef = useRef<number | null>(null);
  selectedDrawingIdRef.current = selectedDrawingId;

  const drawerId = useId();
  const drawerToggleRef = useRef<HTMLButtonElement | null>(null);
  const [dataDrawerOpen, setDataDrawerOpen] = useState(false);
  const dataDrawerOpenRef = useRef(false);
  dataDrawerOpenRef.current = dataDrawerOpen;
  const [visibleRangeIndices, setVisibleRangeIndices] = useState<{
    from: number;
    to: number;
  } | null>(null);
  const [kbdCursorIndex, setKbdCursorIndex] = useState<number | null>(null);
  const kbdCursorIndexRef = useRef<number | null>(null);
  kbdCursorIndexRef.current = kbdCursorIndex;
  const [activePricePickLineId, setActivePricePickLineId] = useState<string | null>(null);
  const activePricePickLineIdRef = useRef<string | null>(null);
  activePricePickLineIdRef.current = activePricePickLineId;
  const [repositionTarget, setRepositionTarget] = useState<RepositionDrawingTarget | null>(null);
  const repositionTargetRef = useRef<RepositionDrawingTarget | null>(null);
  repositionTargetRef.current = repositionTarget;
  const { announcement, announce } = useThrottledAnnouncement(180);
  const announceRef = useRef(announce);
  announceRef.current = announce;
  const tRef = useRef(t);
  tRef.current = t;

  const [localDrawMode, setLocalDrawMode] = useState<DrawMode>('none');
  const isControlledDrawMode = drawModeProp !== undefined;
  const isControlledDrawModeRef = useRef(isControlledDrawMode);
  isControlledDrawModeRef.current = isControlledDrawMode;
  const drawMode: DrawMode = isControlledDrawMode ? drawModeProp : localDrawMode;
  const drawModeRef = useRef(drawMode);
  drawModeRef.current = drawMode;
  const onDrawModeChangeRef = useRef(onDrawModeChange);
  onDrawModeChangeRef.current = onDrawModeChange;
  const setDrawMode = useCallback(
    (next: DrawMode | ((prev: DrawMode) => DrawMode)) => {
      if (isControlledDrawModeRef.current) {
        const resolved = typeof next === 'function' ? next(drawModeRef.current) : next;
        onDrawModeChangeRef.current?.(resolved);
      } else {
        setLocalDrawMode(next);
      }
    },
    [],
  );

  const [rulerHintKey, setRulerHintKey] = useState<
    'chart.hintRulerStep2' | 'chart.hintShapeStep2' | null
  >(null);
  const [smcOpen, setSmcOpen] = useState<boolean>(false);
  const [pinTooltip, setPinTooltip] = useState<PinTooltipInfo | null>(null);
  const [chartEpoch, setChartEpoch] = useState(0);

  const rulerCornerRef = useRef<RulerCorner | null>(null);
  const rulerPreviewRef = useRef<RulerCorner | null>(null);
  const rulerResultRef = useRef<{ a: RulerCorner; b: RulerCorner } | null>(null);
  const hoverPreviewRef = useRef<RulerCorner | null>(null);
  const magnetRingRef = useRef<Point2D | null>(null);
  const drawPressStartRef = useRef<Point2D | null>(null);
  const quickRulerActiveRef = useRef(false);
  const quickRulerStartRef = useRef<Point2D | null>(null);
  const hoveredHitRef = useRef<DrawingHitResult | null>(null);
  const editDragRef = useRef<{
    drawing: ChartDrawingItem;
    part: DrawingHitPart;
    startX: number;
    startY: number;
    origPts: Array<{ x: number; y: number; time: number; price: number }>;
    previewPoints: ChartDrawingPoint[];
    moved: boolean;
  } | null>(null);
  const dragLineRef = useRef<{
    id: string;
    title: string;
    color: string;
    price: number;
    referencePrice?: number;
  } | null>(null);
  const cursorDragRef = useRef(false);
  const cursorTsRef = useRef<number | null>(cursorTs);
  cursorTsRef.current = cursorTs;
  const onCursorDragRef = useRef(onCursorDrag);
  onCursorDragRef.current = onCursorDrag;
  const onDragPriceLineRef = useRef(onDragPriceLine);
  onDragPriceLineRef.current = onDragPriceLine;
  const onUserDrawingRef = useRef(onUserDrawing);
  onUserDrawingRef.current = onUserDrawing;
  const onUpdateDrawingRef = useRef(onUpdateDrawing);
  onUpdateDrawingRef.current = onUpdateDrawing;
  const onLoadMoreHistoryRef = useRef(onLoadMoreHistory);
  onLoadMoreHistoryRef.current = onLoadMoreHistory;
  const visibleRangeRef = useRef<ChartVisibleRangeRequest | null>(visibleRange);
  visibleRangeRef.current = visibleRange;
  const onSelectBackgroundTradeRef = useRef(onSelectBackgroundTrade);
  onSelectBackgroundTradeRef.current = onSelectBackgroundTrade;
  const onVisibleBgCountRef = useRef(onVisibleBackgroundTradeCountChange);
  onVisibleBgCountRef.current = onVisibleBackgroundTradeCountChange;
  const backgroundTradesRef = useRef<readonly ChartBackgroundTradeInput[]>(backgroundTrades);
  backgroundTradesRef.current = backgroundTrades;
  const snappedBgSegmentsRef = useRef<readonly BackgroundTradeSegmentSpec[]>([]);
  const hoveredBgTradeIdRef = useRef<string | null>(null);
  const bgClickCandidateRef = useRef<{ id: string; startX: number; startY: number } | null>(null);
  const lastReportedBgCountRef = useRef<number>(-1);

  // Incremental update tracking & viewport-lock refs
  const prevSeriesKeyRef = useRef('');
  const prevBarsSnapshotRef = useRef<Bar[]>([]);
  const prevFirstTimeRef = useRef<number | null>(null);
  const prevFirstOpenRef = useRef<number | null>(null);
  const prevCheckCloseRef = useRef<number | null>(null);
  const prevLenRef = useRef(0);
  const didInitViewRef = useRef(false);
  const appliedVisibleRangeSigRef = useRef<string | null>(null);
  const followEndRef = useRef(true);
  const isHoveringCrosshairRef = useRef(false);
  const hoveredBarTimeRef = useRef<number | null>(null);
  const isRestoringPrependRef = useRef(false);

  const reportVisibleBgCount = useCallback(() => {
    const cb = onVisibleBgCountRef.current;
    if (!cb) return;
    const list = backgroundTradesRef.current;
    const bundle = bundleRef.current;
    if (!bundle || list.length === 0 || barsRef.current.length === 0) {
      if (lastReportedBgCountRef.current !== 0) {
        lastReportedBgCountRef.current = 0;
        cb(0);
      }
      return;
    }
    let fromSec: number | null = null;
    let toSec: number | null = null;
    try {
      const lr = bundle.chart.timeScale().getVisibleLogicalRange();
      if (lr && Number.isFinite(lr.from) && Number.isFinite(lr.to)) {
        const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
        fromSec = logicalToTimestamp(barsRef.current, tfSec, lr.from);
        toSec = logicalToTimestamp(barsRef.current, tfSec, lr.to);
      }
    } catch {
      return;
    }
    if (fromSec == null || toSec == null) return;
    const minT = Math.min(fromSec, toSec);
    const maxT = Math.max(fromSec, toSec);
    let count = 0;
    for (let i = 0; i < list.length; i += 1) {
      const tr = list[i];
      const endT = tr.exitTime && tr.exitTime > tr.entryTime ? tr.exitTime : tr.entryTime;
      if (endT >= minT && tr.entryTime <= maxT) {
        count += 1;
      }
    }
    if (lastReportedBgCountRef.current !== count) {
      lastReportedBgCountRef.current = count;
      cb(count);
    }
  }, []);
  const reportVisibleBgCountRef = useRef(reportVisibleBgCount);
  reportVisibleBgCountRef.current = reportVisibleBgCount;
  const updateLegend = useCallback(
    (bar?: Bar) => {
      const target = legendRef.current;
      if (!target) return;
      if (!bar) {
        target.textContent = loading ? '' : t('chart.noBars');
        target.style.color = 'var(--text-muted)';
        return;
      }
      const chg = bar.open !== 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
      const amp = bar.open !== 0 ? ((bar.high - bar.low) / bar.open) * 100 : 0;
      const sign = chg >= 0 ? '+' : '';
      target.textContent = t('chart.ohlcLegend', {
        open: fmtPrice(bar.open),
        high: fmtPrice(bar.high),
        low: fmtPrice(bar.low),
        close: fmtPrice(bar.close),
        sign,
        chg: chg.toFixed(2),
        amp: amp.toFixed(2),
      });
      target.style.color = chg >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)';
    },
    [loading, t],
  );
  const renderLegendRef = useRef<(bar?: Bar) => void>(updateLegend);
  renderLegendRef.current = updateLegend;
  const paintOverlayRef = useRef<() => void>(() => {});
  const rafPaintRef = useRef<number | null>(null);
  const schedulePaintOverlay = useCallback(() => {
    if (rafPaintRef.current !== null) return;
    rafPaintRef.current = requestAnimationFrame(() => {
      rafPaintRef.current = null;
      paintOverlayRef.current();
    });
  }, []);

  // Observe theme changes on <html data-theme="...">
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(readChartTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  const timeToContinuousX = useCallback((tsSec: number): number | null => {
    const bundle = bundleRef.current;
    if (!bundle || !Number.isFinite(tsSec)) return null;
    const list = barsRef.current;
    const tsApi = bundle.chart.timeScale();
    if (list.length === 0) {
      const x = tsApi.timeToCoordinate(tsSec as Time);
      return x != null && Number.isFinite(x) ? x : null;
    }
    const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
    const logical = timestampToLogical(list, tfSec, tsSec);
    if (logical == null) return null;
    const lo = Math.floor(logical);
    const frac = logical - lo;
    const x0 = tsApi.logicalToCoordinate(lo as Logical);
    if (x0 == null || !Number.isFinite(x0)) return null;
    if (Math.abs(frac) < 1e-6) return x0;
    const x1 = tsApi.logicalToCoordinate((lo + 1) as Logical);
    return x1 != null && Number.isFinite(x1) ? x0 + frac * (x1 - x0) : x0;
  }, []);

  const priceToY = useCallback((price: number): number | null => {
    const bundle = bundleRef.current;
    if (!bundle) return null;
    const y = bundle.candleSeries.priceToCoordinate(price);
    return y != null && Number.isFinite(y) ? y : null;
  }, []);

  const mapDrawingPoint = useCallback(
    (p: ChartDrawingPoint): Point2D | null => {
      const x = timeToContinuousX(p.time);
      const y = priceToY(p.price);
      if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { x, y };
    },
    [timeToContinuousX, priceToY],
  );

  const remapRulerCorner = useCallback(
    (c: RulerCorner): RulerCorner | null => {
      const tSec = Number(c.time);
      const x = timeToContinuousX(tSec);
      const y = priceToY(c.price);
      if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const list = barsRef.current;
      const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
      const logical =
        list.length > 0 ? (timestampToLogical(list, tfSec, tSec) ?? c.logical) : c.logical;
      return { time: c.time, price: c.price, x, y, logical };
    },
    [timeToContinuousX, priceToY],
  );

  const xToContinuousPoint = useCallback(
    (
      x: number,
      y: number,
      opts?: {
        forceMagnet?: boolean;
        shiftAnchor?: RulerCorner | null;
        allowAngleLock?: boolean;
      },
    ): (RulerCorner & { snapped?: boolean }) | null => {
      const bundle = bundleRef.current;
      if (!bundle) return null;
      const rawPrice = bundle.candleSeries.coordinateToPrice(y) as number | null;
      if (rawPrice == null || !Number.isFinite(rawPrice) || rawPrice <= 0) return null;

      const tsApi = bundle.chart.timeScale();
      const list = barsRef.current;
      const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;

      if (list.length === 0) {
        const t = tsApi.coordinateToTime(x) as Time | null;
        if (t == null) return null;
        return { time: t, price: rawPrice, x, y, snapped: false };
      }

      const nearLog = tsApi.coordinateToLogical(x);
      if (nearLog == null || !Number.isFinite(Number(nearLog))) return null;

      const baseIdx = Math.round(Number(nearLog));
      const x0 = tsApi.logicalToCoordinate(baseIdx as Logical);
      const x1 = tsApi.logicalToCoordinate((baseIdx + 1) as Logical);
      const stepPx = x0 != null && x1 != null && x1 !== x0 ? x1 - x0 : 8;
      const exactLogical =
        x0 != null && stepPx > 0 ? baseIdx + (x - x0) / stepPx : Number(nearLog);

      let outLogical = exactLogical;
      let outX = x;
      let outY = y;
      let outPrice = rawPrice;
      const rawTs = logicalToTimestamp(list, tfSec, exactLogical);
      if (rawTs == null) return null;
      let outTimeSec = Math.round(rawTs);
      let snapped = false;

      if (opts?.forceMagnet && baseIdx >= 0 && baseIdx < list.length) {
        const bar = list[baseIdx];
        const mag = snapPriceToOhlc(
          rawPrice,
          bar,
          (p) => bundle.candleSeries.priceToCoordinate(p) as number | null,
          y,
          12,
        );
        if (mag.snapped) {
          snapped = true;
          outPrice = mag.price;
          outTimeSec = bar.time;
          outLogical = baseIdx;
          if (x0 != null && Number.isFinite(x0)) outX = x0;
          const sy = bundle.candleSeries.priceToCoordinate(mag.price) as number | null;
          if (sy != null && Number.isFinite(sy)) outY = sy;
        }
      }

      if (opts?.shiftAnchor && opts?.allowAngleLock) {
        const anc = opts.shiftAnchor;
        const ancMapped = remapRulerCorner(anc) ?? anc;
        const dx = outX - ancMapped.x;
        const dy = outY - ancMapped.y;
        if (Math.abs(dy) <= Math.abs(dx) * 0.42) {
          outPrice = anc.price;
          outY = ancMapped.y;
        } else if (Math.abs(dx) <= Math.abs(dy) * 0.42) {
          outTimeSec = Number(anc.time);
          outLogical = anc.logical ?? outLogical;
          outX = ancMapped.x;
        } else {
          const diagY = ancMapped.y + Math.sign(dy) * Math.abs(dx);
          const diagP = bundle.candleSeries.coordinateToPrice(diagY) as number | null;
          if (diagP != null && Number.isFinite(diagP) && diagP > 0) {
            outY = diagY;
            outPrice = diagP;
          }
        }
      }

      return {
        time: outTimeSec as Time,
        price: outPrice,
        x: outX,
        y: outY,
        logical: outLogical,
        snapped,
      };
    },
    [remapRulerCorner],
  );

  const paintOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const container = containerRef.current;
    const bundle = bundleRef.current;
    if (!canvas || !container) return;

    const { width, height } = syncOverlayCanvasSize(canvas, container);
    clearRulerCanvas(canvas);
    const ctx = canvas.getContext('2d');
    if (!ctx || !bundle) return;

    const currentTheme = themeRef.current;
    const plotWidth =
      bundle.chart.timeScale().width() || Math.max(1, width - RIGHT_PRICE_SCALE_MIN_WIDTH);
    const pane0Height =
      bundle.chart.panes()[0]?.getHeight?.() ?? height;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotWidth, pane0Height);
    ctx.clip();

    const activeEdit = editDragRef.current;
    const selId = selectedDrawingIdRef.current;
    const hoverId = hoveredHitRef.current?.drawing.id ?? null;
    const stepSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;

    for (const drawing of drawingsRef.current) {
      const isEditingThis = activeEdit != null && activeEdit.drawing.id === drawing.id;
      const spec = isEditingThis
        ? { ...drawing, points: activeEdit.previewPoints }
        : drawing;
      const visualState: DrawingVisualState =
        isEditingThis || drawing.id === selId
          ? 'selected'
          : drawing.id === hoverId
            ? 'hover'
            : 'normal';

      drawPersistedDrawing(
        ctx,
        plotWidth,
        pane0Height,
        spec,
        mapDrawingPoint,
        priceToY,
        currentTheme,
        visualState,
        stepSec,
      );
    }

    const mode = drawModeRef.current;
    const pair = rulerResultRef.current;

    if (pair) {
      const a = remapRulerCorner(pair.a);
      const b = remapRulerCorner(pair.b);
      if (a && b) {
        drawRulerOnCanvas(
          ctx,
          plotWidth,
          pane0Height,
          a,
          b,
          measureRuler(a, b, stepSec),
          currentTheme,
        );
      }
    } else if (mode === 'hline' && hoverPreviewRef.current) {
      drawPersistedDrawing(
        ctx,
        plotWidth,
        pane0Height,
        {
          kind: 'hline',
          points: [{ time: Number(hoverPreviewRef.current.time), price: hoverPreviewRef.current.price }],
        },
        mapDrawingPoint,
        priceToY,
        currentTheme,
        'preview',
      );
    } else if (rulerCornerRef.current && rulerPreviewRef.current) {
      const a = remapRulerCorner(rulerCornerRef.current) ?? rulerCornerRef.current;
      const b = remapRulerCorner(rulerPreviewRef.current) ?? rulerPreviewRef.current;
      if (quickRulerActiveRef.current || mode === 'ruler') {
        drawRulerOnCanvas(
          ctx,
          plotWidth,
          pane0Height,
          a,
          b,
          measureRuler(a, b, stepSec),
          currentTheme,
        );
      } else if (mode !== 'none') {
        drawPersistedDrawing(
          ctx,
          plotWidth,
          pane0Height,
          {
            kind: mode as DrawingKind,
            points: [
              { time: Number(a.time), price: a.price },
              { time: Number(b.time), price: b.price },
            ],
          },
          mapDrawingPoint,
          priceToY,
          currentTheme,
          'preview',
        );
      }
    }

    const magPt = magnetRingRef.current;
    if (magPt) {
      ctx.save();
      ctx.strokeStyle = currentTheme.accentBrand;
      ctx.fillStyle = withAlpha(currentTheme.accentBrand, 0.22);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(magPt.x, magPt.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    const drag = dragLineRef.current;
    if (drag) {
      const y = priceToY(drag.price);
      if (y != null) {
        drawPriceDragPreview(
          ctx,
          plotWidth,
          y,
          drag.title,
          drag.price,
          resolveThemeColor(drag.color, currentTheme),
          currentTheme,
          drag.referencePrice,
        );
      }
    } else if (mode === 'none') {
      const pp = pricePickPreviewRef.current;
      const ph = pickHoverRef.current;
      if (pp && ph && pp.referencePrice > 0 && ph.price > 0) {
        const y = priceToY(ph.price);
        if (y != null && Number.isFinite(y)) {
          drawPriceDragPreview(
            ctx,
            plotWidth,
            y,
            pp.label,
            ph.price,
            resolveThemeColor(pp.color, currentTheme),
            currentTheme,
            pp.referencePrice,
            0.85,
          );
        }
      }
    }

    if (timeAnnotationsRef.current.length > 0) {
      const mappedAnns: TimeAnnotationRenderSpec[] = [];
      for (const ann of timeAnnotationsRef.current) {
        const ax = timeToContinuousX(ann.time);
        if (ax != null && Number.isFinite(ax) && ax >= 0 && ax <= plotWidth) {
          mappedAnns.push({
            x: ax,
            title: ann.title,
            tone: ann.tone ?? 'info',
          });
        }
      }
      if (mappedAnns.length > 0) {
        drawTimeAnnotations(ctx, plotWidth, pane0Height, mappedAnns, currentTheme);
      }
    }

    ctx.restore();

    // Replay cursor spans all panes vertically
    const ct = cursorTsRef.current;
    if (ct != null && ct > 0) {
      const x = timeToContinuousX(ct);
      if (x != null && Number.isFinite(x)) {
        drawReplayCursor(ctx, plotWidth, height, x, ct, currentTheme);
      }
    }
  }, [mapDrawingPoint, priceToY, remapRulerCorner, timeToContinuousX]);

  paintOverlayRef.current = paintOverlay;

  const clearTransientRuler = useCallback(() => {
    rulerCornerRef.current = null;
    rulerPreviewRef.current = null;
    rulerResultRef.current = null;
    hoverPreviewRef.current = null;
    magnetRingRef.current = null;
    drawPressStartRef.current = null;
    quickRulerActiveRef.current = false;
    quickRulerStartRef.current = null;
    editDragRef.current = null;
    dragLineRef.current = null;
    pickHoverRef.current = null;
    cursorDragRef.current = false;
    setRulerHintKey(null);
    paintOverlayRef.current();
  }, []);

  const prevDrawModeRef = useRef<DrawMode>(drawMode);
  useEffect(() => {
    const prev = prevDrawModeRef.current;
    prevDrawModeRef.current = drawMode;
    if (prev !== drawMode) {
      clearTransientRuler();
      if (drawMode === 'none' && containerRef.current) {
        containerRef.current.style.cursor = '';
      }
    }
  }, [drawMode, clearTransientRuler]);

  // Mount chart instance (remounts only when metrics pane presence changes)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const currentTheme = themeRef.current;
    const chart = createChart(el, {
      ...toChartOptions(currentTheme, localeRef.current, formatOverridesRef.current),
      width: Math.max(1, el.clientWidth),
      height: Math.max(1, el.clientHeight),
    });

    const candleSeries = chart.addSeries(
      CandlestickSeries,
      {
        upColor: currentTheme.candleBull,
        downColor: currentTheme.candleBear,
        wickUpColor: currentTheme.candleBullWick,
        wickDownColor: currentTheme.candleBearWick,
        borderUpColor: currentTheme.candleBull,
        borderDownColor: currentTheme.candleBear,
        priceLineVisible: true,
        lastValueVisible: true,
      },
      0,
    );

    const volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        priceScaleId: 'vol',
        priceFormat: { type: 'volume' },
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    volumeSeries.priceScale().applyOptions({
      visible: false,
      scaleMargins: { top: 0.86, bottom: 0 },
    });

    const markerApi = createSeriesMarkers(candleSeries, []);
    const primitive = new KairosOverlayPrimitive();
    candleSeries.attachPrimitive(primitive);

    const onChartClick = (param: MouseEventParams<Time>) => {
      if (!onChartPriceClickRef.current || !param.point) return;
      if (
        drawModeRef.current !== 'none' ||
        dragLineRef.current != null ||
        editDragRef.current != null ||
        quickRulerActiveRef.current ||
        cursorDragRef.current ||
        overlayHandledPointerRef.current ||
        performance.now() < suppressChartClickUntilRef.current
      ) {
        return;
      }
      const px = candleSeries.coordinateToPrice(param.point.y);
      if (px != null && Number.isFinite(px) && px > 0) {
        onChartPriceClickRef.current(px);
      }
    };
    chart.subscribeClick(onChartClick);

    bundleRef.current = {
      chart,
      candleSeries,
      volumeSeries,
      markerApi,
      primitive,
    };
    didInitViewRef.current = false;
    appliedVisibleRangeSigRef.current = null;
    prevSeriesKeyRef.current = '';
    prevBarsSnapshotRef.current = [];
    prevFirstTimeRef.current = null;
    prevFirstOpenRef.current = null;
    prevCheckCloseRef.current = null;
    prevLenRef.current = 0;
    lastReportedBgCountRef.current = -1;
    setChartEpoch((e) => e + 1);

    const onCrosshairMove = (param: MouseEventParams<Time>) => {
      const list = barsRef.current;
      if (param.time == null) {
        isHoveringCrosshairRef.current = false;
        hoveredBarTimeRef.current = null;
        renderLegendRef.current(list[list.length - 1]);
        setPinTooltip((prev) => (prev === null ? prev : null));
        return;
      }
      isHoveringCrosshairRef.current = true;
      const tSec = Number(param.time);
      hoveredBarTimeRef.current = tSec;
      const bar = findBarByTime(list, tSec, true) ?? list[list.length - 1];
      renderLegendRef.current(bar);

      const notes = notesByTimeRef.current.get(tSec);
      if (notes && notes.length > 0) {
        setPinTooltip({ timeSec: tSec, items: notes });
      } else {
        setPinTooltip((prev) => (prev === null ? prev : null));
      }
    };

    const onVisibleRangeChange = () => {
      if (followLatest) {
        try {
          const range = chart.timeScale().getVisibleRange();
          const lastBar = barsRef.current[barsRef.current.length - 1];
          if (range && lastBar && typeof range.to === 'number') {
            const step = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
            followEndRef.current = range.to >= lastBar.time - step * 3;
          }
        } catch {
          // Ignore range read error.
        }
      }
      schedulePaintOverlay();
    };

    const onLogicalRangeChange = () => {
      schedulePaintOverlay();
      reportVisibleBgCountRef.current();
      if (dataDrawerOpenRef.current) {
        try {
          const lr = chart.timeScale().getVisibleLogicalRange();
          if (lr && Number.isFinite(lr.from) && Number.isFinite(lr.to)) {
            const nextFrom = Math.floor(lr.from);
            const nextTo = Math.ceil(lr.to);
            setVisibleRangeIndices((prev) =>
              prev && prev.from === nextFrom && prev.to === nextTo
                ? prev
                : { from: nextFrom, to: nextTo },
            );
          }
        } catch {
          // Ignore unready range read.
        }
      }
      if (isRestoringPrependRef.current) return;
      try {
        const logical = chart.timeScale().getVisibleLogicalRange();
        if (logical && logical.from < 120 && barsRef.current.length > 0) {
          onLoadMoreHistoryRef.current?.(barsRef.current[0].time);
        }
      } catch {
        // Ignore unready range read.
      }
    };

    chart.subscribeCrosshairMove(onCrosshairMove);
    chart.timeScale().subscribeVisibleTimeRangeChange(onVisibleRangeChange);
    chart.timeScale().subscribeVisibleLogicalRangeChange(onLogicalRangeChange);

    let lastW = Math.max(1, el.clientWidth);
    let lastH = Math.max(1, el.clientHeight);
    let roRaf: number | null = null;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const nextW = entry
        ? Math.floor(entry.contentRect.width)
        : containerRef.current?.clientWidth ?? 0;
      const nextH = entry
        ? Math.floor(entry.contentRect.height)
        : containerRef.current?.clientHeight ?? 0;
      if (nextW <= 0 || nextH <= 0 || (nextW === lastW && nextH === lastH)) return;
      lastW = nextW;
      lastH = nextH;
      chart.applyOptions({ width: nextW, height: nextH });
      if (roRaf !== null) cancelAnimationFrame(roRaf);
      roRaf = requestAnimationFrame(() => {
        roRaf = null;
        paintOverlayRef.current();
      });
    });
    ro.observe(el);

    onChartReadyRef.current?.({
      id: chartId,
      chart,
      series: candleSeries,
      getBars: () => barsRef.current,
      getTimeframeSec: () => TIMEFRAME_SECONDS[timeframeRef.current] ?? 300,
      requestHistoryBefore: (tsSec) => onLoadMoreHistoryRef.current?.(tsSec),
    });

    return () => {
      if (roRaf !== null) {
        cancelAnimationFrame(roRaf);
        roRaf = null;
      }
      if (rafPaintRef.current !== null) {
        cancelAnimationFrame(rafPaintRef.current);
        rafPaintRef.current = null;
      }
      onChartReadyRef.current?.(null);
      ro.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshairMove);
      chart.unsubscribeClick(onChartClick);
      chart.timeScale().unsubscribeVisibleTimeRangeChange(onVisibleRangeChange);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onLogicalRangeChange);
      try {
        candleSeries.detachPrimitive(primitive);
      } catch {
        // Ignore if disposed.
      }
      chart.remove();
      bundleRef.current = null;
    };
  }, [chartId, followLatest, schedulePaintOverlay]);

  // Apply theme, locale & blind formatter updates live without recreating chart
  // or resetting the user's current visible viewport (time/logical range & zoom).
  useEffect(() => {
    const bundle = bundleRef.current;
    if (!bundle) return;
    let savedLogical: { from: number; to: number } | null = null;
    try {
      const lr = bundle.chart.timeScale().getVisibleLogicalRange();
      if (lr && Number.isFinite(lr.from) && Number.isFinite(lr.to)) {
        savedLogical = { from: lr.from, to: lr.to };
      }
    } catch {
      savedLogical = null;
    }

    isRestoringPrependRef.current = true;
    try {
      bundle.chart.applyOptions(
        toChartOptions(
          theme,
          locale,
          {
            tickFormatter: tickFormatterOverride,
            timeFormatter: timeFormatterOverride,
            priceFormatter: priceFormatterOverride,
            disableAutoShiftRight,
          },
          false,
          displayPrefs,
        ),
      );
      bundle.candleSeries.applyOptions({
        upColor: theme.candleBull,
        downColor: theme.candleBear,
        wickUpColor: theme.candleBullWick,
        wickDownColor: theme.candleBearWick,
        borderUpColor: theme.candleBull,
        borderDownColor: theme.candleBear,
      });
      const currentBars = barsRef.current;
      if (currentBars.length > 0 && didInitViewRef.current) {
        const bullVolColor = withAlpha(theme.candleBull, 0.22);
        const bearVolColor = withAlpha(theme.candleBear, 0.22);
        bundle.volumeSeries.setData(
          currentBars.map((b) => ({
            time: b.time as Time,
            value: b.volume,
            color: b.close >= b.open ? bullVolColor : bearVolColor,
          })),
        );
      }
      bundle.primitive.refreshTheme(theme);
      if (savedLogical) {
        try {
          bundle.chart.timeScale().setVisibleLogicalRange(savedLogical);
        } catch {
          // Ignore restore error if range became invalid.
        }
      }
    } finally {
      isRestoringPrependRef.current = false;
    }
    paintOverlayRef.current();
  }, [
    theme,
    locale,
    tickFormatterOverride,
    timeFormatterOverride,
    priceFormatterOverride,
    disableAutoShiftRight,
    displayPrefs.chartFontSize,
    displayPrefs.showChartGrid,
  ]);

  // Refresh OHLC legend immediately when locale changes
  useEffect(() => {
    const list = barsRef.current;
    const hoverTs = hoveredBarTimeRef.current;
    const bar =
      isHoveringCrosshairRef.current && hoverTs != null
        ? (findBarByTime(list, hoverTs, true) ?? list[list.length - 1])
        : list[list.length - 1];
    updateLegend(bar);
  }, [updateLegend, chartEpoch]);

  // Update candle, volume, and metrics data without unwanted viewport jumps.
  useEffect(() => {
    const bundle = bundleRef.current;
    if (!bundle) return;

    const seriesKey = `${symbol}|${timeframe}|${sessionKey}`;
    const tfSec = TIMEFRAME_SECONDS[timeframe] ?? 300;
    const firstTime = bars[0]?.time ?? null;
    const firstOpen = bars[0]?.open ?? null;
    const checkIdx = prevLenRef.current >= 2 ? prevLenRef.current - 2 : 0;
    const checkClose = bars[checkIdx]?.close ?? null;
    const currentTheme = themeRef.current;
    const bullVolColor = withAlpha(currentTheme.candleBull, 0.22);
    const bearVolColor = withAlpha(currentTheme.candleBear, 0.22);

    const seriesChanged = prevSeriesKeyRef.current !== seriesKey;
    const vr = visibleRangeRef.current;
    const vrSig = visibleRangeSignature(vr);
    const hasPendingFocus =
      vr != null &&
      vrSig != null &&
      vrSig !== appliedVisibleRangeSigRef.current &&
      barsOverlapVisibleRange(bars, vr, tfSec);

    const canIncrementalUpdate =
      !seriesChanged &&
      prevFirstTimeRef.current === firstTime &&
      prevFirstOpenRef.current === firstOpen &&
      prevLenRef.current > 0 &&
      bars.length >= prevLenRef.current &&
      bars.length <= prevLenRef.current + INCREMENTAL_UPDATE_MAX_APPEND &&
      (prevLenRef.current < 2 || prevCheckCloseRef.current === checkClose);

    const isPrepend =
      !canIncrementalUpdate &&
      !seriesChanged &&
      prevFirstTimeRef.current != null &&
      firstTime != null &&
      firstTime < prevFirstTimeRef.current;

    if (canIncrementalUpdate) {
      const startIdx = Math.max(0, prevLenRef.current - 1);
      for (let i = startIdx; i < bars.length; i += 1) {
        const b = bars[i];
        bundle.candleSeries.update({
          time: b.time as Time,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        });
        bundle.volumeSeries.update({
          time: b.time as Time,
          value: b.volume,
          color: b.close >= b.open ? bullVolColor : bearVolColor,
        });
      }
    } else {
      const prevBars = prevBarsSnapshotRef.current;
      const oldFirstTime = prevFirstTimeRef.current;
      const shouldPreserveViewport =
        !seriesChanged &&
        !hasPendingFocus &&
        didInitViewRef.current &&
        prevBars.length > 0 &&
        bars.length > 0;

      let savedLogical: { from: number; to: number } | null = null;
      let savedFromTs: number | null = null;
      let savedToTs: number | null = null;
      if (shouldPreserveViewport) {
        try {
          const lr = bundle.chart.timeScale().getVisibleLogicalRange();
          if (lr && Number.isFinite(lr.from) && Number.isFinite(lr.to)) {
            savedLogical = { from: lr.from, to: lr.to };
            savedFromTs = logicalToTimestamp(prevBars, tfSec, lr.from);
            savedToTs = logicalToTimestamp(prevBars, tfSec, lr.to);
          }
        } catch {
          savedLogical = null;
        }
      }

      isRestoringPrependRef.current = true;
      try {
        bundle.candleSeries.setData(
          bars.map((b) => ({
            time: b.time as Time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          })),
        );
        bundle.volumeSeries.setData(
          bars.map((b) => ({
            time: b.time as Time,
            value: b.volume,
            color: b.close >= b.open ? bullVolColor : bearVolColor,
          })),
        );
        if (seriesChanged || hasPendingFocus || !didInitViewRef.current) {
          try {
            bundle.candleSeries.priceScale().applyOptions({ autoScale: true });
          } catch {
            // Ignore scale reset before attach settles.
          }
        }

        if (shouldPreserveViewport && savedLogical) {
          let restoredFrom: number | null = null;
          let restoredTo: number | null = null;

          if (oldFirstTime != null) {
            const shift = bars.findIndex((b) => b.time === oldFirstTime);
            if (shift >= 0 && isPrepend) {
              restoredFrom = savedLogical.from + shift;
              restoredTo = savedLogical.to + shift;
            }
          }
          if (
            (restoredFrom == null || restoredTo == null) &&
            savedFromTs != null &&
            savedToTs != null
          ) {
            const mappedFrom = timestampToLogical(bars, tfSec, savedFromTs);
            const mappedTo = timestampToLogical(bars, tfSec, savedToTs);
            if (
              mappedFrom != null &&
              mappedTo != null &&
              Number.isFinite(mappedFrom) &&
              Number.isFinite(mappedTo) &&
              mappedTo > mappedFrom
            ) {
              restoredFrom = mappedFrom;
              restoredTo = mappedTo;
            }
          }

          if (restoredFrom != null && restoredTo != null) {
            try {
              bundle.chart.timeScale().setVisibleLogicalRange({
                from: restoredFrom,
                to: restoredTo,
              });
            } catch {
              // Ignore restore error.
            }
            if (isPrepend && restoredFrom < 120 && bars.length > 0) {
              queueMicrotask(() => {
                onLoadMoreHistoryRef.current?.(barsRef.current[0]?.time ?? bars[0].time);
              });
            }
          }
        }
      } finally {
        isRestoringPrependRef.current = false;
      }
    }

    if (bars.length > 0) {
      if (!didInitViewRef.current || seriesChanged || hasPendingFocus) {
        isRestoringPrependRef.current = true;
        try {
          if (vr && vr.from != null && vr.to != null && barsOverlapVisibleRange(bars, vr, tfSec)) {
            try {
              bundle.chart.timeScale().setVisibleRange({ from: vr.from, to: vr.to });
              appliedVisibleRangeSigRef.current = vrSig;
            } catch {
              bundle.chart.timeScale().fitContent();
            }
          } else if (!didInitViewRef.current || seriesChanged) {
            if (bars.length > 160) {
              try {
                bundle.chart.timeScale().setVisibleLogicalRange({
                  from: bars.length - 160,
                  to: bars.length - 1 + 6,
                });
              } catch {
                bundle.chart.timeScale().fitContent();
              }
            } else {
              bundle.chart.timeScale().fitContent();
            }
          }
        } finally {
          isRestoringPrependRef.current = false;
        }
        didInitViewRef.current = true;
        followEndRef.current = true;
      } else if (!isPrepend && followLatest && followEndRef.current && bars.length > prevLenRef.current) {
        try {
          bundle.chart.timeScale().scrollToRealTime();
        } catch {
          // Ignore scroll error.
        }
      }
      prevSeriesKeyRef.current = seriesKey;
      prevBarsSnapshotRef.current = bars;
      prevFirstTimeRef.current = firstTime;
      prevFirstOpenRef.current = firstOpen;
      prevCheckCloseRef.current = bars.length >= 2 ? bars[bars.length - 2].close : firstOpen;
      prevLenRef.current = bars.length;
    } else {
      prevSeriesKeyRef.current = '';
      prevBarsSnapshotRef.current = [];
      prevFirstTimeRef.current = null;
      prevFirstOpenRef.current = null;
      prevCheckCloseRef.current = null;
      prevLenRef.current = 0;
    }

    if (!isHoveringCrosshairRef.current) {
      renderLegendRef.current(bars[bars.length - 1]);
    }
    paintOverlayRef.current();
    reportVisibleBgCountRef.current();
  }, [bars, symbol, timeframe, sessionKey, followLatest, chartEpoch]);

  const markerBarKey = `${bars.length}|${bars[0]?.time ?? 0}|${bars[bars.length - 1]?.time ?? 0}`;

  // Apply explicit visibleRange updates at most once per requestKey/signature
  // once loaded bars cover the target window (prevents double-jump & prepend reset).
  useEffect(() => {
    const bundle = bundleRef.current;
    const vrSig = visibleRangeSignature(visibleRange);
    if (!bundle || !visibleRange || !vrSig || vrSig === appliedVisibleRangeSigRef.current) {
      return;
    }
    const list = barsRef.current;
    if (list.length === 0) return;
    const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
    if (!barsOverlapVisibleRange(list, visibleRange, tfSec)) return;
    isRestoringPrependRef.current = true;
    try {
      bundle.chart.timeScale().setVisibleRange({
        from: visibleRange.from,
        to: visibleRange.to,
      });
      appliedVisibleRangeSigRef.current = vrSig;
      if (followLatest) {
        followEndRef.current = true;
      }
      paintOverlayRef.current();
      reportVisibleBgCountRef.current();
    } catch {
      // Ignore invalid range before data settles.
    } finally {
      isRestoringPrependRef.current = false;
    }
  }, [visibleRange, chartEpoch, markerBarKey, followLatest]);

  const smcBarKey = `${bars.length}|${bars[0]?.time ?? 0}|${bars[bars.length - 1]?.time ?? 0}|${bars.length >= 2 ? bars[bars.length - 2].close : 0}`;

  // Update markers: suppress tiny unboxed lightweight-charts text when Canvas overlay draws boxed pills.
  const suppressTraderDeliveryMarkers =
    tradeSegment != null || backgroundTrades.length > 0;
  useEffect(() => {
    const bundle = bundleRef.current;
    if (!bundle || !markerBarKey) return;
    const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
    const { markers, notesByTime } = buildChartMarkers(
      barsRef.current,
      anomalies,
      notices,
      fills,
      ticketSignalAt,
      traderDeliveries,
      suppressTraderDeliveryMarkers,
      theme,
      t,
      tfSec,
    );
    for (const ann of timeAnnotations) {
      const snapped = snapTimestampToBars(barsRef.current, ann.time, tfSec);
      if (snapped == null) continue;
      const msg = `${ann.title}${ann.note ? ` — ${ann.note}` : ''} (${fmtDateTimeSec(ann.time)})`;
      const prevNotes = notesByTime.get(snapped);
      if (prevNotes) prevNotes.push(msg);
      else notesByTime.set(snapped, [msg]);
    }
    notesByTimeRef.current = notesByTime;
    bundle.markerApi.setMarkers(markers);
    setPinTooltip((prev) => {
      if (!prev) return null;
      const nextItems = notesByTime.get(prev.timeSec);
      return nextItems && nextItems.length > 0
        ? { timeSec: prev.timeSec, items: nextItems }
        : null;
    });
  }, [markerBarKey, anomalies, notices, fills, ticketSignalAt, timeAnnotations, traderDeliveries, suppressTraderDeliveryMarkers, theme, t, chartEpoch]);

  const smcOverlay = useMemo(
    () => (smcOpen && smcBarKey ? computeSmcOverlay(bars) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [smcOpen, smcBarKey],
  );

  // Snap only background trades overlapping the loaded candle range (O(N) scan, zero DOM nodes).
  const snappedBackgroundSegments = useMemo<BackgroundTradeSegmentSpec[]>(() => {
    if (backgroundTrades.length === 0 || bars.length === 0) return [];
    const tfSec = TIMEFRAME_SECONDS[timeframe] ?? 300;
    const minT = bars[0].time - tfSec;
    const maxT = bars[bars.length - 1].time + tfSec;
    const out: BackgroundTradeSegmentSpec[] = [];
    for (let i = 0; i < backgroundTrades.length; i += 1) {
      const tr = backgroundTrades[i];
      const endT = tr.exitTime && tr.exitTime > tr.entryTime ? tr.exitTime : tr.entryTime;
      if (endT < minT || tr.entryTime > maxT) continue;
      const entryBarTime = snapTimestampToBars(bars, tr.entryTime, tfSec);
      if (entryBarTime == null || !Number.isFinite(tr.entryPrice) || tr.entryPrice <= 0) {
        continue;
      }
      const exitBarTime =
        tr.exitTime && tr.exitPrice && tr.exitPrice > 0
          ? snapTimestampToBars(bars, tr.exitTime, tfSec)
          : null;
      out.push({
        id: tr.id,
        entryBarTime,
        entryPrice: tr.entryPrice,
        exitBarTime,
        exitPrice: exitBarTime != null ? tr.exitPrice : null,
        profitable: tr.profitable,
        side: tr.side,
        roiPct: tr.roiPct,
        leverage: tr.leverage,
        realizedPnl: tr.realizedPnl,
        entryLabel: tr.entryLabel,
        exitLabel: tr.exitLabel,
      });
    }
    return out;
  }, [backgroundTrades, bars, timeframe]);

  snappedBgSegmentsRef.current = snappedBackgroundSegments;

  useEffect(() => {
    lastReportedBgCountRef.current = -1;
    reportVisibleBgCountRef.current();
  }, [backgroundTrades, markerBarKey, chartEpoch]);

  // Update single reusable ISeriesPrimitive (SMC + BackgroundTrades + EntryZone + 1R/2R/3R + TradeSegment)
  useEffect(() => {
    primitiveEmptyRef.current = true;
  }, [chartEpoch]);

  useEffect(() => {
    const bundle = bundleRef.current;
    if (!bundle) return;
    const entryLine = priceLines.find((l) => l.id === 'entry');
    const stopLine = priceLines.find((l) => l.id === 'stop');
    const targetLine = priceLines.find((l) => l.id === 'target');
    const isEmpty =
      !smcOverlay &&
      !entryZone &&
      !tradeSegment &&
      snappedBackgroundSegments.length === 0 &&
      !entryLine &&
      !stopLine &&
      !targetLine &&
      !ticketSignalAt;
    if (isEmpty && primitiveEmptyRef.current) return;
    primitiveEmptyRef.current = isEmpty;
    const tfSec = TIMEFRAME_SECONDS[timeframeRef.current] ?? 300;
    const entryBarTime =
      tradeSegment && bars.length > 0
        ? snapTimestampToBars(bars, tradeSegment.entryTime, tfSec)
        : null;
    const exitBarTime =
      tradeSegment && tradeSegment.exitTime && bars.length > 0
        ? snapTimestampToBars(bars, tradeSegment.exitTime, tfSec)
        : null;
    const overlaySpec: TicketOverlaySpec = {
      smc: smcOverlay,
      zoneLow: entryZone?.low ?? null,
      zoneHigh: entryZone?.high ?? null,
      signalAt: entryZone?.signalAt ?? ticketSignalAt ?? null,
      entryPrice: entryLine?.price ?? null,
      stopPrice: stopLine?.price ?? null,
      targetPrice: targetLine?.price ?? null,
      direction,
      firstBarTime: bars[0]?.time ?? null,
      lastBarTime: bars[bars.length - 1]?.time ?? null,
      backgroundSegments:
        snappedBackgroundSegments.length > 0 ? snappedBackgroundSegments : null,
      hoveredBackgroundTradeId: hoveredBgTradeIdRef.current,
      tradeSegment:
        entryBarTime != null && tradeSegment
          ? {
              entryBarTime,
              entryPrice: tradeSegment.entryPrice,
              exitBarTime,
              exitPrice: tradeSegment.exitPrice,
              profitable: tradeSegment.profitable,
              side: tradeSegment.side,
              roiPct: tradeSegment.roiPct,
              entryLabel: tradeSegment.entryLabel,
              exitLabel: tradeSegment.exitLabel,
            }
          : null,
    };
    bundle.primitive.setData(overlaySpec, theme);
  }, [
    smcOverlay,
    entryZone,
    ticketSignalAt,
    priceLines,
    tradeSegment,
    snappedBackgroundSegments,
    direction,
    bars,
    theme,
    chartEpoch,
  ]);

  // Sync horizontal price lines (Entry / Stop / Target / Liquidation)
  useEffect(() => {
    const bundle = bundleRef.current;
    if (!bundle) return;
    for (const line of managedPriceLinesRef.current) {
      try {
        bundle.candleSeries.removePriceLine(line);
      } catch {
        // Already removed.
      }
    }
    managedPriceLinesRef.current = [];
    for (const spec of priceLines) {
      if (!Number.isFinite(spec.price) || spec.price <= 0) continue;
      try {
        const resolvedColor = resolveThemeColor(spec.color, theme);
        const created = bundle.candleSeries.createPriceLine({
          price: spec.price,
          color: withAlpha(resolvedColor, 0.72),
          lineWidth: 1,
          lineStyle: spec.dashed ? LineStyle.Dashed : LineStyle.Dotted,
          axisLabelVisible: true,
          title: spec.title,
        });
        managedPriceLinesRef.current.push(created);
      } catch {
        // Series disposed.
      }
    }
  }, [priceLines, theme, chartEpoch]);

  // Repaint overlay canvas when drawings, timeAnnotations, cursorTs, theme, or locale change
  useEffect(() => {
    paintOverlay();
  }, [drawings, timeAnnotations, cursorTs, theme, locale, t, paintOverlay]);

  // Clear local transient drawing/selection state when switching symbol
  useEffect(() => {
    clearTransientRuler();
    setSelectedDrawingId(null);
    setKbdCursorIndex(null);
    setActivePricePickLineId(null);
    setRepositionTarget(null);
    hoveredHitRef.current = null;
    editDragRef.current = null;
    hoverPreviewRef.current = null;
    pickHoverRef.current = null;
    magnetRingRef.current = null;
  }, [symbol, clearTransientRuler]);

  // Pointer interaction: dual-gesture drawing, quick Shift+Drag ruler, selection/handle drag, right-click delete
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const getPlotBounds = (rect: DOMRect) => {
      const bundle = bundleRef.current;
      const plotWidth = bundle
        ? bundle.chart.timeScale().width() || Math.max(1, rect.width - RIGHT_PRICE_SCALE_MIN_WIDTH)
        : Math.max(1, rect.width - RIGHT_PRICE_SCALE_MIN_WIDTH);
      const pane0Height = bundle?.chart.panes()[0]?.getHeight?.() ?? rect.height;
      return { plotWidth, pane0Height };
    };

    const isInsidePlot = (x: number, y: number, plotWidth: number, pane0Height: number) =>
      x >= 0 && x <= plotWidth && y >= 0 && y <= pane0Height;

    const hitTestPriceLine = (y: number): ChartPriceLineSpec | null => {
      if (!onDragPriceLineRef.current) return null;
      const bundle = bundleRef.current;
      if (!bundle) return null;
      let best: { spec: ChartPriceLineSpec; dist: number } | null = null;
      for (const spec of priceLinesRef.current) {
        if (!spec.draggable || !Number.isFinite(spec.price)) continue;
        const ly = bundle.candleSeries.priceToCoordinate(spec.price);
        if (ly == null || !Number.isFinite(ly)) continue;
        const dist = Math.abs(ly - y);
        if (dist <= 8 && (best == null || dist < best.dist)) {
          best = { spec, dist };
        }
      }
      return best?.spec ?? null;
    };

    const getCursorX = (): number | null => {
      const ct = cursorTsRef.current;
      const bundle = bundleRef.current;
      if (ct == null || !onCursorDragRef.current || !bundle) return null;
      const x = timeToContinuousX(ct);
      return x != null && Number.isFinite(x) ? x : null;
    };

    const commitTwoPointShape = (mode: DrawMode, pending: RulerCorner, end: RulerCorner) => {
      if (mode !== 'none' && mode !== 'hline') {
        onUserDrawingRef.current?.(mode as DrawingKind, [
          { time: Number(pending.time), price: pending.price },
          { time: Number(end.time), price: end.price },
        ]);
      }
      rulerCornerRef.current = null;
      rulerPreviewRef.current = null;
      rulerResultRef.current = null;
      drawPressStartRef.current = null;
      magnetRingRef.current = null;
      setRulerHintKey(null);
      setDrawMode('none');
      paintOverlayRef.current();
    };

    let moveRaf = 0;

    const onMouseDownCapture = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target as Node | null;
      if (!target || !el.contains(target)) return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const { plotWidth, pane0Height } = getPlotBounds(rect);
      if (!isInsidePlot(x, y, plotWidth, pane0Height)) return;
      if (
        drawModeRef.current !== 'none' ||
        activePricePickLineIdRef.current != null ||
        repositionTargetRef.current != null ||
        e.shiftKey ||
        editDragRef.current != null ||
        cursorDragRef.current ||
        dragLineRef.current != null
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as Node | null;
      if (!target || !el.contains(target)) return;
      const bundle = bundleRef.current;
      if (!bundle) return;

      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const { plotWidth, pane0Height } = getPlotBounds(rect);
      if (!isInsidePlot(x, y, plotWidth, pane0Height)) return;

      const mode = drawModeRef.current;
      const useMagnet = magnetRef.current !== (e.ctrlKey || e.metaKey);
      overlayHandledPointerRef.current = false;

      // Single-pointer click-to-set for Entry/Stop/Target price lines (WCAG 2.2 SC 2.5.7)
      const pickLineId = activePricePickLineIdRef.current;
      if (pickLineId != null) {
        const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
        if (pt && pt.price > 0) {
          overlayHandledPointerRef.current = true;
          suppressChartClickUntilRef.current = performance.now() + 200;
          const lineSpec = priceLinesRef.current.find((l) => l.id === pickLineId);
          onDragPriceLineRef.current?.(pickLineId, pt.price);
          setActivePricePickLineId(null);
          announceRef.current(
            tRef.current('chart.announcePriceLineUpdated', {
              title: lineSpec?.title ?? pickLineId,
              price: fmtPrice(pt.price),
            }),
            true,
          );
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // Single-pointer click-to-reposition for drawing anchors p0/p1/p01/p10 (WCAG 2.2 SC 2.5.7)
      const repo = repositionTargetRef.current;
      if (repo != null) {
        const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
        const targetDrawing = drawingsRef.current.find((d) => d.id === repo.drawingId);
        if (pt && targetDrawing) {
          overlayHandledPointerRef.current = true;
          suppressChartClickUntilRef.current = performance.now() + 200;
          let nextPts = targetDrawing.points.map((p) => ({ ...p }));
          if (targetDrawing.kind === 'hline') {
            nextPts = [{ time: nextPts[0]?.time ?? Number(pt.time), price: pt.price }];
          } else if (nextPts.length >= 2) {
            if (repo.part === 'p0') {
              nextPts[0] = { time: Number(pt.time), price: pt.price };
            } else if (repo.part === 'p1') {
              nextPts[1] = { time: Number(pt.time), price: pt.price };
            } else if (repo.part === 'p01') {
              nextPts[0] = { ...nextPts[0], time: Number(pt.time) };
              nextPts[1] = { ...nextPts[1], price: pt.price };
            } else if (repo.part === 'p10') {
              nextPts[1] = { ...nextPts[1], time: Number(pt.time) };
              nextPts[0] = { ...nextPts[0], price: pt.price };
            }
          }
          onUpdateDrawingRef.current?.(targetDrawing.id, nextPts);
          setRepositionTarget(null);
          announceRef.current(tRef.current('chart.announceDrawingUpdated'), true);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      if (mode !== 'none') {
        overlayHandledPointerRef.current = true;
        suppressChartClickUntilRef.current = performance.now() + 200;
        const allowAngle = e.shiftKey && (mode === 'trend' || mode === 'ray');
        const pt = xToContinuousPoint(x, y, {
          forceMagnet: useMagnet,
          shiftAnchor: rulerCornerRef.current,
          allowAngleLock: allowAngle,
        });
        if (!pt) return;
        rulerResultRef.current = null;

        if (mode === 'hline') {
          hoverPreviewRef.current = null;
          magnetRingRef.current = null;
          onUserDrawingRef.current?.('hline', [{ time: Number(pt.time), price: pt.price }]);
          setDrawMode('none');
          paintOverlayRef.current();
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        const pending = rulerCornerRef.current;
        if (!pending) {
          rulerCornerRef.current = pt;
          rulerPreviewRef.current = pt;
          drawPressStartRef.current = { x, y };
          setRulerHintKey(mode === 'ruler' ? 'chart.hintRulerStep2' : 'chart.hintShapeStep2');
          paintOverlayRef.current();
        } else {
          commitTwoPointShape(mode, pending, pt);
        }
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Click anywhere in idle mode dismisses previous finished ruler
      if (rulerResultRef.current) {
        rulerResultRef.current = null;
        paintOverlayRef.current();
      }

      // Shift+Drag Quick Ruler
      if (e.shiftKey) {
        const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
        if (!pt) return;
        overlayHandledPointerRef.current = true;
        suppressChartClickUntilRef.current = performance.now() + 200;
        quickRulerActiveRef.current = true;
        quickRulerStartRef.current = { x, y };
        rulerCornerRef.current = pt;
        rulerPreviewRef.current = pt;
        paintOverlayRef.current();
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Replay vertical cursor drag (priority within ±6px)
      const cx = getCursorX();
      if (cx != null && Math.abs(x - cx) <= 6) {
        overlayHandledPointerRef.current = true;
        suppressChartClickUntilRef.current = performance.now() + 200;
        cursorDragRef.current = true;
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Draggable Entry / Stop / Target price line
      const line = hitTestPriceLine(y);
      if (line) {
        const price = bundle.candleSeries.coordinateToPrice(y) as number | null;
        if (price == null || !Number.isFinite(price)) return;
        overlayHandledPointerRef.current = true;
        suppressChartClickUntilRef.current = performance.now() + 200;
        dragLineRef.current = {
          id: line.id,
          title: line.dragTitle ?? line.title,
          color: line.color,
          price,
          referencePrice: line.referencePrice,
        };
        paintOverlayRef.current();
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Hit-test persisted drawings for selection + handle/body drag
      const hit = hitTestDrawingDetailed(
        x,
        y,
        plotWidth,
        drawingsRef.current,
        mapDrawingPoint,
        priceToY,
        selectedDrawingIdRef.current,
      );
      if (hit) {
        overlayHandledPointerRef.current = true;
        suppressChartClickUntilRef.current = performance.now() + 200;
        selectedDrawingIdRef.current = hit.drawing.id;
        setSelectedDrawingId(hit.drawing.id);
        const origPts = hit.drawing.points.map((p) => ({
          x: timeToContinuousX(p.time) ?? x,
          y: priceToY(p.price) ?? y,
          time: p.time,
          price: p.price,
        }));
        editDragRef.current = {
          drawing: hit.drawing,
          part: hit.part,
          startX: x,
          startY: y,
          origPts,
          previewPoints: hit.drawing.points.map((p) => ({ ...p })),
          moved: false,
        };
        paintOverlayRef.current();
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      if (selectedDrawingIdRef.current != null) {
        suppressChartClickUntilRef.current = performance.now() + 200;
        selectedDrawingIdRef.current = null;
        setSelectedDrawingId(null);
        paintOverlayRef.current();
      }

      // Passive hit-test for background trades in All-Deliveries mode (never blocks chart drag/zoom).
      bgClickCandidateRef.current = null;
      if (onSelectBackgroundTradeRef.current && snappedBgSegmentsRef.current.length > 0) {
        const tsApi = bundle.chart.timeScale();
        let bestId: string | null = null;
        let bestDist = 11;
        for (let i = 0; i < snappedBgSegmentsRef.current.length; i += 1) {
          const seg = snappedBgSegmentsRef.current[i];
          const x1 = tsApi.timeToCoordinate(seg.entryBarTime as Time);
          const y1 = bundle.candleSeries.priceToCoordinate(seg.entryPrice);
          const hasEntry = x1 != null && y1 != null && Number.isFinite(x1) && Number.isFinite(y1);
          const x2 =
            seg.exitBarTime != null ? tsApi.timeToCoordinate(seg.exitBarTime as Time) : null;
          const y2 =
            seg.exitPrice != null ? bundle.candleSeries.priceToCoordinate(seg.exitPrice) : null;
          const hasExit = x2 != null && y2 != null && Number.isFinite(x2) && Number.isFinite(y2);
          if (!hasEntry && !hasExit) continue;
          if (hasEntry) {
            const d1 = Math.hypot(x - x1, y - y1);
            if (d1 < bestDist) {
              bestDist = d1;
              bestId = seg.id;
            }
          }
          if (hasExit) {
            const d2 = Math.hypot(x - x2, y - y2);
            if (d2 < bestDist) {
              bestDist = d2;
              bestId = seg.id;
            }
          }
          if (hasEntry && hasExit) {
            const dLine = distPointToSegment(x, y, x1, y1, x2, y2);
            if (dLine <= 6 && dLine + 2 < bestDist) {
              bestDist = dLine + 2;
              bestId = seg.id;
            }
          }
        }
        if (bestId) {
          bgClickCandidateRef.current = { id: bestId, startX: x, startY: y };
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const bundle = bundleRef.current;
      if (!bundle) return;

      const isActiveInteraction =
        cursorDragRef.current ||
        dragLineRef.current != null ||
        editDragRef.current != null ||
        quickRulerActiveRef.current ||
        drawModeRef.current !== 'none';

      // Fast-path skip layout measurement when idle and pointer is outside this chart pane
      if (!isActiveInteraction) {
        const target = e.target as Node | null;
        if (!target || !el.contains(target)) {
          if (hoveredHitRef.current || magnetRingRef.current || hoverPreviewRef.current || pickHoverRef.current) {
            hoveredHitRef.current = null;
            magnetRingRef.current = null;
            hoverPreviewRef.current = null;
            pickHoverRef.current = null;
            if (el.style.cursor !== '') el.style.cursor = '';
            paintOverlayRef.current();
          }
          return;
        }
      }

      lastPointerRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        shiftKey: e.shiftKey,
        ctrlOrMeta: e.ctrlKey || e.metaKey,
      };

      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const { plotWidth, pane0Height } = getPlotBounds(rect);
      const useMagnet = magnetRef.current !== (e.ctrlKey || e.metaKey);

      if (cursorDragRef.current) {
        const pt = xToContinuousPoint(x, y, { forceMagnet: false });
        if (pt && Number.isFinite(Number(pt.time))) {
          onCursorDragRef.current?.(Number(pt.time));
        }
        e.preventDefault();
        return;
      }

      if (dragLineRef.current) {
        const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
        if (pt && pt.price > 0) {
          dragLineRef.current = { ...dragLineRef.current, price: pt.price };
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        }
        e.preventDefault();
        return;
      }

      const ed = editDragRef.current;
      if (ed) {
        if (Math.hypot(x - ed.startX, y - ed.startY) >= 2) {
          ed.moved = true;
        }
        const kind = ed.drawing.kind;
        if (kind === 'hline') {
          const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
          if (pt) {
            ed.previewPoints = [{ time: ed.origPts[0]?.time ?? Number(pt.time), price: pt.price }];
          }
        } else if (ed.origPts.length >= 2) {
          const part = ed.part;
          if (part === 'p0' || part === 'p1') {
            const ancIdx = part === 'p0' ? 1 : 0;
            const editIdx = part === 'p0' ? 0 : 1;
            const ancOrig = ed.origPts[ancIdx];
            const ancCorner: RulerCorner = {
              time: ancOrig.time as Time,
              price: ancOrig.price,
              x: ancOrig.x,
              y: ancOrig.y,
            };
            const pt = xToContinuousPoint(x, y, {
              forceMagnet: useMagnet,
              shiftAnchor: ancCorner,
              allowAngleLock: e.shiftKey && (kind === 'trend' || kind === 'ray'),
            });
            if (pt) {
              ed.previewPoints[editIdx] = { time: Number(pt.time), price: pt.price };
              magnetRingRef.current = pt.snapped ? { x: pt.x, y: pt.y } : null;
            }
          } else if (part === 'p01' || part === 'p10') {
            const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
            if (pt) {
              const p0 = { ...ed.previewPoints[0] };
              const p1 = { ...ed.previewPoints[1] };
              if (part === 'p01') {
                p0.time = Number(pt.time);
                p1.price = pt.price;
              } else {
                p1.time = Number(pt.time);
                p0.price = pt.price;
              }
              ed.previewPoints = [p0, p1];
              magnetRingRef.current = pt.snapped ? { x: pt.x, y: pt.y } : null;
            }
          } else {
            const dx = x - ed.startX;
            const dy = y - ed.startY;
            const next0 = xToContinuousPoint(ed.origPts[0].x + dx, ed.origPts[0].y + dy, {
              forceMagnet: false,
            });
            const next1 = xToContinuousPoint(ed.origPts[1].x + dx, ed.origPts[1].y + dy, {
              forceMagnet: false,
            });
            if (next0 && next1) {
              ed.previewPoints = [
                { time: Number(next0.time), price: next0.price },
                { time: Number(next1.time), price: next1.price },
              ];
            }
          }
        }
        el.style.cursor = ed.part === 'body' ? 'grabbing' : 'crosshair';
        if (moveRaf) cancelAnimationFrame(moveRaf);
        moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        e.preventDefault();
        return;
      }

      const mode = drawModeRef.current;
      if (quickRulerActiveRef.current || mode !== 'none') {
        const inside = isInsidePlot(x, y, plotWidth, pane0Height);
        el.style.cursor = inside ? 'crosshair' : '';
        if (!inside) {
          if (magnetRingRef.current || hoverPreviewRef.current) {
            magnetRingRef.current = null;
            hoverPreviewRef.current = null;
            if (moveRaf) cancelAnimationFrame(moveRaf);
            moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
          }
          return;
        }
        const allowAngle = e.shiftKey && (mode === 'trend' || mode === 'ray');
        const pt = xToContinuousPoint(x, y, {
          forceMagnet: useMagnet,
          shiftAnchor: rulerCornerRef.current,
          allowAngleLock: allowAngle,
        });
        const hadMagnetRing = magnetRingRef.current != null;
        magnetRingRef.current = pt?.snapped ? { x: pt.x, y: pt.y } : null;
        if (mode === 'hline') {
          hoverPreviewRef.current = pt;
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        } else if (rulerCornerRef.current && pt) {
          rulerPreviewRef.current = pt;
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        } else if (useMagnet || hadMagnetRing) {
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        }
        return;
      }

      if (magnetRingRef.current) {
        magnetRingRef.current = null;
        if (moveRaf) cancelAnimationFrame(moveRaf);
        moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
      }

      if (!isInsidePlot(x, y, plotWidth, pane0Height)) {
        if (hoveredHitRef.current || pickHoverRef.current) {
          hoveredHitRef.current = null;
          pickHoverRef.current = null;
          paintOverlayRef.current();
        }
        if (el.style.cursor !== '') el.style.cursor = '';
        return;
      }

      const cx = getCursorX();
      const nearCursor = cx != null && Math.abs(x - cx) <= 6;
      const nearLine = hitTestPriceLine(y) != null;
      const hit =
        !nearCursor && !nearLine
          ? hitTestDrawingDetailed(
              x,
              y,
              plotWidth,
              drawingsRef.current,
              mapDrawingPoint,
              priceToY,
              selectedDrawingIdRef.current,
            )
          : null;

      const prevHoverId = hoveredHitRef.current?.drawing.id ?? null;
      const nextHoverId = hit?.drawing.id ?? null;
      hoveredHitRef.current = hit;
      if (prevHoverId !== nextHoverId) {
        if (moveRaf) cancelAnimationFrame(moveRaf);
        moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
      }

      let nextBgHoverId: string | null = null;
      if (
        !nearCursor &&
        !nearLine &&
        !hit &&
        onSelectBackgroundTradeRef.current &&
        snappedBgSegmentsRef.current.length > 0
      ) {
        const tsApi = bundle.chart.timeScale();
        let bestDist = 11;
        for (let i = 0; i < snappedBgSegmentsRef.current.length; i += 1) {
          const seg = snappedBgSegmentsRef.current[i];
          const x1 = tsApi.timeToCoordinate(seg.entryBarTime as Time);
          const y1 = bundle.candleSeries.priceToCoordinate(seg.entryPrice);
          const hasEntry = x1 != null && y1 != null && Number.isFinite(x1) && Number.isFinite(y1);
          const x2 =
            seg.exitBarTime != null ? tsApi.timeToCoordinate(seg.exitBarTime as Time) : null;
          const y2 =
            seg.exitPrice != null ? bundle.candleSeries.priceToCoordinate(seg.exitPrice) : null;
          const hasExit = x2 != null && y2 != null && Number.isFinite(x2) && Number.isFinite(y2);
          if (!hasEntry && !hasExit) continue;
          if (hasEntry) {
            const d1 = Math.hypot(x - x1, y - y1);
            if (d1 < bestDist) {
              bestDist = d1;
              nextBgHoverId = seg.id;
            }
          }
          if (hasExit) {
            const d2 = Math.hypot(x - x2, y - y2);
            if (d2 < bestDist) {
              bestDist = d2;
              nextBgHoverId = seg.id;
            }
          }
          if (hasEntry && hasExit) {
            const dLine = distPointToSegment(x, y, x1, y1, x2, y2);
            if (dLine <= 6 && dLine + 2 < bestDist) {
              bestDist = dLine + 2;
              nextBgHoverId = seg.id;
            }
          }
        }
      }
      if (hoveredBgTradeIdRef.current !== nextBgHoverId) {
        hoveredBgTradeIdRef.current = nextBgHoverId;
        bundle.primitive.setHoveredBackgroundTradeId(nextBgHoverId);
      }

      const showPickPreview =
        !nearCursor &&
        !nearLine &&
        !hit &&
        !nextBgHoverId &&
        pricePickPreviewRef.current != null &&
        pricePickPreviewRef.current.referencePrice > 0;
      if (showPickPreview) {
        const hoverPx = bundle.candleSeries.coordinateToPrice(y) as number | null;
        if (hoverPx != null && Number.isFinite(hoverPx) && hoverPx > 0) {
          pickHoverRef.current = { price: hoverPx, y };
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        } else if (pickHoverRef.current) {
          pickHoverRef.current = null;
          if (moveRaf) cancelAnimationFrame(moveRaf);
          moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
        }
      } else if (pickHoverRef.current) {
        pickHoverRef.current = null;
        if (moveRaf) cancelAnimationFrame(moveRaf);
        moveRaf = requestAnimationFrame(() => paintOverlayRef.current());
      }

      const wantCursor = nearCursor
        ? 'ew-resize'
        : nearLine
          ? 'ns-resize'
          : hit
            ? hit.part === 'body'
              ? 'grab'
              : 'pointer'
            : nextBgHoverId
              ? 'pointer'
              : '';
      if (el.style.cursor !== wantCursor) {
        el.style.cursor = wantCursor;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const useMagnet = magnetRef.current !== (e.ctrlKey || e.metaKey);

      if (
        overlayHandledPointerRef.current ||
        cursorDragRef.current ||
        dragLineRef.current != null ||
        editDragRef.current != null ||
        quickRulerActiveRef.current ||
        drawPressStartRef.current != null
      ) {
        suppressChartClickUntilRef.current = performance.now() + 200;
        overlayHandledPointerRef.current = false;
      }

      if (cursorDragRef.current) {
        cursorDragRef.current = false;
        return;
      }
      const drag = dragLineRef.current;
      if (drag) {
        dragLineRef.current = null;
        paintOverlayRef.current();
        onDragPriceLineRef.current?.(drag.id, drag.price);
        return;
      }

      const ed = editDragRef.current;
      if (ed) {
        editDragRef.current = null;
        magnetRingRef.current = null;
        paintOverlayRef.current();
        if (ed.moved) {
          onUpdateDrawingRef.current?.(ed.drawing.id, ed.previewPoints);
        }
        return;
      }

      if (quickRulerActiveRef.current) {
        quickRulerActiveRef.current = false;
        const start = quickRulerStartRef.current;
        quickRulerStartRef.current = null;
        const pending = rulerCornerRef.current;
        const pt = xToContinuousPoint(x, y, { forceMagnet: useMagnet });
        if (pending && pt && start && Math.hypot(x - start.x, y - start.y) >= 4) {
          onUserDrawingRef.current?.('ruler', [
            { time: Number(pending.time), price: pending.price },
            { time: Number(pt.time), price: pt.price },
          ]);
        }
        rulerCornerRef.current = null;
        rulerPreviewRef.current = null;
        rulerResultRef.current = null;
        magnetRingRef.current = null;
        paintOverlayRef.current();
        return;
      }

      const press = drawPressStartRef.current;
      if (press) {
        drawPressStartRef.current = null;
        const mode = drawModeRef.current;
        const pending = rulerCornerRef.current;
        if (
          mode !== 'none' &&
          mode !== 'hline' &&
          pending &&
          Math.hypot(x - press.x, y - press.y) >= 5
        ) {
          const allowAngle = e.shiftKey && (mode === 'trend' || mode === 'ray');
          const pt =
            xToContinuousPoint(x, y, {
              forceMagnet: useMagnet,
              shiftAnchor: pending,
              allowAngleLock: allowAngle,
            }) ?? rulerPreviewRef.current;
          if (pt) {
            commitTwoPointShape(mode, pending, pt);
          }
        }
      }

      const bgCand = bgClickCandidateRef.current;
      bgClickCandidateRef.current = null;
      if (bgCand && Math.hypot(x - bgCand.startX, y - bgCand.startY) <= 5) {
        onSelectBackgroundTradeRef.current?.(bgCand.id);
      }
    };

    const onPointerCancel = () => {
      overlayHandledPointerRef.current = false;
      bgClickCandidateRef.current = null;
      if (
        cursorDragRef.current ||
        dragLineRef.current ||
        editDragRef.current ||
        quickRulerActiveRef.current ||
        drawPressStartRef.current ||
        magnetRingRef.current ||
        hoverPreviewRef.current
      ) {
        clearTransientRuler();
        el.style.cursor = '';
      }
    };

    const onPointerLeave = () => {
      lastPointerRef.current = null;
      bgClickCandidateRef.current = null;
      if (hoveredBgTradeIdRef.current !== null) {
        hoveredBgTradeIdRef.current = null;
        bundleRef.current?.primitive.setHoveredBackgroundTradeId(null);
      }
      if (
        !editDragRef.current &&
        !dragLineRef.current &&
        !cursorDragRef.current &&
        !quickRulerActiveRef.current
      ) {
        if (hoveredHitRef.current || magnetRingRef.current || hoverPreviewRef.current || pickHoverRef.current) {
          hoveredHitRef.current = null;
          magnetRingRef.current = null;
          hoverPreviewRef.current = null;
          pickHoverRef.current = null;
          el.style.cursor = '';
          paintOverlayRef.current();
        }
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      if (
        drawModeRef.current !== 'none' ||
        rulerCornerRef.current ||
        rulerResultRef.current
      ) {
        e.preventDefault();
        clearTransientRuler();
        setDrawMode('none');
      }
    };

    window.addEventListener('mousedown', onMouseDownCapture, { capture: true });
    window.addEventListener('pointerdown', onPointerDown, { capture: true });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    el.addEventListener('pointerleave', onPointerLeave);
    el.addEventListener('contextmenu', onContextMenu);

    return () => {
      if (moveRaf) cancelAnimationFrame(moveRaf);
      window.removeEventListener('mousedown', onMouseDownCapture, {
        capture: true,
      } as EventListenerOptions);
      window.removeEventListener('pointerdown', onPointerDown, {
        capture: true,
      } as EventListenerOptions);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      el.removeEventListener('pointerleave', onPointerLeave);
      el.removeEventListener('contextmenu', onContextMenu);
    };
  }, [mapDrawingPoint, priceToY, timeToContinuousX, xToContinuousPoint, clearTransientRuler]);

  // Recompute magnet preview immediately when magnet toggle or Ctrl/Meta modifier changes
  const refreshMagnetPreview = useCallback(
    (ctrlOrMetaOverride?: boolean) => {
      const lp = lastPointerRef.current;
      const el = containerRef.current;
      const bundle = bundleRef.current;
      if (!lp || !el || !bundle) return;
      const mode = drawModeRef.current;
      if (mode === 'none' && !quickRulerActiveRef.current && !editDragRef.current && !dragLineRef.current) {
        if (magnetRingRef.current) {
          magnetRingRef.current = null;
          paintOverlayRef.current();
        }
        return;
      }
      const rect = el.getBoundingClientRect();
      const x = lp.clientX - rect.left;
      const y = lp.clientY - rect.top;
      const plotWidth =
        bundle.chart.timeScale().width() || Math.max(1, rect.width - RIGHT_PRICE_SCALE_MIN_WIDTH);
      const pane0Height = bundle.chart.panes()[0]?.getHeight?.() ?? rect.height;
      if (x < 0 || x > plotWidth || y < 0 || y > pane0Height) {
        magnetRingRef.current = null;
        hoverPreviewRef.current = null;
        paintOverlayRef.current();
        return;
      }
      const ctrlOrMeta = ctrlOrMetaOverride ?? lp.ctrlOrMeta;
      const useMagnet = magnetRef.current !== ctrlOrMeta;
      const allowAngle = lp.shiftKey && (mode === 'trend' || mode === 'ray');
      const pt = xToContinuousPoint(x, y, {
        forceMagnet: useMagnet,
        shiftAnchor: rulerCornerRef.current,
        allowAngleLock: allowAngle,
      });
      magnetRingRef.current = pt?.snapped ? { x: pt.x, y: pt.y } : null;
      if (mode === 'hline') {
        hoverPreviewRef.current = pt;
      } else if (rulerCornerRef.current && pt) {
        rulerPreviewRef.current = pt;
      }
      paintOverlayRef.current();
    },
    [xToContinuousPoint],
  );

  useEffect(() => {
    refreshMagnetPreview();
  }, [magnetEnabled, refreshMagnetPreview]);

  // Escape exits active drawing/selection; Delete/Backspace removes selected drawing; Ctrl/Meta updates magnet preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        if (lastPointerRef.current) {
          lastPointerRef.current.ctrlOrMeta = true;
          refreshMagnetPreview(true);
        }
        return;
      }
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Escape') {
        if (activePricePickLineIdRef.current != null) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setActivePricePickLineId(null);
          return;
        }
        if (repositionTargetRef.current != null) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setRepositionTarget(null);
          return;
        }
        if (
          drawModeRef.current !== 'none' ||
          rulerCornerRef.current ||
          rulerResultRef.current ||
          editDragRef.current ||
          dragLineRef.current ||
          quickRulerActiveRef.current
        ) {
          e.preventDefault();
          e.stopImmediatePropagation();
          clearTransientRuler();
          setDrawMode('none');
          return;
        }
        if (selectedDrawingIdRef.current != null) {
          e.preventDefault();
          e.stopImmediatePropagation();
          selectedDrawingIdRef.current = null;
          setSelectedDrawingId(null);
          paintOverlayRef.current();
        }
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedDrawingIdRef.current != null) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const targetId = selectedDrawingIdRef.current;
        selectedDrawingIdRef.current = null;
        setSelectedDrawingId(null);
        hoveredHitRef.current = null;
        onDeleteDrawingRef.current?.(targetId);
        announceRef.current(tRef.current('chart.announceDrawingDeleted'), true);
        paintOverlayRef.current();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        if (lastPointerRef.current) {
          lastPointerRef.current.ctrlOrMeta = false;
          refreshMagnetPreview(false);
        }
      }
    };
    const onPointerDownOutside = (e: PointerEvent) => {
      if (selectedDrawingIdRef.current == null) return;
      const root = shellRef.current;
      const target = e.target;
      if (root && target instanceof Node && !root.contains(target)) {
        selectedDrawingIdRef.current = null;
        setSelectedDrawingId(null);
        paintOverlayRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', onPointerDownOutside, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerdown', onPointerDownOutside, { capture: true });
    };
  }, [clearTransientRuler, refreshMagnetPreview]);

  const closeDrawMenu = useCallback((returnFocus = false) => {
    setDrawMenuOpen(false);
    setDrawMenuPos(null);
    if (returnFocus) {
      requestAnimationFrame(() => drawMenuTriggerRef.current?.focus());
    }
  }, []);

  const toggleDrawTool = (next: DrawMode) => {
    clearTransientRuler();
    setDrawMenuOpen(false);
    setDrawMenuPos(null);
    setDrawMode((prev) => (prev === next ? 'none' : next));
  };

  const updateDrawMenuPosition = useCallback(() => {
    const trigger = drawMenuTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 152;
    const estimatedHeight = 148;
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      96,
      Math.min(240, openUp ? spaceAbove - 4 : spaceBelow - 4),
    );
    const actualHeight = Math.min(estimatedHeight, maxHeight);
    const top = openUp
      ? Math.max(margin, rect.top - actualHeight - 6)
      : Math.min(window.innerHeight - margin - actualHeight, rect.bottom + 6);
    const left = Math.max(
      margin,
      Math.min(window.innerWidth - menuWidth - margin, rect.right - menuWidth),
    );
    setDrawMenuPos({ top, left, maxHeight });
  }, []);

  useEffect(() => {
    if (!drawMenuOpen) return;
    updateDrawMenuPosition();
    const focusTimer = window.setTimeout(() => {
      drawMenuItemRefs.current[0]?.focus();
    }, 10);

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (drawMenuPopupRef.current && target && drawMenuPopupRef.current.contains(target)) ||
        (drawMenuTriggerRef.current && target && drawMenuTriggerRef.current.contains(target))
      ) {
        return;
      }
      closeDrawMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeDrawMenu(true);
      }
    };
    const onViewportChange = () => updateDrawMenuPosition();

    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [drawMenuOpen, updateDrawMenuPosition, closeDrawMenu]);

  const timeframeOptions = useMemo<ReadonlyArray<SegmentedOption<Timeframe>>>(
    () =>
      availableTimeframes.map((tf) => ({
        value: tf,
        label: tf,
        activeColor: 'var(--accent-brand)',
      })),
    [availableTimeframes],
  );

  const extraDrawTools = useMemo<
    Array<{ mode: DrawMode; label: string; icon: ReactNode }>
  >(
    () => [
      { mode: 'trend', label: t('chart.toolTrend'), icon: <TrendingUp className="h-3.5 w-3.5" /> },
      { mode: 'ray', label: t('chart.toolRay'), icon: <ArrowUpRight className="h-3.5 w-3.5" /> },
      { mode: 'region', label: t('chart.toolRegion'), icon: <Square className="h-3.5 w-3.5" /> },
      { mode: 'fib', label: t('chart.toolFib'), icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
    ],
    [loading, t],
  );
  const isExtraDrawActive =
    drawMode === 'trend' || drawMode === 'ray' || drawMode === 'region' || drawMode === 'fib';

  const displaySymbol = symbol ? symbol.replace(/:USDT$/, '') : '—';

  const chartAriaLabel = useMemo(() => {
    const summary = summarizeBarsRange(bars);
    if (!summary) {
      return t('chart.canvasAriaEmpty', { symbol: displaySymbol, timeframe });
    }
    return t('chart.canvasAriaSummary', {
      symbol: displaySymbol,
      timeframe,
      count: bars.length,
      low: fmtPrice(summary.low),
      high: fmtPrice(summary.high),
      close: fmtPrice(summary.latest.close),
    });
  }, [bars, displaySymbol, timeframe, t]);

  const focusBarByIndex = useCallback(
    (idx: number) => {
      const list = barsRef.current;
      if (list.length === 0) return;
      const clamped = Math.max(0, Math.min(list.length - 1, idx));
      const bar = list[clamped];
      setKbdCursorIndex(clamped);
      isHoveringCrosshairRef.current = true;
      hoveredBarTimeRef.current = bar.time;
      renderLegendRef.current(bar);

      const notes = notesByTimeRef.current.get(bar.time);
      if (notes && notes.length > 0) {
        setPinTooltip({ timeSec: bar.time, items: notes });
      } else {
        setPinTooltip((prev) => (prev === null ? prev : null));
      }

      const bundle = bundleRef.current;
      if (bundle) {
        try {
          bundle.chart.setCrosshairPosition(bar.close, bar.time as Time, bundle.candleSeries);
          const lr = bundle.chart.timeScale().getVisibleLogicalRange();
          if (lr && (clamped < lr.from || clamped > lr.to)) {
            const span = Math.max(10, lr.to - lr.from);
            bundle.chart.timeScale().setVisibleLogicalRange({
              from: clamped - span / 2,
              to: clamped + span / 2,
            });
          }
        } catch {
          // Ignore chart positioning error while unmounted.
        }
      }

      const chg = bar.open !== 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
      const sign = chg >= 0 ? '+' : '';
      let msg = t('chart.announceBar', {
        time: fmtDateTimeSec(bar.time),
        open: fmtPrice(bar.open),
        high: fmtPrice(bar.high),
        low: fmtPrice(bar.low),
        close: fmtPrice(bar.close),
        sign,
        chg: chg.toFixed(2),
        volume: fmtQty(bar.volume),
      });
      if (notes && notes.length > 0) {
        msg += t('chart.announcePinSuffix', { notes: notes.join('; ') });
      }
      announce(msg);
    },
    [announce, t],
  );

  const handleViewportZoom = useCallback(
    (factor: number) => {
      const bundle = bundleRef.current;
      if (!bundle) return;
      try {
        const lr = bundle.chart.timeScale().getVisibleLogicalRange();
        if (!lr) return;
        bundle.chart.timeScale().setVisibleLogicalRange(zoomLogicalRange(lr, factor, 6, 2000));
        announce(factor < 1 ? t('chart.announceZoomIn') : t('chart.announceZoomOut'), true);
      } catch {
        // Ignore range error.
      }
    },
    [announce, t],
  );

  const handleViewportPan = useCallback(
    (direction: -1 | 1) => {
      const bundle = bundleRef.current;
      if (!bundle) return;
      try {
        const lr = bundle.chart.timeScale().getVisibleLogicalRange();
        if (!lr) return;
        bundle.chart.timeScale().setVisibleLogicalRange(panLogicalRange(lr, direction, 0.25));
        announce(direction < 0 ? t('chart.announcePanLeft') : t('chart.announcePanRight'), true);
      } catch {
        // Ignore range error.
      }
    },
    [announce, t],
  );

  const handleViewportReset = useCallback(() => {
    const bundle = bundleRef.current;
    if (!bundle) return;
    try {
      const list = barsRef.current;
      bundle.candleSeries.priceScale().applyOptions({ autoScale: true });
      if (list.length > 160) {
        bundle.chart.timeScale().setVisibleLogicalRange({
          from: list.length - 160,
          to: list.length - 1 + 6,
        });
      } else {
        bundle.chart.timeScale().fitContent();
      }
      announce(t('chart.announceResetView'), true);
    } catch {
      // Ignore reset error.
    }
  }, [announce, t]);

  const toggleDataDrawer = useCallback(() => {
    setDataDrawerOpen((prev) => {
      const next = !prev;
      if (next && bundleRef.current) {
        try {
          const lr = bundleRef.current.chart.timeScale().getVisibleLogicalRange();
          if (lr && Number.isFinite(lr.from) && Number.isFinite(lr.to)) {
            setVisibleRangeIndices({ from: Math.floor(lr.from), to: Math.ceil(lr.to) });
          }
        } catch {
          // Ignore unready range read.
        }
      }
      return next;
    });
  }, []);

  const closeDataDrawer = useCallback((returnFocus = false) => {
    setDataDrawerOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => drawerToggleRef.current?.focus());
    }
  }, []);

  const handlePlaceDrawingAtCursor = useCallback(
    (kind: DrawingKind) => {
      const list = barsRef.current;
      if (list.length === 0) return;
      const idx = kbdCursorIndexRef.current ?? list.length - 1;
      const bar = list[Math.max(0, Math.min(list.length - 1, idx))];
      if (kind === 'hline') {
        onUserDrawingRef.current?.('hline', [{ time: bar.time, price: bar.close }]);
      } else {
        const startIdx = Math.max(0, idx - 12);
        const startBar = list[startIdx];
        onUserDrawingRef.current?.(kind, [
          { time: startBar.time, price: startBar.low },
          { time: bar.time, price: bar.high },
        ]);
      }
      announce(t('chart.announceDrawingCreated', { kind }), true);
    },
    [announce, t],
  );

  const handleChartKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const list = barsRef.current;
      if (list.length === 0) return;

      const nextIdx = computeNextCursorIndex(kbdCursorIndexRef.current, list.length, e.key, 10);
      if (nextIdx != null) {
        e.preventDefault();
        e.stopPropagation();
        focusBarByIndex(nextIdx);
        return;
      }

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleViewportZoom(0.75);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        handleViewportZoom(1.33);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        handleViewportReset();
        return;
      }

      if (e.key === 'Enter' || e.key === ' ') {
        const idx = kbdCursorIndexRef.current ?? list.length - 1;
        const bar = list[Math.max(0, Math.min(list.length - 1, idx))];
        if (!bar) return;

        // Commit single-pointer/keyboard price line pick
        const pickLineId = activePricePickLineIdRef.current;
        if (pickLineId != null) {
          e.preventDefault();
          const lineSpec = priceLinesRef.current.find((l) => l.id === pickLineId);
          onDragPriceLineRef.current?.(pickLineId, bar.close);
          setActivePricePickLineId(null);
          announce(
            t('chart.announcePriceLineUpdated', {
              title: lineSpec?.title ?? pickLineId,
              price: fmtPrice(bar.close),
            }),
            true,
          );
          return;
        }

        // Commit drawing handle reposition
        const repo = repositionTargetRef.current;
        if (repo != null) {
          const targetDrawing = drawingsRef.current.find((d) => d.id === repo.drawingId);
          if (targetDrawing) {
            e.preventDefault();
            let nextPts = targetDrawing.points.map((p) => ({ ...p }));
            if (targetDrawing.kind === 'hline') {
              nextPts = [{ time: nextPts[0]?.time ?? bar.time, price: bar.close }];
            } else if (nextPts.length >= 2) {
              if (repo.part === 'p0') nextPts[0] = { time: bar.time, price: bar.close };
              else if (repo.part === 'p1') nextPts[1] = { time: bar.time, price: bar.close };
              else if (repo.part === 'p01') {
                nextPts[0] = { ...nextPts[0], time: bar.time };
                nextPts[1] = { ...nextPts[1], price: bar.close };
              } else if (repo.part === 'p10') {
                nextPts[1] = { ...nextPts[1], time: bar.time };
                nextPts[0] = { ...nextPts[0], price: bar.close };
              }
            }
            onUpdateDrawingRef.current?.(targetDrawing.id, nextPts);
            setRepositionTarget(null);
            announce(t('chart.announceDrawingUpdated'), true);
            return;
          }
        }

        // Commit 2-step keyboard drawing placement when a draw tool is active
        const mode = drawModeRef.current;
        if (mode !== 'none') {
          e.preventDefault();
          if (mode === 'hline') {
            onUserDrawingRef.current?.('hline', [{ time: bar.time, price: bar.close }]);
            setDrawMode('none');
            announce(t('chart.announceDrawingCreated', { kind: mode }), true);
            paintOverlayRef.current();
            return;
          }
          const x = timeToContinuousX(bar.time) ?? 0;
          const y = priceToY(bar.close) ?? 0;
          const pt: RulerCorner = { time: bar.time as Time, price: bar.close, x, y, logical: idx };
          const pending = rulerCornerRef.current;
          if (!pending) {
            rulerCornerRef.current = pt;
            rulerPreviewRef.current = pt;
            setRulerHintKey(mode === 'ruler' ? 'chart.hintRulerStep2' : 'chart.hintShapeStep2');
            announce(t('chart.announceAnchorPlaced'), true);
            paintOverlayRef.current();
          } else {
            onUserDrawingRef.current?.(mode as DrawingKind, [
              { time: Number(pending.time), price: pending.price },
              { time: bar.time, price: bar.close },
            ]);
            rulerCornerRef.current = null;
            rulerPreviewRef.current = null;
            setRulerHintKey(null);
            setDrawMode('none');
            announce(t('chart.announceDrawingCreated', { kind: mode }), true);
            paintOverlayRef.current();
          }
          return;
        }
      }

      if (e.key === 'Escape' && kbdCursorIndexRef.current != null) {
        if (
          drawModeRef.current === 'none' &&
          activePricePickLineIdRef.current == null &&
          repositionTargetRef.current == null &&
          selectedDrawingIdRef.current == null
        ) {
          e.preventDefault();
          setKbdCursorIndex(null);
          isHoveringCrosshairRef.current = false;
          hoveredBarTimeRef.current = null;
          bundleRef.current?.chart.clearCrosshairPosition();
          renderLegendRef.current(list[list.length - 1]);
          setPinTooltip(null);
        }
      }
    },
    [
      focusBarByIndex,
      handleViewportZoom,
      handleViewportReset,
      announce,
      t,
      setDrawMode,
      timeToContinuousX,
      priceToY,
    ],
  );

  const twoPointHintKey = TWO_POINT_HINT_KEYS[drawMode];
  const pickingLineTitle = activePricePickLineId
    ? (priceLines.find((l) => l.id === activePricePickLineId)?.title ?? activePricePickLineId)
    : null;
  const activeToolHint = pickingLineTitle
    ? t('chart.pricePickHint', { title: pickingLineTitle })
    : repositionTarget
      ? t('chart.repositionHint', { handle: repositionTarget.part.toUpperCase() })
      : drawMode === 'none'
        ? ''
        : rulerHintKey
          ? t(rulerHintKey)
          : drawMode === 'hline'
            ? t('chart.hintHline')
            : drawMode === 'ruler'
              ? t('chart.hintRuler')
              : twoPointHintKey
                ? t(twoPointHintKey)
                : '';

  return (
    <div
      ref={shellRef}
      className="kairos-contain-panel flex min-h-0 flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Toolbar */}
      <div
        className="flex min-h-[36px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b px-2 py-1 lg:h-[36px] lg:flex-nowrap lg:px-3 lg:py-0"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:gap-2 lg:flex-nowrap lg:overflow-hidden">
          {symbolSlot}
          {headerBadge && !symbolSlot ? (
            <>
              <span
                className="shrink-0 whitespace-nowrap font-mono text-xs font-semibold tracking-tight tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {displaySymbol}
              </span>
              <span
                className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--text-secondary)',
                }}
              >
                {headerBadge}
              </span>
            </>
          ) : headerBadge ? (
            <span
              className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)',
              }}
            >
              {headerBadge}
            </span>
          ) : null}

          {showTimeframeTabs ? (
            <SegmentedControl<Timeframe>
              options={timeframeOptions}
              value={timeframe}
              onChange={(tf) => onTimeframeChange?.(tf)}
              size="xs"
              mono
            />
          ) : (
            <span
              className="shrink-0 whitespace-nowrap font-mono text-xs tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {timeframe}
            </span>
          )}

          {loading ? (
            <span
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span
                className="inline-block h-1.5 w-1.5 animate-pulse rounded-full"
                style={{ backgroundColor: 'var(--accent-brand)' }}
              />
              {t('chart.loading')}
            </span>
          ) : loadingMore ? (
            <span
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span
                className="inline-block h-1.5 w-1.5 animate-pulse rounded-full"
                style={{ backgroundColor: 'var(--accent-info)' }}
              />
              {t('chart.loadingMore')}
            </span>
          ) : null}
          {error ? (
            <span
              className="max-w-[220px] truncate text-[11px]"
              style={{ color: 'var(--candle-bear)' }}
              role="alert"
              title={error}
            >
              {error}
            </span>
          ) : null}
          {statusSlot}

          {hideFuture ? (
            <span
              className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums"
              style={{
                backgroundColor: 'var(--accent-brand-soft)',
                color: 'var(--accent-brand)',
              }}
            >
              {t('chart.hideFuture')}
              {futureCount ? ` ${futureCount.shown}/${futureCount.total}` : ''}
            </span>
          ) : null}

          {/* DOM-direct OHLC legend (zero React re-renders on crosshair hover) */}
          <div
            ref={legendRef}
            className="min-w-0 truncate font-mono text-[11px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          />
        </div>

        {/* Right tools & replay bar (wraps cleanly on narrow viewports so all controls stay reachable) */}
        <div className="flex min-w-0 flex-wrap items-center gap-1 lg:shrink-0 lg:flex-nowrap">
          {onStepCursor ? (
            <div
              className="flex flex-wrap items-center gap-1 border-r pr-1.5 sm:mr-1 sm:pr-2"
              style={{ borderColor: 'var(--border-hairline)' }}
            >
              <button
                type="button"
                aria-label={t('chart.stepBackTitle')}
                title={t('chart.stepBackTitle')}
                onClick={() => onStepCursor(-1)}
                className="kairos-btn rounded border border-transparent p-1"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              {onTogglePlay ? (
                <button
                  type="button"
                  aria-label={playing ? t('chart.pauseTitle') : t('chart.playTitle')}
                  title={playing ? t('chart.pauseTitle') : t('chart.playTitle')}
                  onClick={onTogglePlay}
                  className="kairos-btn rounded border p-1"
                  style={{
                    backgroundColor: playing ? 'var(--accent-brand-soft)' : 'transparent',
                    borderColor: playing ? 'var(--accent-brand)' : 'transparent',
                    color: playing ? 'var(--accent-brand)' : 'var(--text-primary)',
                  }}
                >
                  {playing ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                </button>
              ) : null}
              <button
                type="button"
                aria-label={t('chart.stepForwardTitle')}
                title={t('chart.stepForwardTitle')}
                onClick={() => onStepCursor(1)}
                className="kairos-btn rounded border border-transparent p-1"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>

              {onStepBarsChange ? (
                <select
                  aria-label={t('chart.stepSizeAria')}
                  value={stepBars}
                  onChange={(e) => onStepBarsChange(Number(e.target.value))}
                  className="rounded border px-1.5 py-0.5 font-mono text-[11px] tabular-nums outline-none transition-colors hover:border-[var(--border-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {[1, 5, 15, 60].map((n) => (
                    <option key={n} value={n}>
                      {t('chart.stepBarsOption', { count: n })}
                    </option>
                  ))}
                </select>
              ) : null}

              {onPlaySpeedChange ? (
                <select
                  aria-label={t('chart.playSpeedAria')}
                  value={playSpeed}
                  onChange={(e) => onPlaySpeedChange(Number(e.target.value))}
                  className="rounded border px-1.5 py-0.5 font-mono text-[11px] tabular-nums outline-none transition-colors hover:border-[var(--border-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {[1, 2, 5, 10, 20].map((s) => (
                    <option key={s} value={s}>
                      {s}x
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          ) : null}

          {onToggleHideFuture ? (
            <button
              type="button"
              onClick={onToggleHideFuture}
              title={hideFuture ? t('chart.showFullBarsTitle') : t('chart.hideFutureTitle')}
              className="kairos-btn flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: hideFuture ? 'var(--accent-brand-soft)' : 'transparent',
                borderColor: hideFuture ? 'var(--accent-brand)' : 'var(--border-hairline)',
                color: hideFuture ? 'var(--accent-brand)' : 'var(--text-secondary)',
              }}
            >
              {hideFuture ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              <span>{hideFuture ? t('chart.hideFutureOn') : t('chart.hideFuture')}</span>
            </button>
          ) : null}

          {/* Keyboard-operable viewport controls (Zoom / Pan / Reset) + Data Drawer toggle */}
          <div
            className="flex items-center gap-0.5 border-r pr-1"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <button
              type="button"
              aria-label={t('chart.zoomIn')}
              title={t('chart.zoomIn')}
              onClick={() => handleViewportZoom(0.75)}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('chart.zoomOut')}
              title={t('chart.zoomOut')}
              onClick={() => handleViewportZoom(1.33)}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('chart.panLeft')}
              title={t('chart.panLeft')}
              onClick={() => handleViewportPan(-1)}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('chart.panRight')}
              title={t('chart.panRight')}
              onClick={() => handleViewportPan(1)}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('chart.resetView')}
              title={t('chart.resetView')}
              onClick={handleViewportReset}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            ref={drawerToggleRef}
            type="button"
            aria-expanded={dataDrawerOpen}
            aria-controls={drawerId}
            aria-label={t('chart.dataDrawerToggle')}
            title={t('chart.dataDrawerToggle')}
            onClick={toggleDataDrawer}
            className="kairos-btn flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px] font-medium"
            style={{
              backgroundColor: dataDrawerOpen ? 'var(--accent-brand-soft)' : 'transparent',
              borderColor: dataDrawerOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
              color: dataDrawerOpen ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
            }}
          >
            <Table2 className="h-3 w-3" />
            <span>{t('chart.dataDrawer')}</span>
          </button>

          <button
            type="button"
            aria-pressed={smcOpen}
            aria-label={t('chart.smcTitle')}
            onClick={() => setSmcOpen((v) => !v)}
            title={t('chart.smcTitle')}
            className="kairos-btn rounded-[5px] border px-1.5 py-0.5 font-mono text-[10px] font-medium"
            style={{
              backgroundColor: smcOpen ? 'var(--accent-brand-soft)' : 'transparent',
              borderColor: smcOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
              color: smcOpen ? 'var(--accent-brand)' : 'var(--text-secondary)',
            }}
          >
            SMC
          </button>

          <ToolButton
            active={magnetEnabled}
            title={t('chart.magnetTitle')}
            onClick={() => setMagnetEnabled((v) => !v)}
          >
            <Magnet className="h-3.5 w-3.5" />
          </ToolButton>

          <ToolButton
            active={drawMode === 'ruler'}
            title={t('chart.rulerTitle')}
            onClick={() => toggleDrawTool('ruler')}
          >
            <Ruler className="h-3.5 w-3.5" />
          </ToolButton>
          <ToolButton
            active={drawMode === 'hline'}
            title={t('chart.hlineTitle')}
            onClick={() => toggleDrawTool('hline')}
          >
            <Minus className="h-3.5 w-3.5" />
          </ToolButton>

          {/* Compact portal popover menu for Trend / Ray / Region / Fib drawing tools */}
          <div className="relative">
            <button
              ref={drawMenuTriggerRef}
              type="button"
              aria-label={t('chart.moreToolsTitle')}
              title={t('chart.moreToolsTitle')}
              aria-expanded={drawMenuOpen}
              aria-haspopup="menu"
              onClick={() => setDrawMenuOpen((v) => !v)}
              className="kairos-btn flex items-center gap-0.5 rounded-[5px] border px-1 py-1"
              style={{
                backgroundColor:
                  isExtraDrawActive || drawMenuOpen
                    ? 'var(--accent-brand-soft)'
                    : 'transparent',
                borderColor:
                  isExtraDrawActive || drawMenuOpen
                    ? 'var(--accent-brand)'
                    : 'transparent',
                color:
                  isExtraDrawActive || drawMenuOpen
                    ? 'var(--accent-brand-text)'
                    : 'var(--text-secondary)',
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
              <ChevronDown className="h-2.5 w-2.5 opacity-75" />
            </button>

            {drawMenuOpen && drawMenuPos && typeof document !== 'undefined'
              ? createPortal(
                  <div
                    ref={drawMenuPopupRef}
                    role="menu"
                    aria-label={t('chart.moreToolsTitle')}
                    className="kairos-floating kairos-animate-popover fixed z-[70] w-[152px] overflow-y-auto rounded-[8px] p-1"
                    style={{
                      top: `${drawMenuPos.top}px`,
                      left: `${drawMenuPos.left}px`,
                      maxHeight: `${drawMenuPos.maxHeight}px`,
                    }}
                    onKeyDown={(e) => {
                      const total = extraDrawTools.length;
                      if (total === 0) return;
                      const currentIdx = drawMenuItemRefs.current.findIndex(
                        (btn) => btn === document.activeElement,
                      );
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        const next = currentIdx < 0 ? 0 : (currentIdx + 1) % total;
                        drawMenuItemRefs.current[next]?.focus();
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        const next = currentIdx < 0 ? total - 1 : (currentIdx - 1 + total) % total;
                        drawMenuItemRefs.current[next]?.focus();
                      } else if (e.key === 'Home') {
                        e.preventDefault();
                        drawMenuItemRefs.current[0]?.focus();
                      } else if (e.key === 'End') {
                        e.preventDefault();
                        drawMenuItemRefs.current[total - 1]?.focus();
                      } else if (e.key === 'Tab') {
                        closeDrawMenu(false);
                      }
                    }}
                  >
                    {extraDrawTools.map((tool, idx) => {
                      const active = drawMode === tool.mode;
                      return (
                        <button
                          key={tool.mode}
                          ref={(btn) => {
                            drawMenuItemRefs.current[idx] = btn;
                          }}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => toggleDrawTool(tool.mode)}
                          className="kairos-press flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                          style={{
                            backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                            color: active ? 'var(--accent-brand-text)' : 'var(--text-primary)',
                          }}
                        >
                          <span
                            style={{
                              color: active ? 'var(--accent-brand-text)' : 'var(--text-muted)',
                            }}
                          >
                            {tool.icon}
                          </span>
                          <span>{tool.label}</span>
                        </button>
                      );
                    })}
                  </div>,
                  document.body,
                )
              : null}
          </div>

          {drawings.length > 0 && onEraseDrawings ? (
            <ToolButton
              active={false}
              title={t('chart.clearDrawingsTitle', { count: drawings.length })}
              onClick={() => {
                clearTransientRuler();
                setSelectedDrawingId(null);
                setDrawMode('none');
                onEraseDrawings();
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </ToolButton>
          ) : null}
          {onClosePane ? (
            <ToolButton
              active={false}
              title={t('chart.closePaneTitle')}
              onClick={onClosePane}
            >
              <X className="h-3.5 w-3.5" />
            </ToolButton>
          ) : null}
        </div>
      </div>

      {/* Main Chart + Overlay Canvas */}
      <div className="relative min-h-0 flex-1">
        {loading || loadingMore ? (
          <div className="kairos-progress-track pointer-events-none absolute top-0 right-0 left-0 z-[6]">
            <div className={loading ? 'kairos-progress-bar' : 'kairos-progress-bar kairos-progress-bar-info'} />
          </div>
        ) : null}
        <div
          ref={containerRef}
          role="img"
          tabIndex={0}
          aria-label={chartAriaLabel}
          onKeyDown={handleChartKeyDown}
          className="kairos-chart-focus absolute inset-0"
        />
        <canvas
          ref={overlayCanvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full"
          style={{ zIndex: 4 }}
          aria-hidden
        />
        {loading && bars.length === 0 ? (
          <div
            className="kairos-animate-backdrop pointer-events-none absolute inset-0 z-[5] flex items-center justify-center"
            style={{ backgroundColor: withAlpha(theme.bgCanvas, 0.55) }}
          >
            <CandlestickLoader label={t('chart.loading')} size="sm" />
          </div>
        ) : loading && bars.length > 0 && !hideInlineLoadingPill ? (
          <div
            className="kairos-floating kairos-animate-popover pointer-events-none absolute top-2.5 left-1/2 z-[6] flex -translate-x-1/2 items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11px]"
            style={{
              backgroundColor: withAlpha(theme.bgSurface, 0.92),
              color: 'var(--text-secondary)',
            }}
          >
            <Loader2 className="h-3 w-3 animate-spin" style={{ color: 'var(--accent-brand)' }} />
            <span>{t('chart.loading')}</span>
          </div>
        ) : null}
        {activeToolHint ? (
          <div
            className="kairos-floating kairos-animate-popover pointer-events-none absolute top-2.5 left-3 z-10 flex items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11px] whitespace-nowrap"
            style={{
              backgroundColor: withAlpha(theme.bgSurface, 0.92),
              color: 'var(--accent-brand)',
            }}
          >
            <span
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--accent-brand)' }}
            />
            {activeToolHint}
          </div>
        ) : viewportOverlayBadge ? (
          <div
            className="pointer-events-none absolute top-2 left-2.5 z-[6] rounded-[5px] border px-2 py-0.5 font-mono text-[10px] tabular-nums"
            style={{
              backgroundColor: withAlpha(theme.bgSurface, 0.86),
              borderColor: 'var(--border-hairline)',
              color: 'var(--text-secondary)',
            }}
          >
            {viewportOverlayBadge}
          </div>
        ) : null}
        {!loading && coverageWarning ? (
          <div
            role="status"
            className="kairos-floating pointer-events-none absolute top-2.5 left-1/2 z-[7] flex max-w-[90%] -translate-x-1/2 items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[11px]"
            style={{
              backgroundColor: withAlpha(theme.bgSurface, 0.94),
              borderColor: 'var(--state-warn)',
              color: 'var(--state-warn)',
            }}
          >
            <span className="truncate">{coverageWarning}</span>
          </div>
        ) : null}
        {pinTooltip ? (
          <div
            className="kairos-floating kairos-animate-popover pointer-events-none absolute bottom-2.5 left-2.5 z-10 max-w-md rounded-[8px] px-2.5 py-2 text-[11px]"
            style={{
              backgroundColor: withAlpha(theme.bgElevated, 0.95),
              color: 'var(--text-primary)',
            }}
          >
            <div
              className="mb-0.5 font-mono text-[10px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {fmtDateTimeSec(pinTooltip.timeSec)}
            </div>
            {pinTooltip.items.map((line, idx) => (
              <div key={idx} className="truncate font-mono tabular-nums">
                {line}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Polite live region for keyboard cursor stepping, zoom/pan, and drawing updates */}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>

      {/* Lazy-mounted collapsible Data Drawer (zero overhead when closed) */}
      {dataDrawerOpen ? (
        <KairosChartDataDrawer
          drawerId={drawerId}
          symbol={displaySymbol}
          timeframeSec={TIMEFRAME_SECONDS[timeframe] ?? 300}
          bars={bars}
          visibleRangeIndices={visibleRangeIndices}
          activeCursorIndex={kbdCursorIndex}
          priceLines={priceLines}
          drawings={drawings}
          anomalies={anomalies}
          fills={fills}
          backgroundTrades={backgroundTrades}
          selectedDrawingId={selectedDrawingId}
          activePricePickLineId={activePricePickLineId}
          repositionTarget={repositionTarget}
          drawMode={drawMode}
          onClose={closeDataDrawer}
          onInspectBar={(idx) => {
            focusBarByIndex(idx);
            containerRef.current?.focus();
          }}
          onUpdatePriceLine={
            onDragPriceLine
              ? (id, nextPrice) => {
                  const lineSpec = priceLines.find((l) => l.id === id);
                  onDragPriceLine(id, nextPrice);
                  announce(
                    t('chart.announcePriceLineUpdated', {
                      title: lineSpec?.title ?? id,
                      price: fmtPrice(nextPrice),
                    }),
                    true,
                  );
                }
              : undefined
          }
          onTogglePricePickLine={(id) => {
            setRepositionTarget(null);
            setActivePricePickLineId(id);
            if (id != null) {
              setDrawMode('none');
              containerRef.current?.focus();
            }
          }}
          onSelectDrawing={(id) => {
            selectedDrawingIdRef.current = id;
            setSelectedDrawingId(id);
            paintOverlayRef.current();
            if (id != null) {
              const target = drawings.find((d) => d.id === id);
              announce(
                t('chart.announceDrawingSelected', { kind: target?.kind ?? '' }),
                true,
              );
            }
          }}
          onStartTwoClickDrawing={(kind) => {
            setActivePricePickLineId(null);
            setRepositionTarget(null);
            clearTransientRuler();
            setDrawMode(kind);
            containerRef.current?.focus();
          }}
          onPlaceDrawingAtCursor={handlePlaceDrawingAtCursor}
          onUpdateDrawing={
            onUpdateDrawing
              ? (id, pts) => {
                  onUpdateDrawing(id, pts);
                  announce(t('chart.announceDrawingUpdated'), true);
                }
              : undefined
          }
          onDeleteDrawing={
            onDeleteDrawing
              ? (id) => {
                  if (selectedDrawingIdRef.current === id) {
                    selectedDrawingIdRef.current = null;
                    setSelectedDrawingId(null);
                  }
                  onDeleteDrawing(id);
                  announce(t('chart.announceDrawingDeleted'), true);
                  paintOverlayRef.current();
                }
              : undefined
          }
          onToggleRepositionHandle={(target) => {
            setActivePricePickLineId(null);
            setRepositionTarget(target);
            if (target != null) {
              setDrawMode('none');
              containerRef.current?.focus();
            }
          }}
          onSelectBackgroundTrade={
            onSelectBackgroundTrade
              ? (id) => {
                  onSelectBackgroundTrade(id);
                  announce(t('chart.announceTradeSelected', { id }), true);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
});

export default KairosChart;

function ToolButton({
  active,
  title,
  onClick,
  children,
}: {
  active: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      aria-pressed={active}
      onClick={onClick}
      className="kairos-btn rounded-[5px] border p-1"
      style={{
        backgroundColor: active ? 'var(--accent-brand-soft)' : 'transparent',
        borderColor: active ? 'var(--accent-brand)' : 'transparent',
        color: active ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
      }}
    >
      {children}
    </button>
  );
}
