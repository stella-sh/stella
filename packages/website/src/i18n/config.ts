import {
  LOCALE_ENGLISH_NAMES,
  LOCALE_NATIVE_LABELS,
  RTL_LOCALES,
  SUPPORTED_LOCALES,
  type Locale,
} from "@stella/contracts/locales";

export type { Locale };

/** The app's 28 languages; English lives at `/`, every other one under `/<segment>/`. */
export const LOCALES: readonly Locale[] = SUPPORTED_LOCALES;
export const DEFAULT_LOCALE: Locale = "en";
export const PREFIXED_LOCALES: readonly Locale[] = LOCALES.filter((locale) => locale !== DEFAULT_LOCALE);
export const NATIVE_NAMES = LOCALE_NATIVE_LABELS;
export const ENGLISH_NAMES = LOCALE_ENGLISH_NAMES;

/** URL segment for a locale: lowercase, so `zh-Hans` lives at `/zh-hans` (same as bluemetal.ai and animeapi.ai). */
export const localeSegment = (locale: Locale): string => locale.toLowerCase();

const BY_SEGMENT = new Map<string, Locale>(PREFIXED_LOCALES.map((locale) => [localeSegment(locale), locale]));

export const localeFromSegment = (segment: string | undefined | null): Locale | null =>
  (segment && BY_SEGMENT.get(segment.toLowerCase())) || null;

export const isRtl = (locale: Locale): boolean => RTL_LOCALES.has(locale);
export const textDir = (locale: Locale): "rtl" | "ltr" => (isRtl(locale) ? "rtl" : "ltr");

/** Open Graph `og:locale` values. */
export const OG_LOCALES: Record<Locale, string> = {
  en: "en_US",
  es: "es_ES",
  fr: "fr_FR",
  de: "de_DE",
  it: "it_IT",
  pt: "pt_BR",
  nl: "nl_NL",
  ru: "ru_RU",
  ja: "ja_JP",
  "zh-Hans": "zh_CN",
  "zh-Hant": "zh_TW",
  ko: "ko_KR",
  pl: "pl_PL",
  sv: "sv_SE",
  nb: "nb_NO",
  da: "da_DK",
  fi: "fi_FI",
  cs: "cs_CZ",
  el: "el_GR",
  tr: "tr_TR",
  ro: "ro_RO",
  hu: "hu_HU",
  ar: "ar_AR",
  hi: "hi_IN",
  id: "id_ID",
  vi: "vi_VN",
  th: "th_TH",
  he: "he_IL",
};

/**
 * Public pages that have a translated copy at `/<segment><path>`. Everything else
 * (guides, docs, legal, What's New, sign-in, billing, chat, APIs, .md/.txt files)
 * stays English-only at its one URL.
 */
export const LOCALIZED_STATIC_PATHS = [
  "/",
  "/pricing",
  "/download",
  "/engines",
  "/voice",
  "/one-chat",
  "/learn-more",
  "/ai",
] as const;

/**
 * /ai pages with translated copies: the comparisons, how-tos and answers in
 * lib/answers.ts. The [locale]/ai/[slug] build fails if this drifts from that file.
 */
export const LOCALIZED_AI_SLUGS: readonly string[] = [
  "stella-vs-chatgpt-desktop-app",
  "stella-vs-claude-desktop-app",
  "stella-vs-microsoft-copilot",
  "stella-vs-gemini-app",
  "stella-vs-openclaw",
  "stella-vs-meta-muse",
  "stella-vs-grok-bot",
  "stella-vs-t3-code",
  "stella-vs-perplexity-teammates",
  "use-your-claude-plan-on-your-computer",
  "use-your-chatgpt-plan-on-your-computer",
  "use-your-gemini-plan-on-your-computer",
  "chatgpt-and-claude-in-one-app",
  "ai-app-that-changes-itself",
  "assistant-that-uses-your-computer",
  "ai-assistant-for-windows",
  "ai-assistant-for-mac",
  "ai-assistant-for-linux",
  "open-source-ai-assistant",
  "run-many-tasks-at-once",
  "wispr-flow-alternative",
  "local-ai-app",
  "self-modifying-ai-app",
];

const AI_SET = new Set<string>(LOCALIZED_AI_SLUGS);

const STATIC_SET = new Set<string>(LOCALIZED_STATIC_PATHS);

export function isLocalizedPath(path: string): boolean {
  const clean = path.split(/[?#]/)[0] || "/";
  if (STATIC_SET.has(clean)) return true;
  return clean.startsWith("/ai/") && AI_SET.has(clean.slice(4));
}

/**
 * The URL of `href` in `locale`. Only site-relative paths that have a translated
 * page change; anchors, external links, mailto:, assets and English-only pages pass through.
 */
export function localizeHref(locale: Locale, href: string): string {
  if (locale === DEFAULT_LOCALE) return href;
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  const match = /^([^?#]*)(.*)$/.exec(href);
  const path = match?.[1] || "/";
  const rest = match?.[2] ?? "";
  if (!isLocalizedPath(path)) return href;
  const prefix = `/${localeSegment(locale)}`;
  return path === "/" ? `${prefix}${rest}` : `${prefix}${path}${rest}`;
}

/** Splits a pathname into its locale and the English path (`/de/pricing` → de, `/pricing`). */
export function splitLocale(pathname: string): { locale: Locale; path: string } {
  const [, first, ...rest] = pathname.split("/");
  const locale = localeFromSegment(first);
  if (!locale) return { locale: DEFAULT_LOCALE, path: pathname || "/" };
  const path = `/${rest.join("/")}`;
  return { locale, path: path === "/" ? "/" : path.replace(/\/$/, "") };
}