import { loadSucraseTransform } from "./sucrase-loader";

const HAS_ROOT_RE = /export\s+default\b|export\s+(?:async\s+)?(?:function|const|let|class)\s+[A-Z]/u;
const LEADING_IMPORTS_RE = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|import\s+(?:type\s+)?[^;'"]*?\s+from\s*["'][^"'\n]+["'];?|import\s*["'][^"'\n]+["'];?)*/u;
const OPEN = "export default function App() { ";

const parses = (module: string): boolean => {
  try {
    loadSucraseTransform()(module, { transforms: ["typescript", "jsx", "imports"], jsxPragma: "__h", jsxFragmentPragma: "__F", production: true, disableESTransforms: true });
    return true;
  } catch {
    return false;
  }
};

const markupStarts = (body: string): number[] => {
  const starts: number[] = [];
  let at = 0;
  for (const line of body.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (line.trimStart().startsWith("<")) starts.push(at + indent);
    at += line.length + 1;
  }
  return starts;
};

const asComponent = (head: string, body: string, at: number): string => {
  const markup = body.slice(at).replace(/[\s;]+$/u, "");
  return `${head}${OPEN}${body.slice(0, at)}return (<>${markup}</>);\n}\n`;
};

// Kept on the author's source lines so compile and runtime errors still point at them.
export function inlineViewModule(source: string): string {
  if (HAS_ROOT_RE.test(source)) return source;
  const headLength = LEADING_IMPORTS_RE.exec(source)?.[0].length ?? 0;
  const head = source.slice(0, headLength);
  const body = source.slice(headLength);
  if (!body.trim()) return source;
  const starts = markupStarts(body);
  for (const at of starts) {
    const module = asComponent(head, body, at);
    if (parses(module)) return module;
  }
  const statements = `${head}${OPEN}${body}\n}\n`;
  if (starts.length === 0 || parses(statements)) return statements;
  return asComponent(head, body, starts[0]!);
}