// TSX/TS/JSX → the program a PsychoScript live run executes. Sucrase strips types and turns JSX
// and imports into plain calls without moving lines, so a program line maps to a source line by
// a fixed offset. It is pure JavaScript, so every device compiles its own copy in a millisecond or
// two (Bun on the desktop, Hermes on phones, a browser on the web): no build step or artifact.
import { loadSucraseTransform } from "./sucrase-loader";
import { VIEW_INTL, VIEW_RUNTIME } from "./runtime.gen";
import { VIEW_LIMITS, VIEW_MODULE_EXPORTS, VIEW_REACT_EXTRAS } from "./protocol";
import { nearIconNames, viewIconName } from "./icons";
import { CLASS_NAME_EXPORTS, CLASS_NAME_MODULES, LUCIDE_MODULES, isViewModule, lucideIconImports, viewImports } from "./imports";
import { markdownLinkProblems, viewHrefProblem } from "./links";
import { compactProgram, originalColumn, utf8Bytes, type CompactColumns } from "./compact";

export type CompiledView = {
  /** The whole program: runtime, then the view's module. */
  program: string;
  /** Program line of the view source's first line (1-based). */
  sourceLine: number;
  /** Content hash of the program, for caches. */
  hash: string;
  /** What it was compiled from, to map a program position back to the source (see `locateInSource`). */
  source: string;
  fileName: string;
  /** Lines of the view's module in the program. */
  lines: number;
  /** Text `stampHooks` inserted: [offset in the module as run, length], in order. */
  inserts: Array<[number, number]>;
  /** Length of the program before the view's module. */
  headLength: number;
  /** The imports the compiler added to the start of the view's first line (`autoImports`), "" when none. */
  prelude: string;
  /** What "@stella/view" names the view used without importing them, which the compiler imported for it. */
  autoImported: string[];
  /** UTF-8 bytes of the program before the view's module (the host's runtime): engines with `Program::with_prelude` don't count them against the program limit. */
  headBytes: number;
  /** When the view's module was compacted to fit (`COMPACT_OVER_BYTES`): the module as it was, and where each token moved. */
  compacted?: { module: string; columns: CompactColumns };
};

export type ViewCompileError = { message: string; line?: number; column?: number };

const FACTORY_PARAMS = [
  "require", "exports", "module", "console", "stella",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "requestAnimationFrame", "cancelAnimationFrame", "__h", "__F", "__hk",
].join(", ");

/** The web's globals a view has under their usual names (runtime/dialect.js `webGlobals`); its own declarations shadow them. */
const WEB_GLOBALS = ["fetch", "localStorage", "sessionStorage", "window", "navigator", "alert", "FileReader"];
const globalsLine = `var ${WEB_GLOBALS.map((name) => `${name} = __sv_main.globals.${name}`).join(", ")};\n`;
const mainLine = `return await __sv_main(__input(), function (${FACTORY_PARAMS}) {\n`;
const plainHead = `${VIEW_RUNTIME}\n${globalsLine}${mainLine}`;
const intlHead = `${VIEW_RUNTIME}\n${VIEW_INTL}\n${globalsLine}${mainLine}`;
const countNewlines = (text: string): number => {
  let n = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
};
const PLAIN_HEAD_LINES = countNewlines(plainHead);
const PLAIN_HEAD_BYTES = utf8Bytes(plainHead);
const INTL_HEAD_BYTES = utf8Bytes(intlHead);
/**
 * Phone binaries without `Program::with_prelude` (iOS 1.1.9 and older) refuse a program over 256 KiB
 * (262,144 bytes) counting the runtime. A program over this many bytes has its view's module
 * compacted (src/compact.ts: same tokens on the same lines), which keeps it under that limit when
 * the view's code is mostly comments and indentation. Newer engines allow 2 MB after the runtime.
 */
const COMPACT_OVER_BYTES = 250 * 1024;
const INTL_HEAD_LINES = countNewlines(intlHead);
/** Views that format numbers or dates get the `Intl` layer (the VM has none); the rest skip its startup cost. */
const USES_INTL_RE = /\bIntl\b|\btoLocale(?:Date|Time)?String\b/u;

