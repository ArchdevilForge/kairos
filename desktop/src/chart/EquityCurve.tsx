import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Settings } from 'lucide-react';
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

export interface EquityCurveProps {
  points: EquityPoint[];
  height?: number;
  emptyHint?: string;
  walletSummary?: string;
  syncingAccount?: boolean;
  onSyncAccount?: () => Promise<unknown> | void;
  onOpenSettings?: () => void;
}

export default function EquityCurve({
  points,
  height = 240,
  emptyHint,
  walletSummary,
  syncingAccount = false,
  onSyncAccount,
  onOpenSettings,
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
          className="flex flex-col items-center justify-center gap-3 rounded-[4px] border border-dashed px-4 py-10 text-center text-xs"
          style={{
            height,
            backgroundColor: 'transparent',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-muted)',
          }}
        >
          <span>{resolvedEmptyHint}</span>
          {onSyncAccount || onOpenSettings ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onSyncAccount ? (
                <button
                  type="button"
                  disabled={syncingAccount}
                  onClick={() => void onSyncAccount()}
                  className="kairos-btn inline-flex items-center gap-1.5 rounded-[6px] border px-3 py-1 text-[11.5px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <RefreshCw className={`h-3 w-3 ${syncingAccount ? 'animate-spin' : ''}`} />
                  <span>{t('recovery.syncNow')}</span>
                </button>
              ) : null}
              {onOpenSettings ? (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="kairos-btn inline-flex items-center gap-1.5 rounded-[6px] border px-3 py-1 text-[11.5px] font-medium hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Settings className="h-3 w-3" />
                  <span>{t('recovery.openSettings')}</span>
                </button>
              ) : null}
            </div>
          ) : null}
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

        <SegmentedControl<'equity' | 'drawdown'>
          options={modeOptions}
          value={mode}
          onChange={setMode}
          size="xs"
        />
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
        <div ref={containerRef} style={{ height }} className="w-full" />
      </div>
    </section>
  );
}
