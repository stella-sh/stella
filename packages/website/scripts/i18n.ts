/**
 * stella.sh translation tooling.
 *
 *   bun scripts/i18n.ts export            writes src/i18n/en.source.json (the translators' source)
 *   bun scripts/i18n.ts check [locale…]   reports missing, extra, stale, untranslated and broken strings
 *   bun scripts/i18n.ts put <locale> <namespace> <file.json>
 *                                         writes one translated namespace into messages/<locale>.json
 *   bun scripts/i18n.ts todo <locale> [namespace]
 *                                         prints the English strings <locale> still lacks (or that went stale), as JSON
 *
 * "Stale" compares today's English with the committed en.json, so run `check` before `export`
 * after an English edit; `export` then records the new English as translated-from.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { en } from "../src/i18n/messages/en/index";
import { PREFIXED_LOCALES } from "../src/i18n/config";

type Tree = { [key: string]: unknown };

const DIR = path.join(import.meta.dir, "../src/i18n/messages");
/** The English the translations were made from (not under messages/, so "messages/en" stays the TS source). */
const EN_JSON = path.join(DIR, "../en.source.json");

/**
 * Names that must appear in every translation whenever the English has them. "Stella"
 * may take its grammatical case ending (Stellę, Stellou, Stellával, Stellan).
 */
const BRANDS = [
  "Stella",
  "ChatGPT",
  "Claude",
  "Gemini",
  "Codex",
  "OpenAI",
  "Anthropic",
  "FROMYOU",
  "Copilot",
  "Perplexity",
  "OpenClaw",
  "GitHub",
  "ComfyUI",
  "Omarchy",
  "Hyprland",
  "stella.sh",
];

const flatten = (value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> => {
  if (typeof value === "string") out.set(prefix, value);
  else if (Array.isArray(value)) value.forEach((item, i) => flatten(item, `${prefix}[${i}]`, out));
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) flatten(item, prefix ? `${prefix}.${key}` : key, out);
  return out;
};

const readJson = (file: string): Tree => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Tree) : {});
const english = (): Tree => JSON.parse(JSON.stringify(en)) as Tree;

/** Words many languages write exactly as English does (so an identical string may be correct). */
const COGNATES = new Set(["video", "videos", "open", "source", "chat", "app", "apps", "web", "online", "email", "poster", "teaser", "demo", "ok", "pro", "plus", "max", "studio", "podcast", "playlist", "streaming", "gaming", "design", "status", "start", "stop", "bye", "hey", "soundtrack", "extra", "original", "preset"]);

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
const tags = (s: string) => [...s.matchAll(/<\/?(\w+)\/?>/g)].map((m) => m[0]).sort().join(",");
const linkTargets = (s: string) => [...s.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).sort().join(",");
const codeSpans = (s: string) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort().join(",");

