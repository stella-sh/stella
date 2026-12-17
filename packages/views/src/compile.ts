import { VIEW_CARD_MAX_SOURCE_BYTES } from "@stella/contracts/view-card";
import { hasRuneGameDirective, isRuneGameSource, isRuneViewSource, runeGameBundle } from "./rune-source";
import { viewSourceHash } from "./paths";
import { inlineViewModule } from "./shorthand";
import { unpackGame } from "./game-pack";
import { RUNE_ALLOWED_PROPS, RUNE_REQUIRED_PROPS, RUNE_TAGS, runePropTypes } from "./rune-contract";
import { loadSucraseParse, loadSucraseTransform } from "./sucrase-loader";
import { markRowSites } from "./rows";
import { VIEW_RUNE_TOKENS, VIEW_RUNE_RUNTIME, VIEW_INTL_HEAD, VIEW_INTL_HEAD_MEASURE, VIEW_PLAIN_HEAD, VIEW_PLAIN_HEAD_MEASURE } from "./runtime.gen";
import { countNewlines, hashStep, utf8Length } from "./head-measure";
import { VIEW_LIMITS, VIEW_MODULE_EXPORTS, VIEW_REACT_EXTRAS } from "./protocol";
import { nearIconNames, viewIconName, VIEW_ICONS } from "./icons";
import { CLASS_NAME_EXPORTS, CLASS_NAME_MODULES, LUCIDE_MODULES, isViewModule, lucideIconImports, viewImports } from "./imports";
import { markdownLinkProblems, viewHrefProblem } from "./links";

export { isRuneGameSource, isRuneViewSource, runeGameBundle };

export type CompiledView = {
  program: string;
  sourceLine: number;
  hash: string;
  source: string;
  fileName: string;
  lines: number;
  inserts: Array<[number, number]>;
  headLength: number;
  headBytes: number;
  headKey: string;
  prelude: string;
  autoImported: string[];
};

export type ViewCompileError = { message: string; line?: number; column?: number };

const plainHead = VIEW_PLAIN_HEAD;
const intlHead = VIEW_INTL_HEAD;
const overBytes = (text: string, max: number): boolean => text.length > max || (text.length * 3 > max && utf8Length(text) > max);
const PLAIN_HEAD_BYTES = VIEW_PLAIN_HEAD_MEASURE.bytes;
const INTL_HEAD_BYTES = VIEW_INTL_HEAD_MEASURE.bytes;
const PLAIN_HEAD_LINES = VIEW_PLAIN_HEAD_MEASURE.lines;
const INTL_HEAD_LINES = VIEW_INTL_HEAD_MEASURE.lines;
const USES_INTL_RE = /\bIntl\b|\btoLocale(?:Date|Time)?String\b/u;

const PLAIN_HEAD_HASH = VIEW_PLAIN_HEAD_MEASURE.hash;
const INTL_HEAD_HASH = VIEW_INTL_HEAD_MEASURE.hash;
const headKeyOf = (hash: readonly [number, number], bytes: number): string => `${(hash[0] >>> 0).toString(36)}${(hash[1] >>> 0).toString(36)}-${bytes}`;
const PLAIN_HEAD_KEY = headKeyOf(PLAIN_HEAD_HASH, PLAIN_HEAD_BYTES);
const INTL_HEAD_KEY = headKeyOf(INTL_HEAD_HASH, INTL_HEAD_BYTES);
export type ViewHead = { key: string; text: string; bytes: number };
export const VIEW_HEADS: readonly ViewHead[] = [
  { key: PLAIN_HEAD_KEY, text: plainHead, bytes: PLAIN_HEAD_BYTES },
  { key: INTL_HEAD_KEY, text: intlHead, bytes: INTL_HEAD_BYTES },
];
export const VIEW_HEAD_PROBE = "}, {});\n";
const hashTail = (headHash: readonly [number, number], tail: string): string => {
  const [a, b] = hashStep(tail, headHash[0], headHash[1]);
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
};

const cache = new Map<string, CompiledView>();

export type ViewCompileStore = {
  read(fileName: string, source: string, variant: string): string | null;
  write(fileName: string, source: string, variant: string, record: string): void;
};
let store: ViewCompileStore | null = null;
export function setViewCompileStore(next: ViewCompileStore | null): void {
  store = next;
}

