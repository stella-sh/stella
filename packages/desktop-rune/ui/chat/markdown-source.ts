import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { parseFileLinkTarget } from "@stella/contracts/local-file-links";
import { parseStellaAppUrl } from "@stella/contracts/workspace-apps";
import { basenameOf } from "@/features/workspace-display/path-to-viewer";
import { markdownInlineText } from "./markdown-inline-text";

export const STELLA_FILE_SCHEME = "stella-file:";
export const STELLA_APP_SCHEME = "stella-app:";

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?((?:https?|data):[^)\s>]+)/gi;
const EMPTY_IMAGE_SOURCES: Record<string, string> = {};

/** Each `![alt](src)` whose src the host fetches for the engine (http(s) and data URLs), mapped to itself. */
export const fetchedImageSources = (markdown: string): Record<string, string> => {
  if (!markdown.includes("![")) return EMPTY_IMAGE_SOURCES;
  let out: Record<string, string> | null = null;
  for (const match of markdown.matchAll(MARKDOWN_IMAGE)) {
    out ??= {};
    out[match[1]!] = match[1]!;
  }
  return out ?? EMPTY_IMAGE_SOURCES;
};

type Edit = { start: number; end: number; text: string };

const fileIdentity = (path: string): string => {
  const drivePath = driveLinkPath(path);
  return drivePath ? `cloud:${drivePath}` : `local:${path}`;
};

const fileLabel = (path: string): string => {
  const drivePath = driveLinkPath(path);
  return drivePath ? basenameOf(drivePath) : basenameOf(path);
};

const escapeLabel = (label: string) => label.replace(/[\\[\]]/g, (c) => `\\${c}`);

const link = (label: string, href: string) => `[${escapeLabel(label)}](<${href}>)`;

/** A Stella file link's path, from the href `prepareChatMarkdown` wrote. */
export const stellaFilePath = (href: string): string | null => (href.startsWith(STELLA_FILE_SCHEME) ? decodeURIComponent(href.slice(STELLA_FILE_SCHEME.length)) : null);

/** A Stella app link's slug, from the href `prepareChatMarkdown` wrote. */
export const stellaAppSlug = (href: string): string | null => (href.startsWith(STELLA_APP_SCHEME) ? decodeURIComponent(href.slice(STELLA_APP_SCHEME.length)) : null);

const cache = new Map<string, string>();
const CACHE_LIMIT = 400;

/**
 * Fast-path gates: a message without any link syntax, thematic break, or hidden-image syntax
 * skips scanning entirely.
 */
const MAY_LINK = /\]\s*[([]|\[[^\]\n]+\]:|<[A-Za-z][A-Za-z0-9+.-]{1,31}:/;
const MAY_HR = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/m;
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
/** A fence inside a list item sits at the item's content indent, which can be any depth. */
const FENCE_OPEN_IN_LIST = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^[ ]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const NESTED_LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const HR_LINE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT_DASH = /^[ ]{0,3}-+[ \t]*$/;
const LINK_DEF = /^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/;

const normalizeRef = (ref: string) => ref.trim().replace(/\s+/g, " ").toLowerCase();

/** Parses `(...)` starting at `open` (`(`). Returns `{ url, end }` (end is exclusive of `)`) or null. */
function parseInlineDest(text: string, open: number): { url: string; end: number } | null {
  let i = open + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  if (i >= text.length) return null;
  let url = "";
  if (text[i] === "<") {
    i++;
    const start = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (i >= text.length || text[i] !== ">") return null;
    url = text.slice(start, i);
    i++;
  } else {
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
      i++;
    }
    url = text.slice(start, i);
  }
  // Skip optional whitespace and optional title ("...", '...', (...)) before closing `)`.
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  if (i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const closeChar = text[i] === "(" ? ")" : text[i]!;
    i++;
    while (i < text.length && text[i] !== closeChar) {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (i >= text.length) return null;
    i++;
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  }
  if (i >= text.length || text[i] !== ")") return null;
  return { url, end: i + 1 };
}

/** Finds the matching `]` for `[` at `open`, respecting inline code spans and backslash escapes. */
function findCloseBracket(text: string, open: number, limit: number): number {
  let depth = 1;
  let i = open + 1;
  while (i < limit) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < limit) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < limit && text[i + ticks] === "`") ticks++;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0 && close < limit) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * The chat's Markdown pass (file and app links, hidden files, hidden
 * rules) applied to the source itself, so the engine's Markdown draws the result: file and app
 * links become `stella-file:` / `stella-app:` links with their display labels, hidden file
 * images and (optionally) horizontal rules drop out.
 *
 * Uses a single linear CommonMark-aware scanner (respecting fenced code blocks, indented code
 * blocks, inline code spans, reference definitions, and setext headings) instead of JS micromark:
 * ~100x faster on chat launch and keeps micromark/mdast out of the desktop UI boot bundle.
 */