/** Strings that read the same in every language (names, codes, numbers, symbols). */
const languageNeutral = (s: string): boolean => {
  const words = s
    .replace(/\S*\w[./@_]\w\S*/g, " ")
    .replace(/\{\w+\}|<\/?\w+\/?>|`[^`]*`|\]\([^)]*\)|https?:\S+|[\d.,:%$€£×+\-–—/()[\]!?'"“”’]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const brandish = new Set(BRANDS.map((b) => b.toLowerCase()));
  return words.every(
    (w) =>
      brandish.has(w.toLowerCase()) ||
      /^[A-Z0-9][A-Za-z0-9.]*$/.test(w) ||
      /^(iPhone|iPad|iPadOS|iOS|macOS|watchOS|visionOS|tvOS|eBay|npm|pnpm|yt-dlp|ffmpeg)$/.test(w) ||
      COGNATES.has(w.toLowerCase()) ||
      /[./@_]/.test(w) ||
      w.length <= 2,
  );
};

function check(locales: readonly string[]): number {
  const source = flatten(english());
  const recorded = flatten(readJson(EN_JSON));
  let problems = 0;
  const staleKeys = new Set([...source].filter(([k, v]) => recorded.has(k) && recorded.get(k) !== v).map(([k]) => k));
  const newKeys = [...source.keys()].filter((k) => !recorded.has(k));
  if (newKeys.length || staleKeys.size)
    console.log(`en: ${newKeys.length} new and ${staleKeys.size} changed strings since en.json was exported`);
  for (const locale of locales) {
    const file = path.join(DIR, `${locale}.json`);
    const tr = flatten(readJson(file));
    const issues: string[] = [];
    for (const [key, text] of source) {
      if (!text.trim()) continue;
      const t = tr.get(key);
      if (t === undefined || !t.trim()) {
        issues.push(`missing ${key}`);
        continue;
      }
      if (staleKeys.has(key)) issues.push(`stale ${key}`);
      if (placeholders(t) !== placeholders(text)) issues.push(`placeholders ${key}: ${placeholders(text)} → ${placeholders(t)}`);
      if (tags(t) !== tags(text)) issues.push(`tags ${key}: ${tags(text)} → ${tags(t)}`);
      if (linkTargets(t) !== linkTargets(text)) issues.push(`links ${key}: ${linkTargets(text)} → ${linkTargets(t)}`);
      if (codeSpans(t) !== codeSpans(text)) issues.push(`code ${key}: ${codeSpans(text)} → ${codeSpans(t)}`);
      for (const brand of BRANDS)
        if (text.includes(brand) && !t.includes(brand) && !(brand === "Stella" && t.includes("Stell")))
          issues.push(`brand ${key}: "${brand}" missing`);
      if (t === text && text.length > 3 && !languageNeutral(text)) issues.push(`untranslated ${key}: ${JSON.stringify(text.slice(0, 60))}`);
    }
    for (const key of tr.keys()) if (!source.has(key)) issues.push(`extra ${key}`);
    problems += issues.length;
    const translated = [...source].filter(([k, v]) => tr.has(k) && v.trim()).length;
    console.log(`${locale}: ${translated}/${source.size} strings, ${issues.length} issues`);
    for (const issue of issues.slice(0, 40)) console.log(`  ${issue}`);
    if (issues.length > 40) console.log(`  … ${issues.length - 40} more`);
  }
  return problems;
}

function todo(locale: string, namespace?: string) {
  const source = english();
  const tr = flatten(readJson(path.join(DIR, `${locale}.json`)));
  const recorded = flatten(readJson(EN_JSON));
  const pick = (value: unknown, prefix: string): unknown => {
    if (typeof value === "string") {
      if (!value.trim()) return undefined;
      const done = tr.get(prefix);
      const stale = recorded.has(prefix) && recorded.get(prefix) !== value;
      return done && !stale ? undefined : value;
    }
    if (Array.isArray(value)) {
      const items = value.map((item, i) => pick(item, `${prefix}[${i}]`));
      return items.some((item) => item !== undefined) ? items.map((item) => item ?? null) : undefined;
    }
    if (value && typeof value === "object") {
      const out: Tree = {};
      for (const [key, item] of Object.entries(value)) {
        const got = pick(item, prefix ? `${prefix}.${key}` : key);
        if (got !== undefined) out[key] = got;
      }
      return Object.keys(out).length ? out : undefined;
    }
    return undefined;
  };
  const root = namespace ? { [namespace]: source[namespace] } : source;
  console.log(JSON.stringify(pick(root, "") ?? {}, null, 2));
}

/** Deep-merges `over` into `base` (arrays by index). */
function merge(base: unknown, over: unknown): unknown {
  if (Array.isArray(over)) {
    const list = Array.isArray(base) ? [...base] : [];
    over.forEach((item, i) => {
      if (item !== null && item !== undefined) list[i] = merge(list[i], item);
    });
    return list;
  }
  if (over && typeof over === "object") {
    const out: Tree = base && typeof base === "object" && !Array.isArray(base) ? { ...(base as Tree) } : {};
    for (const [key, item] of Object.entries(over as Tree)) out[key] = merge(out[key], item);
    return out;
  }
  return over;
}

const [command, ...args] = process.argv.slice(2);
if (command === "export") {
  writeFileSync(EN_JSON, `${JSON.stringify(english(), null, 2)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), EN_JSON)} (${flatten(english()).size} strings)`);
} else if (command === "check") {
  const problems = check(args.length ? args : PREFIXED_LOCALES);
  process.exit(problems ? 1 : 0);
} else if (command === "todo" && args[0]) {
  todo(args[0], args[1]);
} else if (command === "put" && args[0] && args[1] && args[2]) {
  const [locale, namespace, file] = args;
  if (!(PREFIXED_LOCALES as readonly string[]).includes(locale)) throw new Error(`unknown locale ${locale}`);
  const target = path.join(DIR, `${locale}.json`);
  const current = readJson(target);
  const incoming = JSON.parse(readFileSync(file, "utf8")) as unknown;
  current[namespace] = merge(current[namespace], incoming);
  const ordered: Tree = {};
  for (const key of Object.keys(english())) if (key in current) ordered[key] = current[key];
  writeFileSync(target, `${JSON.stringify(ordered, null, 2)}\n`);
  check([locale]);
} else {
  console.error("usage: bun scripts/i18n.ts export | check [locale…] | todo <locale> [namespace] | put <locale> <namespace> <file.json>");
  process.exit(2);
}