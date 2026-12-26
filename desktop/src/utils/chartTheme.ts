import { isLightTheme, normalizeThemeId } from './themes';

export interface ChartTheme {
  mode: 'dark' | 'light';
  bgCanvas: string;
  bgSurface: string;
  bgElevated: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  borderHairline: string;
  gridLine: string;
  accentBrand: string;
  candleBull: string;
  candleBullWick: string;
  candleBear: string;
  candleBearWick: string;
  accentInfo: string;
  stateWarn: string;
  fontMono: string;
  fontSans: string;
  rulerFill: string;
  rulerStroke: string;
  rulerLabelBg: string;
  rulerLabelText: string;
}

function readVar(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = styles.getPropertyValue(name).trim();
  return val || fallback;
}

/** Apply an alpha multiplier to #rrggbb or rgb/rgba color strings cleanly. */
export function withAlpha(color: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  const c = color.trim();
  if (c.startsWith('#')) {
    const hex = c.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
  }
  const m = c.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (m) {
    return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${a})`;
  }
  return c;
}

/** Read CSS theme variables from :root for lightweight-charts and Canvas2D layers. */
export function readChartTheme(): ChartTheme {
  const isLight =
    typeof document !== 'undefined' &&
    isLightTheme(normalizeThemeId(document.documentElement.dataset.theme));
  const mode: 'dark' | 'light' = isLight ? 'light' : 'dark';

  const defaults = isLight
    ? {
        bgCanvas: '#FAF9F5',
        bgSurface: '#F4F1EA',
        bgElevated: '#EBE5DA',
        textPrimary: '#1F1E1C',
        textSecondary: '#504B44',
        textMuted: '#655E55',
        borderHairline: '#E5DFD5',
        gridLine: 'rgba(31, 30, 28, 0.06)',
        accentBrand: '#AA4624',
        candleBull: '#5D7A42',
        candleBullWick: '#3B5426',
        candleBear: '#B54844',
        candleBearWick: '#94302D',
        accentInfo: '#2F587F',
        stateWarn: '#825711',
      }
    : {
        bgCanvas: '#1A1917',
        bgSurface: '#24221F',
        bgElevated: '#2D2A26',
        textPrimary: '#EDEAE4',
        textSecondary: '#C2B9AD',
        textMuted: '#A2998C',
        borderHairline: 'rgba(237, 234, 228, 0.10)',
        gridLine: 'rgba(237, 234, 228, 0.055)',
        accentBrand: '#D97757',
        candleBull: '#7E9A62',
        candleBullWick: '#9FBC80',
        candleBear: '#C45B54',
        candleBearWick: '#E3827B',
        accentInfo: '#7EAAD4',
        stateWarn: '#D6A85C',
      };

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      mode,
      ...defaults,
      fontMono: '"JetBrains Mono", ui-monospace, monospace',
      fontSans: '"Inter", system-ui, sans-serif',
      rulerFill: withAlpha(defaults.accentBrand, 0.12),
      rulerStroke: defaults.accentBrand,
      rulerLabelBg: defaults.bgElevated,
      rulerLabelText: defaults.textPrimary,
    };
  }

  const styles = getComputedStyle(document.documentElement);
  const bgCanvas = readVar(styles, '--bg-canvas', defaults.bgCanvas);
  const bgSurface = readVar(styles, '--bg-surface', defaults.bgSurface);
  const bgElevated = readVar(styles, '--bg-elevated', defaults.bgElevated);
  const textPrimary = readVar(styles, '--text-primary', defaults.textPrimary);
  const textSecondary = readVar(styles, '--text-secondary', defaults.textSecondary);
  const textMuted = readVar(styles, '--text-muted', defaults.textMuted);
  const borderHairline = readVar(styles, '--border-hairline', defaults.borderHairline);
  const gridLine = readVar(styles, '--chart-grid', defaults.gridLine);
  const accentBrand = readVar(styles, '--accent-brand', defaults.accentBrand);
  const candleBull = readVar(styles, '--candle-bull', defaults.candleBull);
  const candleBear = readVar(styles, '--candle-bear', defaults.candleBear);
  const pnlPos = readVar(styles, '--pnl-pos', defaults.candleBullWick);
  const pnlNeg = readVar(styles, '--pnl-neg', defaults.candleBearWick);
  const accentInfo = readVar(styles, '--accent-info', defaults.accentInfo);
  const stateWarn = readVar(styles, '--state-warn', defaults.stateWarn);
  const fontMono = readVar(styles, '--font-mono', '"JetBrains Mono", ui-monospace, monospace');
  const fontSans = readVar(styles, '--font-sans', '"Inter", system-ui, sans-serif');

  return {
    mode,
    bgCanvas,
    bgSurface,
    bgElevated,
    textPrimary,
    textSecondary,
    textMuted,
    borderHairline,
    gridLine,
    accentBrand,
    candleBull,
    candleBullWick: pnlPos,
    candleBear,
    candleBearWick: pnlNeg,
    accentInfo,
    stateWarn,
    fontMono,
    fontSans,
    rulerFill: withAlpha(accentBrand, 0.12),
    rulerStroke: accentBrand,
    rulerLabelBg: bgElevated,
    rulerLabelText: textPrimary,
  };
}
