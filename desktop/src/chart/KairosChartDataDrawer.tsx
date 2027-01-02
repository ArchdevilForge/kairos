import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Crosshair,
  Minus,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { SegmentedControl, type SegmentedOption } from '../components/SegmentedControl';
import { useI18n, type TranslateFn } from '../i18n';
import type {
  AnomalyItem,
  Bar,
  ChartDrawingItem,
  ChartDrawingPoint,
  DrawingKind,
  TradeFillItem,
} from '../types/kairos';
import { fmtDateTimeSec, fmtPrice, fmtQty } from '../utils/format';
import { computeTickStep, roundPriceToStep } from './chartA11yUtils';
import type {
  ChartBackgroundTradeInput,
  ChartDrawMode,
  ChartPriceLineSpec,
} from './KairosChart';

export type DrawerTab = 'bars' | 'priceLines' | 'drawings' | 'events' | 'trades';
export type RepositionHandlePart = 'p0' | 'p1' | 'p01' | 'p10';

export interface RepositionDrawingTarget {
  drawingId: number;
  part: RepositionHandlePart;
}

export interface KairosChartDataDrawerProps {
  drawerId: string;
  symbol: string;
  timeframeSec: number;
  bars: readonly Bar[];
  visibleRangeIndices: { from: number; to: number } | null;
  activeCursorIndex: number | null;
  priceLines: readonly ChartPriceLineSpec[];
  drawings: readonly ChartDrawingItem[];
  anomalies: readonly AnomalyItem[];
  fills: readonly TradeFillItem[];
  backgroundTrades: readonly ChartBackgroundTradeInput[];
  selectedDrawingId: number | null;
  activePricePickLineId: string | null;
  repositionTarget: RepositionDrawingTarget | null;
  onClose: (returnFocus?: boolean) => void;
  onInspectBar: (barIndex: number) => void;
  onUpdatePriceLine?: (id: string, price: number) => void;
  onTogglePricePickLine: (id: string | null) => void;
  onSelectDrawing: (id: number | null) => void;
  onStartTwoClickDrawing: (kind: DrawingKind) => void;
  onPlaceDrawingAtCursor: (kind: DrawingKind) => void;
  onUpdateDrawing?: (id: number, points: ChartDrawingPoint[]) => void;
  onDeleteDrawing?: (id: number) => void;
  onToggleRepositionHandle: (target: RepositionDrawingTarget | null) => void;
  onSelectBackgroundTrade?: (id: string) => void;
  drawMode: ChartDrawMode;
}

const MAX_RENDERED_BARS = 150;

function drawingKindLabel(kind: DrawingKind, t: TranslateFn): string {
  switch (kind) {
    case 'hline':
      return t('chart.kindHline');
    case 'ruler':
      return t('chart.kindRuler');
    case 'trend':
      return t('chart.kindTrend');
    case 'ray':
      return t('chart.kindRay');
    case 'region':
      return t('chart.kindRegion');
    case 'fib':
      return t('chart.kindFib');
  }
}