export function prepareChatMarkdown(text: string, options: { hideHorizontalRules?: boolean; hiddenFilePaths?: readonly string[] } = {}): string {
  const hidden = options.hiddenFilePaths ?? [];
  const checkHr = Boolean(options.hideHorizontalRules) && MAY_HR.test(text);
  const checkImages = hidden.length > 0 && text.includes("![");
  const checkLinks = MAY_LINK.test(text);
  if (!checkHr && !checkImages && !checkLinks) return text;

  const key = `${options.hideHorizontalRules ? 1 : 0}\u0001${hidden.join("\0")}\u0001${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  const hiddenSet = checkImages ? new Set(hidden) : null;
  const edits: Edit[] = [];

  // Pass 1: split into lines with offsets, identify fenced/indented code blocks, thematic breaks,
  // and reference link definitions `[ref]: url`.
  const defs = new Map<string, string>();
  const scanRanges: Array<[number, number]> = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceInList = false;
  let prevNonBlankParagraph = false;
  // Inside a list, indented lines are the items' content (nested items, continuation paragraphs),
  // not indented code. A list runs until an unindented line that isn't an item follows a blank.
  let inList = false;
  let prevBlank = false;
  let prevListItem = false;
  let blockStart = -1;
  let pos = 0;
  const len = text.length;

  const flushRange = (end: number) => {
    if (blockStart >= 0 && end > blockStart) scanRanges.push([blockStart, end]);
    blockStart = -1;
  };

  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? len : nl;
    const nextPos = nl < 0 ? len : nl + 1;
    const line = text.slice(pos, lineEnd).replace(/\r$/, "");

    if (fenceChar) {
      const trimmed = line.replace(fenceInList ? /^[ \t]*/ : /^[ ]{0,3}/, "");
      if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && /^[`~ \t]*$/.test(trimmed) && trimmed[0] === fenceChar) {
        fenceChar = "";
        fenceLen = 0;
      }
      prevNonBlankParagraph = false;
      pos = nextPos;
      continue;
    }

    const blank = /^[ \t]*$/.test(line);
    if (blank) {
      prevNonBlankParagraph = false;
      prevBlank = true;
      prevListItem = false;
      if (blockStart < 0) blockStart = pos;
      pos = nextPos;
      continue;
    }

    const afterBlank = prevBlank;
    const afterListItem = prevListItem;
    prevBlank = false;
    const rule = HR_LINE.test(line);
    const listItem = !rule && (LIST_ITEM.test(line) || (inList && NESTED_LIST_ITEM.test(line)));
    prevListItem = listItem;
    if (listItem) inList = true;
    else if (afterBlank && !/^[ \t]/.test(line)) inList = false;

    // 4-space / tab indented code block (only when not continuing a paragraph or inside a list).
    if (!inList && !prevNonBlankParagraph && (/^ {4}/.test(line) || /^\t/.test(line))) {
      flushRange(pos);
      pos = nextPos;
      continue;
    }

    const fence = (inList && !listItem ? FENCE_OPEN_IN_LIST : FENCE_OPEN).exec(line);
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      flushRange(pos);
      fenceChar = fence[1]![0]!;
      fenceLen = fence[1]!.length;
      fenceInList = inList;
      prevNonBlankParagraph = false;
      pos = nextPos;
      continue;
    }

    // Thematic break (not a setext heading underline right after a paragraph line; an unindented
    // one right after a list item's first line ends the list instead).
    const setext = prevNonBlankParagraph && SETEXT_DASH.test(line) && !(afterListItem && !/^[ \t]/.test(line));
    if (rule && !setext) {
      if (checkHr) {
        flushRange(pos);
        edits.push({ start: pos, end: lineEnd, text: "" });
      }
      prevNonBlankParagraph = false;
      pos = nextPos;
      continue;
    }

    if (checkLinks && !prevNonBlankParagraph) {
      const def = LINK_DEF.exec(line);
      if (def) {
        const refKey = normalizeRef(def[1]!);
        if (!defs.has(refKey)) defs.set(refKey, def[2] ?? def[3]!);
        flushRange(pos);
        pos = nextPos;
        continue;
      }
    }

    if (blockStart < 0) blockStart = pos;
    // Headings and blockquotes don't take setext underlines, paragraphs do.
    prevNonBlankParagraph = !/^[ ]{0,3}(?:#{1,6}(?:[ \t]|$)|>)/.test(line);
    pos = nextPos;
  }
  flushRange(len);

  // Pass 2: scan non-code ranges for inline links, reference links, images, and autolinks.
  if (checkLinks || checkImages) {
    const rewriteLink = (start: number, end: number, rawLabel: string, url: string) => {
      const slug = parseStellaAppUrl(url);
      if (slug) {
        edits.push({ start, end, text: link(markdownInlineText(rawLabel).trim() || slug, `${STELLA_APP_SCHEME}${encodeURIComponent(slug)}`) });
        return;
      }
      const path = parseFileLinkTarget(url);
      if (path) {
        const label = markdownInlineText(rawLabel).trim();
        edits.push({ start, end, text: link(label && label !== path ? label : fileLabel(path), `${STELLA_FILE_SCHEME}${encodeURIComponent(path)}`) });
      }
    };

    const checkHiddenImage = (start: number, end: number, url: string) => {
      if (!hiddenSet) return;
      const path = parseFileLinkTarget(url);
      if (path && hiddenSet.has(fileIdentity(path))) edits.push({ start, end, text: "" });
    };

    for (const [rStart, rEnd] of scanRanges) {
      let i = rStart;
      while (i < rEnd) {
        const ch = text[i]!;
        if (ch === "\\" && i + 1 < rEnd) {
          i += 2;
          continue;
        }
        if (ch === "`") {
          let ticks = 1;
          while (i + ticks < rEnd && text[i + ticks] === "`") ticks++;
          const close = text.indexOf("`".repeat(ticks), i + ticks);
          if (close >= 0 && close < rEnd) {
            i = close + ticks;
            continue;
          }
          i += ticks;
          continue;
        }
        // Autolink `<scheme:target>`
        if (ch === "<" && checkLinks) {
          const close = text.indexOf(">", i + 1);
          if (close > i + 1 && close < rEnd) {
            const inner = text.slice(i + 1, close);
            if (/^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(inner)) {
              rewriteLink(i, close + 1, inner, inner);
              i = close + 1;
              continue;
            }
          }
        }
        // Image `![alt](url)` or Link `[label](url)` / `[label][ref]`
        const isImg = ch === "!" && i + 1 < rEnd && text[i + 1] === "[";
        if (isImg || ch === "[") {
          const openBracket = isImg ? i + 1 : i;
          const closeBracket = findCloseBracket(text, openBracket, rEnd);
          if (closeBracket > openBracket) {
            const rawLabel = text.slice(openBracket + 1, closeBracket);
            const after = closeBracket + 1;
            if (after < rEnd && text[after] === "(") {
              const dest = parseInlineDest(text, after);
              if (dest && dest.end <= rEnd) {
                if (isImg) checkHiddenImage(i, dest.end, dest.url);
                else if (checkLinks) rewriteLink(i, dest.end, rawLabel, dest.url);
                i = dest.end;
                continue;
              }
            } else if (defs.size > 0 && after < rEnd && text[after] === "[") {
              const closeRef = findCloseBracket(text, after, rEnd);
              if (closeRef > after) {
                const refRaw = text.slice(after + 1, closeRef);
                const url = defs.get(normalizeRef(refRaw || rawLabel));
                if (url !== undefined) {
                  if (isImg) checkHiddenImage(i, closeRef + 1, url);
                  else if (checkLinks) rewriteLink(i, closeRef + 1, rawLabel, url);
                  i = closeRef + 1;
                  continue;
                }
              }
            } else if (defs.size > 0) {
              const url = defs.get(normalizeRef(rawLabel));
              if (url !== undefined) {
                if (isImg) checkHiddenImage(i, after, url);
                else if (checkLinks) rewriteLink(i, after, rawLabel, url);
                i = after;
                continue;
              }
            }
          }
        }
        i++;
      }
    }
  }

  let out = text;
  if (edits.length > 0) {
    edits.sort((a, b) => b.start - a.start);
    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i]!;
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, out);
  return out;
}