type StoredView = { v: 1; fileName: string; source: string; variant: string; tail: string; intl: boolean; lines: number; inserts: Array<[number, number]>; prelude: string; autoImported: string[] };

function viewOf(source: string, fileName: string, usesIntl: boolean, tail: string, parts: { lines: number; inserts: Array<[number, number]>; prelude: string; autoImported: string[] }): CompiledView {
  return {
    program: (usesIntl ? intlHead : plainHead) + tail,
    sourceLine: (usesIntl ? INTL_HEAD_LINES : PLAIN_HEAD_LINES) + 1,
    hash: hashTail(usesIntl ? INTL_HEAD_HASH : PLAIN_HEAD_HASH, tail),
    source,
    fileName,
    lines: parts.lines,
    inserts: parts.inserts,
    headLength: (usesIntl ? intlHead : plainHead).length,
    headBytes: usesIntl ? INTL_HEAD_BYTES : PLAIN_HEAD_BYTES,
    headKey: usesIntl ? INTL_HEAD_KEY : PLAIN_HEAD_KEY,
    prelude: parts.prelude,
    autoImported: parts.autoImported,
  };
}

function storedView(text: string | null, source: string, fileName: string, variant: string): CompiledView | null {
  if (!text) return null;
  try {
    const r = JSON.parse(text) as Partial<StoredView>;
    const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every((s) => typeof s === "string");
    const pairs = (list: unknown): list is Array<[number, number]> => Array.isArray(list) && list.every((p) => Array.isArray(p) && p.length === 2 && Number.isInteger(p[0]) && Number.isInteger(p[1]));
    if (r.v !== 1 || r.source !== source || r.fileName !== fileName || r.variant !== variant || typeof r.tail !== "string" || typeof r.intl !== "boolean") return null;
    if (typeof r.lines !== "number" || typeof r.prelude !== "string" || !pairs(r.inserts) || !strings(r.autoImported)) return null;
    if (r.intl !== USES_INTL_RE.test(source) || overBytes(r.tail, VIEW_LIMITS.maxProgramBytes)) return null;
    return viewOf(source, fileName, r.intl, r.tail, { lines: r.lines, inserts: r.inserts, prelude: r.prelude, autoImported: r.autoImported });
  } catch {
    return null;
  }
}

const transformOptions = (fileName: string, rune = false, game = false) => ({
  transforms: (game ? ["typescript"] : rune ? ["typescript", "jsx"] : /\.jsx?$/i.test(fileName) ? ["jsx", "imports"] : ["typescript", "jsx", "imports"]) as Array<"jsx" | "imports" | "typescript">,
  jsxPragma: rune ? "__rune_jsx" : "__h",
  jsxFragmentPragma: rune ? "__rune_frag" : "__F",
  production: true,
  disableESTransforms: true,
  filePath: fileName,
});

function transform(source: string, fileName: string, prelude: string, rune = false, playback = false): { ok: true; code: string } | { ok: false; error: ViewCompileError } {
  try {
    const game = rune && isRuneGameSource(source);
    if (game) {
      if (overBytes(source, VIEW_CARD_MAX_SOURCE_BYTES)) return { ok: false, error: { message: "Keep a synced Rune game under 256 KiB. Bundle and compress it, or pin a desktop game in Drive." } };
      const code = unpackGame(source);
      const packed = code !== source;
      if (packed && overBytes(code, VIEW_LIMITS.maxSourceBytes)) return { ok: false, error: { message: "A Rune game must fit in 1 MiB after decompression." } };
      // Packed games are already JS. Parse once at save, not on the phone's UI thread
      // on every open. Only the sandboxed player evaluates the resulting module.
      const error = packed && playback ? null : runeGameProblem(code, !packed);
      if (error) return { ok: false, error };
      if (packed) return { ok: true, code };
    } else if (rune) {
      const error = runeSourceProblem(source);
      if (error) return { ok: false, error };
    }
    return { ok: true, code: loadSucraseTransform()(prelude + source, transformOptions(fileName, rune, game)).code };
  } catch (caught) {
    const error = caught as { message?: string; loc?: { line: number; column: number } };
    const message = (error.message ?? String(caught)).replace(/\s*\(\d+:\d+\)$/u, "");
    // Sucrase's `loc.column` already counts from 1 (its offset from the newline before the line).
    const loc = error.loc ? { line: error.loc.line, column: error.loc.line === 1 ? Math.max(1, error.loc.column - prelude.length) : error.loc.column } : null;
    return { ok: false, error: { message, ...(loc ? loc : {}) } };
  }
}

