import { readableFlags } from "./emoji/flags";
/**
 * Other people's message text is untrusted: it may only format (bold, italic, strike, inline code, code blocks, quotes,
 * lists) and link to http(s) or mailto. It never reaches Stella's own chat Markdown, which turns paths into openable
 * files, opens any URL scheme and fetches images. `peopleMarkdown` rebuilds the text from what it recognises, escaping
 * everything else, so an image, raw HTML, a table, a heading, a reference definition, an `<scheme:…>` autolink or a
 * non-web link can only come out as literal characters.
 */

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const HAS_BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const OVERRIDES = /[\u202A-\u202E]/gu;
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/gu;
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const DENIED_LANGUAGES = new Set(["mermaid", "math", "latex", "katex", "tex"]);
const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,24}$/u;
const TEXT_SPECIALS = /[\\`[\]<>!|$&]/gu;
const HR_OR_SETEXT = /^[ ]{0,3}(?:(?:[-*_=][ \t]*){2,})$/u;
const MAX_QUOTE_DEPTH = 3;
const MAX_LIST_INDENT = 4;

export type PersonLink = { href: string; kind: "web" | "mail"; shown: string };

/**
 * The one way a person's link may open: an http(s) URL with a host (no credentials, no backslashes) or a plain
 * `mailto:` address. Anything else (file:, UNC paths, stella-file:, ms-msdt:, search-ms:, custom schemes) is null.
 * `shown` is the real destination to draw beside a label: the URL's host (punycode, so look-alike letters show), or
 * the address.
 */
export function personLink(raw: string): PersonLink | null {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  if (!value || /[\s\\\p{Cc}]/u.test(value) || HAS_BIDI_CONTROL.test(value)) return null;
  if (/^www\./iu.test(value)) value = `https://${value}`;
  if (/^mailto:/iu.test(value)) {
    const address = value.slice(7);
    if (!/^[^\s@<>"'`()[\]\\,;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/u.test(address)) return null;
    return { href: `mailto:${address}`, kind: "mail", shown: address.toLowerCase() };
  }
  if (!/^https?:\/\//iu.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) return null;
  return { href: url.href, kind: "web", shown: url.host };
}

/** The real host of an http(s) URL, or null when it isn't one. */
export const urlHost = (raw: string): string | null => {
  const link = personLink(raw);
  return link?.kind === "web" ? link.shown : null;
};

const comparable = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/^mailto:/u, "")
    .replace(/^https?:\/\//u, "")
    .replace(/^www\./u, "")
    .replace(/\/+$/u, "");

/** Whether a link's label already says where it goes, so the destination needn't be repeated beside it. */
const labelShowsTarget = (label: string, link: PersonLink): boolean => {
  const said = comparable(label);
  if (!said) return false;
  if (link.kind === "mail") return said === link.shown;
  return said === comparable(link.href) || said === comparable(link.shown);
};

const escapeText = (s: string) => s.replace(TEXT_SPECIALS, (c) => `\\${c}`);
const escapeHref = (href: string) => href.replace(/[\\<>&]/gu, (c) => (c === "&" ? "\\&" : encodeURIComponent(c)));
const cleanLabel = (s: string) => s.replace(BIDI_CONTROLS, "").replace(INVISIBLE, "").replace(/\s+/gu, " ").trim();

/** `[`…`]` starting at `open`: the label and the index after `]`, honouring escapes and nested brackets. */
function bracket(s: string, open: number): { inner: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`") {
      const run = /^`+/u.exec(s.slice(i))![0];
      const close = s.indexOf(run, i + run.length);
      if (close >= 0) i = close + run.length - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return { inner: s.slice(open + 1, i), end: i + 1 };
  }
  return null;
}

/** `(`dest optional-title`)` starting at `open`: the destination and the index after `)`. */
function destination(s: string, open: number): { dest: string; end: number } | null {
  if (s[open] !== "(") return null;
  let i = open + 1;
  while (s[i] === " " || s[i] === "\t") i++;
  let dest = "";
  if (s[i] === "<") {
    const close = s.indexOf(">", i);
    if (close < 0) return null;
    dest = s.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === " " || c === "\t") break;
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    dest = s.slice(start, i);
  }
  while (s[i] === " " || s[i] === "\t") i++;
  if (s[i] === '"' || s[i] === "'" || s[i] === "(") {
    const quote = s[i] === "(" ? ")" : s[i]!;
    const close = s.indexOf(quote, i + 1);
    if (close < 0) return null;
    i = close + 1;
    while (s[i] === " " || s[i] === "\t") i++;
  }
  if (s[i] !== ")") return null;
  return { dest: dest.replace(/\\(.)/gu, "$1"), end: i + 1 };
}

/** A link (or an image, which is drawn as a link) whose label is plain formatted text, followed by its real destination when the label doesn't already say it. */
function linkMarkdown(label: string, link: PersonLink): string {
  const said = cleanLabel(label);
  const text = said ? inline(said, false) : escapeText(link.shown);
  const beside = said && !labelShowsTarget(said, link) ? ` (${escapeText(link.shown)})` : "";
  return `[${text}](<${escapeHref(link.href)}>)${beside}`;
}

function inline(s: string, links = true): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "`") {
      const run = /^`+/u.exec(s.slice(i))![0];
      const close = s.indexOf(run, i + run.length);
      const after = close >= 0 ? s[close + run.length] : undefined;
      if (close >= 0 && after !== "`") {
        out += s.slice(i, close + run.length);
        i = close + run.length;
      } else {
        out += run.replace(/`/gu, "\\`");
        i += run.length;
      }
      continue;
    }
    if (links && (c === "[" || (c === "!" && s[i + 1] === "["))) {
      const at = c === "!" ? i + 1 : i;
      const label = bracket(s, at);
      const target = label ? destination(s, label.end) : null;
      if (label && target) {
        const link = personLink(target.dest);
        out += link ? linkMarkdown(label.inner, link) : escapeText(s.slice(i, target.end));
        i = target.end;
        continue;
      }
    }
    if (links && c === "<") {
      const close = s.indexOf(">", i);
      const inside = close > i ? s.slice(i + 1, close) : "";
      const link = inside && !/\s/u.test(inside) ? personLink(inside.includes("@") && !inside.includes(":") ? `mailto:${inside}` : inside) : null;
      if (link) {
        out += `[${escapeText(link.kind === "mail" ? link.shown : link.href)}](<${escapeHref(link.href)}>)`;
        i = close + 1;
        continue;
      }
    }
    if (c === "\\") {
      out += "\\\\";
      i++;
      continue;
    }
    out += escapeText(c);
    i++;
  }
  return out;
}

