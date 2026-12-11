import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  LOCALE_STORAGE_KEY,
  type Locale,
} from "@stella/contracts/locales";

export type MainCatalog = Record<string, unknown>;
export type MainTranslateParams = Record<string, string | number>;

const catalogDirCandidates = (): string[] => [
  path.resolve(import.meta.dirname, "..", "..", "ui", "shared", "i18n", "locales"),
];

const catalogCache = new Map<Locale, MainCatalog>();

const readCatalogFile = (locale: Locale): MainCatalog => {
  for (const dir of catalogDirCandidates()) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, `${locale}.json`), "utf-8");
    } catch {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return parsed as MainCatalog;
      }
    } catch (error) {
      console.warn(
        `[i18n] Malformed catalog for "${locale}":`,
        (error as Error).message,
      );
    }
  }
  return {};
};

const catalogFor = (locale: Locale): MainCatalog => {
  const cached = catalogCache.get(locale);
  if (cached) return cached;
  const loaded = readCatalogFile(locale);
  catalogCache.set(locale, loaded);
  return loaded;
};

const lookupCache = new WeakMap<MainCatalog, Map<string, string | null>>();

const lookupString = (catalog: MainCatalog, key: string): string | null => {
  let map = lookupCache.get(catalog);
  if (!map) {
    map = new Map();
    lookupCache.set(catalog, map);
  }
  const hit = map.get(key);
  if (hit !== undefined) return hit;

  let cursor: unknown = catalog;
  let start = 0;
  const len = key.length;
  while (start <= len) {
    if (cursor === null || typeof cursor !== "object") {
      cursor = undefined;
      break;
    }
    const dot = key.indexOf(".", start);
    const segment = dot === -1 ? key.slice(start) : key.slice(start, dot);
    cursor = (cursor as Record<string, unknown>)[segment];
    if (cursor === undefined || dot === -1) break;
    start = dot + 1;
  }
  const value = typeof cursor === "string" ? cursor : null;
  map.set(key, value);
  return value;
};

const INTERP_RE = /\{(\w+)\}/g;

const interpolate = (template: string, params: MainTranslateParams): string => {
  if (template.indexOf("{") === -1) return template;
  return template.replace(INTERP_RE, (match, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? match : String(value);
  });
};

let activeLocale: Locale = DEFAULT_LOCALE;

const localeListeners = new Set<(locale: Locale) => void>();

export const translateForLocale = (
  locale: Locale,
  key: string,
  params?: MainTranslateParams,
): string => {
  const value = lookupString(catalogFor(locale), key);
  if (value !== null) {
    return params ? interpolate(value, params) : value;
  }
  if (locale !== DEFAULT_LOCALE) {
    const fallback = lookupString(catalogFor(DEFAULT_LOCALE), key);
    if (fallback !== null) {
      return params ? interpolate(fallback, params) : fallback;
    }
  }
  return key;
};

export const t = (key: string, params?: MainTranslateParams): string =>
  translateForLocale(activeLocale, key, params);

export const onMainLocaleChanged = (
  listener: (locale: Locale) => void,
): (() => void) => {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
};

export const setMainLocale = (candidate: string | null | undefined): void => {
  const next = isSupportedLocale(candidate) ? candidate : DEFAULT_LOCALE;
  if (next === activeLocale) return;
  activeLocale = next;
  for (const listener of localeListeners) {
    try {
      listener(next);
    } catch (error) {
      console.warn("[i18n] Locale listener failed:", (error as Error).message);
    }
  }
};

type UiStateLocaleChanges = Record<string, string | null>;

export const bindUiStateLocale = (source: {
  get: (key: string) => string | null;
}): void => {
  setMainLocale(source.get(LOCALE_STORAGE_KEY));
};

export const applyUiStateLocaleChanges = (
  changes: UiStateLocaleChanges,
): void => {
  if (!Object.hasOwn(changes, LOCALE_STORAGE_KEY)) return;
  setMainLocale(changes[LOCALE_STORAGE_KEY]);
};