/** Check a self-contained CommonJS module without evaluating author code here
 * or confusing bundled library strings for imports. */
function runeGameProblem(source: string, typescript: boolean): ViewCompileError | null {
  const { tokens } = loadSucraseParse()(source, false, typescript, false);
  const text = (i: number) => tokens[i] ? source.slice(tokens[i]!.start, tokens[i]!.end) : "";
  let exportsObject: number | null = null;
  let hasPlay = false;
  for (let i = 0; i < tokens.length; i++) {
    const { type, identifierRole, contextId } = tokens[i]!;
    const word = text(i);
    if (type === VIEW_RUNE_TOKENS._import || type === VIEW_RUNE_TOKENS._export || (word === "require" && identifierRole === 0 && text(i + 1) === "(")) {
      return { line: countNewlines(source.slice(0, tokens[i]!.start)) + 1, message: "A Rune game has no runtime imports. Bundle dependencies inline and use module.exports." };
    }
    if (word === "module" && identifierRole === 0 && text(i + 1) === "." && text(i + 2) === "exports") {
      if (text(i + 3) === "=" && text(i + 4) === "{") exportsObject = tokens[i + 4]!.contextId;
      if (text(i + 3) === "." && text(i + 4) === "play" && text(i + 5) === "=") hasPlay = true;
    } else if (exportsObject != null && contextId === exportsObject && (word === "play" || word === '"play"' || word === "'play'")) {
      hasPlay = true;
    }
  }
  return hasPlay ? null : { message: "A Rune game needs module.exports = { play({canvas, hud, stella}) { … } }." };
}

/** Check the real tokens, not text that might be in comments, strings or JSX children. */
function runeSourceProblem(source: string): ViewCompileError | null {
  const types = VIEW_RUNE_TOKENS;
  const { tokens } = loadSucraseParse()(source, true, true, false);
  const text = (i: number) => tokens[i] ? source.slice(tokens[i]!.start, tokens[i]!.end) : "";
  const problem = (i: number, message: string) => ({ line: countNewlines(source.slice(0, tokens[i]!.start)) + 1, message });
  const tags: { tag: string; needed: string[] }[] = [];
  let hasExports = false;
  let hasRender = false;
  for (let i = 0; i < tokens.length; i++) {
    const { type, identifierRole } = tokens[i]!;
    const word = text(i);
    if (type === types.jsxTagStart) {
      const tag = text(i + 1);
      const intrinsic = /^[a-z]/u.test(tag) && text(i + 2) !== ".";
      if (intrinsic && !RUNE_TAGS.includes(tag)) return problem(i, `Rune has no <${tag}>. Use ${RUNE_TAGS.join(", ")}.`);
      tags.push({ tag: intrinsic ? tag : "", needed: intrinsic ? RUNE_REQUIRED_PROPS[tag] ?? [] : [] });
    } else if (type === types.jsxTagEnd) {
      const entry = tags.pop();
      if (entry?.needed.length) return problem(i, `Rune <${entry.tag}> needs ${entry.needed.join(", ")}.`);
    } else if (type === types.jsxName) {
      const entry = tags[tags.length - 1];
      if (!entry?.tag || identifierRole !== 10 /* object key */) continue;
      if (!Object.prototype.hasOwnProperty.call(runePropTypes(entry.tag), word)) return problem(i, `Rune <${entry.tag}> has no portable prop "${word}".`);
      if (entry.needed.length) entry.needed = entry.needed.filter((name) => name !== word);
      if (entry.tag === "icon" && word === "name") {
        const value = text(i + 2) === "{" ? i + 3 : i + 2;
        if (tokens[value]?.type === types.string && (value === i + 2 || text(value + 1) === "}")) {
          const icon = text(value).slice(1, -1);
          if (!Object.prototype.hasOwnProperty.call(VIEW_ICONS, icon)) {
            const near = nearIconNames(icon);
            return problem(i, `Use an exact Lucide icon name instead of "${icon}"${near.length ? ` (try ${near.join(", ")})` : ""}.`);
          }
        }
      }
    } else if (word === "..." && tags.length) {
      tags[tags.length - 1]!.needed = []; // A spread may supply the required props.
    } else if (type === types._import || type === types._export) {
      return problem(i, 'Use require("@rune/ui"), require("@stella/view") and module.exports, not import/export.');
    } else if (word === "require" && identifierRole === 0 && text(i + 1) === "(") {
      if (!/^(?:"@(?:rune\/ui|stella\/view)"|'@(?:rune\/ui|stella\/view)')$/u.test(text(i + 2)) || text(i + 3) !== ")") {
        return problem(i, 'A Rune view can require only "@rune/ui" and "@stella/view".');
      }
    } else if (word === "module" && text(i + 1) === "." && text(i + 2) === "exports") {
      hasExports = true;
    } else if (word === "render" || word === '"render"' || word === "'render'") {
      hasRender = true;
    }
  }
  if (!hasExports || !hasRender) return { message: "A Rune view needs module.exports = { render(view) { … } }." };
  return null;
}

