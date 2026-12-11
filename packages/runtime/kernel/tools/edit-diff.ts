export function detectLineEnding(content: string): "\r\n" | "\n" {
  const lfIdx = content.indexOf("\n");
  if (lfIdx === -1) return "\n";
  return lfIdx > 0 && content.charCodeAt(lfIdx - 1) === 13 ? "\r\n" : "\n";
}

export function normalizeToLF(text: string): string {
  if (text.indexOf("\r") === -1) return text;
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreLineEndings(text: string, ending: "\r\n" | "\n"): string {
  return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

const FUZZY_CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

const normalizeFuzzyCluster = (cluster: string): string =>
  cluster
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

interface FuzzyNormalized {
  text: string;
  startMap: Int32Array;
  endMap: Int32Array;
}

const isAsciiWhitespace = (code: number): boolean =>
  code === 32 || (code >= 9 && code <= 13);

function normalizeForFuzzyMatchWithMap(text: string): FuzzyNormalized {
  const len = text.length;
  let capacity = len + 16;
  let startMap = new Int32Array(capacity);
  let endMap = new Int32Array(capacity);
  let outLen = 0;

  const ensureCapacity = (needed: number) => {
    if (needed <= capacity) return;
    while (capacity < needed) capacity *= 2;
    const nextStart = new Int32Array(capacity);
    const nextEnd = new Int32Array(capacity);
    nextStart.set(startMap.subarray(0, outLen));
    nextEnd.set(endMap.subarray(0, outLen));
    startMap = nextStart;
    endMap = nextEnd;
  };

  const parts: string[] = [];
  let lineOffset = 0;
  let lineIndex = 0;
  let previousStrippedFrom = 0;
  let cleanSpanStart = -1;

  const flushCleanSpan = (end: number) => {
    if (cleanSpanStart !== -1) {
      if (end > cleanSpanStart) parts.push(text.slice(cleanSpanStart, end));
      cleanSpanStart = -1;
    }
  };

  for (;;) {
    const nl = text.indexOf("\n", lineOffset);
    const lineEnd = nl === -1 ? len : nl;
    const lineLen = lineEnd - lineOffset;

    if (lineIndex > 0) {
      ensureCapacity(outLen + 1);
      startMap[outLen] = lineOffset - 1;
      endMap[outLen] = previousStrippedFrom;
      outLen += 1;
      if (cleanSpanStart === -1) {
        parts.push("\n");
      }
    }

    let isAscii = true;
    for (let i = lineOffset; i < lineEnd; i++) {
      if (text.charCodeAt(i) > 0x7f) {
        isAscii = false;
        break;
      }
    }

    if (isAscii) {
      let keptEnd = lineEnd;
      while (keptEnd > lineOffset && isAsciiWhitespace(text.charCodeAt(keptEnd - 1))) {
        keptEnd -= 1;
      }
      const kept = keptEnd - lineOffset;
      previousStrippedFrom = keptEnd;
      ensureCapacity(outLen + kept);
      for (let i = 0; i < kept; i++) {
        const orig = lineOffset + i;
        startMap[outLen] = orig;
        endMap[outLen] = orig;
        outLen += 1;
      }
      if (kept === lineLen) {
        if (cleanSpanStart === -1) cleanSpanStart = lineOffset;
      } else {
        flushCleanSpan(lineOffset);
        if (kept > 0) parts.push(text.slice(lineOffset, keptEnd));
      }
    } else {
      flushCleanSpan(lineIndex > 0 ? lineOffset : 0);
      if (lineIndex > 0 && parts.length > 0 && parts[parts.length - 1] !== "\n") {
        // The cleanSpan ended before this line's leading newline already included in slice above
      }
      const line = text.slice(lineOffset, lineEnd);
      const pieces: string[] = [];
      const lineMap: number[] = [];
      for (const match of line.matchAll(FUZZY_CLUSTER)) {
        const normalized = normalizeFuzzyCluster(match[0]);
        pieces.push(normalized);
        for (let index = 0; index < normalized.length; index++) {
          lineMap.push(index === 0 ? lineOffset + (match.index ?? 0) : -1);
        }
      }
      const lineText = pieces.join("");
      let kept = lineText.trimEnd().length;
      while (kept < lineText.length && lineMap[kept] === -1) kept++;
      previousStrippedFrom =
        kept < lineText.length ? lineMap[kept]! : lineEnd;
      if (kept > 0) parts.push(lineText.slice(0, kept));
      ensureCapacity(outLen + kept);
      for (let index = 0; index < kept; index++) {
        const mapped = lineMap[index]!;
        startMap[outLen] = mapped;
        endMap[outLen] = mapped;
        outLen += 1;
      }
    }

    if (nl === -1) break;
    lineOffset = nl + 1;
    lineIndex += 1;
  }

  flushCleanSpan(len);
  ensureCapacity(outLen + 1);
  startMap[outLen] = len;
  endMap[outLen] = previousStrippedFrom;
  outLen += 1;

  return {
    text: parts.length === 1 ? parts[0]! : parts.join(""),
    startMap: startMap.subarray(0, outLen),
    endMap: endMap.subarray(0, outLen),
  };
}

const isCleanAsciiForFuzzy = (text: string): boolean => {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) return false;
    if (code === 10 && i > 0 && isAsciiWhitespace(text.charCodeAt(i - 1))) {
      if (text.charCodeAt(i - 1) !== 10) return false;
    }
  }
  if (len > 0) {
    const last = text.charCodeAt(len - 1);
    if (last !== 10 && isAsciiWhitespace(last)) return false;
  }
  return true;
};