/** One line outside a code block: up to three quote levels and a list marker kept, a heading, rule or table marker escaped, the rest inline. */
function blockLine(raw: string): string {
  let line = raw.replace(/^\t+/u, (tabs) => "    ".repeat(tabs.length));
  let prefix = "";
  for (let depth = 0; depth < MAX_QUOTE_DEPTH; depth++) {
    const quote = /^ {0,3}> ?/u.exec(line);
    if (!quote) break;
    prefix += "> ";
    line = line.slice(quote[0].length);
  }
  const list = /^( *)([-*+]|\d{1,9}[.)])([ \t]+)(?=\S)/u.exec(line);
  if (list) {
    const indent = " ".repeat(Math.min(list[1]!.length, MAX_LIST_INDENT));
    const marker = /\d/u.test(list[2]!) ? `${list[2]!.slice(0, -1)}.` : "-";
    const rest = line.slice(list[0].length);
    return `${prefix}${indent}${marker} ${restLine(rest)}`;
  }
  return prefix + restLine(line.replace(/^ +/u, ""));
}

function restLine(line: string): string {
  if (HR_OR_SETEXT.test(line)) return `\\${line}`;
  const body = inline(line);
  if (/^(?:#|=|[-+*](?=\s|$))/u.test(body)) return `\\${body}`;
  return body.replace(/^(\d{1,9})([.)])(?=\s|$)/u, "$1\\$2");
}

/** People's text as Markdown that can only format: see the module note. */
export function peopleMarkdown(text: string): string {
  const lines = cleanPeopleText(readableFlags(text)).split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/u.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(lines[j]!);
        if (close && close[1]![0] === mark[0] && close[1]!.length >= mark.length) break;
        body.push(lines[j]!);
      }
      const longest = Math.max(2, ...body.map((b) => Math.max(0, ...(b.match(/`+/gu) ?? []).map((r) => r.length))));
      const language = fence[2] && LANGUAGE.test(fence[2]) && !DENIED_LANGUAGES.has(fence[2].toLowerCase()) ? fence[2] : "";
      const ticks = "`".repeat(longest + 1);
      out.push(`${ticks}${language}`, ...body, ticks);
      i = j;
      continue;
    }
    if (!line.trim()) {
      out.push("");
      continue;
    }
    const next = lines[i + 1];
    const breaks = next !== undefined && next.trim() !== "" && !/^ {0,3}(`{3,}|~{3,})/u.test(next);
    out.push(blockLine(line) + (breaks ? "  " : ""));
  }
  return out.join("\n");
}

/** A person's text without direction overrides or control characters (newlines and tabs stay). */
export const cleanPeopleText = (text: string): string => text.replace(/\r\n?/gu, "\n").replace(OVERRIDES, "").replace(CONTROLS, "");

/** Whether a person's text needs the Markdown path at all (formatting or a written link); otherwise it draws as plain text. */
export const PEOPLE_MARKDOWN_HINT = /(^|\n)\s*([-*+] |\d+[.)] |> |```|~~~)|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|(^|[\s(])[*_][^*_\s][^*_\n]*[*_](?=$|[\s).,!?])|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|<(?:https?:|mailto:)[^>\s]+>/u;

/**
 * A person's text as one plain line (list previews, reply quotes, search hits, pins, notifications): formatting marks
 * dropped, a link as its label with its real destination beside it, direction overrides and invisible characters gone.
 */
export function peoplePlainText(text: string): string {
  return readableFlags(text)
    .replace(BIDI_CONTROLS, "")
    .replace(INVISIBLE, "")
    .replace(CONTROLS, " ")
    .replace(/!?\[([^\]\n]*)\]\(\s*<?([^)>\s]*)>?(?:\s+["'][^"']*["'])?\s*\)/gu, (whole, label: string, dest: string) => {
      const link = personLink(dest);
      if (!link) return whole;
      const said = cleanLabel(label);
      return said && !labelShowsTarget(said, link) ? `${said} (${link.shown})` : said || link.shown;
    })
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/giu, "$1")
    .replace(/^[ \t]{0,3}(?:`{3,}|~{3,}).*$/gmu, "")
    .replace(/^[ \t]*(?:>[ \t]?)+/gmu, "")
    .replace(/^([ \t]*)[-*+][ \t]+/gmu, "$1• ")
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/gu, "$2")
    // Single-mark italics only where a word starts and ends (the rule PEOPLE_MARKDOWN_HINT uses), so snake_case and 2*3*4 stay as written.
    .replace(/(^|[\s(])([*_])([^*_\s][^*_\n]*?)\2(?=$|[\s).,!?:;])/gmu, "$1$3")
    .replace(/`+([^`\n]+)`+/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}