export function compileRuneViewSource(source: string, options?: { playback?: boolean }): { ok: true; code: string } | { ok: false; error: ViewCompileError } {
  if (!isRuneViewSource(source)) return { ok: false, error: { line: 1, message: "Start a Rune view with // @stella/rune 1." } };
  if (overBytes(source, VIEW_LIMITS.maxSourceBytes)) return { ok: false, error: { message: `The view is bigger than ${VIEW_LIMITS.maxSourceBytes / 1024} KB.` } };
  if (hasRuneGameDirective(source) && !isRuneGameSource(source) && !runeGameBundle(source)) {
    return { ok: false, error: { line: 2, message: "Use // @rune/game, // @rune/game gzip or // @rune/game sha256:<64 hex digits> stella://drive/Games/Game.js with a non-hidden JS file and a Rune cover." } };
  }
  const result = transform(source, "view.tsx", "", true, options?.playback);
  if (result.ok && overBytes(result.code, VIEW_LIMITS.maxProgramBytes)) return { ok: false, error: { message: "The compiled Rune view is too large." } };
  return result;
}

// Keep the legacy kit's cached VM head intact. Only a Rune view has the adapter
// in its tail, and the author's source starts on the same line as in init.js.
const RUNE_FACTORY = "function __sv_rune_module(require, module, exports, __rune_jsx, __rune_frag, setTimeout, setInterval) {";
const RUNE_SUFFIX = `\n}\n${VIEW_RUNE_RUNTIME}\nmodule.exports.default = __sv_rune(require("@stella/view"), __sv_rune_module, ${JSON.stringify(RUNE_ALLOWED_PROPS)});\n}, { rune: true });\n`;

/** Replies are always portable trees. Check before shorthand rewrites line two. */
export function compileInlineView(source: string, fileName: string): ReturnType<typeof compileView> {
  if (hasRuneGameDirective(source)) return { ok: false, error: { line: 2, message: "Rune games belong in a saved View or App, not a reply block." } };
  return compileView(inlineViewModule(source), fileName);
}