export function KairosChartDataDrawer({
  drawerId,
  symbol,
  timeframeSec,
  bars,
  visibleRangeIndices,
  activeCursorIndex,
  priceLines,
  drawings,
  anomalies,
  fills,
  backgroundTrades,
  selectedDrawingId,
  activePricePickLineId,
  repositionTarget,
  onClose,
  onInspectBar,
  onUpdatePriceLine,
  onTogglePricePickLine,
  onSelectDrawing,
  onStartTwoClickDrawing,
  onPlaceDrawingAtCursor,
  onUpdateDrawing,
  onDeleteDrawing,
  onToggleRepositionHandle,
  onSelectBackgroundTrade,
}: KairosChartDataDrawerProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<DrawerTab>('bars');
  const [newDrawingKind, setNewDrawingKind] = useState<DrawingKind>('trend');

  const tabOptions = useMemo<ReadonlyArray<SegmentedOption<DrawerTab>>>(() => {
    const opts: SegmentedOption<DrawerTab>[] = [
      { value: 'bars', label: `${t('chart.tabBars')} (${bars.length})` },
      { value: 'priceLines', label: `${t('chart.tabPriceLines')} (${priceLines.length})` },
      { value: 'drawings', label: `${t('chart.tabDrawings')} (${drawings.length})` },
      {
        value: 'events',
        label: `${t('chart.tabEvents')} (${anomalies.length + fills.length})`,
      },
    ];
    if (backgroundTrades.length > 0) {
      opts.push({
        value: 'trades',
        label: `${t('chart.tabTrades')} (${backgroundTrades.length})`,
      });
    }
    return opts;
  }, [t, bars.length, priceLines.length, drawings.length, anomalies.length, fills.length, backgroundTrades.length]);

  useEffect(() => {
    if (activeTab === 'trades' && backgroundTrades.length === 0) {
      setActiveTab('bars');
    }
  }, [activeTab, backgroundTrades.length]);

  const visibleBars = useMemo(() => {
    if (bars.length === 0) return [] as Array<{ bar: Bar; index: number }>;
    const start = visibleRangeIndices
      ? Math.max(0, Math.min(bars.length - 1, Math.floor(visibleRangeIndices.from)))
      : Math.max(0, bars.length - MAX_RENDERED_BARS);
    const end = visibleRangeIndices
      ? Math.max(start, Math.min(bars.length - 1, Math.ceil(visibleRangeIndices.to)))
      : bars.length - 1;
    const sliceStart = Math.max(start, end - MAX_RENDERED_BARS + 1);
    const rows: Array<{ bar: Bar; index: number }> = [];
    for (let i = end; i >= sliceStart; i -= 1) {
      rows.push({ bar: bars[i], index: i });
    }
    return rows;
  }, [bars, visibleRangeIndices]);

  const selectedDrawing = useMemo(
    () => drawings.find((d) => d.id === selectedDrawingId) ?? null,
    [drawings, selectedDrawingId],
  );

  return (
    <section
      id={drawerId}
      role="region"
      aria-label={t('chart.dataDrawerRegion', { symbol })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        }
      }}
      className="flex max-h-[260px] shrink-0 flex-col border-t text-[11px]"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-primary)',
      }}
    >
      {/* Drawer Header */}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-2.5 py-1.5"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <SegmentedControl<DrawerTab>
          options={tabOptions}
          value={activeTab}
          onChange={setActiveTab}
          variant="tabs"
          size="xs"
          ariaLabel={t('chart.dataDrawerRegion', { symbol })}
        />
        <button
          type="button"
          aria-label={t('chart.drawerClose')}
          title={t('chart.drawerClose')}
          onClick={() => onClose(true)}
          className="kairos-btn rounded-[5px] border border-transparent p-1"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Drawer Content */}
      <div className="min-h-0 flex-1 overflow-auto px-2.5 py-2">
        {activeTab === 'bars' ? (
          bars.length === 0 ? (
            <p className="py-4 text-center" style={{ color: 'var(--text-muted)' }}>
              {t('chart.noBars')}
            </p>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <caption
                className="mb-1.5 text-left font-sans text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('chart.visibleBarsCaption', {
                  shown: visibleBars.length,
                  total: bars.length,
                })}
              </caption>
              <thead>
                <tr
                  className="border-b text-[10px]"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colTime')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colOpen')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colHigh')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colLow')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colClose')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colChange')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colVolume')}</th>
                  <th scope="col" className="py-1 text-right font-medium">{t('chart.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleBars.map(({ bar, index }) => {
                  const chg = bar.open !== 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
                  const isActive = activeCursorIndex === index;
                  return (
                    <tr
                      key={bar.time}
                      className="border-b"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        backgroundColor: isActive ? 'var(--accent-brand-soft)' : 'transparent',
                      }}
                    >
                      <td className="py-1 pr-2 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                        {fmtDateTimeSec(bar.time)}
                      </td>
                      <td className="py-1 pr-2 text-right">{fmtPrice(bar.open)}</td>
                      <td className="py-1 pr-2 text-right">{fmtPrice(bar.high)}</td>
                      <td className="py-1 pr-2 text-right">{fmtPrice(bar.low)}</td>
                      <td className="py-1 pr-2 text-right">{fmtPrice(bar.close)}</td>
                      <td
                        className="py-1 pr-2 text-right"
                        style={{ color: chg >= 0 ? 'var(--candle-bull)' : 'var(--candle-bear)' }}
                      >
                        {chg >= 0 ? '+' : ''}
                        {chg.toFixed(2)}%
                      </td>
                      <td className="py-1 pr-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                        {fmtQty(bar.volume)}
                      </td>
                      <td className="py-1 text-right">
                        <button
                          type="button"
                          onClick={() => onInspectBar(index)}
                          className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
                          style={{
                            borderColor: 'var(--border-hairline)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {t('chart.inspectBar')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )
        ) : null}

        {activeTab === 'priceLines' ? (
          priceLines.length === 0 ? (
            <p className="py-4 text-center" style={{ color: 'var(--text-muted)' }}>
              {t('chart.noPriceLines')}
            </p>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <thead>
                <tr
                  className="border-b text-[10px]"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colTitle')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colPrice')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colDistance')}</th>
                  <th scope="col" className="py-1 font-medium">{t('chart.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {priceLines.map((spec) => (
                  <PriceLineRow
                    key={spec.id}
                    spec={spec}
                    canEdit={Boolean(spec.draggable && onUpdatePriceLine)}
                    isPicking={activePricePickLineId === spec.id}
                    onUpdatePrice={(nextPrice) => onUpdatePriceLine?.(spec.id, nextPrice)}
                    onTogglePick={() =>
                      onTogglePricePickLine(activePricePickLineId === spec.id ? null : spec.id)
                    }
                  />
                ))}
              </tbody>
            </table>
          )
        ) : null}

        {activeTab === 'drawings' ? (
          <div className="flex flex-col gap-2.5">
            {/* Single-pointer / keyboard drawing creation bar */}
            <div
              className="flex flex-wrap items-center gap-1.5 rounded-[6px] border px-2 py-1.5"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <label className="sr-only" htmlFor={`${drawerId}-new-kind`}>
                {t('chart.newDrawingKind')}
              </label>
              <select
                id={`${drawerId}-new-kind`}
                aria-label={t('chart.newDrawingKind')}
                value={newDrawingKind}
                onChange={(e) => setNewDrawingKind(e.target.value as DrawingKind)}
                className="rounded border px-1.5 py-0.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                {(['hline', 'trend', 'ray', 'region', 'fib', 'ruler'] as const).map((k) => (
                  <option key={k} value={k}>
                    {drawingKindLabel(k, t)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => onStartTwoClickDrawing(newDrawingKind)}
                className="kairos-btn rounded border px-2 py-0.5 text-[11px] font-medium"
                style={{
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              >
                {t('chart.startTwoClickPlace')}
              </button>
              <button
                type="button"
                disabled={bars.length === 0}
                onClick={() => onPlaceDrawingAtCursor(newDrawingKind)}
                className="kairos-btn rounded border px-2 py-0.5 text-[11px] font-medium disabled:opacity-40"
                style={{
                  borderColor: 'var(--accent-brand)',
                  backgroundColor: 'var(--accent-brand-soft)',
                  color: 'var(--accent-brand-text)',
                }}
              >
                {t('chart.placeAtCursor')}
              </button>
            </div>

            {drawings.length === 0 ? (
              <p className="py-2 text-center" style={{ color: 'var(--text-muted)' }}>
                {t('chart.noDrawings')}
              </p>
            ) : (
              <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
                <thead>
                  <tr
                    className="border-b text-[10px]"
                    style={{
                      borderColor: 'var(--border-hairline)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colKind')}</th>
                    <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colPoints')}</th>
                    <th scope="col" className="py-1 text-right font-medium">{t('chart.colAction')}</th>
                  </tr>
                </thead>
                <tbody>
                  {drawings.map((d) => {
                    const isSel = d.id === selectedDrawingId;
                    const ptsSummary = d.points
                      .map((p) => `${fmtPrice(p.price)} @ ${fmtDateTimeSec(p.time)}`)
                      .join(' → ');
                    return (
                      <tr
                        key={d.id}
                        className="border-b"
                        style={{
                          borderColor: 'var(--border-hairline)',
                          backgroundColor: isSel ? 'var(--accent-brand-soft)' : 'transparent',
                        }}
                      >
                        <td className="py-1 pr-2 font-sans whitespace-nowrap">
                          {drawingKindLabel(d.kind, t)}
                        </td>
                        <td className="py-1 pr-2" style={{ color: 'var(--text-secondary)' }}>
                          {ptsSummary}
                        </td>
                        <td className="py-1 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              aria-pressed={isSel}
                              onClick={() => onSelectDrawing(isSel ? null : d.id)}
                              className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
                              style={{
                                borderColor: isSel
                                  ? 'var(--accent-brand)'
                                  : 'var(--border-hairline)',
                                color: isSel
                                  ? 'var(--accent-brand-text)'
                                  : 'var(--text-secondary)',
                              }}
                            >
                              {isSel ? t('chart.selectedDrawing') : t('chart.selectDrawing')}
                            </button>
                            {onDeleteDrawing ? (
                              <button
                                type="button"
                                aria-label={`${t('chart.deleteDrawing')} ${drawingKindLabel(d.kind, t)} #${d.id}`}
                                onClick={() => onDeleteDrawing(d.id)}
                                className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
                                style={{
                                  borderColor: 'var(--border-hairline)',
                                  color: 'var(--candle-bear)',
                                }}
                              >
                                <Trash2 className="inline h-3 w-3" />
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}

            {/* Selected Drawing Anchor Editor (WCAG 2.2 SC 2.5.7 single-pointer alternative to handle/body drag) */}
            {selectedDrawing && onUpdateDrawing ? (
              <DrawingAnchorEditor
                drawing={selectedDrawing}
                timeframeSec={timeframeSec}
                repositionTarget={repositionTarget}
                onUpdate={(pts) => onUpdateDrawing(selectedDrawing.id, pts)}
                onToggleReposition={onToggleRepositionHandle}
              />
            ) : null}
          </div>
        ) : null}

        {activeTab === 'events' ? (
          <div className="flex flex-col gap-3">
            <div>
              <h3 className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {t('chart.anomaliesHeading')} ({anomalies.length})
              </h3>
              {anomalies.length === 0 ? (
                <p style={{ color: 'var(--text-muted)' }}>{t('chart.noAnomalies')}</p>
              ) : (
                <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
                  <thead>
                    <tr
                      className="border-b text-[10px]"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colTime')}</th>
                      <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colSeverity')}</th>
                      <th scope="col" className="py-1 font-medium">{t('chart.colEvent')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {anomalies.map((a, idx) => (
                      <tr
                        key={a.event_id ?? `${a.timestamp}-${idx}`}
                        className="border-b"
                        style={{ borderColor: 'var(--border-hairline)' }}
                      >
                        <td className="py-1 pr-2 whitespace-nowrap">{fmtDateTimeSec(a.timestamp)}</td>
                        <td
                          className="py-1 pr-2 whitespace-nowrap"
                          style={{
                            color:
                              a.severity === 'HIGH'
                                ? 'var(--candle-bear)'
                                : a.severity === 'MEDIUM'
                                  ? 'var(--state-warn)'
                                  : 'var(--accent-info)',
                          }}
                        >
                          {a.severity}
                        </td>
                        <td className="py-1">{a.event_type}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div>
              <h3 className="mb-1 text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {t('chart.fillsHeading')} ({fills.length})
              </h3>
              {fills.length === 0 ? (
                <p style={{ color: 'var(--text-muted)' }}>{t('chart.noFills')}</p>
              ) : (
                <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
                  <thead>
                    <tr
                      className="border-b text-[10px]"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colTime')}</th>
                      <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colSide')}</th>
                      <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colQty')}</th>
                      <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colPrice')}</th>
                      <th scope="col" className="py-1 text-right font-medium">{t('chart.colPnl')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fills.map((f) => (
                      <tr
                        key={f.fill_id || `${f.time_ms}-${f.price}`}
                        className="border-b"
                        style={{ borderColor: 'var(--border-hairline)' }}
                      >
                        <td className="py-1 pr-2 whitespace-nowrap">
                          {fmtDateTimeSec(Math.floor(f.time_ms / 1000))}
                        </td>
                        <td
                          className="py-1 pr-2 whitespace-nowrap"
                          style={{
                            color:
                              f.side.toUpperCase() === 'BUY'
                                ? 'var(--candle-bull)'
                                : 'var(--candle-bear)',
                          }}
                        >
                          {f.side}
                        </td>
                        <td className="py-1 pr-2 text-right">{fmtQty(f.qty)}</td>
                        <td className="py-1 pr-2 text-right">{fmtPrice(f.price)}</td>
                        <td
                          className="py-1 text-right"
                          style={{
                            color: f.realized_pnl >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)',
                          }}
                        >
                          {f.realized_pnl >= 0 ? '+' : ''}
                          {f.realized_pnl.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        ) : null}

        {activeTab === 'trades' ? (
          backgroundTrades.length === 0 ? (
            <p className="py-4 text-center" style={{ color: 'var(--text-muted)' }}>
              {t('chart.noBackgroundTrades')}
            </p>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <thead>
                <tr
                  className="border-b text-[10px]"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colSide')}</th>
                  <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colEntry')}</th>
                  <th scope="col" className="py-1 pr-2 font-medium">{t('chart.colExit')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colRoi')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('chart.colPnl')}</th>
                  <th scope="col" className="py-1 text-right font-medium">{t('chart.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {backgroundTrades.map((tr) => (
                  <tr
                    key={tr.id}
                    className="border-b"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <td
                      className="py-1 pr-2 uppercase"
                      style={{
                        color: tr.side === 'long' ? 'var(--candle-bull)' : 'var(--candle-bear)',
                      }}
                    >
                      {tr.side}
                      {tr.leverage ? ` ${Math.round(tr.leverage)}x` : ''}
                    </td>
                    <td className="py-1 pr-2 whitespace-nowrap">
                      {fmtPrice(tr.entryPrice)} · {fmtDateTimeSec(tr.entryTime)}
                    </td>
                    <td className="py-1 pr-2 whitespace-nowrap">
                      {tr.exitTime && tr.exitPrice
                        ? `${fmtPrice(tr.exitPrice)} · ${fmtDateTimeSec(tr.exitTime)}`
                        : '—'}
                    </td>
                    <td
                      className="py-1 pr-2 text-right"
                      style={{
                        color:
                          tr.roiPct != null && tr.roiPct >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)',
                      }}
                    >
                      {tr.roiPct != null ? `${tr.roiPct >= 0 ? '+' : ''}${tr.roiPct.toFixed(1)}%` : '—'}
                    </td>
                    <td
                      className="py-1 pr-2 text-right"
                      style={{
                        color:
                          tr.realizedPnl != null && tr.realizedPnl >= 0
                            ? 'var(--pnl-pos)'
                            : 'var(--pnl-neg)',
                      }}
                    >
                      {tr.realizedPnl != null
                        ? `${tr.realizedPnl >= 0 ? '+' : ''}$${tr.realizedPnl.toFixed(2)}`
                        : '—'}
                    </td>
                    <td className="py-1 text-right">
                      {onSelectBackgroundTrade ? (
                        <button
                          type="button"
                          onClick={() => onSelectBackgroundTrade(tr.id)}
                          className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
                          style={{
                            borderColor: 'var(--border-hairline)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          {t('chart.selectTrade')}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : null}
      </div>
    </section>
  );
}

function PriceLineRow({
  spec,
  canEdit,
  isPicking,
  onUpdatePrice,
  onTogglePick,
}: {
  spec: ChartPriceLineSpec;
  canEdit: boolean;
  isPicking: boolean;
  onUpdatePrice: (nextPrice: number) => void;
  onTogglePick: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string>(() => String(spec.price));

  useEffect(() => {
    setDraft(String(spec.price));
  }, [spec.price]);

  const step = computeTickStep(spec.price);
  const distPct =
    spec.referencePrice && spec.referencePrice > 0
      ? ((spec.price - spec.referencePrice) / spec.referencePrice) * 100
      : null;

  const commitDraft = () => {
    const parsed = Number(draft);
    if (Number.isFinite(parsed) && parsed > 0) {
      onUpdatePrice(parsed);
    } else {
      setDraft(String(spec.price));
    }
  };

  return (
    <tr className="border-b" style={{ borderColor: 'var(--border-hairline)' }}>
      <td className="py-1.5 pr-2 font-sans font-medium whitespace-nowrap">{spec.title}</td>
      <td className="py-1.5 pr-2 text-right whitespace-nowrap">{fmtPrice(spec.price)}</td>
      <td className="py-1.5 pr-2 text-right whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
        {distPct != null ? `${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%` : '—'}
      </td>
      <td className="py-1.5">
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              aria-label={t('chart.priceDecrease', { title: spec.title })}
              onClick={() => {
                const next = roundPriceToStep(Math.max(step, spec.price - step), step);
                onUpdatePrice(next);
              }}
              className="kairos-btn rounded border px-1 py-0.5"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
            >
              <Minus className="h-3 w-3" />
            </button>
            <input
              type="number"
              step={step}
              aria-label={t('chart.priceInputAria', { title: spec.title })}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitDraft();
                }
              }}
              className="w-24 rounded border px-1.5 py-0.5 font-mono text-[11px] tabular-nums"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="button"
              aria-label={t('chart.priceIncrease', { title: spec.title })}
              onClick={() => {
                const next = roundPriceToStep(spec.price + step, step);
                onUpdatePrice(next);
              }}
              className="kairos-btn rounded border px-1 py-0.5"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={commitDraft}
              className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
              style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
            >
              {t('chart.priceApply')}
            </button>
            <button
              type="button"
              aria-pressed={isPicking}
              onClick={onTogglePick}
              className="kairos-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-sans text-[10px]"
              style={{
                borderColor: isPicking ? 'var(--accent-brand)' : 'var(--border-hairline)',
                backgroundColor: isPicking ? 'var(--accent-brand-soft)' : 'transparent',
                color: isPicking ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
              }}
            >
              <Crosshair className="h-3 w-3" />
              {isPicking ? t('chart.pricePickCancel') : t('chart.pricePickOnChart')}
            </button>
          </div>
        ) : (
          <span className="font-sans text-[10px]" style={{ color: 'var(--text-muted)' }}>
            —
          </span>
        )}
      </td>
    </tr>
  );
}

function DrawingAnchorEditor({
  drawing,
  timeframeSec,
  repositionTarget,
  onUpdate,
  onToggleReposition,
}: {
  drawing: ChartDrawingItem;
  timeframeSec: number;
  repositionTarget: RepositionDrawingTarget | null;
  onUpdate: (points: ChartDrawingPoint[]) => void;
  onToggleReposition: (target: RepositionDrawingTarget | null) => void;
}) {
  const { t } = useI18n();
  const [priceDrafts, setPriceDrafts] = useState<string[]>(() =>
    drawing.points.map((p) => String(p.price)),
  );

  useEffect(() => {
    setPriceDrafts(drawing.points.map((p) => String(p.price)));
  }, [drawing.id, drawing.points]);

  const baseStep = computeTickStep(drawing.points[0]?.price ?? 1);

  const updatePoint = (idx: number, patch: Partial<ChartDrawingPoint>) => {
    const next = drawing.points.map((p, i) => (i === idx ? { ...p, ...patch } : { ...p }));
    onUpdate(next);
  };

  const nudgeAll = (deltaTime: number, deltaPrice: number) => {
    const next = drawing.points.map((p) => ({
      time: p.time + deltaTime,
      price: roundPriceToStep(Math.max(baseStep, p.price + deltaPrice), baseStep),
    }));
    onUpdate(next);
  };

  const isRepositioning = (part: RepositionHandlePart) =>
    repositionTarget?.drawingId === drawing.id && repositionTarget.part === part;

  const togglePart = (part: RepositionHandlePart) => {
    onToggleReposition(isRepositioning(part) ? null : { drawingId: drawing.id, part });
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-[6px] border p-2"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-sans text-[11px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          {t('chart.anchorEditorTitle', {
            id: drawing.id,
            kind: drawingKindLabel(drawing.kind, t),
          })}
        </span>
        {/* Body nudge controls (single-pointer alternative to dragging drawing body) */}
        <div className="flex flex-wrap items-center gap-1">
          {drawing.kind !== 'hline' ? (
            <>
              <button
                type="button"
                aria-label={t('chart.nudgeLeft')}
                title={t('chart.nudgeLeft')}
                onClick={() => nudgeAll(-timeframeSec, 0)}
                className="kairos-btn inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px]"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <ArrowLeft className="h-3 w-3" />
                <span>{t('chart.nudgeLeft')}</span>
              </button>
              <button
                type="button"
                aria-label={t('chart.nudgeRight')}
                title={t('chart.nudgeRight')}
                onClick={() => nudgeAll(timeframeSec, 0)}
                className="kairos-btn inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px]"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <ArrowRight className="h-3 w-3" />
                <span>{t('chart.nudgeRight')}</span>
              </button>
            </>
          ) : null}
          <button
            type="button"
            aria-label={t('chart.nudgeUp')}
            title={t('chart.nudgeUp')}
            onClick={() => nudgeAll(0, baseStep)}
            className="kairos-btn inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px]"
            style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
          >
            <ArrowUp className="h-3 w-3" />
            <span>{t('chart.nudgeUp')}</span>
          </button>
          <button
            type="button"
            aria-label={t('chart.nudgeDown')}
            title={t('chart.nudgeDown')}
            onClick={() => nudgeAll(0, -baseStep)}
            className="kairos-btn inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px]"
            style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
          >
            <ArrowDown className="h-3 w-3" />
            <span>{t('chart.nudgeDown')}</span>
          </button>
        </div>
      </div>

      {drawing.points.map((pt, idx) => {
        const handle: RepositionHandlePart = idx === 0 ? 'p0' : 'p1';
        const label = idx === 0 ? t('chart.anchorP0') : t('chart.anchorP1');
        const step = computeTickStep(pt.price);
        const draftVal = priceDrafts[idx] ?? String(pt.price);
        const commitPrice = () => {
          const parsed = Number(draftVal);
          if (Number.isFinite(parsed) && parsed > 0) {
            updatePoint(idx, { price: parsed });
          } else {
            setPriceDrafts((prev) => prev.map((v, i) => (i === idx ? String(pt.price) : v)));
          }
        };
        return (
          <div key={idx} className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span className="w-16 font-sans font-medium" style={{ color: 'var(--text-secondary)' }}>
              {label}
            </span>
            {drawing.kind !== 'hline' ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  aria-label={`${label} ${t('chart.barStepPrev')}`}
                  onClick={() => updatePoint(idx, { time: pt.time - timeframeSec })}
                  className="kairos-btn rounded border px-1 py-0.5 font-sans text-[10px]"
                  style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
                >
                  {t('chart.barStepPrev')}
                </button>
                <span className="whitespace-nowrap text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  {fmtDateTimeSec(pt.time)}
                </span>
                <button
                  type="button"
                  aria-label={`${label} ${t('chart.barStepNext')}`}
                  onClick={() => updatePoint(idx, { time: pt.time + timeframeSec })}
                  className="kairos-btn rounded border px-1 py-0.5 font-sans text-[10px]"
                  style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
                >
                  {t('chart.barStepNext')}
                </button>
              </div>
            ) : null}
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                aria-label={t('chart.priceDecrease', { title: label })}
                onClick={() =>
                  updatePoint(idx, { price: roundPriceToStep(Math.max(step, pt.price - step), step) })
                }
                className="kairos-btn rounded border px-1 py-0.5"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <Minus className="h-3 w-3" />
              </button>
              <input
                type="number"
                step={step}
                aria-label={t('chart.priceInputAria', { title: label })}
                value={draftVal}
                onChange={(e) =>
                  setPriceDrafts((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitPrice();
                  }
                }}
                className="w-24 rounded border px-1.5 py-0.5 font-mono text-[11px] tabular-nums"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                type="button"
                aria-label={t('chart.priceIncrease', { title: label })}
                onClick={() =>
                  updatePoint(idx, { price: roundPriceToStep(pt.price + step, step) })
                }
                className="kairos-btn rounded border px-1 py-0.5"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
              >
                <Plus className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={commitPrice}
                className="kairos-btn rounded border px-1.5 py-0.5 font-sans text-[10px]"
                style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-primary)' }}
              >
                {t('chart.priceApply')}
              </button>
              <button
                type="button"
                aria-pressed={isRepositioning(handle)}
                onClick={() => togglePart(handle)}
                className="kairos-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-sans text-[10px]"
                style={{
                  borderColor: isRepositioning(handle)
                    ? 'var(--accent-brand)'
                    : 'var(--border-hairline)',
                  backgroundColor: isRepositioning(handle)
                    ? 'var(--accent-brand-soft)'
                    : 'transparent',
                  color: isRepositioning(handle)
                    ? 'var(--accent-brand-text)'
                    : 'var(--text-secondary)',
                }}
              >
                <Crosshair className="h-3 w-3" />
                {t('chart.repositionHandle', { handle: handle.toUpperCase() })}
              </button>
            </div>
          </div>
        );
      })}

      {/* Region box opposite corners p01 and p10 single-click reposition buttons */}
      {drawing.kind === 'region' && drawing.points.length >= 2 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {(['p01', 'p10'] as const).map((corner) => (
            <button
              key={corner}
              type="button"
              aria-pressed={isRepositioning(corner)}
              onClick={() => togglePart(corner)}
              className="kairos-btn inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-sans text-[10px]"
              style={{
                borderColor: isRepositioning(corner)
                  ? 'var(--accent-brand)'
                  : 'var(--border-hairline)',
                backgroundColor: isRepositioning(corner)
                  ? 'var(--accent-brand-soft)'
                  : 'transparent',
                color: isRepositioning(corner)
                  ? 'var(--accent-brand-text)'
                  : 'var(--text-secondary)',
              }}
            >
              <Crosshair className="h-3 w-3" />
              {t('chart.repositionHandle', { handle: corner.toUpperCase() })}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
