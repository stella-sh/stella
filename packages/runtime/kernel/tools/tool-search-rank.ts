/**
 * Ported from Pi (https://github.com/earendil-works/pi), MIT License,
 * Copyright (c) 2025 Mario Zechner.
 */

export type RankableTool = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  demoted?: { searchTerms?: readonly string[] };
};

type IndexedTool = {
  name: string;
  lowerName: string;
  normalizedName: string;
  nameTerms: ReadonlySet<string>;
  localNameTerms: readonly string[];
  textCounts: ReadonlyMap<string, number>;
  textLength: number;
};

const K1 = 1.2;
const B = 0.75;
const NAME_WEIGHT = 3;
const MIN_NAME_SUBSTRING = 4;
const MAX_SCHEMA_DEPTH = 6;
const MAX_CACHED_TOOLS = 20_000;

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

let wordSegmenter: Intl.Segmenter | null | undefined;
const segmenter = (): Intl.Segmenter | null => {
  if (wordSegmenter === undefined) {
    wordSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "word" })
        : null;
  }
  return wordSegmenter;
};

const stem = (term: string): string => {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) {
    return term.slice(0, -2);
  }
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) {
    return term.slice(0, -1);
  }
  return term;
};

const tokenizeUnicodeSearchText = (text: string): string[] => {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  const words =
    /^[a-z0-9 ]*$/.test(normalized) || !segmenter()
      ? normalized.split(" ")
      : Array.from(segmenter()!.segment(normalized), (segment) =>
          segment.isWordLike ? segment.segment : "",
        );
  return words
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .map((word) => (/^[a-z0-9]+$/.test(word) ? stem(word) : word));
};

export const tokenizeSearchText = (text: string): string[] => {
  const len = text.length;
  if (len === 0) return [];
  const out: string[] = [];
  let wordStart = -1;
  let prev = 0;
  let hasUpper = false;

  const flush = (end: number) => {
    if (wordStart < 0 || end <= wordStart) return;
    let word = text.slice(wordStart, end);
    if (hasUpper) word = word.toLowerCase();
    wordStart = -1;
    hasUpper = false;
    if (!STOP_WORDS.has(word)) {
      out.push(stem(word));
    }
  };

  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c >= 128) return tokenizeUnicodeSearchText(text);
    const isUpper = c >= 65 && c <= 90;
    const isLower = c >= 97 && c <= 122;
    const isDigit = c >= 48 && c <= 57;
    if (isUpper || isLower || isDigit) {
      if (wordStart >= 0 && isUpper) {
        const prevLowerOrDigit =
          (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
        const prevUpperNextLower =
          prev >= 65 &&
          prev <= 90 &&
          i + 1 < len &&
          text.charCodeAt(i + 1) >= 97 &&
          text.charCodeAt(i + 1) <= 122;
        if (prevLowerOrDigit || prevUpperNextLower) {
          flush(i);
        }
      }
      if (wordStart < 0) {
        wordStart = i;
        hasUpper = isUpper;
      } else if (isUpper) {
        hasUpper = true;
      }
      prev = c;
    } else {
      flush(i);
      prev = 0;
    }
  }
  flush(len);
  return out;
};

const normalizeName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_$]/g, "_");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const collectSchemaText = (
  schema: unknown,
  depth: number,
  parts: string[],
): void => {
  if (depth > MAX_SCHEMA_DEPTH || !isRecord(schema)) return;
  if (typeof schema.description === "string") parts.push(schema.description);
  if (isRecord(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) {
      parts.push(name);
      collectSchemaText(property, depth + 1, parts);
    }
  }
  collectSchemaText(schema.items, depth + 1, parts);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) {
        collectSchemaText(variant, depth + 1, parts);
      }
    }
  }
};

const indexTool = (tool: RankableTool): IndexedTool => {
  const parts = [
    typeof tool.description === "string" ? tool.description : "",
    ...(tool.demoted?.searchTerms ?? []),
  ];
  collectSchemaText(tool.parameters, 0, parts);
  const textCounts = new Map<string, number>();
  for (const term of tokenizeSearchText(parts.join(" "))) {
    textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
  }
  let textLength = 0;
  for (const count of textCounts.values()) textLength += count;
  const segments = tool.name.split("__");
  return {
    name: tool.name,
    lowerName: tool.name.toLowerCase(),
    normalizedName: normalizeName(tool.name),
    nameTerms: new Set(tokenizeSearchText(tool.name)),
    localNameTerms: [
      ...new Set(tokenizeSearchText(segments[segments.length - 1] ?? "")),
    ],
    textCounts,
    textLength,
  };
};

type CachedTool = {
  description: string;
  searchTerms: string;
  parametersRef: object | undefined;
  parameters: string | undefined;
  index: IndexedTool;
};

const byObject = new WeakMap<object, IndexedTool>();
const byName = new Map<string, CachedTool>();
const parameterText = new WeakMap<object, string>();

const parametersOf = (tool: RankableTool): string => {
  const parameters = tool.parameters;
  if (!parameters) return "";
  const known = parameterText.get(parameters);
  if (known !== undefined) return known;
  let text = "";
  try {
    text = JSON.stringify(parameters) ?? "";
  } catch {
    text = "";
  }
  parameterText.set(parameters, text);
  return text;
};

