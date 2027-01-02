/**
 * Single source of truth for the selectable UI themes.
 *
 * Every id here has a matching `[data-theme="<id>"]` token block in
 * `src/styles/theme.css`. Keep both files in sync when adding a theme.
 */

export type ThemeId =
  | 'dark'
  | 'light'
  | 'catppuccin-mocha'
  | 'catppuccin-macchiato'
  | 'catppuccin-frappe'
  | 'catppuccin-latte'
  | 'rose-pine-moon'
  | 'tokyo-night'
  | 'gruvbox-dark'
  | 'nord';

interface ThemeOption {
  id: ThemeId;
  labelZh: string;
  labelEn: string;
  /** True when the palette paints a light canvas and therefore needs dark ink. */
  light: boolean;
}

/** Ordered exactly as rendered by the settings picker (defaults first). */
export const THEME_OPTIONS: ReadonlyArray<ThemeOption> = [
  { id: 'dark', labelZh: '暖夜（默认）', labelEn: 'Warm Night (Default)', light: false },
  { id: 'light', labelZh: '暖昼（默认）', labelEn: 'Warm Day (Default)', light: true },
  { id: 'catppuccin-mocha', labelZh: '卡布奇诺 Mocha', labelEn: 'Catppuccin Mocha', light: false },
  {
    id: 'catppuccin-macchiato',
    labelZh: '卡布奇诺 Macchiato',
    labelEn: 'Catppuccin Macchiato',
    light: false,
  },
  { id: 'catppuccin-frappe', labelZh: '卡布奇诺 Frappe', labelEn: 'Catppuccin Frappe', light: false },
  { id: 'catppuccin-latte', labelZh: '卡布奇诺 Latte', labelEn: 'Catppuccin Latte', light: true },
  { id: 'rose-pine-moon', labelZh: '玫瑰松 Moon', labelEn: 'Rosé Pine Moon', light: false },
  { id: 'tokyo-night', labelZh: '东京夜', labelEn: 'Tokyo Night', light: false },
  { id: 'gruvbox-dark', labelZh: 'Gruvbox', labelEn: 'Gruvbox Dark', light: false },
  { id: 'nord', labelZh: 'Nord', labelEn: 'Nord', light: false },
];

export const DEFAULT_THEME: ThemeId = 'dark';
export const DEFAULT_LIGHT_THEME: ThemeId = 'light';

const THEME_IDS: ReadonlySet<string> = new Set(THEME_OPTIONS.map((option) => option.id));

/** Coerce unknown persisted input (localStorage, URL, daemon payload) into a known theme id. */
export function normalizeThemeId(raw: unknown): ThemeId {
  if (typeof raw !== 'string') return DEFAULT_THEME;
  const id = raw.trim().toLowerCase();
  return THEME_IDS.has(id) ? (id as ThemeId) : DEFAULT_THEME;
}

/** True for palettes that need dark ink on a light canvas (chart axes, rulers, tick labels). */
export function isLightTheme(id: ThemeId): boolean {
  const option = THEME_OPTIONS.find((entry) => entry.id === id);
  return option ? option.light : false;
}

/** Coerce unknown input into a known dark theme id, falling back to DEFAULT_THEME. */
export function resolveDarkThemeId(raw: unknown): ThemeId {
  const id = normalizeThemeId(raw);
  return isLightTheme(id) ? DEFAULT_THEME : id;
}

/** Coerce unknown input into a known light theme id, falling back to DEFAULT_LIGHT_THEME. */
export function resolveLightThemeId(raw: unknown): ThemeId {
  if (typeof raw !== 'string') return DEFAULT_LIGHT_THEME;
  const id = normalizeThemeId(raw);
  return isLightTheme(id) ? id : DEFAULT_LIGHT_THEME;
}