export function compileView(source: string, fileName = "view.tsx"): { ok: true; view: CompiledView } | { ok: false; error: ViewCompileError } {
  if (overBytes(source, VIEW_LIMITS.maxSourceBytes)) return { ok: false, error: { message: `The view is bigger than ${VIEW_LIMITS.maxSourceBytes / 1024} KB.` } };
  const key = fileName + "\0" + source;
  const hit = cache.get(key);
  if (hit) return { ok: true, view: hit };
  // Games are direct modules on every platform. No portable VM head, JSX factory or hooks.
  if (isRuneGameSource(source)) {
    const out = compileRuneViewSource(source);
    if (!out.ok) return out;
    const view: CompiledView = {
      source, fileName, program: out.code, hash: viewSourceHash(out.code),
      sourceLine: 1, lines: countNewlines(out.code) + 1, inserts: [],
      headLength: 0, headBytes: 0, headKey: "", prelude: "", autoImported: [],
    };
    remember(key, view);
    return { ok: true, view };
  }
  const variant = isRuneViewSource(source) ? "rune" : rowSitesOn() ? "rows" : "plain";
  const kept = store ? storedView(store.read(fileName, source, variant), source, fileName, variant) : null;
  if (kept) {
    remember(key, kept);
    return { ok: true, view: kept };
  }
  if (variant === "rune") {
    const out = compileRuneViewSource(source);
    if (!out.ok) return out;
    return finish(RUNE_FACTORY + out.code + RUNE_SUFFIX, { lines: countNewlines(out.code) + 1, inserts: [[0, RUNE_FACTORY.length]], prelude: "", autoImported: [] });
  }
  const first = transform(source, fileName, "");
  if (!first.ok) return first;
  const imports = viewImports(source);
  const missing = unimportedNames(first.code, source, imports);
  const prelude = missing.names.length || missing.react ? `${missing.names.length ? `import { ${missing.names.join(", ")} } from "@stella/view"; ` : ""}${missing.react ? `import * as React from "@stella/view"; ` : ""}` : "";
  const out = prelude ? transform(source, fileName, prelude) : first;
  if (!out.ok) return out;
  const hooked = stampHooks(out.code);
  const rows = variant === "rows" ? markRowSites(hooked.code) : null;
  const stamped = rows ? composeInserts(hooked.inserts, rows) : hooked;
  const meta = { lucide: Object.fromEntries(lucideIconImports(source, imports).map((icon) => [icon.name, viewIconName(icon.name) ?? icon.name])) };
  const tail = `${stamped.code}\n}, ${JSON.stringify(meta)});\n`;
  const parts = { lines: countNewlines(stamped.code) + 1, inserts: stamped.inserts, prelude, autoImported: [...missing.names, ...(missing.react ? ["React"] : [])] };
  return finish(tail, parts);

  function finish(tail: string, parts: Pick<StoredView, "lines" | "inserts" | "prelude" | "autoImported">): ReturnType<typeof compileView> {
    if (overBytes(tail, VIEW_LIMITS.maxProgramBytes)) return { ok: false, error: { message: `The view compiles to more than ${VIEW_LIMITS.maxProgramBytes / (1024 * 1024)} MB.` } };
    const usesIntl = USES_INTL_RE.test(source);
    const view = viewOf(source, fileName, usesIntl, tail, parts);
    remember(key, view);
    if (store) {
      const record: StoredView = { v: 1, fileName, source, variant, tail, intl: usesIntl, ...parts };
      store.write(fileName, source, variant, JSON.stringify(record));
    }
    return { ok: true, view };
  }
}

function remember(key: string, view: CompiledView) {
  cache.set(key, view);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
}

