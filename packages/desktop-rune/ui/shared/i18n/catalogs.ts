import { DEFAULT_LOCALE, type Locale } from "@stella/contracts/locales";
import enCatalog from "./locales/en.json";

export type Catalog = Record<string, unknown>;

const EAGER: Record<Locale, Catalog | undefined> = {
  en: enCatalog as Catalog,
} as Record<Locale, Catalog | undefined>;

const LAZY_LOADERS = import.meta.glob<{ default: Catalog }>(
  "./locales/*.json",
);

const loaderForLocale = (locale: Locale) =>
  LAZY_LOADERS[`./locales/${locale}.json`];

const loadCache = new Map<Locale, Promise<Catalog>>();
const loadedCatalogs = new Map<Locale, Catalog>([["en", enCatalog as Catalog]]);

export const getLoadedCatalog = (locale: Locale): Catalog | undefined =>
  EAGER[locale] ?? loadedCatalogs.get(locale);

export const loadCatalog = (locale: Locale): Promise<Catalog> => {
  const ready = getLoadedCatalog(locale);
  if (ready) return Promise.resolve(ready);

  const cached = loadCache.get(locale);
  if (cached) return cached;

  const loader = loaderForLocale(locale);
  if (!loader) {
    const fallback = EAGER.en ?? {};
    loadedCatalogs.set(locale, fallback);
    return Promise.resolve(fallback);
  }

  const promise = loader()
    .then((mod) => {
      const cat = mod.default ?? {};
      loadedCatalogs.set(locale, cat);
      return cat;
    })
    .catch(() => EAGER.en ?? {});
  loadCache.set(locale, promise);
  return promise;
};

export const getEagerCatalog = (locale: Locale): Catalog | undefined =>
  EAGER[locale];

type CachedEntry =
  | { kind: "missing" }
  | { kind: "string"; value: string }
  | { kind: "plural"; forms: PluralForms }
  | { kind: "array"; items: readonly string[] };

const lookupCache = new WeakMap<Catalog, Map<string, CachedEntry>>();
const MISSING_ENTRY: CachedEntry = { kind: "missing" };

const lookupPathRaw = (catalog: Catalog, key: string): unknown => {
  let cursor: unknown = catalog;
  let start = 0;
  const len = key.length;
  while (start <= len) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    const dot = key.indexOf(".", start);
    const segment = dot === -1 ? key.slice(start) : key.slice(start, dot);
    cursor = (cursor as Record<string, unknown>)[segment];
    if (cursor === undefined) return undefined;
    if (dot === -1) return cursor;
    start = dot + 1;
  }
  return cursor;
};

const resolveEntry = (catalog: Catalog | undefined, key: string): CachedEntry => {
  if (!catalog) return MISSING_ENTRY;
  let map = lookupCache.get(catalog);
  if (!map) {
    map = new Map();
    lookupCache.set(catalog, map);
  }
  const hit = map.get(key);
  if (hit !== undefined) return hit;

  const raw = lookupPathRaw(catalog, key);
  let entry: CachedEntry;
  if (typeof raw === "string") {
    entry = { kind: "string", value: raw };
  } else if (Array.isArray(raw)) {
    const items = raw.filter((item): item is string => typeof item === "string");
    entry = { kind: "array", items };
  } else if (isPluralForms(raw)) {
    entry = { kind: "plural", forms: raw };
  } else {
    entry = MISSING_ENTRY;
  }
  map.set(key, entry);
  return entry;
};

export type TranslateParams = Record<string, string | number>;

const interpolate = (template: string, params: TranslateParams): string => {
  if (template.indexOf("{") === -1) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => {
    const value = params[name];
    return value === undefined || value === null ? match : String(value);
  });
};

export const translate = (
  catalog: Catalog | undefined,
  key: string,
  params?: TranslateParams,
): string => {
  const entry = resolveEntry(catalog, key);
  if (entry.kind === "string") {
    return params ? interpolate(entry.value, params) : entry.value;
  }
  if (catalog !== EAGER[DEFAULT_LOCALE]) {
    const fallback = resolveEntry(EAGER[DEFAULT_LOCALE], key);
    if (fallback.kind === "string") {
      return params ? interpolate(fallback.value, params) : fallback.value;
    }
  }
  return key;
};

const PLURAL_CATEGORIES = [
  "zero",
  "one",
  "two",
  "few",
  "many",
  "other",
] as const;

type PluralCategory = (typeof PLURAL_CATEGORIES)[number];

type PluralForms = Partial<Record<PluralCategory, string>>;

const PLURAL_CATEGORY_SET = new Set<string>(PLURAL_CATEGORIES);

const isPluralForms = (value: unknown): value is PluralForms => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  let count = 0;
  for (const k in value as Record<string, unknown>) {
    if (!Object.hasOwn(value, k)) continue;
    count++;
    if (!PLURAL_CATEGORY_SET.has(k) || typeof (value as Record<string, unknown>)[k] !== "string") {
      return false;
    }
  }
  return count > 0;
};

const pluralRulesCache = new Map<string, Intl.PluralRules>();

const pluralRulesFor = (locale: string): Intl.PluralRules | undefined => {
  const cached = pluralRulesCache.get(locale);
  if (cached) return cached;
  try {
    const rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
    return rules;
  } catch {
    return undefined;
  }
};

const selectPluralForm = (
  forms: PluralForms,
  locale: string,
  count: number,
): string | undefined => {
  if (count === 0 && typeof forms.zero === "string") return forms.zero;

  const category = pluralRulesFor(locale)?.select(count);
  if (category) {
    const exact = forms[category as PluralCategory];
    if (typeof exact === "string") return exact;
  }
  return forms.other;
};

export const translatePlural = (
  catalog: Catalog | undefined,
  locale: string,
  key: string,
  count: number,
  params?: TranslateParams,
): string => {
  const withCount: TranslateParams = params ? { ...params, count } : { count };

  const entry = resolveEntry(catalog, key);
  if (entry.kind === "plural") {
    const form = selectPluralForm(entry.forms, locale, count);
    if (typeof form === "string") return interpolate(form, withCount);
  }
  if (entry.kind === "string") return interpolate(entry.value, withCount);

  if (catalog !== EAGER[DEFAULT_LOCALE]) {
    const fallback = resolveEntry(EAGER[DEFAULT_LOCALE], key);
    if (fallback.kind === "plural") {
      const form = selectPluralForm(fallback.forms, DEFAULT_LOCALE, count);
      if (typeof form === "string") return interpolate(form, withCount);
    }
    if (fallback.kind === "string") return interpolate(fallback.value, withCount);
  }
  return key;
};

export const translateArray = (
  catalog: Catalog | undefined,
  key: string,
  params?: TranslateParams,
): string[] => {
  const entry = resolveEntry(catalog, key);
  if (entry.kind === "array") {
    return params
      ? entry.items.map((item) => interpolate(item, params))
      : entry.items.slice();
  }
  if (catalog !== EAGER[DEFAULT_LOCALE]) {
    const fallback = resolveEntry(EAGER[DEFAULT_LOCALE], key);
    if (fallback.kind === "array") {
      return params
        ? fallback.items.map((item) => interpolate(item, params))
        : fallback.items.slice();
    }
  }
  return [];
};
