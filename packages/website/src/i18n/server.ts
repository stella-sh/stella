import type { Metadata } from "next";
import { cache } from "react";
import {
  DEFAULT_LOCALE,
  LOCALES,
  OG_LOCALES,
  PREFIXED_LOCALES,
  localeFromSegment,
  localizeHref,
  type Locale,
} from "./config";
import { en, type Messages } from "./messages/en";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const LOADERS: Record<Exclude<Locale, "en">, () => Promise<{ default: unknown }>> = {
  es: () => import("./messages/es.json"),
  fr: () => import("./messages/fr.json"),
  de: () => import("./messages/de.json"),
  it: () => import("./messages/it.json"),
  pt: () => import("./messages/pt.json"),
  nl: () => import("./messages/nl.json"),
  ru: () => import("./messages/ru.json"),
  ja: () => import("./messages/ja.json"),
  "zh-Hans": () => import("./messages/zh-Hans.json"),
  "zh-Hant": () => import("./messages/zh-Hant.json"),
  ko: () => import("./messages/ko.json"),
  pl: () => import("./messages/pl.json"),
  sv: () => import("./messages/sv.json"),
  nb: () => import("./messages/nb.json"),
  da: () => import("./messages/da.json"),
  fi: () => import("./messages/fi.json"),
  cs: () => import("./messages/cs.json"),
  el: () => import("./messages/el.json"),
  tr: () => import("./messages/tr.json"),
  ro: () => import("./messages/ro.json"),
  hu: () => import("./messages/hu.json"),
  ar: () => import("./messages/ar.json"),
  hi: () => import("./messages/hi.json"),
  id: () => import("./messages/id.json"),
  vi: () => import("./messages/vi.json"),
  th: () => import("./messages/th.json"),
  he: () => import("./messages/he.json"),
};

/** Lays a translation over the English source; anything missing or mistyped stays English. */
function overlay<T>(base: T, over: unknown): T {
  if (typeof base === "string") return (typeof over === "string" && over.trim() ? over : base) as T;
  if (Array.isArray(base)) {
    const list = Array.isArray(over) ? over : [];
    return base.map((item, i) => overlay(item, list[i])) as T;
  }
  if (base && typeof base === "object") {
    const src = over && typeof over === "object" && !Array.isArray(over) ? (over as Record<string, Json>) : {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base as Record<string, unknown>)) out[key] = overlay(value, src[key]);
    return out as T;
  }
  return base;
}

/** Every message for `locale`, English where a translation is missing. */
export const getMessages = cache(async (locale: Locale): Promise<Messages> => {
  if (locale === "en") return en;
  const mod = await LOADERS[locale]();
  return overlay(en, mod.default);
});

export type { Messages };

/** Reads the `[locale]` route param; the route only builds for known segments. */
export async function localeParam(params: Promise<{ locale: string }>): Promise<Locale> {
  const { locale } = await params;
  const found = localeFromSegment(locale);
  if (!found) throw new Error(`Unknown locale segment: ${locale}`);
  return found;
}

export const localeStaticParams = () => PREFIXED_LOCALES.map((locale) => ({ locale: locale.toLowerCase() }));

/**
 * `alternates` for a page that exists in every language: its own canonical,
 * an hreflang link per language and `x-default` pointing at the English URL.
 */
export function localeAlternates(
  path: string,
  locale: Locale,
  extra: Omit<NonNullable<Metadata["alternates"]>, "canonical" | "languages"> = {},
): NonNullable<Metadata["alternates"]> {
  const languages: Record<string, string> = {};
  for (const l of LOCALES) languages[l] = localizeHref(l, path);
  languages["x-default"] = path;
  return {
    canonical: localizeHref(locale, path),
    languages,
    ...(locale === DEFAULT_LOCALE ? extra : {}),
  };
}

/** `og:locale` plus the other languages as `og:locale:alternate`. */
export function ogLocale(locale: Locale): { locale: string; alternateLocale: string[] } {
  return {
    locale: OG_LOCALES[locale],
    alternateLocale: LOCALES.filter((l) => l !== locale).map((l) => OG_LOCALES[l]),
  };
}