const hashStep = (text: string, a = 0x811c9dc5, b = 0x01000193): [number, number] => {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return [a, b];
};
const PLAIN_HEAD_HASH = hashStep(plainHead);
const INTL_HEAD_HASH = hashStep(intlHead);
const hashTail = (headHash: readonly [number, number], tail: string): string => {
  const [a, b] = hashStep(tail, headHash[0], headHash[1]);
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
};

const cache = new Map<string, CompiledView>();

const transformOptions = (fileName: string) => ({
  transforms: (/\.jsx?$/i.test(fileName) ? ["jsx", "imports"] : ["typescript", "jsx", "imports"]) as Array<"jsx" | "imports" | "typescript">,
  jsxPragma: "__h",
  jsxFragmentPragma: "__F",
  production: true,
  disableESTransforms: true,
  filePath: fileName,
});

/** Sucrase's output for a source, or the error it stopped at (positions in `source` less a first-line `prelude`). */
function transform(source: string, fileName: string, prelude: string): { ok: true; code: string } | { ok: false; error: ViewCompileError } {
  try {
    return { ok: true, code: loadSucraseTransform()(prelude + source, transformOptions(fileName)).code };
  } catch (caught) {
    const error = caught as { message?: string; loc?: { line: number; column: number } };
    const message = (error.message ?? String(caught)).replace(/\s*\(\d+:\d+\)$/u, "");
    // Sucrase's `loc.column` already counts from 1 (its offset from the newline before the line).
    const loc = error.loc ? { line: error.loc.line, column: error.loc.line === 1 ? Math.max(1, error.loc.column - prelude.length) : error.loc.column } : null;
    return { ok: false, error: { message, ...(loc ? loc : {}) } };
  }
}

export function compileView(source: string, fileName = "view.tsx"): { ok: true; view: CompiledView } | { ok: false; error: ViewCompileError } {
  if (source.length > VIEW_LIMITS.maxSourceBytes) return { ok: false, error: { message: `The view is bigger than ${VIEW_LIMITS.maxSourceBytes / 1024} KB.` } };
  const key = fileName + "\0" + source;
  const hit = cache.get(key);
  if (hit) return { ok: true, view: hit };
  const first = transform(source, fileName, "");
  if (!first.ok) return first;
  // Names from "@stella/view" the view uses without importing them are imported for it, at the start of
  // its first line so every other line keeps its number.
  const imports = viewImports(source);
  const missing = unimportedNames(first.code, source, imports);
  const prelude = missing.names.length || missing.react ? `${missing.names.length ? `import { ${missing.names.join(", ")} } from "@stella/view"; ` : ""}${missing.react ? `import * as React from "@stella/view"; ` : ""}` : "";
  const out = prelude ? transform(source, fileName, prelude) : first;
  if (!out.ok) return out;
  const stamped = stampHooks(out.code);
  const usesIntl = USES_INTL_RE.test(source);
  const head = usesIntl ? intlHead : plainHead;
  // The tail tells the runtime which lucide-react icons the view imports and the catalog name of each (the VM has no Proxy to answer any name).
  const meta = { lucide: Object.fromEntries(lucideIconImports(source, imports).map((icon) => [icon.name, viewIconName(icon.name) ?? icon.name])) };
  const after = `\n}, ${JSON.stringify(meta)});\n`;
  let module = stamped.code;
  let compacted: CompiledView["compacted"];
  if ((usesIntl ? INTL_HEAD_BYTES : PLAIN_HEAD_BYTES) + utf8Bytes(module) + after.length > COMPACT_OVER_BYTES) {
    try {
      const small = compactProgram(module, fileName);
      compacted = { module, columns: small.columns };
      module = small.code;
    } catch {
      // Sucrase's own output always tokenizes; if it ever didn't, the view runs as it was.
    }
  }
  const tail = module + after;
  const program = head + tail;
  const view: CompiledView = {
    program,
    sourceLine: (usesIntl ? INTL_HEAD_LINES : PLAIN_HEAD_LINES) + 1,
    hash: hashTail(usesIntl ? INTL_HEAD_HASH : PLAIN_HEAD_HASH, tail),
    source,
    fileName,
    lines: countNewlines(stamped.code) + 1,
    inserts: stamped.inserts,
    headLength: head.length,
    prelude,
    autoImported: [...missing.names, ...(missing.react ? ["React"] : [])],
    headBytes: usesIntl ? INTL_HEAD_BYTES : PLAIN_HEAD_BYTES,
    ...(compacted ? { compacted } : {}),
  };
  cache.set(key, view);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return { ok: true, view };
}

