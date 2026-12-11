import fs from "node:fs";
import path from "node:path";
import { requestTimeoutTextKey, setRequestTimeoutText } from "@stella/contracts/request-deadline";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  LOCALE_STORAGE_KEY,
  type Locale,
} from "@stella/contracts/locales";

export type MainCatalog = Record<string, unknown>;
export type MainTranslateParams = Record<string, string | number>;

/** The app folder an in-place swap to another release slot brought the interface from (its words come from there). */
let swappedAppDir: string | null = null;

const catalogDirCandidates = (): string[] => [
  ...(swappedAppDir ? [path.join(swappedAppDir, "packages", "desktop-rune", "ui", "shared", "i18n", "locales")] : []),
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

const pluralRulesCache = new Map<Locale, Intl.PluralRules>();

const pluralRulesFor = (locale: Locale): Intl.PluralRules => {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
};

const lookupPlural = (
  locale: Locale,
  key: string,
  count: number,
): string | null => {
  let cursor: unknown = catalogFor(locale);
  for (const segment of key.split(".")) {
    if (cursor === null || typeof cursor !== "object") return null;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (cursor === null || typeof cursor !== "object") return null;
  const forms = cursor as Record<string, unknown>;
  const exact =
    count === 0 && typeof forms.zero === "string"
      ? forms.zero
      : forms[pluralRulesFor(locale).select(count)];
  if (typeof exact === "string") return exact;
  return typeof forms.other === "string" ? forms.other : null;
};

export const tPlural = (
  key: string,
  count: number,
  params?: MainTranslateParams,
): string => {
  const template =
    lookupPlural(activeLocale, key, count) ??
    (activeLocale !== DEFAULT_LOCALE
      ? lookupPlural(DEFAULT_LOCALE, key, count)
      : null);
  if (template === null) return key;
  return interpolate(template, { count, ...params });
};

export const onMainLocaleChanged = (
  listener: (locale: Locale) => void,
): (() => void) => {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
};

/**
 * Reads the catalogs from disk again: an in-place interface update can change them under a running main (they live in
 * the interface's folder), and main's notifications, menus and tray should say what the swapped window says. Locale
 * listeners run so what main already built in words is rebuilt.
 */
export const reloadMainCatalogs = (fromAppDir?: string): void => {
  if (fromAppDir) swappedAppDir = fromAppDir;
  catalogCache.clear();
  for (const listener of localeListeners) {
    try {
      listener(activeLocale);
    } catch (error) {
      console.warn("[i18n] Locale listener failed:", (error as Error).message);
    }
  }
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

setRequestTimeoutText((input) => {
  const { key, params } = requestTimeoutTextKey(input);
  return t(key, params);
});
