import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type React from 'react';
import type { TranslationKey } from './zh';

export type Locale = 'zh' | 'en';
export type I18nSlice = 'core' | 'review' | 'train';
export type TranslateParams = Record<string, string | number>;
export type TranslateFn = (key: TranslationKey, params?: TranslateParams) => string;
export type { TranslationKey } from './zh';

export const LOCALE_STORAGE_KEY = 'kairos.desk.locale';

const loadedDictionaries: Record<Locale, Record<string, string>> = {
  zh: {},
  en: {},
};

const loadedSlices: Record<Locale, Set<I18nSlice>> = {
  zh: new Set<I18nSlice>(),
  en: new Set<I18nSlice>(),
};

const requestedSlices = new Set<I18nSlice>(['core']);
const inFlightLoads = new Map<string, Promise<void>>();

let dictVersion = 0;

function readStoredLocale(): Locale {
  if (typeof window === 'undefined') return 'zh';
  try {
    return window.localStorage.getItem(LOCALE_STORAGE_KEY) === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

function applyDocumentLang(locale: Locale): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
}

function formatMessage(template: string, params?: TranslateParams): string {
  if (!params) return template;
  return template.replace(/\{([^{}]+)\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name]);
    }
    return match;
  });
}

let currentLocale: Locale = readStoredLocale();
applyDocumentLang(currentLocale);

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

async function importSlice(locale: Locale, slice: I18nSlice): Promise<Readonly<Record<string, string>>> {
  if (locale === 'en') {
    if (slice === 'core') {
      const m = await import('./core.en');
      return m.coreEn;
    }
    if (slice === 'review') {
      const m = await import('./slices/review.en');
      return m.reviewEn;
    }
    const m = await import('./slices/train.en');
    return m.trainEn;
  }
  if (slice === 'core') {
    const m = await import('./core.zh');
    return m.coreZh;
  }
  if (slice === 'review') {
    const m = await import('./slices/review.zh');
    return m.reviewZh;
  }
  const m = await import('./slices/train.zh');
  return m.trainZh;
}

export function loadI18nSlice(slice: I18nSlice, targetLocale?: Locale): Promise<void> {
  requestedSlices.add(slice);
  const locale = targetLocale ?? currentLocale;
  if (loadedSlices[locale].has(slice)) {
    return Promise.resolve();
  }
  const key = `${locale}:${slice}`;
  let pending = inFlightLoads.get(key);
  if (!pending) {
    pending = importSlice(locale, slice)
      .then((entries) => {
        Object.assign(loadedDictionaries[locale], entries);
        loadedSlices[locale].add(slice);
        dictVersion += 1;
        notifyListeners();
      })
      .finally(() => {
        inFlightLoads.delete(key);
      });
    inFlightLoads.set(key, pending);
  }
  return pending;
}

function ensureRequestedSlicesLoaded(locale: Locale): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const slice of requestedSlices) {
    if (!loadedSlices[locale].has(slice)) {
      tasks.push(loadI18nSlice(slice, locale));
    }
  }
  return tasks.length > 0 ? Promise.all(tasks).then(() => undefined) : Promise.resolve();
}

export function initI18n(): Promise<void> {
  return ensureRequestedSlicesLoaded(currentLocale);
}

// Kick off active locale core slice immediately at module load.
void initI18n();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale): void {
  const normalized: Locale = next === 'en' ? 'en' : 'zh';
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }
  applyDocumentLang(normalized);
  if (normalized === currentLocale) {
    void ensureRequestedSlicesLoaded(normalized);
    return;
  }
  currentLocale = normalized;
  notifyListeners();
  void ensureRequestedSlicesLoaded(normalized);
}

export function toggleLocale(): void {
  setLocale(currentLocale === 'zh' ? 'en' : 'zh');
}

export function t(key: TranslationKey, params?: TranslateParams): string {
  const activeDict = loadedDictionaries[currentLocale];
  const fallbackLocale: Locale = currentLocale === 'zh' ? 'en' : 'zh';
  const fallbackDict = loadedDictionaries[fallbackLocale];
  const template = activeDict[key] ?? fallbackDict[key] ?? String(key);
  return formatMessage(template, params);
}

export function useI18nSlice(slice: Exclude<I18nSlice, 'core'>): void {
  const { locale } = useI18n();
  useEffect(() => {
    void loadI18nSlice(slice, locale);
  }, [slice, locale]);
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  toggleLocale: () => void;
  t: TranslateFn;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider(props: { children: React.ReactNode }): React.JSX.Element {
  const [state, setState] = useState<{ locale: Locale; version: number }>(() => ({
    locale: getLocale(),
    version: dictVersion,
  }));

  useEffect(() => {
    applyDocumentLang(state.locale);
  }, [state.locale]);

  useEffect(() => {
    const sync = () => {
      const nextLocale = getLocale();
      const nextVersion = dictVersion;
      setState((prev) =>
        prev.locale === nextLocale && prev.version === nextVersion
          ? prev
          : { locale: nextLocale, version: nextVersion },
      );
    };
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, []);

  const translate = useMemo<TranslateFn>(() => {
    const activeDict = loadedDictionaries[state.locale];
    const fallbackLocale: Locale = state.locale === 'zh' ? 'en' : 'zh';
    const fallbackDict = loadedDictionaries[fallbackLocale];
    return (key: TranslationKey, params?: TranslateParams): string => {
      const template = activeDict[key] ?? fallbackDict[key] ?? String(key);
      return formatMessage(template, params);
    };
  }, [state.locale, state.version]);

  const handleSetLocale = useCallback((next: Locale) => {
    setLocale(next);
  }, []);

  const handleToggleLocale = useCallback(() => {
    toggleLocale();
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale: state.locale,
      setLocale: handleSetLocale,
      toggleLocale: handleToggleLocale,
      t: translate,
    }),
    [state.locale, handleSetLocale, handleToggleLocale, translate],
  );

  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  return (
    ctx ?? {
      locale: getLocale(),
      setLocale,
      toggleLocale,
      t,
    }
  );
}