/** Kit names that are also the language's own globals. */
const LANGUAGE_NAMES = new Set(["Map"]);
const AUTO_IMPORTABLE = [...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS].filter((name) => name !== "stella" && name !== "h");
const AUTO_IMPORTABLE_SET = new Set<string>(AUTO_IMPORTABLE);
const LITERALS_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/gu;
const USED_IDENT_RE = /__h\(\s*([A-Za-z_$][\w$]*)\s*[,)]|(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(|(?<![\w$.])(React)\s*\./gu;
const escapeRe = (name: string) => name.replace(/[$]/gu, "\\$");

/**
 * "@stella/view" exports the view calls or renders without importing them (and whether it reaches
 * for `React.` without importing React). Sucrase turns imported names into `_view.Name`, so in its
 * output a bare call `Name(` or element `__h(Name` is a name the view never imported. A name the view
 * declares or imports itself anywhere is left alone, so the compiler never takes over a view's own
 * `Row`; one only a function's parameter names is safe, as Sucrase leaves shadowed names as they are.
 */
function unimportedNames(code: string, source: string, imports = viewImports(source)): { names: string[]; react: boolean } {
  const plain = code.replace(LITERALS_RE, '""');
  const imported = new Set<string>();
  for (const imp of imports) {
    for (const spec of imp.named) imported.add(spec.local);
    if (imp.whole) imported.add(imp.whole);
  }
  const used = new Set<string>();
  let usesReact = false;
  USED_IDENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = USED_IDENT_RE.exec(plain)) !== null) {
    if (match[1]) {
      if (AUTO_IMPORTABLE_SET.has(match[1]) && !imported.has(match[1])) used.add(match[1]);
    } else if (match[2]) {
      // `Map(` alone is the language's Map (`new Map()`): only `<Map>` is the kit's.
      if (!LANGUAGE_NAMES.has(match[2]) && AUTO_IMPORTABLE_SET.has(match[2]) && !imported.has(match[2])) used.add(match[2]);
    } else if (match[3]) {
      if (!imported.has("React")) usesReact = true;
    }
  }
  if (used.size === 0 && !usesReact) return { names: [], react: false };
  const declared = (n: string) =>
    new RegExp(`(?:function\\*?|class|const|let|var|enum)\\s+${escapeRe(n)}(?![\\w$])`, "u").test(source) ||
    new RegExp(`(?:const|let|var)\\s*[{[][^;=]*(?:^|[^\\w$.:])${escapeRe(n)}(?![\\w$])(?!\\s*:)[^;=]*[}\\]]\\s*=`, "u").test(source);
  const names: string[] = [];
  if (used.size > 0) {
    for (const name of AUTO_IMPORTABLE) {
      if (used.has(name) && !declared(name)) names.push(name);
    }
  }
  const react = usesReact && !declared("React");
  return { names, react };
}

/** Offsets in `code` that sit inside a string, template or comment. */
function literalRanges(code: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    const start = i;
    if (c === "/" && code[i + 1] === "/") {
      i = code.indexOf("\n", i);
      if (i < 0) i = code.length;
    } else if (c === "/" && code[i + 1] === "*") {
      i = code.indexOf("*/", i + 2);
      i = i < 0 ? code.length : i + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < code.length && code[i] !== c) i += code[i] === "\\" ? 2 : 1;
      i++;
    } else {
      i++;
      continue;
    }
    ranges.push([start, i]);
  }
  return ranges;
}

/** The text inside the parentheses that open at `open`, or null past a short limit. */
function argsAt(code: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < code.length && i < open + 240; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return null;
}