const LANGUAGE_NAMES = new Set(["Map"]);
const AUTO_IMPORTABLE = [...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS].filter((name) => name !== "stella" && name !== "h");
const AUTO_IMPORTABLE_SET = new Set<string>(AUTO_IMPORTABLE);
const LITERALS_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/gu;
const USED_IDENT_RE = /__h\(\s*([A-Za-z_$][\w$]*)\s*[,)]|(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(|(?<![\w$.])(React)\s*\./gu;
const escapeRe = (name: string) => name.replace(/[$]/gu, "\\$");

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

function mapOf(view: CompiledView) {
  let map = maps.get(view);
  if (map === undefined) {
    try {
      const result = loadSucraseTransform()(view.prelude + view.source, { ...transformOptions(view.fileName, isRuneViewSource(view.source), isRuneGameSource(view.source)), sourceMapOptions: { compiledFilename: "view.js" } });
      map = { code: result.code, lines: decodeLines(result.sourceMap?.mappings ?? "") };
    } catch {
      map = null;
    }
    maps.set(view, map);
  }
  return map;
}

export function locateInSource(view: CompiledView, programLine: number, programColumn: number): SourcePosition | null {
  const line = programLine - view.sourceLine;
  if (line < 0 || line >= view.lines) return null;
  const map = mapOf(view);
  if (!map) return { line: line + 1, column: programColumn };
  const stampedLines = moduleLineStarts(view);
  let offset = (stampedLines[line] ?? 0) + Math.max(0, programColumn - 1);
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
  const mapped = (best ? best[1] + (column - best[0]) : column) - (line === 0 ? view.prelude.length : 0);
  return { line: line + 1, column: Math.max(1, Math.min(mapped + 1, sourceLine.length + 1)) };
}

const lineStarts = new WeakMap<CompiledView, number[]>();
function moduleLineStarts(view: CompiledView): number[] {
  let starts = lineStarts.get(view);
  if (!starts) {
    const module = view.program.slice(view.headLength);
    starts = [0];
    for (let i = 0; i < module.length && starts.length <= view.lines; i++) if (module.charCodeAt(i) === 10) starts.push(i + 1);
    lineStarts.set(view, starts);
  }
  return starts;
}

const where = (p: SourcePosition) => `(line ${p.line}, col ${p.column})`;

export const withPosition = (message: string, line: number, column?: number): string =>
  `${message.replace(/[.\s]+$/u, "")} at line ${line}${column ? `, col ${column}` : ""}.`;

export function sourcePositions(message: string, view: CompiledView): string {
  return message.replace(/\(line (\d+), col (\d+)\)/gu, (whole, line: string, col: string) => {
    const p = locateInSource(view, Number(line), Number(col));
    return p ? where(p) : whole;
  });
}

export function stackPosition(stack: string, view: CompiledView): SourcePosition | null {
  for (const match of stack.matchAll(/<program>:(\d+):(\d+)/gu)) {
    const p = locateInSource(view, Number(match[1]), Number(match[2]));
    if (p) return p;
  }
  return null;
}

export function describeError(message: string, stack: string | undefined, view: CompiledView): { message: string; position: SourcePosition | null } {
  const mapped = sourcePositions(message, view);
  const own = /\(line (\d+), col (\d+)\)/u.exec(mapped);
  if (own && mapped !== message) return { message: mapped, position: { line: Number(own[1]), column: Number(own[2]) } };
  const position = stack ? stackPosition(stack, view) : null;
  const text = own && mapped === message ? mapped.replace(/\s*\(line \d+, col \d+\)/u, "") : mapped;
  return { message: position ? withPosition(text, position.line, position.column) : text, position };
}

const KNOWN = new Set<string>([...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS]);
const TYPE_NAMES_RE =
  /^(Key|Child|Element|Component|HostComponent|Color|Size|Scale|Space|Padding|IconName|BoxProps|DragEvent|TextStyle|Option|TableColumn|ChartType|DateString|DateRange|LatLng|MapMarker|MapRegion|MapProps|Paint|TextPaint|Graphics|PointerEvent|Context|FetchInit|FetchResponse|PickedFile|ReactNode|ReactElement|FC|FunctionComponent|ComponentType|ComponentProps|PropsWithChildren|CSSProperties|Dispatch|SetStateAction|MutableRefObject|RefObject|Ref|ChangeEvent|MouseEvent|FormEvent|KeyboardEvent|SyntheticEvent|HTMLAttributes|ButtonHTMLAttributes|InputHTMLAttributes|JSX)$/u;

export function lintView(source: string): ViewCompileError[] {
  // Rune checks its own module shape, tags and props during compilation.
  if (isRuneViewSource(source)) return [];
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

const rowSitesOn = (): boolean => typeof process === "undefined" || process.env?.STELLA_VIEWS_ROWS !== "0";

function composeInserts(first: Array<[number, number]>, second: { code: string; inserts: Array<[number, number]> }): { code: string; inserts: Array<[number, number]> } {
  if (second.inserts.length === 0) return { code: second.code, inserts: first };
  const out: Array<[number, number]> = [];
  let j = 0;
  let shift = 0;
  for (const [at, length] of first) {
    while (j < second.inserts.length && second.inserts[j]![0] - shift <= at) {
      out.push(second.inserts[j]!);
      shift += second.inserts[j]![1];
      j++;
    }
    out.push([at + shift, length]);
  }
  for (; j < second.inserts.length; j++) out.push(second.inserts[j]!);
  return { code: second.code, inserts: out };
}
