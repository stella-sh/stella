import { useSyncExternalStore } from "react";
import { release } from "node:os";
import type { Locale } from "@stella/contracts/locales";
import { uiState } from "@/platform/ui-state";
import { getPlatform } from "@/platform/desktop/platform";
import { EMOJI_GROUP_DATA, type EmojiGroupId } from "./emoji-data";

export type { EmojiGroupId };

export type EmojiEntry = {
  readonly glyph: string;
  readonly group: EmojiGroupId;
  readonly index: number;
  /** Uniform skin tones, lightest first, when the emoji takes them. */
  readonly tones: readonly string[] | null;
};

export type EmojiGroup = { readonly id: EmojiGroupId; readonly entries: readonly EmojiEntry[] };

export const SKIN_TONES = ["", "\u{1F3FB}", "\u{1F3FC}", "\u{1F3FD}", "\u{1F3FE}", "\u{1F3FF}"] as const;
export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * The newest Emoji version this computer's emoji font draws (Segoe UI Emoji on Windows, Apple Color Emoji on macOS,
 * Noto Color Emoji on Linux); newer emoji would show as boxes or as their parts.
 */
function drawableVersion(): number {
  const platform = getPlatform();
  const [major = 0, minor = 0, build = 0] = (() => {
    try {
      return release().split(".").map((part) => Number.parseInt(part, 10) || 0);
    } catch {
      return [];
    }
  })();
  if (platform === "win32") {
    if (major < 10) return 11;
    if (build >= 26100) return 15.1;
    if (build >= 22621) return 15;
    if (build >= 22000) return 13.1;
    return 12;
  }
  if (platform === "darwin") {
    if (major > 25 || (major === 25 && minor >= 4)) return 17;
    if (major >= 24 && (major > 24 || minor >= 4)) return 16;
    if (major >= 23 && (major > 23 || minor >= 4)) return 15.1;
    if (major >= 22 && (major > 22 || minor >= 4)) return 15;
    return 14;
  }
  return 16;
}

const isRegionalFlag = (glyph: string): boolean => {
  const first = glyph.codePointAt(0) ?? 0;
  if (first >= 0x1f1e6 && first <= 0x1f1ff) return true;
  return first === 0x1f3f4 && glyph.length > 2 && (glyph.codePointAt(2) ?? 0) >= 0xe0020;
};

let catalog: { groups: readonly EmojiGroup[]; byGlyph: ReadonlyMap<string, EmojiEntry>; all: readonly EmojiEntry[] } | null = null;

/** Every emoji this computer can draw, in Unicode's order, grouped; parsed once on first use. */
export function emojiCatalog() {
  if (catalog) return catalog;
  const limit = drawableVersion();
  const noFlags = getPlatform() === "win32";
  const groups: EmojiGroup[] = [];
  const byGlyph = new Map<string, EmojiEntry>();
  const all: EmojiEntry[] = [];
  for (const data of EMOJI_GROUP_DATA) {
    const entries: EmojiEntry[] = [];
    for (const line of data.entries.split("\n")) {
      const [glyph = "", version = "0", tones] = line.split("\t");
      if (Number.parseFloat(version) > limit || (noFlags && isRegionalFlag(glyph))) continue;
      const entry: EmojiEntry = { glyph, group: data.id, index: all.length, tones: tones ? tones.split(" ") : null };
      entries.push(entry);
      all.push(entry);
      byGlyph.set(glyph, entry);
      if (entry.tones) for (const toned of entry.tones) byGlyph.set(toned, entry);
    }
    if (entries.length) groups.push({ id: data.id, entries });
  }
  catalog = { groups, byGlyph, all };
  return catalog;
}

export const withTone = (entry: EmojiEntry, tone: SkinTone): string => (tone && entry.tones ? entry.tones[tone - 1]! : entry.glyph);

const NAME_FILES = import.meta.glob<{ default: Record<string, string> }>("./names/*.json");
type Names = ReadonlyMap<string, { name: string; words: string }>;
const names = new Map<string, Names>();
const loading = new Map<string, Promise<void>>();
const nameListeners = new Set<() => void>();
let namesRevision = 0;