const STATE_HOOK_RE = /\b(_[\w$]*(?:\.default)?)\.(useState|useReducer)(\.call\(void 0,\s*|\()/gu;
const BINDING_RE = /(?:const|let|var)\s+(?:\[\s*)?([A-Za-z_$][\w$]*)[^=;\n]*=\s*$/u;

/**
 * Stamps every useState/useReducer call with a signature, its binding and initial value, so a
 * hot swap carries state to the same hook even when the agent adds, removes or reorders hooks
 * (React Fast Refresh does the same). Runs on Sucrase's output, where imported hooks have one
 * shape and JSX text is already in strings, and never adds a line.
 */
function stampHooks(code: string): { code: string; inserts: Array<[number, number]> } {
  if (code.indexOf("useState") < 0 && code.indexOf("useReducer") < 0) return { code, inserts: [] };
  const literals = literalRanges(code);
  let litIdx = 0;
  const inLiteral = (at: number) => {
    while (litIdx < literals.length && literals[litIdx]![1] <= at) litIdx++;
    return litIdx < literals.length && at >= literals[litIdx]![0];
  };
  const inserts: Array<[number, number]> = [];
  let shift = 0;
  const out = code.replace(STATE_HOOK_RE, (whole, mod: string, name: string, open: string, at: number) => {
    if (inLiteral(at)) return whole;
    const lineStart = code.lastIndexOf("\n", at) + 1;
    const binding = BINDING_RE.exec(code.slice(lineStart, at))?.[1] ?? "";
    const paren = at + mod.length + 1 + name.length + (open.startsWith(".call") ? 5 : 0);
    const args = argsAt(code, paren);
    const initial = (args ?? "").replace(/^void 0,\s*/u, "").replace(/\s+/gu, " ").trim();
    const key = JSON.stringify(`${binding}(${initial})`);
    // `X.useState(` becomes `(__hk(key), X.useState)(`: text before the callee and a `)` after it.
    const prefix = `(__hk(${key}), `;
    inserts.push([at + shift, prefix.length]);
    inserts.push([at + shift + prefix.length + mod.length + 1 + name.length, 1]);
    shift += prefix.length + 1;
    return `${prefix}${mod}.${name})${open.startsWith(".call") ? open : "("}`;
  });
  return { code: out, inserts };
}

export type SourcePosition = { line: number; column: number };

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Sucrase's source map, per line of its output: [output column, source column] pairs, 0-based. */
function decodeLines(mappings: string): Array<Array<[number, number]>> {
  const lines: Array<Array<[number, number]>> = [];
  let sourceColumn = 0;
  for (const line of mappings.split(";")) {
    const segments: Array<[number, number]> = [];
    let column = 0;
    for (const segment of line.split(",")) {
      if (!segment) continue;
      const fields: number[] = [];
      let value = 0;
      let bits = 0;
      for (const char of segment) {
        const digit = BASE64.indexOf(char);
        value += (digit & 31) << bits;
        if (digit & 32) bits += 5;
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          bits = 0;
        }
      }
      column += fields[0] ?? 0;
      if (fields.length >= 4) {
        sourceColumn += fields[3]!;
        segments.push([column, sourceColumn]);
      }
    }
    lines.push(segments);
  }
  return lines;
}

const maps = new WeakMap<CompiledView, { code: string; lines: Array<Array<[number, number]>> } | null>();

/** Sucrase's output and its map for a view, made only when a position needs mapping. */
function mapOf(view: CompiledView) {
  let map = maps.get(view);
  if (map === undefined) {
    try {
      const result = loadSucraseTransform()(view.prelude + view.source, { ...transformOptions(view.fileName), sourceMapOptions: { compiledFilename: "view.js" } });
      map = { code: result.code, lines: decodeLines(result.sourceMap?.mappings ?? "") };
    } catch {
      map = null;
    }
    maps.set(view, map);
  }
  return map;
}

/**
 * Where a program position (1-based line and column, as PsychoScript reports them) is in the
 * view's own source: back over the hook stamps, then through Sucrase's map. Null for a position in
 * the runtime rather than the view.
 */
export function locateInSource(view: CompiledView, programLine: number, programColumn: number): SourcePosition | null {
  const line = programLine - view.sourceLine;
  if (line < 0 || line >= view.lines) return null;
  const map = mapOf(view);
  if (!map) return { line: line + 1, column: programColumn };
  // The stamped module's offset of the position, then Sucrase's offset of it.
  const stampedLines = moduleLineStarts(view);
  const column0 = Math.max(0, programColumn - 1);
  let offset = (stampedLines[line] ?? 0) + (view.compacted ? originalColumn(view.compacted.columns[line], column0) : column0);
  let back = 0;
  for (const [at, length] of view.inserts) {
    if (offset >= at + length) back += length;
    else if (offset >= at) {
      offset = at;
      break;
    } else break;
  }
  offset -= back;
  const lineStart = map.code.lastIndexOf("\n", offset - 1) + 1;
  const column = offset - lineStart;
  const segments = map.lines[line] ?? [];
  let best: [number, number] | null = null;
  for (const segment of segments) {
    if (segment[0] > column) break;
    best = segment;
  }
  const sourceLine = view.source.split("\n")[line] ?? "";
  // Sucrase mapped into the source with the compiler's imports on its first line.
  const mapped = (best ? best[1] + (column - best[0]) : column) - (line === 0 ? view.prelude.length : 0);
  return { line: line + 1, column: Math.max(1, Math.min(mapped + 1, sourceLine.length + 1)) };
}

const lineStarts = new WeakMap<CompiledView, number[]>();
/** Offsets of each line of the view's module as it runs (Sucrase's output plus the hook stamps), before any compacting. */
function moduleLineStarts(view: CompiledView): number[] {
  let starts = lineStarts.get(view);
  if (!starts) {
    const module = view.compacted?.module ?? view.program.slice(view.headLength);
    starts = [0];
    for (let i = 0; i < module.length && starts.length <= view.lines; i++) if (module.charCodeAt(i) === 10) starts.push(i + 1);
    lineStarts.set(view, starts);
  }
  return starts;
}

const where = (p: SourcePosition) => `(line ${p.line}, col ${p.column})`;

/** A problem's message with where it is in the view: "… at line 10, col 59." */
export const withPosition = (message: string, line: number, column?: number): string =>
  `${message.replace(/[.\s]+$/u, "")} at line ${line}${column ? `, col ${column}` : ""}.`;

/** Rewrites `(line N, col M)` positions in a PsychoScript message to the view source's. */
export function sourcePositions(message: string, view: CompiledView): string {
  return message.replace(/\(line (\d+), col (\d+)\)/gu, (whole, line: string, col: string) => {
    const p = locateInSource(view, Number(line), Number(col));
    return p ? where(p) : whole;
  });
}

/** The innermost frame of an error's `stack` that is in the view's own source. */
export function stackPosition(stack: string, view: CompiledView): SourcePosition | null {
  for (const match of stack.matchAll(/<program>:(\d+):(\d+)/gu)) {
    const p = locateInSource(view, Number(match[1]), Number(match[2]));
    if (p) return p;
  }
  return null;
}

/** A program error's message with where in the view it happened, and that position. */
export function describeError(message: string, stack: string | undefined, view: CompiledView): { message: string; position: SourcePosition | null } {
  const mapped = sourcePositions(message, view);
  const own = /\(line (\d+), col (\d+)\)/u.exec(mapped);
  if (own && mapped !== message) return { message: mapped, position: { line: Number(own[1]), column: Number(own[2]) } };
  const position = stack ? stackPosition(stack, view) : null;
  // A position of the runtime's own (the line count past the view) says nothing to the author.
  const text = own && mapped === message ? mapped.replace(/\s*\(line \d+, col \d+\)/u, "") : mapped;
  return { message: position ? withPosition(text, position.line, position.column) : text, position };
}

const KNOWN = new Set<string>([...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS]);
/** Type-only names, fine to import: TypeScript erases them. */
const TYPE_NAMES_RE =
  /^(Key|Child|Element|Component|HostComponent|Color|Size|Scale|Space|Padding|IconName|BoxProps|DragEvent|TextStyle|Option|TableColumn|ChartType|DateString|DateRange|LatLng|MapMarker|MapRegion|MapProps|Paint|TextPaint|Graphics|PointerEvent|Context|FetchInit|FetchResponse|PickedFile|ReactNode|ReactElement|FC|FunctionComponent|ComponentType|ComponentProps|PropsWithChildren|CSSProperties|Dispatch|SetStateAction|MutableRefObject|RefObject|Ref|ChangeEvent|MouseEvent|FormEvent|KeyboardEvent|SyntheticEvent|HTMLAttributes|ButtonHTMLAttributes|InputHTMLAttributes|JSX)$/u;

/**
 * Problems a device would only find when it runs the view: imports from modules a view can't have,
 * names "@stella/view" doesn't export, lucide-react icons the catalog lacks, and no root component.
 * Cheap enough for an agent tool to run on every write, where TypeScript isn't available.
 */
export function lintView(source: string): ViewCompileError[] {
  const problems: ViewCompileError[] = [];
  const imports = viewImports(source);
  for (const imp of imports) {
    if (!isViewModule(imp.from)) {
      problems.push({ message: `A view can import only "@stella/view" (it imports "${imp.from}").`, line: imp.line });
      continue;
    }
    if (imp.typeOnly) continue;
    for (const spec of imp.named) {
      if (spec.typeOnly) continue;
      if (CLASS_NAME_MODULES.has(imp.from)) {
        if (!CLASS_NAME_EXPORTS.has(spec.name)) problems.push({ message: `"${imp.from}" gives views only cn, clsx, twMerge and twJoin (it imports "${spec.name}").`, line: imp.line });
        continue;
      }
      if (LUCIDE_MODULES.has(imp.from) || KNOWN.has(spec.name) || TYPE_NAMES_RE.test(spec.name)) continue;
      problems.push({ message: `"${imp.from}" has no export named "${spec.name}".`, line: imp.line });
    }
  }
  for (const icon of lucideIconImports(source, imports)) {
    if (viewIconName(icon.name)) continue;
    const near = nearIconNames(icon.name);
    problems.push({ message: `lucide-react has no icon "${icon.name}"${near.length ? `; close names: ${near.join(", ")}` : ""}.`, line: icon.line });
  }
  // The views interpreter has no globalThis (it fails only when that line runs, often in a press handler).
  if (source.indexOf("globalThis") >= 0) {
    source.split("\n").forEach((text, i) => {
      if (text.indexOf("globalThis") < 0) return;
      const code = text.replace(/\/\/.*$/u, "").replace(/(["'`])(?:\\.|(?!\1).)*\1/gu, "");
      if (/(?<![\w$.])globalThis\b/u.test(code)) problems.push({ message: "Views have no globalThis: use stella, fetch and the other globals by name (e.g. `await stella.helper()`).", line: i + 1 });
    });
  }
  problems.push(...linkProblems(source));
  if (!/export\s+default\b/u.test(source) && !/export\s+(?:async\s+)?(?:function|const|let|class)\s+[A-Z]/u.test(source)) {
    problems.push({ message: "A view must `export default` its root component." });
  }
  return problems;
}

// A literal JSX `href` (`href="…"`, `href={"…"}`, a template with no ${}) or a Markdown link a view
// can't open would paint as a link and do nothing when pressed: refuse it at save time.
const LITERAL_HREF = /(?<=\s)(?<!(?:const|let|var)\s+)href=\s*(?:"([^"\n]*)"|'([^'\n]*)'|\{\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`$]*)`)\s*\})/gu;

function linkProblems(source: string): ViewCompileError[] {
  const out: ViewCompileError[] = [];
  const lineAt = (at: number) => countNewlines(source.slice(0, at)) + 1;
  if (source.indexOf("href") >= 0) {
    for (const match of source.matchAll(LITERAL_HREF)) {
      const href = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";
      const problem = viewHrefProblem(href);
      if (problem) out.push({ message: problem, line: lineAt(match.index!) });
    }
  }
  for (const problem of markdownLinkProblems(source)) out.push({ message: problem.message, line: lineAt(problem.at) });
  return out;
}
