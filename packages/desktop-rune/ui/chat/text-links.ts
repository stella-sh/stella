import { parseColor } from "@stella/theme";
import type { Run } from "../rune";

/** A web address found in plain text: `[start, end)` in the text, and the URL it opens. */
export type TextLink = { start: number; end: number; href: string };

/** Where an address may start: `http://`, `https://` or a bare `www.` host. */
const START = /https?:\/\/|www\./gi;
/** What ends an address: whitespace, straight and curly quotes, guillemets, angle brackets and backticks. */
const STOP = /[\s<>"`\u201c\u201d\u00ab\u00bb]/;
/** Separators that end an address when another one starts right after them (`https://a.example/x,https://b.example/y`). */
const LIST_SEPARATORS = new Set([",", ";", "|"]);
/** A fresh address starting at `i`. */
const FRESH = /https?:\/\/|www\./iy;
/**
 * Sentence punctuation that follows an address rather than belonging to it. Unreserved characters an address
 * can end with (`_`, `~`, `-`) are never trimmed: they are often part of a token or signed link.
 */
const TRAILING = new Set([".", ",", ";", ":", "!", "?", "'", "*", "\u2018", "\u2019", "\u2026", "\u3002", "\uff0c"]);
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
/** A character before `http`/`www` that makes it part of a longer word (`xhttp://`, `a.www.b`, `me@www.`). */
const GLUED = /[\p{L}\p{N}_.@/:\-]/u;

/**
 * Drops trailing sentence punctuation, and closing brackets the address never opened (`(see https://x.com/a)`),
 * in one count and one reverse pass, so a long run of closers costs no more than reading it once.
 */
const trimEnd = (url: string): string => {
  const opened: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  const closed: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i]!;
    if (ch in opened) opened[ch]! += 1;
    else if (ch in closed) closed[ch]! += 1;
  }
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1]!;
    if (TRAILING.has(last)) {
      end -= 1;
      continue;
    }
    const opener = CLOSERS[last];
    if (opener && closed[last]! > opened[opener]!) {
      closed[last]! -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return url.slice(0, end);
};

/** Whether a fresh address starts at `i`. */
const freshAt = (text: string, i: number): boolean => {
  FRESH.lastIndex = i;
  return FRESH.test(text);
};

/** The address's host has something in it (`https://` alone is not a link; a `www.` host needs a dot after it). */
const hasHost = (url: string, bare: boolean): boolean => {
  const rest = bare ? url.slice(4) : url.replace(/^https?:\/\//i, "");
  const host = rest.split(/[/?#]/, 1)[0] ?? "";
  if (!/[\p{L}\p{N}]/u.test(host)) return false;
  return !bare || /\.[\p{L}\p{N}]/u.test(host);
};

/**
 * Web addresses in plain text, as chat apps find them: `http(s)://…` and `www.…`, each running to the next
 * space or quote (straight or curly), or to a `,` `;` `|` with another address right after it, without the
 * punctuation that ends its sentence or an unopened closing bracket. A bare `www.` address opens over https.
 */
export function findTextLinks(text: string): TextLink[] {
  const out: TextLink[] = [];
  START.lastIndex = 0;
  for (let m = START.exec(text); m; m = START.exec(text)) {
    const start = m.index;
    const prev = start > 0 ? text[start - 1] : "";
    let end = start + m[0].length;
    while (end < text.length && !STOP.test(text[end]!) && !(LIST_SEPARATORS.has(text[end]!) && freshAt(text, end + 1))) end += 1;
    START.lastIndex = end;
    if (prev && GLUED.test(prev)) continue;
    const url = trimEnd(text.slice(start, end));
    const bare = m[0].toLowerCase() === "www.";
    if (!hasHost(url, bare)) continue;
    out.push({ start, end: start + url.length, href: bare ? `https://${url}` : url });
  }
  return out;
}

/** `runs` with the web addresses in their plain runs (not mention badges or runs already linked) made link runs in `look`. */
export function withLinkRuns(runs: Run[], look: { c: string; u: string }): Run[] {
  let out: Run[] | null = null;
  runs.forEach((run, i) => {
    const links = run.href || run.bg ? [] : findTextLinks(run.t);
    if (links.length === 0) {
      out?.push(run);
      return;
    }
    out ??= runs.slice(0, i);
    let cursor = 0;
    for (const link of links) {
      if (link.start > cursor) out.push({ ...run, t: run.t.slice(cursor, link.start) });
      out.push({ ...run, t: run.t.slice(link.start, link.end), href: link.href, c: look.c, u: look.u });
      cursor = link.end;
    }
    if (cursor < run.t.length) out.push({ ...run, t: run.t.slice(cursor) });
  });
  return out ?? runs;
}

/**
 * The address a `<text onLink>` press means. The engine reports a span link by its id, `l<n>` for the
 * n-th run with an `href`, not by the href itself; an href passes through.
 */
export function linkHref(runs: Run[], link: string): string | undefined {
  const m = /^l(\d+)$/.exec(link);
  if (!m) return link;
  let n = Number(m[1]);
  for (const run of runs) if (run.href && n-- === 0) return run.href;
  return undefined;
}

const channel = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (c: { r: number; g: number; b: number }) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);

/** WCAG contrast of two colours, or 0 when either isn't an opaque colour (so a see-through fill never counts as readable). */
export function contrastRatio(a: string, b: string): number {
  const x = parseColor(a);
  const y = parseColor(b);
  if (!x || !y || x.a < 1 || y.a < 1) return 0;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * How a link reads on a bubble: the interactive blue, underlined, where it stands out from the fill
 * (WCAG AA, 4.5:1); on a fill it doesn't (Stella's own blue user bubble, a look's accent fill) the
 * bubble's text colour, underlined, so it stays readable and still reads as a link.
 */
export function bubbleLinkLook(interactive: string, fill: string, text: string): { c: string; u: string } {
  const c = contrastRatio(interactive, fill) >= 4.5 ? interactive : text;
  return { c, u: c };
}
