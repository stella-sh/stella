import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  type Catalog,
  getEagerCatalog,
  getLoadedCatalog,
  loadCatalog,
  translate,
  translateArray,
  translatePlural,
  type TranslateParams,
} from "./catalogs";
import { uiState } from "@/platform/ui-state";
import { activeLocaleNow, setActiveTranslators } from "./active-translator";
import {
  DEFAULT_LOCALE,
  isRtlLocale,
  isSupportedLocale,
  LOCALE_STORAGE_KEY,
  type Locale,
  localeDir,
  resolveBestLocale,
  SUPPORTED_LOCALES,
} from "@stella/contracts/locales";

type I18nContextValue = {
  locale: Locale;
  isRTL: boolean;
  setLocale: (locale: Locale) => void;
  t: (key: string, params?: TranslateParams) => string;
  tArray: (key: string, params?: TranslateParams) => string[];
  tPlural: (key: string, count: number, params?: TranslateParams) => string;
  supportedLocales: ReadonlyArray<Locale>;
};

const I18nContext = createContext<I18nContextValue | null>(null);

const readPersistedLocale = (): Locale | null => {
  if (typeof window === "undefined") return null;
  const stored = uiState.getItem(LOCALE_STORAGE_KEY);
  return isSupportedLocale(stored) ? stored : null;
};

const writePersistedLocale = (locale: Locale) => {
  if (typeof window === "undefined") return;
  uiState.setItem(LOCALE_STORAGE_KEY, locale);
};

const navigatorLanguages = (): string[] => {
  if (typeof navigator === "undefined") return [];
  const list: string[] = [];
  const languages = navigator.languages;
  if (Array.isArray(languages)) {
    list.push(...languages);
  }
  if (typeof navigator.language === "string") {
    list.push(navigator.language);
  }
  return list;
};

const initialLocale = (): Locale =>
  resolveBestLocale([readPersistedLocale(), ...navigatorLanguages()]);

let lastDocLocale: Locale | null = null;

const applyDocumentLocale = (locale: Locale) => {
  if (typeof document === "undefined" || lastDocLocale === locale) return;
  lastDocLocale = locale;
  const root = document.documentElement;
  const dir = localeDir(locale);
  root.setAttribute("lang", locale);
  root.setAttribute("dir", dir);
  root.dataset.stellaLocale = locale;
  root.dataset.stellaTextDir = dir;
};

export interface I18nProviderProps {
  children: ReactNode;
}

type PersistRemoteLocale = (locale: Locale) => void | Promise<unknown>;

export interface I18nProviderBaseProps extends I18nProviderProps {
  remotePreference?: unknown;
  persistRemoteLocale?: PersistRemoteLocale;
}

export function I18nProviderBase({
  children,
  remotePreference,
  persistRemoteLocale,
}: I18nProviderBaseProps) {
  const [state, setState] = useState<{ locale: Locale; catalog: Catalog | undefined }>(() => {
    const loc = initialLocale();
    return { locale: loc, catalog: getLoadedCatalog(loc) };
  });
  const { locale } = state;
  // What this module has loaded for the locale wins over the catalog kept in state: an interface swapped in place keeps
  // its component state, and the new interface's strings would otherwise wait for the next change of language.
  const catalog = getLoadedCatalog(locale) ?? state.catalog;
  const targetLocaleRef = useRef<Locale>(locale);
  const loadSeqRef = useRef(0);

  const commitLocale = useCallback((next: Locale) => {
    targetLocaleRef.current = next;
    const ready = getLoadedCatalog(next);
    if (ready) {
      loadSeqRef.current++;
      setState((prev) => (prev.locale === next && prev.catalog === ready ? prev : { locale: next, catalog: ready }));
      return;
    }
    const seq = ++loadSeqRef.current;
    void loadCatalog(next).then((loaded) => {
      if (seq !== loadSeqRef.current) return;
      setState((prev) => (prev.locale === next && prev.catalog === loaded ? prev : { locale: next, catalog: loaded }));
    });
  }, []);

  useEffect(() => {
    // Not loaded in this module yet (a lazy locale, also after an in-place swap): the kept catalog shows meanwhile.
    if (getLoadedCatalog(locale) !== undefined) return;
    const seq = ++loadSeqRef.current;
    void loadCatalog(locale).then((loaded) => {
      if (seq !== loadSeqRef.current) return;
      setState((prev) => (prev.locale === locale && prev.catalog === loaded ? prev : { locale, catalog: loaded }));
    });
  }, [locale, catalog]);

  useEffect(() => {
    applyDocumentLocale(locale);
  }, [locale]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    return uiState.onExternalChange((key, value) => {
      if (key !== LOCALE_STORAGE_KEY || !value) return;
      if (!isSupportedLocale(value)) return;
      if (value === targetLocaleRef.current) return;
      commitLocale(value);
    });
  }, [commitLocale]);

  useEffect(() => {
    if (remotePreference === undefined) return;
    if (!remotePreference) return;
    if (typeof remotePreference !== "string") return;
    if (!isSupportedLocale(remotePreference)) return;
    if (remotePreference === targetLocaleRef.current) return;
    commitLocale(remotePreference);
    writePersistedLocale(remotePreference);
  }, [remotePreference, commitLocale]);

  const setLocale = useCallback(
    (next: Locale) => {
      if (!isSupportedLocale(next)) return;
      commitLocale(next);
      writePersistedLocale(next);
      void Promise.resolve(persistRemoteLocale?.(next)).catch(() => {});
    },
    [commitLocale, persistRemoteLocale],
  );

  const t = useCallback(
    (key: string, params?: TranslateParams) => translate(catalog, key, params),
    [catalog],
  );

  const tArray = useCallback(
    (key: string, params?: TranslateParams) =>
      translateArray(catalog, key, params),
    [catalog],
  );

  const tPlural = useCallback(
    (key: string, count: number, params?: TranslateParams) =>
      translatePlural(catalog, locale, key, count, params),
    [catalog, locale],
  );
  useEffect(() => setActiveTranslators({ t, tPlural, tArray }, locale), [t, tPlural, tArray, locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      isRTL: isRtlLocale(locale),
      setLocale,
      t,
      tArray,
      tPlural,
      supportedLocales: SUPPORTED_LOCALES,
    }),
    [locale, setLocale, t, tArray, tPlural],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function LocalI18nProvider({ children }: I18nProviderProps) {
  return <I18nProviderBase>{children}</I18nProviderBase>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside an <I18nProvider>");
  }
  return ctx;
}

export function useT() {
  return useI18n().t;
}

export function useTPlural() {
  return useI18n().tPlural;
}

/** The interface's locale; outside the provider (a context menu's popup window is its own root) the app's active one. */
export function useLocale(): Locale {
  return useContext(I18nContext)?.locale ?? activeLocaleNow();
}

const FALLBACK: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  isRTL: false,
  setLocale: () => {},
  t: (key, params) => translate(getEagerCatalog(DEFAULT_LOCALE), key, params),
  tArray: (key, params) =>
    translateArray(getEagerCatalog(DEFAULT_LOCALE), key, params),
  tPlural: (key, count, params) =>
    translatePlural(
      getEagerCatalog(DEFAULT_LOCALE),
      DEFAULT_LOCALE,
      key,
      count,
      params,
    ),
  supportedLocales: SUPPORTED_LOCALES,
};

export const i18nFallback = FALLBACK;
