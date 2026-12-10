import { DEFAULT_LOCALE, LOCALES, type Locale } from "./config";

const BY_LOWER = new Map<string, Locale>(LOCALES.map((locale) => [locale.toLowerCase(), locale]));

const ALIASES: Record<string, Locale> = {
  zh: "zh-Hans",
  "zh-cn": "zh-Hans",
  "zh-sg": "zh-Hans",
  "zh-my": "zh-Hans",
  "zh-tw": "zh-Hant",
  "zh-hk": "zh-Hant",
  "zh-mo": "zh-Hant",
  no: "nb",
  nn: "nb",
  iw: "he",
  in: "id",
};

const match = (tag: string): Locale | null => {
  const lower = tag.toLowerCase();
  const exact = BY_LOWER.get(lower) ?? ALIASES[lower];
  if (exact) return exact;
  const parts = lower.split("-");
  if (parts[0] === "zh") return parts.includes("hant") ? "zh-Hant" : parts.includes("hans") ? "zh-Hans" : (ALIASES[`zh-${parts.at(-1)}`] ?? "zh-Hans");
  return BY_LOWER.get(parts[0]!) ?? ALIASES[parts[0]!] ?? null;
};

/** The best of the site's languages for an `Accept-Language` header, for pages shared without a locale in the URL. */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale {
  if (!header) return DEFAULT_LOCALE;
  const ranked = header
    .split(",")
    .slice(0, 20)
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      const weight = q ? Number(q.slice(2)) : 1;
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((entry) => entry.tag && entry.tag !== "*" && entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const entry of ranked) {
    const found = match(entry.tag);
    if (found) return found;
  }
  return DEFAULT_LOCALE;
}