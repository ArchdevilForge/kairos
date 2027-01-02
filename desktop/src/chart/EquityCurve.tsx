import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  ColorType,
  LineSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type TickMarkType,
  type Time,
} from 'lightweight-charts';
import {
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { SegmentedControl, type SegmentedOption } from '../components/SegmentedControl';
import { useI18n, type Locale } from '../i18n';
import type { EquityPoint } from '../types/kairos';
import { type ChartTheme, readChartTheme, withAlpha } from '../utils/chartTheme';
import {
  fmtChartCrosshairUtc8,
  fmtChartTickUtc8,
  fmtDateTimeSec,
  fmtPctPoints,
  fmtR,
  fmtUsd,
} from '../utils/format';
import {
  computeNextCursorIndex,
  panLogicalRange,
  summarizeEquityPoints,
  zoomLogicalRange,
} from './chartA11yUtils';
import { useThrottledAnnouncement } from './useChartA11y';

export interface EquityCurveProps {
  points: EquityPoint[];
  height?: number;
  emptyHint?: string;
  walletSummary?: string;
}

export default function EquityCurve({
  points,
  height = 240,
  emptyHint,
  walletSummary,
}: EquityCurveProps) {
  const { t, locale } = useI18n();
  const resolvedEmptyHint = emptyHint ?? t('equity.emptyHint');

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const bankrollRef = useRef<ISeriesApi<'Area'> | null>(null);
  const walletRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ddRef = useRef<ISeriesApi<'Area'> | null>(null);
  const timeSlotRef = useRef<HTMLSpanElement>(null);
  const bankrollSlotRef = useRef<HTMLSpanElement>(null);
  const walletSlotRef = useRef<HTMLSpanElement>(null);
  const pnlSlotRef = useRef<HTMLSpanElement>(null);
  const cumRSlotRef = useRef<HTMLSpanElement>(null);
  const ddSlotRef = useRef<HTMLSpanElement>(null);

  const [mode, setMode] = useState<'equity' | 'drawdown'>('equity');
  const [theme, setTheme] = useState<ChartTheme>(() => readChartTheme());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [kbdCursorIdx, setKbdCursorIdx] = useState<number | null>(null);
  const drawerId = useId();
  const drawerToggleRef = useRef<HTMLButtonElement>(null);
  const { announcement, announce } = useThrottledAnnouncement(180);
  const themeRef = useRef<ChartTheme>(theme);
  themeRef.current = theme;
  const localeRef = useRef<Locale>(locale);
  localeRef.current = locale;
  const hoveredTimeRef = useRef<number | null>(null);

  const sortedPoints = useMemo(() => {
    const byTime = new Map<number, EquityPoint>();
    for (const p of [...points].sort((a, b) => a.time - b.time)) {
      if (!Number.isFinite(p.time) || p.time <= 0) continue;
      byTime.set(p.time, p);
    }
    return [...byTime.values()];
  }, [points]);

  const hasEnoughPoints = sortedPoints.length >= 2;
  const pointsRef = useRef<EquityPoint[]>(sortedPoints);
  pointsRef.current = sortedPoints;

  const walletSummaryParts = useMemo(
    () => (walletSummary ? walletSummary.split(' · ').filter(Boolean) : []),
    [walletSummary],
  );

  const formatAxisPrice = useCallback(
    (price: number) => {
      if (!Number.isFinite(price)) return '—';
      const nf = new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      return mode === 'drawdown' ? `${nf.format(price)}%` : nf.format(price);
    },
    [locale, mode],
  );
  const formatAxisPriceRef = useRef(formatAxisPrice);
  formatAxisPriceRef.current = formatAxisPrice;

  const updateReadout = useCallback(
    (pt?: EquityPoint) => {
      const tEl = timeSlotRef.current;
      const bEl = bankrollSlotRef.current;
      const wEl = walletSlotRef.current;
      const pEl = pnlSlotRef.current;
      const rEl = cumRSlotRef.current;
      const dEl = ddSlotRef.current;
      if (!tEl || !bEl || !wEl || !pEl || !rEl || !dEl) return;
      if (!pt) {
        tEl.textContent = '';
        bEl.textContent = '';
        wEl.textContent = '';
        pEl.textContent = '';
        rEl.textContent = '';
        dEl.textContent = '';
        return;
      }
      tEl.textContent = fmtDateTimeSec(pt.time);
      bEl.textContent = t('equity.readoutBankroll', { value: fmtUsd(pt.bankroll_usd) });
      const hasWallet = pt.wallet_usd != null && Number.isFinite(pt.wallet_usd);
      wEl.textContent = t('equity.readoutWallet', {
        value: hasWallet ? fmtUsd(pt.wallet_usd) : '—',
      });
      wEl.style.color = hasWallet ? 'var(--accent-info)' : 'var(--text-muted)';
      pEl.textContent = t('equity.readoutTrade', { value: fmtUsd(pt.trade_pnl_usd, true) });
      pEl.style.color = pt.trade_pnl_usd >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)';
      rEl.textContent = t('equity.readoutCumR', { value: fmtR(pt.cumulative_r) });
      rEl.style.color = pt.cumulative_r >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)';
      dEl.textContent = t('equity.readoutDrawdown', {
        value: fmtPctPoints(-Math.abs(pt.drawdown_pct), 2, false),
      });
    },
    [t],
  );
  const updateReadoutRef = useRef(updateReadout);
  updateReadoutRef.current = updateReadout;

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readChartTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !hasEnoughPoints) return;

    const currentTheme = themeRef.current;
    const currentLocale = localeRef.current;

    const chart = createChart(el, {
      width: Math.max(1, el.clientWidth),
      height,
      layout: {
        background: { type: ColorType.Solid, color: currentTheme.bgCanvas },
        textColor: currentTheme.textSecondary,
        fontFamily: currentTheme.fontMono,
        fontSize: 11,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: currentTheme.gridLine },
      },
      rightPriceScale: {
        borderColor: 'transparent',
        minimumWidth: 96,
        scaleMargins: { top: 0.24, bottom: 0.18 },
      },
      timeScale: {
        borderColor: currentTheme.borderHairline,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          fmtChartTickUtc8(time, tickMarkType),
      },
      localization: {
        locale: currentLocale === 'en' ? 'en-US' : 'zh-CN',
        priceFormatter: (price: number) => formatAxisPriceRef.current(price),
        timeFormatter: (time: Time) => fmtChartCrosshairUtc8(time),
      },
    });

    const bankrollSeries = chart.addSeries(
      AreaSeries,
      {
        lineColor: currentTheme.candleBull,
        topColor: withAlpha(currentTheme.candleBull, 0.10),
        bottomColor: withAlpha(currentTheme.candleBull, 0),
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
      },
      0,
    );

    const walletSeries = chart.addSeries(
      LineSeries,
      {
        color: withAlpha(currentTheme.accentInfo, 0.85),
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );

    const ddSeries = chart.addSeries(
      AreaSeries,
      {
        lineColor: currentTheme.candleBear,
        topColor: withAlpha(currentTheme.candleBear, 0),
        bottomColor: withAlpha(currentTheme.candleBear, 0.12),
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
      },
      0,
    );

    chartRef.current = chart;
    bankrollRef.current = bankrollSeries;
    walletRef.current = walletSeries;
    ddRef.current = ddSeries;

    const onCrosshair = (param: MouseEventParams<Time>) => {
      const list = pointsRef.current;
      if (param.time == null) {
        hoveredTimeRef.current = null;
        updateReadoutRef.current(list[list.length - 1]);
        return;
      }
      const ts = Number(param.time);
      hoveredTimeRef.current = ts;
      const match = list.find((p) => p.time === ts) ?? list[list.length - 1];
      updateReadoutRef.current(match);
    };

    chart.subscribeCrosshairMove(onCrosshair);

    const ro = new ResizeObserver(() => {
      if (!containerRef.current || containerRef.current.clientWidth === 0) return;
      chart.applyOptions({
        width: containerRef.current.clientWidth,
        height,
      });
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.remove();
      chartRef.current = null;
      bankrollRef.current = null;
      walletRef.current = null;
      ddRef.current = null;
    };
  }, [height, hasEnoughPoints]);

  // Apply theme and locale updates live without recreating chart
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: theme.bgCanvas },
        textColor: theme.textSecondary,
        fontFamily: theme.fontMono,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: theme.gridLine },
      },
      rightPriceScale: {
        borderColor: 'transparent',
        minimumWidth: 96,
        scaleMargins: { top: 0.24, bottom: 0.18 },
      },
      timeScale: { borderColor: theme.borderHairline },
      localization: {
        locale: locale === 'en' ? 'en-US' : 'zh-CN',
        priceFormatter: (price: number) => formatAxisPrice(price),
        timeFormatter: (time: Time) => fmtChartCrosshairUtc8(time),
      },
    });
    bankrollRef.current?.applyOptions({
      lineColor: theme.candleBull,
      topColor: withAlpha(theme.candleBull, 0.10),
      bottomColor: withAlpha(theme.candleBull, 0),
    });
    walletRef.current?.applyOptions({
      color: withAlpha(theme.accentInfo, 0.85),
      lastValueVisible: false,
    });
    ddRef.current?.applyOptions({
      lineColor: theme.candleBear,
      topColor: withAlpha(theme.candleBear, 0),
      bottomColor: withAlpha(theme.candleBear, 0.12),
    });
  }, [theme, locale, formatAxisPrice, hasEnoughPoints]);

  // Populate series data
  useEffect(() => {
    if (!bankrollRef.current || !walletRef.current || !ddRef.current) return;
    if (sortedPoints.length < 2) return;

    if (mode === 'equity') {
      bankrollRef.current.setData(
        sortedPoints.map((p) => ({ time: p.time as Time, value: p.bankroll_usd })),
      );
      walletRef.current.setData(
        sortedPoints
          .filter((p) => p.wallet_usd != null && Number.isFinite(p.wallet_usd))
          .map((p) => ({ time: p.time as Time, value: p.wallet_usd! })),
      );
      ddRef.current.setData([]);
    } else {
      bankrollRef.current.setData([]);
      walletRef.current.setData([]);
      ddRef.current.setData(
        sortedPoints.map((p) => ({
          time: p.time as Time,
          value: -Math.abs(p.drawdown_pct),
        })),
      );
    }

    updateReadoutRef.current(sortedPoints[sortedPoints.length - 1]);
    chartRef.current?.timeScale().fitContent();
  }, [sortedPoints, mode]);

  // Refresh readout immediately when locale changes
  useEffect(() => {
    if (sortedPoints.length < 2) return;
    const hoverTs = hoveredTimeRef.current;
    const pt =
      hoverTs != null
        ? (sortedPoints.find((p) => p.time === hoverTs) ?? sortedPoints[sortedPoints.length - 1])
        : sortedPoints[sortedPoints.length - 1];
    updateReadout(pt);
  }, [sortedPoints, updateReadout]);

  const modeOptions = useMemo<ReadonlyArray<SegmentedOption<'equity' | 'drawdown'>>>(
    () => [
      { value: 'equity', label: t('equity.modeEquity'), activeColor: 'var(--accent-brand)' },
      { value: 'drawdown', label: t('equity.modeDrawdown'), activeColor: 'var(--candle-bear)' },
    ],
    [t],
  );

  const chartAriaLabel = useMemo(() => {
    const summary = summarizeEquityPoints(sortedPoints);
    if (!summary) return t('equity.title');
    return t('equity.canvasAriaSummary', {
      title: t('equity.title'),
      mode: mode === 'equity' ? t('equity.modeEquity') : t('equity.modeDrawdown'),
      count: sortedPoints.length,
      from: fmtDateTimeSec(summary.first.time),
      to: fmtDateTimeSec(summary.latest.time),
      bankroll: fmtUsd(summary.latest.bankroll_usd),
      cumR: fmtR(summary.latest.cumulative_r),
      maxDd: fmtPctPoints(-summary.maxDrawdownPct, 2, false),
    });
  }, [sortedPoints, mode, t]);

  const focusPointByIndex = useCallback(
    (idx: number) => {
      const list = pointsRef.current;
      if (list.length === 0) return;
      const clamped = Math.max(0, Math.min(list.length - 1, idx));
      const pt = list[clamped];
      setKbdCursorIdx(clamped);
      hoveredTimeRef.current = pt.time;
      updateReadoutRef.current(pt);

      const chart = chartRef.current;
      const series = mode === 'equity' ? bankrollRef.current : ddRef.current;
      if (chart && series) {
        try {
          const val = mode === 'equity' ? pt.bankroll_usd : -Math.abs(pt.drawdown_pct);
          chart.setCrosshairPosition(val, pt.time as Time, series);
          const lr = chart.timeScale().getVisibleLogicalRange();
          if (lr && (clamped < lr.from || clamped > lr.to)) {
            const span = Math.max(6, lr.to - lr.from);
            chart.timeScale().setVisibleLogicalRange({
              from: clamped - span / 2,
              to: clamped + span / 2,
            });
          }
        } catch {
          // Ignore chart positioning error while unmounted.
        }
      }

      const hasWallet = pt.wallet_usd != null && Number.isFinite(pt.wallet_usd);
      announce(
        t('equity.announcePoint', {
          time: fmtDateTimeSec(pt.time),
          bankroll: fmtUsd(pt.bankroll_usd),
          wallet: hasWallet ? fmtUsd(pt.wallet_usd) : '—',
          pnl: fmtUsd(pt.trade_pnl_usd, true),
          cumR: fmtR(pt.cumulative_r),
          dd: fmtPctPoints(-Math.abs(pt.drawdown_pct), 2, false),
        }),
      );
    },
    [mode, announce, t],
  );

  const handleViewportZoom = useCallback(
    (factor: number) => {
      const chart = chartRef.current;
      if (!chart) return;
      try {
        const lr = chart.timeScale().getVisibleLogicalRange();
        if (!lr) return;
        chart.timeScale().setVisibleLogicalRange(zoomLogicalRange(lr, factor, 4, 2000));
        announce(factor < 1 ? t('chart.announceZoomIn') : t('chart.announceZoomOut'), true);
      } catch {
        // Ignore range error.
      }
    },
    [announce, t],
  );

  const handleViewportPan = useCallback(
    (direction: -1 | 1) => {
      const chart = chartRef.current;
      if (!chart) return;
      try {
        const lr = chart.timeScale().getVisibleLogicalRange();
        if (!lr) return;
        chart.timeScale().setVisibleLogicalRange(panLogicalRange(lr, direction, 0.25));
        announce(direction < 0 ? t('chart.announcePanLeft') : t('chart.announcePanRight'), true);
      } catch {
        // Ignore range error.
      }
    },
    [announce, t],
  );

  const handleViewportReset = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    try {
      chart.timeScale().fitContent();
      announce(t('chart.announceResetView'), true);
    } catch {
      // Ignore reset error.
    }
  }, [announce, t]);

  const handleChartKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const list = pointsRef.current;
      if (list.length === 0) return;

      const nextIdx = computeNextCursorIndex(kbdCursorIdx, list.length, e.key, 5);
      if (nextIdx != null) {
        e.preventDefault();
        e.stopPropagation();
        focusPointByIndex(nextIdx);
        return;
      }

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleViewportZoom(0.75);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        handleViewportZoom(1.33);
      } else if (e.key === '0') {
        e.preventDefault();
        handleViewportReset();
      } else if (e.key === 'Escape' && kbdCursorIdx != null) {
        e.preventDefault();
        setKbdCursorIdx(null);
        hoveredTimeRef.current = null;
        chartRef.current?.clearCrosshairPosition();
        updateReadoutRef.current(list[list.length - 1]);
      }
    },
    [kbdCursorIdx, focusPointByIndex, handleViewportZoom, handleViewportReset],
  );

  const closeDrawer = useCallback((returnFocus = false) => {
    setDrawerOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => drawerToggleRef.current?.focus());
    }
  }, []);

  if (!hasEnoughPoints) {
    return (
      <section className="flex flex-col">
        <div
          className="mb-4 flex flex-col gap-1.5 border-b pb-3"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <h2 className="font-editorial text-[19px] font-medium tracking-[-0.015em]" style={{ color: 'var(--text-primary)' }}>
            {t('equity.title')}
          </h2>
          {walletSummaryParts.length > 0 ? (
            <div
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 font-mono text-[11px] tabular-nums"
              style={{ color: 'var(--text-muted)' }}
            >
              {walletSummaryParts.map((part, idx) => (
                <span key={`${idx}-${part}`} className="whitespace-nowrap">
                  {part}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div
          className="flex items-center justify-center rounded-[4px] border border-dashed px-4 py-12 text-xs"
          style={{
            height,
            backgroundColor: 'transparent',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-muted)',
          }}
        >
          {resolvedEmptyHint}
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col">
      <div className="flex min-h-[30px] shrink-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1.5">
          <h2 className="shrink-0 font-editorial text-[19px] font-medium tracking-[-0.015em]" style={{ color: 'var(--text-primary)' }}>
            {t('equity.title')}
          </h2>
          {mode === 'equity' ? (
            <div className="flex items-center gap-4 text-[11px]">
              <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                <span className="inline-block h-[2px] w-3 rounded-full" style={{ backgroundColor: 'var(--candle-bull)' }} />
                {t('equity.legendBankroll')}
              </span>
              <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                <span className="inline-block h-[1.5px] w-3 rounded-full" style={{ backgroundColor: 'var(--accent-info)' }} />
                {t('equity.legendWallet')}
              </span>
            </div>
          ) : (
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              <span className="inline-block h-[2px] w-3 rounded-full" style={{ backgroundColor: 'var(--candle-bear)' }} />
              {t('equity.modeDrawdown')}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div
            className="flex items-center gap-0.5 border-r pr-1.5"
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
            aria-expanded={drawerOpen}
            aria-controls={drawerId}
            aria-label={t('equity.dataDrawerToggle')}
            title={t('equity.dataDrawerToggle')}
            onClick={() => setDrawerOpen((v) => !v)}
            className="kairos-btn inline-flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-[11px] font-medium"
            style={{
              backgroundColor: drawerOpen ? 'var(--accent-brand-soft)' : 'transparent',
              borderColor: drawerOpen ? 'var(--accent-brand)' : 'var(--border-hairline)',
              color: drawerOpen ? 'var(--accent-brand-text)' : 'var(--text-secondary)',
            }}
          >
            <Table2 className="h-3 w-3" />
            <span>{t('equity.dataDrawer')}</span>
          </button>

          <SegmentedControl<'equity' | 'drawdown'>
            options={modeOptions}
            value={mode}
            onChange={setMode}
            size="xs"
            ariaLabel={t('equity.title')}
          />
        </div>
      </div>

      {walletSummaryParts.length > 0 ? (
        <div
          className="mt-1.5 mb-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 font-mono text-[11px] tabular-nums"
          style={{ color: 'var(--text-muted)' }}
        >
          {walletSummaryParts.map((part, idx) => (
            <span key={`${idx}-${part}`} className="whitespace-nowrap">
              {part}
            </span>
          ))}
        </div>
      ) : (
        <div className="mb-3" />
      )}

      <div
        className="mb-2 flex min-h-[26px] shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b pb-2.5 font-mono text-[11px] tabular-nums"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <span ref={timeSlotRef} className="whitespace-nowrap" style={{ color: 'var(--text-muted)' }} />
        <span ref={bankrollSlotRef} className="whitespace-nowrap" style={{ color: 'var(--text-primary)' }} />
        <span ref={walletSlotRef} className="whitespace-nowrap" style={{ color: 'var(--text-muted)' }} />
        <span ref={pnlSlotRef} className="whitespace-nowrap" style={{ color: 'var(--text-secondary)' }} />
        <span ref={cumRSlotRef} className="whitespace-nowrap" style={{ color: 'var(--text-secondary)' }} />
        <span ref={ddSlotRef} className="whitespace-nowrap" style={{ color: 'var(--pnl-neg)' }} />
      </div>

      <div className="pt-2 pb-1">
        <div
          ref={containerRef}
          role="img"
          tabIndex={0}
          aria-label={chartAriaLabel}
          onKeyDown={handleChartKeyDown}
          style={{ height }}
          className="kairos-chart-focus w-full rounded-[4px]"
        />
      </div>

      {/* Polite live region for keyboard cursor stepping and viewport changes */}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>

      {/* Lazy-mounted collapsible Equity Data Drawer */}
      {drawerOpen ? (
        <section
          id={drawerId}
          role="region"
          aria-label={t('equity.dataDrawerRegion')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeDrawer(true);
            }
          }}
          className="mt-2 flex max-h-[240px] flex-col rounded-[6px] border text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          <div
            className="flex shrink-0 items-center justify-between border-b px-2.5 py-1.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('equity.tableCaption', { count: sortedPoints.length })}
            </span>
            <button
              type="button"
              aria-label={t('chart.drawerClose')}
              title={t('chart.drawerClose')}
              onClick={() => closeDrawer(true)}
              className="kairos-btn rounded-[5px] border border-transparent p-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2.5 py-1.5">
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <caption className="sr-only">
                {t('equity.tableCaption', { count: sortedPoints.length })}
              </caption>
              <thead>
                <tr
                  className="border-b text-[10px]"
                  style={{
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <th scope="col" className="py-1 pr-2 font-medium">{t('equity.colTime')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('equity.colBankroll')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('equity.colWallet')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('equity.colTradePnl')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('equity.colCumR')}</th>
                  <th scope="col" className="py-1 pr-2 text-right font-medium">{t('equity.colDrawdown')}</th>
                  <th scope="col" className="py-1 text-right font-medium">{t('chart.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {sortedPoints.map((pt, idx) => {
                  const isActive = kbdCursorIdx === idx;
                  const hasWallet = pt.wallet_usd != null && Number.isFinite(pt.wallet_usd);
                  return (
                    <tr
                      key={pt.time}
                      className="border-b"
                      style={{
                        borderColor: 'var(--border-hairline)',
                        backgroundColor: isActive ? 'var(--accent-brand-soft)' : 'transparent',
                      }}
                    >
                      <td className="py-1 pr-2 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                        {fmtDateTimeSec(pt.time)}
                      </td>
                      <td className="py-1 pr-2 text-right">{fmtUsd(pt.bankroll_usd)}</td>
                      <td
                        className="py-1 pr-2 text-right"
                        style={{ color: hasWallet ? 'var(--accent-info)' : 'var(--text-muted)' }}
                      >
                        {hasWallet ? fmtUsd(pt.wallet_usd) : '—'}
                      </td>
                      <td
                        className="py-1 pr-2 text-right"
                        style={{ color: pt.trade_pnl_usd >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                      >
                        {fmtUsd(pt.trade_pnl_usd, true)}
                      </td>
                      <td
                        className="py-1 pr-2 text-right"
                        style={{ color: pt.cumulative_r >= 0 ? 'var(--pnl-pos)' : 'var(--pnl-neg)' }}
                      >
                        {fmtR(pt.cumulative_r)}
                      </td>
                      <td className="py-1 pr-2 text-right" style={{ color: 'var(--pnl-neg)' }}>
                        {fmtPctPoints(-Math.abs(pt.drawdown_pct), 2, false)}
                      </td>
                      <td className="py-1 text-right">
                        <button
                          type="button"
                          onClick={() => focusPointByIndex(idx)}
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
          </div>
        </section>
      ) : null}
    </section>
  );
}
