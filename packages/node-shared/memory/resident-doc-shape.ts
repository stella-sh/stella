import { mainMemoryCapNote } from "./memory-layout.js";
import { redactMemoryText } from "./redaction.js";

const unicodeCodePointLength = (text: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
};

const sliceUnicodeCodePoints = (text: string, maxPoints: number): string => {
  if (maxPoints <= 0) return "";
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxPoints) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    i += 1;
    count += 1;
  }
  return text.slice(0, i);
};

const stripInjectedHtmlComments = (text: string): string => {
  const withoutComments = text.includes("<!--")
    ? text.replace(/<!--[\s\S]*?-->/gu, "").replace(/<!--[\s\S]*$/u, "")
    : text;
  return withoutComments.replace(/\n{3,}/gu, "\n\n").trim();
};

type CapNote = (chars: number) => string | undefined;

const truncationMarker = (chars: number, capNote: CapNote): string =>
  `\n[Truncated here. ${capNote(chars) ?? ""}]`;

const truncateUnicodeAtLineBoundary = (
  text: string,
  maxChars: number,
  capNote: CapNote,
): string => {
  const chars = unicodeCodePointLength(text);
  if (chars <= maxChars) return text;
  const marker = truncationMarker(chars, capNote);
  const markerChars = unicodeCodePointLength(marker);
  if (maxChars < markerChars) return "";
  const prefixBudget = maxChars - markerChars;

  let prefixEnd = 0;
  let prefixChars = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    let lineChars = 0;
    let lineEnd = i;
    let foundBreak = false;
    while (lineEnd < len) {
      const code = text.charCodeAt(lineEnd);
      if (code === 10) {
        lineEnd += 1;
        lineChars += 1;
        foundBreak = true;
        break;
      }
      if (code === 13) {
        if (lineEnd + 1 < len && text.charCodeAt(lineEnd + 1) === 10) {
          lineEnd += 2;
          lineChars += 2;
        } else {
          lineEnd += 1;
          lineChars += 1;
        }
        foundBreak = true;
        break;
      }
      if (code >= 0xd800 && code <= 0xdbff && lineEnd + 1 < len) {
        const next = text.charCodeAt(lineEnd + 1);
        if (next >= 0xdc00 && next <= 0xdfff) lineEnd += 1;
      }
      lineEnd += 1;
      lineChars += 1;
    }
    if (!foundBreak) break;
    if (prefixChars + lineChars > prefixBudget) break;
    prefixChars += lineChars;
    prefixEnd = lineEnd;
    i = lineEnd;
  }

  const prefix =
    prefixEnd > 0
      ? text.slice(0, prefixEnd)
      : sliceUnicodeCodePoints(text, prefixBudget);
  return `${prefix.trimEnd()}${marker}`;
};

type ShapeCacheEntry = {
  raw: string;
  maxChars: number;
  capNote: CapNote;
  result: string | undefined;
};

const SHAPE_CACHE_MAX = 16;
const shapeCache: ShapeCacheEntry[] = [];

export const residentMemoryChars = (raw: string): number =>
  unicodeCodePointLength(redactMemoryText(stripInjectedHtmlComments(raw)));

export const shapeResidentMemoryDoc = (
  raw: string,
  maxChars: number,
  capNote: CapNote = mainMemoryCapNote,
): string | undefined => {
  for (let i = shapeCache.length - 1; i >= 0; i -= 1) {
    const entry = shapeCache[i]!;
    if (
      entry.raw === raw &&
      entry.maxChars === maxChars &&
      entry.capNote === capNote
    ) {
      if (i !== shapeCache.length - 1) {
        shapeCache.splice(i, 1);
        shapeCache.push(entry);
      }
      return entry.result;
    }
  }
  const content = stripInjectedHtmlComments(raw);
  const result = content
    ? truncateUnicodeAtLineBoundary(redactMemoryText(content), maxChars, capNote) ||
      undefined
    : undefined;
  shapeCache.push({ raw, maxChars, capNote, result });
  if (shapeCache.length > SHAPE_CACHE_MAX) shapeCache.shift();
  return result;
};
