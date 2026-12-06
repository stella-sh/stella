import { loadSucraseTransform } from "./sucrase-loader";
import { VIEW_LIMITS } from "./protocol";

const LEADING_IMPORTS_RE = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|import\s+(?:type\s+)?[^;'"]*?\s+from\s*["'][^"'\n]+["'];?|import\s*["'][^"'\n]+["'];?)*/u;
const DEFAULT_EXPORT_RE = /\bexports\s*\.\s*default\s*=/u;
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
  // A root expression ends the block, so the last one goes first (unindented data rows above it can't use up the tries).
  return [...unindented, ...rest, ...expressions.reverse()];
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
  const asWritten = compiles(source);
  if (asWritten === null ? /\bexport\s+default\b/u.test(source) : DEFAULT_EXPORT_RE.test(asWritten) || NAMED_ROOT_RE.test(source)) return source;
  const headLength = LEADING_IMPORTS_RE.exec(source)?.[0].length ?? 0;
  const head = source.slice(0, headLength);
  const body = source.slice(headLength);
  if (!body.trim()) return source;
  const starts = markupStarts(body);
  for (const at of starts.slice(0, MAX_TRIES)) {
    const module = asComponent(head, body, at);
    if (compiles(module) !== null) return module;
  }
  const component = asWritten === null || UNINDENTED_RETURN_RE.test(body) ? null : declaredComponent(body);
  if (component) return `${source}\nexport default ${component};\n`;
  if (TOP_RETURN_RE.test(body)) return `${head}${OPEN}${body}\n}\n`;
  return starts.length ? asComponent(head, body, starts[0]!) : source;
}

// Kept on the author's source lines so compile and runtime errors still point at them.
export function inlineViewModule(source: string): string {
  if (source.length > VIEW_LIMITS.maxSourceBytes) return source;
  const hit = cache.get(source);
  if (hit !== undefined) return hit;
  const module = wrap(source);
  cache.set(source, module);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return module;
}