/** Starts loading emoji names and search words for a locale (and English, which search always falls back to). */
export function loadEmojiNames(locale: Locale): void {
  for (const code of locale === "en" ? ["en"] : ["en", locale]) {
    if (names.has(code) || loading.has(code)) continue;
    const loader = NAME_FILES[`./names/${code}.json`];
    if (!loader) continue;
    loading.set(
      code,
      loader()
        .then((mod) => {
          const table = new Map<string, { name: string; words: string }>();
          for (const [glyph, line] of Object.entries(mod.default)) {
            const bar = line.indexOf("|");
            const name = bar < 0 ? line : line.slice(0, bar);
            table.set(glyph, { name, words: line.toLocaleLowerCase(code) });
          }
          names.set(code, table);
          namesRevision += 1;
          for (const listener of nameListeners) listener();
        })
        .catch(() => {})
        .finally(() => loading.delete(code)),
    );
  }
}

const subscribeNames = (listener: () => void) => {
  nameListeners.add(listener);
  return () => nameListeners.delete(listener);
};

/** Changes each time a locale's names arrive. */
export const useEmojiNamesRevision = (): number => useSyncExternalStore(subscribeNames, () => namesRevision);

export function emojiName(entry: EmojiEntry, locale: Locale): string {
  return names.get(locale)?.get(entry.glyph)?.name ?? names.get("en")?.get(entry.glyph)?.name ?? "";
}

const SEGMENTED = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/u;

/** The most used emoji, most used first (Unicode's emoji frequency data): ties in search go to these. */
const POPULAR = "😂 ❤️ 🤣 👍 😭 🙏 😘 🥰 😍 😊 🎉 😁 💕 🥺 😅 🔥 ☺️ 🤦 ♥️ 🤷 🙄 😆 🤗 😉 🎂 🤔 👏 🙂 😳 🥳 😎 👌 💜 😔 💪 ✨ 💖 👀 😋 😏 😢 👉 💗 😩 💯 🌹 💞 🎈 💙 😃 😡 💐 😜 🙈 🤞 😄 🤤 🙌 🤪 ❣️ 😀 💋 💀 👇 💔 😌 💓 🤩 🙃 😬 😱 😴 🤭 😐 🌞 😒 😇 🌸 😈 🎶 ✌️ 🎊 🥵 😞 💚 ☀️ 🖤 💰 😚 👑 🎁 💥 🙋 ☹️ 😑 🥴 👈 💩 ✅ 👋 🤮 😤 🤢 🌟 ❗ 😥 🌈 💛 😝 😫 😲 ‼️ 🔴 🌻 🤯 💃 👊 🤬 🏃 😕 ⚡ ☕ 🍀 💦 ⭐ 🦋 🤨 🌺 😹 🤘 🌷 💝 💤 🤝 🐰 😓 💘 🍻 😟 😣 🧐 😠 🤠 😻 🌙 😛 🤙 🙊";
let popularRank: Map<string, number> | null = null;
const popularity = (glyph: string): number => {
  popularRank ??= new Map(POPULAR.split(" ").map((g, i) => [g, i] as const));
  return popularRank.get(glyph) ?? POPULAR.length;
};

/**
 * Emoji whose name or search words match every word of the query, best first: the whole name, whole words of the name,
 * whole search words, the start of the name or its words, then the start of search words; ties go to the most used.
 */
