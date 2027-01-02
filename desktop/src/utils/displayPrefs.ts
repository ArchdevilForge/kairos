import { useEffect, useState } from 'react';

export type UiScale = 0.9 | 1 | 1.1 | 1.15 | 1.25 | 1.35;
export type ChartFontSize = 11 | 12 | 13 | 14;
export type ModalScale = 'compact' | 'standard' | 'wide';
export type ShortcutMode = 'single-key' | 'modifier' | 'off';

export interface DisplayPrefs {
  uiScale: UiScale;
  chartFontSize: ChartFontSize;
  showChartGrid: boolean;
  modalScale: ModalScale;
  reducedMotion: boolean;
  shortcutMode: ShortcutMode;
}

export const UI_SCALE_OPTIONS: readonly UiScale[] = [0.9, 1, 1.1, 1.15, 1.25, 1.35];
export const CHART_FONT_SIZE_OPTIONS: readonly ChartFontSize[] = [11, 12, 13, 14];
export const SHORTCUT_MODE_OPTIONS: readonly ShortcutMode[] = ['single-key', 'modifier', 'off'];

export const DEFAULT_DISPLAY_PREFS: DisplayPrefs = {
  uiScale: 1.1,
  chartFontSize: 12,
  showChartGrid: true,
  modalScale: 'standard',
  reducedMotion: false,
  shortcutMode: 'single-key',
};

const STORAGE_KEY = 'kairos.desk.displayPrefs';
const CHANGE_EVENT = 'kairos:display-prefs-changed';

function sanitizeScale(v: unknown): UiScale {
  if (typeof v === 'number' && UI_SCALE_OPTIONS.includes(v as UiScale)) {
    return v as UiScale;
  }
  return DEFAULT_DISPLAY_PREFS.uiScale;
}

function sanitizeFontSize(v: unknown): ChartFontSize {
  if (typeof v === 'number' && CHART_FONT_SIZE_OPTIONS.includes(v as ChartFontSize)) {
    return v as ChartFontSize;
  }
  return DEFAULT_DISPLAY_PREFS.chartFontSize;
}

function sanitizeModalScale(v: unknown): ModalScale {
  if (v === 'compact' || v === 'standard' || v === 'wide') return v;
  return DEFAULT_DISPLAY_PREFS.modalScale;
}

function sanitizeShortcutMode(v: unknown): ShortcutMode {
  if (v === 'single-key' || v === 'modifier' || v === 'off') return v;
  return DEFAULT_DISPLAY_PREFS.shortcutMode;
}

export function loadDisplayPrefs(): DisplayPrefs {
  if (typeof window === 'undefined') return DEFAULT_DISPLAY_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_DISPLAY_PREFS;
    const parsed = JSON.parse(raw) as Partial<DisplayPrefs>;
    return {
      uiScale: sanitizeScale(parsed.uiScale),
      chartFontSize: sanitizeFontSize(parsed.chartFontSize),
      showChartGrid:
        typeof parsed.showChartGrid === 'boolean'
          ? parsed.showChartGrid
          : DEFAULT_DISPLAY_PREFS.showChartGrid,
      modalScale: sanitizeModalScale(parsed.modalScale),
      reducedMotion:
        typeof parsed.reducedMotion === 'boolean'
          ? parsed.reducedMotion
          : DEFAULT_DISPLAY_PREFS.reducedMotion,
      shortcutMode: sanitizeShortcutMode(parsed.shortcutMode),
    };
  } catch {
    return DEFAULT_DISPLAY_PREFS;
  }
}

export function applyDisplayPrefs(prefs: DisplayPrefs): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.modalScale = prefs.modalScale;
  root.dataset.motion = prefs.reducedMotion ? 'reduced' : 'normal';
  root.dataset.shortcutMode = prefs.shortcutMode;
  root.style.setProperty('--kairos-ui-scale', String(prefs.uiScale));
  if (typeof window !== 'undefined' && window.kairosDesktop?.setZoomFactor) {
    window.kairosDesktop.setZoomFactor(prefs.uiScale);
  }
}

export function saveDisplayPrefs(next: DisplayPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  applyDisplayPrefs(next);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DisplayPrefs>(CHANGE_EVENT, { detail: next }));
  }
}

export function updateDisplayPrefs(patch: Partial<DisplayPrefs>): DisplayPrefs {
  const next = { ...loadDisplayPrefs(), ...patch };
  saveDisplayPrefs(next);
  return next;
}

export function resetDisplayPrefs(): DisplayPrefs {
  saveDisplayPrefs(DEFAULT_DISPLAY_PREFS);
  return DEFAULT_DISPLAY_PREFS;
}

export function stepUiScale(delta: 1 | -1): DisplayPrefs {
  const cur = loadDisplayPrefs().uiScale;
  const idx = UI_SCALE_OPTIONS.indexOf(cur);
  const safeIdx = idx >= 0 ? idx : 2;
  const nextIdx = Math.max(0, Math.min(UI_SCALE_OPTIONS.length - 1, safeIdx + delta));
  return updateDisplayPrefs({ uiScale: UI_SCALE_OPTIONS[nextIdx] });
}

export function useDisplayPrefs(): DisplayPrefs {
  const [prefs, setPrefs] = useState<DisplayPrefs>(() => loadDisplayPrefs());

  useEffect(() => {
    const sync = (evt: Event) => {
      const custom = evt as CustomEvent<DisplayPrefs>;
      setPrefs(custom.detail ?? loadDisplayPrefs());
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === STORAGE_KEY) {
        const next = loadDisplayPrefs();
        applyDisplayPrefs(next);
        setPrefs(next);
      }
    };
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return prefs;
}
