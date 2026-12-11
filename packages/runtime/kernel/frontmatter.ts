import { createRequire } from "node:module";

export type FrontmatterParseResult = {
  metadata: Record<string, unknown>;
  body: string;
};

const FRONTMATTER_DELIM = "---";

const splitFrontmatter = (
  content: string,
): { frontmatterText: string | null; body: string } => {
  if (!content.startsWith(FRONTMATTER_DELIM)) {
    return { frontmatterText: null, body: content };
  }

  const firstNewline = content.indexOf("\n");
  if (firstNewline === -1) {
    return { frontmatterText: null, body: content };
  }

  let lineStart = firstNewline + 1;
  while (lineStart <= content.length) {
    const nextNewline = content.indexOf("\n", lineStart);
    const lineEnd = nextNewline === -1 ? content.length : nextNewline;
    if (
      lineEnd - lineStart >= FRONTMATTER_DELIM.length &&
      content.slice(lineStart, lineEnd).trim() === FRONTMATTER_DELIM
    ) {
      if (nextNewline === -1 && lineStart === firstNewline + 1) {
        return { frontmatterText: null, body: content };
      }
      // A CRLF file leaves the `\r` of the line before the closing `---` at
      // the end of the block, where YAML would keep it in the last value.
      let fmEnd = lineStart - 1;
      if (fmEnd > firstNewline && content.charCodeAt(fmEnd - 1) === 13) {
        fmEnd -= 1;
      }
      const frontmatterText =
        fmEnd <= firstNewline + 1
          ? ""
          : content.slice(firstNewline + 1, fmEnd);
      const body = nextNewline === -1 ? "" : content.slice(nextNewline + 1);
      return { frontmatterText, body };
    }
    if (nextNewline === -1) break;
    lineStart = nextNewline + 1;
  }

  return { frontmatterText: null, body: content };
};

const NOT_SIMPLE = Symbol("not-simple");
type Scalar = string | number | boolean | null;

const CORE_SCHEMA_NON_STRING =
  /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const SIMPLE_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const PLAIN_INDICATOR_START = /^[-?:,[\]{}#&*!|>'"%@`]/;
const SIMPLE_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const UNUSUAL_CHARACTER = /[\u0000-\u001f\u007f-\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const trimSpaces = (value: string): string => value.replace(/^ +| +$/g, "");

const parseSimpleScalar = (raw: string, inFlow: boolean): Scalar | typeof NOT_SIMPLE => {
  const value = trimSpaces(raw);
  if (!value) return NOT_SIMPLE;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (SIMPLE_NUMBER.test(value)) {
    const num = Number(value);
    return Number.isFinite(num) ? num : NOT_SIMPLE;
  }
  if (CORE_SCHEMA_NON_STRING.test(value)) return NOT_SIMPLE;
  if (!inFlow && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    // JSON string escapes are a subset of YAML double-quoted escapes with the
    // same meaning; anything JSON rejects (YAML-only escapes, raw control
    // characters, text after the closing quote) goes to `yaml`.
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : NOT_SIMPLE;
    } catch {
      return NOT_SIMPLE;
    }
  }
  if (!inFlow && value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    const inner = value.slice(1, -1);
    if (inner.replace(/''/g, "").includes("'")) return NOT_SIMPLE;
    return inner.replace(/''/g, "'");
  }
  if (PLAIN_INDICATOR_START.test(value)) return NOT_SIMPLE;
  if (value.includes(": ") || value.endsWith(":") || value.includes(" #")) {
    return NOT_SIMPLE;
  }
  if (inFlow && /[:#,[\]{}"']/.test(value)) return NOT_SIMPLE;
  return value;
};

const parseSimpleFrontmatter = (
  frontmatterText: string,
): Record<string, unknown> | typeof NOT_SIMPLE => {
  const result: Record<string, unknown> = {};
  let openList: { key: string; items: Scalar[]; indent: string | null } | null = null;
  const closeList = () => {
    if (openList) {
      // `key:` with nothing under it is null in YAML, not an empty list.
      result[openList.key] = openList.items.length > 0 ? openList.items : null;
      openList = null;
    }
  };

  for (const rawLine of frontmatterText.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (UNUSUAL_CHARACTER.test(line)) return NOT_SIMPLE;
    const trimmed = trimSpaces(line);
    if (!trimmed || trimmed.startsWith("#")) continue;

    const item = /^( +)- (.*)$/.exec(line);
    if (openList && item) {
      const list: { indent: string | null; items: Scalar[] } = openList;
      // Every item at one indent: a deeper `- x` would continue the
      // previous item's plain scalar in YAML, not start a new one.
      if (list.indent !== null && list.indent !== item[1]) return NOT_SIMPLE;
      list.indent = item[1]!;
      const value = parseSimpleScalar(item[2]!, false);
      if (value === NOT_SIMPLE) return NOT_SIMPLE;
      list.items.push(value);
      continue;
    }
    if (/^\s/.test(line)) return NOT_SIMPLE;
    closeList();

    const match = /^([^:]+):(?: (.*))?$/.exec(line);
    if (!match) return NOT_SIMPLE;
    const key = trimSpaces(match[1]!);
    if (
      !SIMPLE_KEY.test(key) ||
      CORE_SCHEMA_NON_STRING.test(key) ||
      key === "__proto__" ||
      Object.prototype.hasOwnProperty.call(result, key)
    ) {
      return NOT_SIMPLE;
    }
    const rest = trimSpaces(match[2] ?? "");

    if (!rest) {
      openList = { key, items: [], indent: null };
      result[key] = null;
      continue;
    }

    if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = trimSpaces(rest.slice(1, -1));
      if (!inner) {
        result[key] = [];
        continue;
      }
      const items: Scalar[] = [];
      for (const part of inner.split(",")) {
        const value = parseSimpleScalar(part, true);
        if (value === NOT_SIMPLE) return NOT_SIMPLE;
        items.push(value);
      }
      result[key] = items;
      continue;
    }

    const scalar = parseSimpleScalar(rest, false);
    if (scalar === NOT_SIMPLE) return NOT_SIMPLE;
    result[key] = scalar;
  }

  closeList();
  return result;
};

type YamlParse = (source: string) => unknown;
let parseYaml: YamlParse | undefined;
const loadYaml = (): YamlParse => {
  if (parseYaml) return parseYaml;
  const bunYaml = (globalThis as { Bun?: { YAML?: { parse?: YamlParse } } }).Bun?.YAML?.parse;
  if (typeof bunYaml === "function") {
    parseYaml = bunYaml;
    return parseYaml;
  }
  parseYaml = (createRequire(import.meta.url)("yaml") as { parse: YamlParse }).parse;
  return parseYaml;
};

const parseFrontmatterText = (frontmatterText: string): Record<string, unknown> => {
  const simple = parseSimpleFrontmatter(frontmatterText);
  if (simple !== NOT_SIMPLE) return simple;
  try {
    const parsed = loadYaml()(frontmatterText);
    if (parsed && typeof parsed === "object") {
      return parsed as Record<string, unknown>;
    }
  } catch {
  }
  return {};
};

export const stripFrontmatter = (content: string): string =>
  splitFrontmatter(content).body;

export const extractFrontmatter = (content: string): FrontmatterParseResult => {
  const { frontmatterText, body } = splitFrontmatter(content);
  if (frontmatterText === null) {
    return { metadata: {}, body };
  }
  return { metadata: parseFrontmatterText(frontmatterText), body };
};