const indexed = (tool: RankableTool): IndexedTool => {
  const known = byObject.get(tool);
  if (known) return known;
  const description =
    typeof tool.description === "string" ? tool.description : "";
  const rawTerms = tool.demoted?.searchTerms;
  const searchTerms = rawTerms && rawTerms.length > 0 ? rawTerms.join("\u0000") : "";
  const parametersRef = tool.parameters;
  const cached = byName.get(tool.name);
  let index: IndexedTool;
  let parameters: string | undefined;
  if (
    cached &&
    cached.description === description &&
    cached.searchTerms === searchTerms &&
    (cached.parametersRef === parametersRef ||
      (cached.parameters ??= cached.parametersRef
        ? parametersOf({ name: tool.name, parameters: cached.parametersRef as Record<string, unknown> })
        : "") === (parameters = parametersOf(tool)))
  ) {
    index = cached.index;
    byName.delete(tool.name);
    byName.set(tool.name, {
      description,
      searchTerms,
      parametersRef,
      parameters: parameters ?? cached.parameters,
      index,
    });
  } else {
    index = indexTool(tool);
    if (cached) byName.delete(tool.name);
    if (byName.size >= MAX_CACHED_TOOLS) {
      const oldest = byName.keys().next().value;
      if (oldest !== undefined) byName.delete(oldest);
    }
    byName.set(tool.name, {
      description,
      searchTerms,
      parametersRef,
      parameters,
      index,
    });
  }
  byObject.set(tool, index);
  return index;
};

export const rankTools = <T extends RankableTool>(
  tools: readonly T[],
  query: string,
  limit: number,
): T[] => {
  const queryTerms = [...new Set(tokenizeSearchText(query))];
  const qLen = queryTerms.length;
  const nTools = tools.length;
  if (qLen === 0 || nTools === 0 || limit <= 0) return [];

  const documents = new Array<IndexedTool>(nTools);
  let totalLength = 0;
  for (let i = 0; i < nTools; i++) {
    const doc = indexed(tools[i]!);
    documents[i] = doc;
    totalLength += doc.textLength;
  }
  const averageLength = totalLength / nTools || 1;

  // Store per-term IDF and whether each term allows substring name matching.
  const idfValues = new Float64Array(qLen);
  const canSubstr = new Uint8Array(qLen);
  // Bitmask / flat byte table for nameMatches(doc, term) so we never scan lowerName.includes twice!
  const nameHit = new Uint8Array(nTools * qLen);
  let fullNameBonus = 0;
  for (let t = 0; t < qLen; t++) {
    const term = queryTerms[t]!;
    const allowSub = term.length >= MIN_NAME_SUBSTRING;
    canSubstr[t] = allowSub ? 1 : 0;
    let frequency = 0;
    for (let i = 0; i < nTools; i++) {
      const doc = documents[i]!;
      const matchedName =
        doc.nameTerms.has(term) || (allowSub && doc.lowerName.includes(term));
      if (matchedName) {
        nameHit[i * qLen + t] = 1;
        frequency += 1;
      } else if (doc.textCounts.has(term)) {
        frequency += 1;
      }
    }
    const val = Math.log(1 + (nTools - frequency + 0.5) / (frequency + 0.5));
    idfValues[t] = val;
    fullNameBonus += val;
  }

  const querySet = new Set(queryTerms);
  const exactQuery = normalizeName(query);
  const exactSuffix = `__${exactQuery}`;
  const matches: {
    index: number;
    name: string;
    score: number;
    covered: number;
    exact: boolean;
  }[] = [];

  const invAvgLength = B / averageLength;
  const baseNorm = 1 - B;
  for (let i = 0; i < nTools; i++) {
    const doc = documents[i]!;
    const norm = K1 * (baseNorm + doc.textLength * invAvgLength);
    let score = 0;
    let covered = 0;
    const baseOffset = i * qLen;
    for (let t = 0; t < qLen; t++) {
      const count = doc.textCounts.get(queryTerms[t]!) ?? 0;
      const isNameHit = nameHit[baseOffset + t] === 1;
      if (count === 0 && !isNameHit) continue;
      const weight =
        (isNameHit ? NAME_WEIGHT : 0) +
        (count > 0 ? (count * (K1 + 1)) / (count + norm) : 0);
      if (weight > 0) covered += 1;
      score += idfValues[t]! * weight;
    }
    if (score === 0) continue;
    const local = doc.localNameTerms;
    if (local.length > 0 && local.every((term) => querySet.has(term))) {
      score += fullNameBonus;
    }
    matches.push({
      index: i,
      name: doc.name,
      score,
      covered,
      exact:
        doc.normalizedName === exactQuery ||
        doc.normalizedName.endsWith(exactSuffix),
    });
  }
  return matches
    .sort(
      (left, right) =>
        Number(right.exact) - Number(left.exact) ||
        right.covered - left.covered ||
        right.score - left.score ||
        left.name.localeCompare(right.name),
    )
    .slice(0, limit)
    .map((match) => tools[match.index]!);
};
