import { localizeHref, type Locale } from "@/i18n/config";
import { fmt } from "@/i18n/format";
import { ANSWER_PAGES, compareCheckedIso, type AnswerPage } from "@/lib/answers";

/**
 * Translating /ai pages. The English text lives once, in lib/answers.ts (and
 * lib/local-answer-pages.ts); the `aiPages` message namespace is a projection of
 * it: the same shape, keyed by slug, with only the words a visitor reads. A
 * translated page is the English page with the locale's projection laid over it,
 * so structure, links, clips, numbers and ids always come from the English data.
 */

/** Kinds of /ai page that have translated copies; model and app pages stay English-only. */
export const LOCALIZED_ANSWER_KINDS: readonly AnswerPage["kind"][] = ["compare", "guide", "answer"];

export const isLocalizedAnswerKind = (kind: AnswerPage["kind"]): boolean => LOCALIZED_ANSWER_KINDS.includes(kind);

/** Every /ai page that is translated, in ANSWER_PAGES order. */
export const LOCALIZABLE_ANSWER_PAGES: AnswerPage[] = ANSWER_PAGES.filter((page) => isLocalizedAnswerKind(page.kind));

/** A projection: only strings, in the shape of the data they came from. */
export type TextTree = string | null | TextTree[] | { [key: string]: TextTree };

/** Fields that are structure, not words: ids, slugs, links, file names, media, numbers, flags, search queries. */
const NOT_TEXT = new Set([
  "slug",
  "kind",
  "queries",
  "href",
  "id",
  "src",
  "clip",
  "poster",
  "phone",
  "w",
  "h",
  "width",
  "height",
  "run",
  "app",
  "apps",
  "recommended",
  "month",
  "year",
  "files",
  "guides",
  "desktopOnly",
  "planMatrix",
  "planCallout",
  "us",
]);

const CHECKED_DATE = /^Checked on (\d{1,2} \w+ \d{4})/;

/** "Checked on 2 December 2026 against…" → "Checked on {date} against…", so each language formats the date itself. */
const checkedTemplate = (text: string): string => text.replace(CHECKED_DATE, "Checked on {date}");

/** The words in `value`: strings kept, everything in NOT_TEXT, numbers and flags dropped; array items keep their index. */
export function textProjection(value: unknown, key?: string): TextTree | undefined {
  if (key !== undefined && NOT_TEXT.has(key)) return undefined;
  if (typeof value === "string") {
    if (key === "visual") return undefined; // page.visual: "change-card" names a component
    return key === "checked" ? checkedTemplate(value) : value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => textProjection(item) ?? null);
    return items.some((item) => item !== null) ? items : undefined;
  }
  if (value && typeof value === "object") {
    const out: { [key: string]: TextTree } = {};
    for (const [k, v] of Object.entries(value)) {
      const text = textProjection(v, k);
      if (text !== undefined) out[k] = text;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}

/** The `aiPages` namespace: each translated page's words, keyed by slug. */
export function answerPagesText(): Record<string, TextTree> {
  const out: Record<string, TextTree> = {};
  for (const page of LOCALIZABLE_ANSWER_PAGES) out[page.slug] = textProjection(page) ?? {};
  return out;
}

/** `[label](/path)` links inside translated text point at the translated page when there is one. */
export const localizeMarkdownLinks = (text: string, locale: Locale): string =>
  locale === "en" ? text : text.replace(/\]\((\/[^)\s]*)\)/g, (_, href: string) => `](${localizeHref(locale, href)})`);

/** "2 December 2026" as `locale` writes it, from "2026-12-02". */
export const longDate = (iso: string, locale: Locale): string =>
  new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${iso}T00:00:00Z`),
  );

/** The date of a "Checked on …" line in `locale`, from the English line's ISO date (as written while untranslated). */
export function checkedDate(english: string, locale: Locale, translated: boolean): string {
  const iso = compareCheckedIso({ checked: english });
  const raw = CHECKED_DATE.exec(english)?.[1] ?? "";
  return iso && translated ? longDate(iso, locale) : raw;
}

/** Lays `text` (a projection in `locale`) over the English `base`; whatever has no translation stays English. */
export function overlayText<T>(base: T, text: unknown, locale: Locale, key?: string): T {
  if (typeof base === "string") {
    if (key !== undefined && NOT_TEXT.has(key)) return base;
    if (key === "visual") return base;
    if (key === "checked") {
      const english = checkedTemplate(base);
      const template = typeof text === "string" && text.trim() ? text : english;
      return localizeMarkdownLinks(fmt(template, { date: checkedDate(base, locale, template !== english) }), locale) as T;
    }
    return localizeMarkdownLinks(typeof text === "string" && text.trim() ? text : base, locale) as T;
  }
  if (Array.isArray(base)) {
    if (key !== undefined && NOT_TEXT.has(key)) return base;
    const list = Array.isArray(text) ? text : [];
    return base.map((item, i) => overlayText(item, list[i], locale)) as T;
  }
  if (base && typeof base === "object") {
    if (key !== undefined && NOT_TEXT.has(key)) return base;
    const src = text && typeof text === "object" && !Array.isArray(text) ? (text as Record<string, unknown>) : {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base as Record<string, unknown>)) out[k] = overlayText(v, src[k], locale, k);
    return out as T;
  }
  return base;
}

/** `page` in `locale`: English structure with the translated words. English pages come back unchanged. */
export function localizeAnswerPage(page: AnswerPage, pagesText: Record<string, TextTree>, locale: Locale): AnswerPage {
  if (locale === "en" || !isLocalizedAnswerKind(page.kind)) return page;
  return overlayText(page, pagesText[page.slug], locale);
}