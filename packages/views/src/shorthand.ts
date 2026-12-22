import { isRuneViewSource } from "./rune-source";
import { loadSucraseTransform } from "./sucrase-loader";
import { VIEW_LIMITS } from "./protocol";

const LEADING_IMPORTS_RE = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|import\s+(?:type\s+)?[^;'"]*?\s+from\s*["'][^"'\n]+["'];?|import\s*["'][^"'\n]+["'];?)*/u;
const DEFAULT_EXPORT_RE = /\bexports\s*\.\s*default\s*=/u;
const SOURCE_DEFAULT_EXPORT_RE = /(?:^|[\n;])\s*export\s+default\b/u;
const NAMED_ROOT_RE = /export\s+(?:async\s+)?(?:function|const|let|class)\s+[A-Z]/u;
const TOP_RETURN_RE = /(?:^|[\n;{}])\s*return\b/u;
const MARKUP_START_RE = /(?:^|\n|;)[ \t]*(\(\s*)?</gu;
// A root written as one JSX expression (`{list.map(…)}`, `{on ? <A /> : <B />}`) starts an unindented line with "{".
const EXPRESSION_START_RE = /(?:^|\n)\{/gu;
// A whole component written without `export default`: `function App() {…}` or `const App = () => …`.
// Only function-like declarations with a component-style name, so a `const TITLE = "…"` is never taken for one.
const COMPONENT_DECL_RE = /(?:^|\n)(?:export\s+)?(?:(?:async\s+)?function\s*\*?\s+([A-Z][a-z]\w*)|class\s+([A-Z][a-z]\w*)|(?:const|let|var)\s+([A-Z][a-z]\w*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=\n]+)?=>|[\w$]+\s*=>|(?:React\.)?(?:memo|forwardRef)\s*\())/gu;
const UNINDENTED_RETURN_RE = /(?:^|\n)return\b/u;
const OPEN = "export default function App() { ";
const MAX_TRIES = 6;
const CACHE_MAX = 64;

const cache = new Map<string, string>();

const compiles = (module: string): string | null => {
  try {
    return loadSucraseTransform()(module, { transforms: ["typescript", "jsx", "imports"], jsxPragma: "__h", jsxFragmentPragma: "__F", production: true, disableESTransforms: true }).code;
  } catch {
    return null;
  }
};

/**
 * Single-pass O(N) scan of top-level statements in `body` to locate the exact
 * offset where trailing JSX markup (`<Tag`, `(<Tag`, or `{expr}`) starts,
 * avoiding 2-7 speculative Sucrase parses.
 */
function findTopLevelMarkupStart(body: string): number {
  const n = body.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let atStmt = true;

  const skipWsAndComments = (pos: number): number => {
    while (pos < n) {
      const c = body.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        pos++;
        continue;
      }
      if (c === 47 && pos + 1 < n) {
        const next = body.charCodeAt(pos + 1);
        if (next === 47) {
          pos += 2;
          while (pos < n && body.charCodeAt(pos) !== 10) pos++;
          continue;
        }
        if (next === 42) {
          pos += 2;
          while (pos + 1 < n && !(body.charCodeAt(pos) === 42 && body.charCodeAt(pos + 1) === 47)) pos++;
          pos = Math.min(n, pos + 2);
          continue;
        }
      }
      break;
    }
    return pos;
  };

  const looksLikeJsxOpen = (pos: number): boolean => {
    if (pos >= n || body.charCodeAt(pos) !== 60 /* < */) return false;
    const next = pos + 1 < n ? body.charCodeAt(pos + 1) : 0;
    // <> fragment or <TagName
    return next === 62 || (next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 95 || next === 36;
  };

  /** Where the regular expression that opens at `pos` ends, or -1 when nothing closes it on its line. */
  const regexEnd = (pos: number): number => {
    let inClass = false;
    for (let at = pos + 1; at < n; at++) {
      const ch = body.charCodeAt(at);
      if (ch === 10) return -1;
      if (ch === 92) at++;
      else if (ch === 91) inClass = true;
      else if (ch === 93) inClass = false;
      else if (ch === 47 && !inClass) return at + 1;
    }
    return -1;
  };

  let lastExprCandidate = -1;

  while (i < n) {
    if (brace === 0 && paren === 0 && bracket === 0 && atStmt) {
      const p = skipWsAndComments(i);
      if (p >= n) break;
      i = p;
      const ch = body.charCodeAt(i);
      if (looksLikeJsxOpen(i)) return i;
      if (ch === 40 /* ( */) {
        const inner = skipWsAndComments(i + 1);
        if (looksLikeJsxOpen(inner)) return i;
      }
      if (ch === 123 /* { */ && (i === 0 || body.charCodeAt(i - 1) === 10)) {
        lastExprCandidate = i;
      }
      atStmt = false;
    }

    const c = body.charCodeAt(i);
    // Strings
    if (c === 34 || c === 39) {
      const q = c;
      i++;
      while (i < n) {
        const sc = body.charCodeAt(i++);
        if (sc === 92) {
          i++;
          continue;
        }
        if (sc === q) break;
      }
      continue;
    }
    // Template literals (track nested ${...})
    if (c === 96) {
      i++;
      while (i < n) {
        const tc = body.charCodeAt(i++);
        if (tc === 92) {
          i++;
          continue;
        }
        if (tc === 96) break;
        if (tc === 36 && i < n && body.charCodeAt(i) === 123) {
          i++;
          let td = 1;
          while (i < n && td > 0) {
            const ic = body.charCodeAt(i++);
            if (ic === 123) td++;
            else if (ic === 125) td--;
            else if (ic === 34 || ic === 39) {
              const q = ic;
              while (i < n) {
                const sc = body.charCodeAt(i++);
                if (sc === 92) i++;
                else if (sc === q) break;
              }
            }
          }
        }
      }
      continue;
    }
    // Comments
    if (c === 47 && i + 1 < n) {
      const next = body.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < n && body.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < n && !(body.charCodeAt(i) === 42 && body.charCodeAt(i + 1) === 47)) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      // A regular expression: a slash where a value starts. Its quotes and brackets are its own.
      if (next !== 62 && next !== 32 && /(?:^|[=(,:;[!&|?{}+\-*%~^]|\breturn|\btypeof)$/u.test(body.slice(Math.max(0, i - 24), i).trimEnd())) {
        const end = regexEnd(i);
        if (end > 0) {
          i = end;
          continue;
        }
      }
    }

    if (c === 123) brace++;
    else if (c === 125) {
      if (brace > 0) brace--;
      if (brace === 0 && paren === 0 && bracket === 0) atStmt = true;
    } else if (c === 40) paren++;
    else if (c === 41) {
      if (paren > 0) paren--;
    } else if (c === 91) bracket++;
    else if (c === 93) {
      if (bracket > 0) bracket--;
    } else if ((c === 59 || c === 10) && brace === 0 && paren === 0 && bracket === 0) {
      atStmt = true;
    }
    i++;
  }
  return lastExprCandidate;
}

const markupStarts = (body: string): number[] => {
  const unindented: number[] = [];
  const rest: number[] = [];
  MARKUP_START_RE.lastIndex = 0;
  for (let match = MARKUP_START_RE.exec(body); match; match = MARKUP_START_RE.exec(body)) {
    const at = match.index + match[0].length - 1 - (match[1]?.length ?? 0);
    const lineStart = body.lastIndexOf("\n", at - 1) + 1;
    (at === lineStart ? unindented : rest).push(at);
  }
  const expressions: number[] = [];
  EXPRESSION_START_RE.lastIndex = 0;
  for (let match = EXPRESSION_START_RE.exec(body); match; match = EXPRESSION_START_RE.exec(body)) expressions.push(match.index + match[0].length - 1);
  return [...unindented, ...expressions.reverse(), ...rest];
};

const declaredComponent = (body: string): string | null => {
  const names = [...body.matchAll(COMPONENT_DECL_RE)].map((match) => (match[1] ?? match[2] ?? match[3])!);
  return names.includes("App") ? "App" : (names.at(-1) ?? null);
};

const asComponent = (head: string, body: string, at: number): string => {
  const markup = body.slice(at).replace(/[\s;]+$/u, "");
  const returned = markup.startsWith("(") ? markup : `<>${markup}</>`;
  return `${head}${OPEN}${body.slice(0, at)}return (${returned});\n}\n`;
};

function wrap(source: string): string {
  // Fast path: full modules with `export default` or named exported component need 0 Sucrase parses here.
  if (SOURCE_DEFAULT_EXPORT_RE.test(source) || NAMED_ROOT_RE.test(source)) return source;

  const headLength = LEADING_IMPORTS_RE.exec(source)?.[0].length ?? 0;
  const head = source.slice(0, headLength);
  const body = source.slice(headLength);
  if (!body.trim()) return source;

  // Single-pass top-level JSX split point: succeeds on the very first Sucrase parse for shorthand views.
  const directAt = findTopLevelMarkupStart(body);
  if (directAt >= 0) {
    const module = asComponent(head, body, directAt);
    if (compiles(module) !== null) return module;
  }

  // Fallback for component declarations (`function App() {...}`) or non-standard exports / top-level returns.
  const asWritten = compiles(source);
  if (asWritten !== null && DEFAULT_EXPORT_RE.test(asWritten)) return source;

  const starts = markupStarts(body);
  for (const at of starts.slice(0, MAX_TRIES)) {
    if (at === directAt) continue;
    const module = asComponent(head, body, at);
    if (compiles(module) !== null) return module;
  }
  const component = asWritten === null || UNINDENTED_RETURN_RE.test(body) ? null : declaredComponent(body);
  if (component) return `${source}\nexport default ${component};\n`;
  if (TOP_RETURN_RE.test(body)) return `${head}${OPEN}${body}\n}\n`;
  return starts.length ? asComponent(head, body, starts[0]!) : source;
}

// An inline Rune snippet is the body of render, not another language. Keep its
// line numbers, support a regular full module too, and don't guess from tags:
// an old answer might have its own component named Slider (or any other name).
function inlineRuneModule(source: string): string {
  if (DEFAULT_EXPORT_RE.test(source) || /\bmodule\s*\.\s*exports\s*=/u.test(source)) return source;
  const first = source.indexOf("\n");
  if (first < 0) return source;
  const body = source.slice(first + 1);
  const at = findTopLevelMarkupStart(body);
  // A snippet may also end in a direct return, like a saved Rune render.
  const render = at < 0 ? body : `${body.slice(0, at)}return (${body.slice(at).replace(/[;\s]+$/u, "")});`;
  return `${source.slice(0, first + 1)}const ui=require("@rune/ui"),stella=require("@stella/view");module.exports={render(view){${render}\n}};`;
}
// Kept on the author's source lines so compile and runtime errors still point at them.
export function inlineViewModule(source: string): string {
  if (source.length > VIEW_LIMITS.maxSourceBytes) return source;
  const hit = cache.get(source);
  if (hit !== undefined) return hit;
  const module = isRuneViewSource(source) ? inlineRuneModule(source) : wrap(source);
  cache.set(source, module);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return module;
}
