// The web build's ui/chat/markdown-inline-text.ts: uses the shared mdast parser once `<markdown>`
// has loaded it, with a CommonMark/GFM-faithful zero-dependency extractor before that so empty chat
// boot never downloads micromark/mdast just to strip link labels.
import { getLoadedMarkdownParser } from "../../../dom/markdown";

type Node = { type: string; value?: string; children?: Node[] };

const textOf = (node: Node): string => (node.type === "text" || node.type === "inlineCode" ? (node.value ?? "") : (node.children ?? []).map(textOf).join(""));

const asInline = (raw: string): string => {
  const s = raw.trimStart();
  if (/^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|`{3,}[^`]*$|~{3,}|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(s)) return `\\${s}`;
  return s.replace(/^(\d{1,9})([.)])(?=\s|$)/, "$1\\$2");
};

const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const WS = /\s/;
const PUNCT = /[\p{P}\p{S}]/u;

const isWs = (ch: string | undefined) => !ch || WS.test(ch);
const isPunct = (ch: string | undefined) => !!ch && PUNCT.test(ch);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return named ? (ENTITIES[named.toLowerCase()] ?? m) : m;
  });
}

function canOpenDelim(ch: string, before: string | undefined, after: string | undefined): boolean {
  const leftFlanking = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
  if (!leftFlanking) return false;
  if (ch === "_") {
    const rightFlanking = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
    // CommonMark §6.2: intraword `_` (e.g. `my_data_set.csv`) cannot open emphasis.
    return !rightFlanking || isPunct(before);
  }
  return true;
}

function canCloseDelim(ch: string, before: string | undefined, after: string | undefined): boolean {
  const rightFlanking = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
  if (!rightFlanking) return false;
  if (ch === "_") {
    const leftFlanking = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
    // CommonMark §6.2: intraword `_` (e.g. `my_data_set.csv`) cannot close emphasis.
    return !leftFlanking || isPunct(after);
  }
  return true;
}

function findBalancedClose(s: string, openPos: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openPos; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (c === "`") {
      let ticks = 1;
      while (i + ticks < s.length && s[i + ticks] === "`") ticks++;
      const end = s.indexOf("`".repeat(ticks), i + ticks);
      if (end >= 0) {
        i = end + ticks - 1;
        continue;
      }
      i += ticks - 1;
      continue;
    }
    if (c === openCh) depth++;
    else if (c === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripInlineFallback(s: string): string {
  if (!s) return "";
  if (!/[\\`*_~[\]<>!&]/.test(s)) return s;
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < n && ESCAPABLE.test(s[i + 1]!)) {
      out += s[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < n && s[i + ticks] === "`") ticks++;
      const close = s.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0) {
        let code = s.slice(i + ticks, close).replace(/\r?\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) code = code.slice(1, -1);
        out += code;
        i = close + ticks;
        continue;
      }
      out += s.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if ((ch === "!" && s[i + 1] === "[") || ch === "[") {
      const isImg = ch === "!";
      const openBracket = isImg ? i + 1 : i;
      const closeBracket = findBalancedClose(s, openBracket, "[", "]");
      if (closeBracket >= 0 && s[closeBracket + 1] === "(") {
        const closeParen = findBalancedClose(s, closeBracket + 1, "(", ")");
        if (closeParen >= 0) {
          out += stripInlineFallback(s.slice(openBracket + 1, closeBracket));
          i = closeParen + 1;
          continue;
        }
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 1;
      while (i + run < n && s[i + run] === ch) run++;
      const before = i > 0 ? s[i - 1] : undefined;
      const after = i + run < n ? s[i + run] : undefined;
      const validStrikethrough = ch !== "~" || run === 1 || run === 2;
      if (validStrikethrough && canOpenDelim(ch, before, after)) {
        const delim = ch.repeat(run);
        let search = i + run;
        let matched = -1;
        while (search < n) {
          const at = s.indexOf(delim, search);
          if (at < 0) break;
          // Ensure exact closing delimiter run can close per CommonMark flanking rules.
          const cBefore = at > 0 ? s[at - 1] : undefined;
          const cAfter = at + run < n ? s[at + run] : undefined;
          if (s[at - 1] !== "\\" && canCloseDelim(ch, cBefore, cAfter)) {
            matched = at;
            break;
          }
          search = at + 1;
        }
        if (matched > i + run) {
          out += stripInlineFallback(s.slice(i + run, matched));
          i = matched + run;
          continue;
        }
      }
      out += s.slice(i, i + run);
      i += run;
      continue;
    }
    out += ch;
    i++;
  }
  return decodeEntities(out);
}

export function markdownInlineText(raw: string): string {
  const parseMarkdown = getLoadedMarkdownParser();
  if (parseMarkdown) return textOf(parseMarkdown(asInline(raw)) as Node);
  return stripInlineFallback(raw.trimStart());
}