function normalizeForFuzzyMatch(text: string): string {
  if (isCleanAsciiForFuzzy(text)) return text;
  const len = text.length;
  const parts: string[] = [];
  let lineOffset = 0;
  let cleanSpanStart = -1;

  const flushCleanSpan = (end: number) => {
    if (cleanSpanStart !== -1) {
      if (end > cleanSpanStart) parts.push(text.slice(cleanSpanStart, end));
      cleanSpanStart = -1;
    }
  };

  for (;;) {
    const nl = text.indexOf("\n", lineOffset);
    const lineEnd = nl === -1 ? len : nl;
    const lineLen = lineEnd - lineOffset;

    if (lineOffset > 0 && cleanSpanStart === -1) {
      parts.push("\n");
    }

    let isAscii = true;
    for (let i = lineOffset; i < lineEnd; i++) {
      if (text.charCodeAt(i) > 0x7f) {
        isAscii = false;
        break;
      }
    }

    if (isAscii) {
      let keptEnd = lineEnd;
      while (keptEnd > lineOffset && isAsciiWhitespace(text.charCodeAt(keptEnd - 1))) {
        keptEnd -= 1;
      }
      if (keptEnd - lineOffset === lineLen) {
        if (cleanSpanStart === -1) cleanSpanStart = lineOffset;
      } else {
        flushCleanSpan(lineOffset);
        if (keptEnd > lineOffset) parts.push(text.slice(lineOffset, keptEnd));
      }
    } else {
      flushCleanSpan(lineOffset);
      const line = text.slice(lineOffset, lineEnd);
      const pieces: string[] = [];
      for (const match of line.matchAll(FUZZY_CLUSTER)) {
        pieces.push(normalizeFuzzyCluster(match[0]));
      }
      const trimmed = pieces.join("").trimEnd();
      if (trimmed.length > 0) parts.push(trimmed);
    }

    if (nl === -1) break;
    lineOffset = nl + 1;
  }

  flushCleanSpan(len);
  return parts.length === 1 ? parts[0]! : parts.join("");
}

export interface FuzzyMatchResult {
  found: boolean;
  index: number;
  matchLength: number;
  usedFuzzyMatch: boolean;
  occurrences: number;
  locations: number[];
  leading: string;
  trailing: string;
}

const MAX_REPORTED_LOCATIONS = 5;

const findOccurrences = (haystack: string, needle: string): number[] => {
  const found: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index === -1) break;
    found.push(index);
    cursor = index + Math.max(1, needle.length);
  }
  return found;
};

export function fuzzyFindText(content: string, oldText: string): FuzzyMatchResult {
  const notFound: FuzzyMatchResult = {
    found: false,
    index: -1,
    matchLength: 0,
    usedFuzzyMatch: false,
    occurrences: 0,
    locations: [],
    leading: "",
    trailing: "",
  };
  const exact = oldText.length > 0 ? findOccurrences(content, oldText) : [];
  if (exact.length > 0) {
    return {
      found: true,
      index: exact[0]!,
      matchLength: oldText.length,
      usedFuzzyMatch: false,
      occurrences: exact.length,
      locations: exact.slice(0, MAX_REPORTED_LOCATIONS),
      leading: "",
      trailing: "",
    };
  }
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  if (!fuzzyOldText) return notFound;
  if (isCleanAsciiForFuzzy(content)) {
    const matches = findOccurrences(content, fuzzyOldText);
    if (matches.length === 0) return notFound;
    return {
      found: true,
      index: matches[0]!,
      matchLength: fuzzyOldText.length,
      usedFuzzyMatch: true,
      occurrences: matches.length,
      locations: matches.slice(0, MAX_REPORTED_LOCATIONS),
      leading: "",
      trailing: "",
    };
  }
  const fuzzy = normalizeForFuzzyMatchWithMap(content);
  const matches = findOccurrences(fuzzy.text, fuzzyOldText);
  if (matches.length === 0) return notFound;
  const toOriginal = (normalizedStart: number) => {
    const normalizedEnd = normalizedStart + fuzzyOldText.length;
    let start = normalizedStart;
    while (start > 0 && fuzzy.startMap[start] === -1) start--;
    let end = normalizedEnd;
    while (end < fuzzy.text.length && fuzzy.endMap[end] === -1) end++;
    const originalStart = fuzzy.startMap[start]!;
    const originalEnd = Math.max(originalStart, fuzzy.endMap[end]!);
    return {
      index: originalStart,
      matchLength: originalEnd - originalStart,
      leading: fuzzy.text.slice(start, normalizedStart),
      trailing: fuzzy.text.slice(normalizedEnd, end),
    };
  };
  return {
    found: true,
    ...toOriginal(matches[0]!),
    usedFuzzyMatch: true,
    occurrences: matches.length,
    locations: matches
      .slice(0, MAX_REPORTED_LOCATIONS)
      .map((match) => toOriginal(match).index),
  };
}

export function stripBom(content: string): { bom: string; text: string } {
  return content.startsWith("\uFEFF")
    ? { bom: "\uFEFF", text: content.slice(1) }
    : { bom: "", text: content };
}