export function searchEmoji(query: string, locale: Locale, limit = 216): EmojiEntry[] {
  const { all, byGlyph } = emojiCatalog();
  const raw = query.trim();
  const exact = byGlyph.get(raw);
  if (exact) return [exact];
  const q = raw.toLocaleLowerCase(locale).replace(/^:+|:+$/g, "").replace(/[_:]+/g, " ").trim();
  if (!q) return [];
  const terms = q.split(/\s+/);
  const tables = [names.get(locale), locale === "en" ? undefined : names.get("en")].filter((t): t is Names => !!t);
  if (!tables.length) return [];
  const scored: { entry: EmojiEntry; score: number; rank: number }[] = [];
  for (const entry of all) {
    let best = Infinity;
    for (const table of tables) {
      const found = table.get(entry.glyph);
      if (!found) continue;
      const score = scoreOf(found.words, q, terms);
      if (score < best) best = score;
    }
    if (best < Infinity) scored.push({ entry, score: best, rank: popularity(entry.glyph) });
  }
  scored.sort((a, b) => a.score - b.score || a.rank - b.rank || a.entry.index - b.entry.index);
  return scored.slice(0, limit).map((s) => s.entry);
}

const WORD_START = /[\s|,:\-]/u;
const WORD_END = /[\s|,:]/u;

function scoreOf(words: string, q: string, terms: string[]): number {
  const bar = words.indexOf("|");
  const nameEnd = bar < 0 ? words.length : bar;
  const name = words.slice(0, nameEnd);
  if (name === q) return 0;
  let wholeInName = true;
  let whole = true;
  let startsInName = true;
  let segmented = false;
  for (const term of terms) {
    const at = wordStart(words, term, false);
    if (at < 0) {
      if (!SEGMENTED.test(term) || !words.includes(term)) return Infinity;
      segmented = true;
      wholeInName = whole = startsInName = false;
      continue;
    }
    if (at >= nameEnd) startsInName = false;
    if (wordStart(name, term, true) < 0) wholeInName = false;
    if (wordStart(words, term, true) < 0) whole = false;
  }
  if (wholeInName) return 1;
  if (whole) return 2;
  if (name.startsWith(q)) return 3;
  if (startsInName) return 4;
  return segmented ? 6 : 5;
}

function wordStart(text: string, term: string, whole: boolean): number {
  let at = text.indexOf(term);
  while (at >= 0) {
    const end = at + term.length;
    if ((at === 0 || WORD_START.test(text[at - 1]!)) && (!whole || end === text.length || WORD_END.test(text[end]!))) return at;
    at = text.indexOf(term, at + 1);
  }
  return -1;
}
const RECENT_KEY = "stella.messages.emojiRecent";
const TONE_KEY = "stella.messages.emojiTone";
const RECENT_MAX = 27;
const prefListeners = new Set<() => void>();
let recentCache: { raw: string | null; list: readonly string[] } = { raw: null, list: [] };

const readRecent = (): readonly string[] => {
  const raw = uiState.getItem(RECENT_KEY);
  if (raw === recentCache.raw) return recentCache.list;
  let list: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((v): v is string => typeof v === "string").slice(0, RECENT_MAX);
  } catch {}
  recentCache = { raw, list };
  return list;
};

const readTone = (): SkinTone => {
  const n = Number(uiState.getItem(TONE_KEY));
  return (Number.isInteger(n) && n >= 0 && n <= 5 ? n : 0) as SkinTone;
};

let externalSubscribed = false;
const subscribePrefs = (listener: () => void) => {
  if (!externalSubscribed) {
    externalSubscribed = true;
    uiState.onExternalChange(() => {
      for (const l of prefListeners) l();
    });
  }
  prefListeners.add(listener);
  return () => prefListeners.delete(listener);
};
const notifyPrefs = () => {
  for (const l of prefListeners) l();
};

/** Emoji this person picked lately, newest first (as picked, skin tone included). */
export const useRecentEmoji = (): readonly string[] => useSyncExternalStore(subscribePrefs, readRecent);

export const useSkinTone = (): SkinTone => useSyncExternalStore(subscribePrefs, readTone);

export function rememberEmoji(value: string): void {
  if (!emojiCatalog().byGlyph.has(value)) return;
  const next = [value, ...readRecent().filter((v) => v !== value)].slice(0, RECENT_MAX);
  uiState.setItem(RECENT_KEY, JSON.stringify(next));
  notifyPrefs();
}

export function setSkinTone(tone: SkinTone): void {
  uiState.setItem(TONE_KEY, String(tone));
  notifyPrefs();
}