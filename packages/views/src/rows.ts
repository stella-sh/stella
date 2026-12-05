import { loadSucraseParse } from "./sucrase-loader";
import { VIEW_NODE_TYPES } from "./protocol";

export type RowSites = { code: string; inserts: Array<[number, number]>; sites: number; skipped: Record<string, number> };

type Token = { type: number; start: number; end: number; identifierRole: number | null | undefined };
type Scope = { startTokenIndex: number; endTokenIndex: number; isFunctionScope: boolean };

const ROLE_ACCESS = 0;
const ROLE_EXPORT_ACCESS = 1;
const ROLE_TOP = 2;
const ROLE_FN = 3;
const ROLE_BLOCK = 4;
const ROLE_SHORT_TOP = 5;
const ROLE_SHORT_FN = 6;
const ROLE_SHORT_BLOCK = 7;
const ROLE_SHORTHAND = 8;
const ROLE_OBJECT_KEY = 10;

const isDecl = (role: number | null | undefined) =>
  role === ROLE_TOP || role === ROLE_FN || role === ROLE_BLOCK || role === ROLE_SHORT_TOP || role === ROLE_SHORT_FN || role === ROLE_SHORT_BLOCK;
const isAccess = (role: number | null | undefined) => role === ROLE_ACCESS || role === ROLE_EXPORT_ACCESS || role === ROLE_SHORTHAND;

const PURE_GLOBALS = new Set([
  "undefined", "NaN", "Infinity", "Math", "JSON", "String", "Number", "Boolean", "Array", "Object", "Symbol", "BigInt",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI",
  "RegExp", "Error", "TypeError", "RangeError", "Intl", "Set", "Map", "WeakMap", "WeakSet",
]);
const FRAME_NAMES = new Set(["__h", "__F", "__hk", "__sv_rows", "require", "exports", "module"]);
const SAFE_KIT = new Set(["Fragment", "createElement", "h", "moveItem"]);
const BUILTIN_METHODS = new Set([
  "map", "filter", "find", "findIndex", "findLast", "findLastIndex", "some", "every", "reduce", "reduceRight", "includes", "indexOf", "lastIndexOf",
  "join", "slice", "concat", "flat", "flatMap", "at", "keys", "values", "entries", "get", "has", "toString", "toFixed", "toPrecision",
  "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "startsWith", "endsWith", "padStart", "padEnd",
  "charAt", "charCodeAt", "codePointAt", "substring", "substr", "repeat", "localeCompare", "toLocaleString", "match", "test", "search", "normalize",
  "max", "min", "abs", "round", "floor", "ceil", "sqrt", "pow", "sign", "trunc", "log", "log10", "log2", "exp", "hypot", "sin", "cos", "atan2",
  "stringify", "parse", "isArray", "isInteger", "isFinite", "isNaN", "fromEntries", "assign", "freeze",
]);
const MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin", "add", "set", "delete", "clear"]);
const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);
const BANNED_WORDS = new Set(["this", "arguments", "await", "yield", "delete", "super", "eval", "debugger"]);
const KIT_HOSTS = new Set<string>(VIEW_NODE_TYPES);
const HANDLER_RE = /^on[A-Z]/u;
const HOOK_RE = /^use[A-Z]/u;
const NAMESPACE_RE = /^_(?:view|react|jsxRuntime)\d*$/u;

class Unfit extends Error {}

export function markRowSites(code: string): RowSites {
  const none: RowSites = { code, inserts: [], sites: 0, skipped: {} };
  if (code.indexOf(".map(") < 0) return none;
  let file: { tokens: Token[]; scopes: Scope[] };
  try {
    file = loadSucraseParse()(code, false, false, false) as unknown as { tokens: Token[]; scopes: Scope[] };
  } catch {
    return none;
  }
  const { tokens, scopes } = file;
  const text = (i: number) => (i >= 0 && i < tokens.length ? code.slice(tokens[i]!.start, tokens[i]!.end) : "");

  const inner = new Int32Array(tokens.length).fill(-1);
  const innerFn = new Int32Array(tokens.length).fill(-1);
  const order = scopes.map((_, i) => i).sort((a, b) => (scopes[b]!.endTokenIndex - scopes[b]!.startTokenIndex) - (scopes[a]!.endTokenIndex - scopes[a]!.startTokenIndex));
  for (const si of order) {
    const s = scopes[si]!;
    for (let k = s.startTokenIndex; k < s.endTokenIndex && k < tokens.length; k++) {
      inner[k] = si;
      if (s.isFunctionScope) innerFn[k] = si;
    }
  }
  const contains = (si: number, k: number) => si < 0 || (scopes[si]!.startTokenIndex <= k && k < scopes[si]!.endTokenIndex);

  const decls = new Map<string, Array<{ tok: number; scope: number }>>();
  for (let k = 0; k < tokens.length; k++) {
    const role = tokens[k]!.identifierRole;
    if (!isDecl(role)) continue;
    const scope = role === ROLE_TOP || role === ROLE_SHORT_TOP ? -1 : role === ROLE_BLOCK || role === ROLE_SHORT_BLOCK ? inner[k]! : innerFn[k]!;
    const name = text(k);
    const list = decls.get(name);
    if (list) list.push({ tok: k, scope });
    else decls.set(name, [{ tok: k, scope }]);
  }
  const resolve = (name: string, k: number): { tok: number; scope: number } | null => {
    const list = decls.get(name);
    if (!list) return null;
    let best: { tok: number; scope: number } | null = null;
    let bestSize = Infinity;
    for (const d of list) {
      if (!contains(d.scope, k)) continue;
      const size = d.scope < 0 ? Number.MAX_SAFE_INTEGER : scopes[d.scope]!.endTokenIndex - scopes[d.scope]!.startTokenIndex;
      if (size < bestSize) {
        best = d;
        bestSize = size;
      }
    }
    return best;
  };
  const scopeStarting = (k: number) => {
    let found = -1;
    for (let si = 0; si < scopes.length; si++) {
      const s = scopes[si]!;
      if (s.isFunctionScope && s.startTokenIndex === k && (found < 0 || s.endTokenIndex > scopes[found]!.endTokenIndex)) found = si;
    }
    return found;
  };
  const functionAt = (k: number): { start: number; end: number; scope: number; params: number } | null => {
    if (text(k) === "async") return null;
    if (text(k) === "function") {
      let p = k + 1;
      if (text(p) === "*") return null;
      if (text(p) !== "(") p++;
      const si = scopeStarting(p);
      return si < 0 ? null : { start: k, end: scopes[si]!.endTokenIndex, scope: si, params: p };
    }
    if (text(k) === "(" || (tokens[k]!.identifierRole === ROLE_FN && text(k + 1) === "=>")) {
      const si = scopeStarting(k);
      if (si < 0) return null;
      let depth = 0;
      let arrow = -1;
      for (let j = k; j < scopes[si]!.endTokenIndex; j++) {
        const t = text(j);
        if (t === "(" || t === "[" || t === "{") depth++;
        else if (t === ")" || t === "]" || t === "}") depth--;
        if (depth === 0 && text(j + 1) === "=>") {
          arrow = j + 1;
          break;
        }
        if (depth === 0 && j > k) break;
      }
      if (text(k) !== "(" && text(k + 1) === "=>") arrow = k + 1;
      return arrow < 0 ? null : { start: k, end: scopes[si]!.endTokenIndex, scope: si, params: k };
    }
    return null;
  };
  const paramCount = (fn: { start: number; params: number }) => {
    if (text(fn.params) !== "(") return 1;
    let depth = 0;
    let count = 0;
    let any = false;
    for (let j = fn.params; j < tokens.length; j++) {
      const t = text(j);
      if (t === "(" || t === "[" || t === "{") {
        if (depth === 1) any = true;
        depth++;
      } else if (t === ")" || t === "]" || t === "}") {
        depth--;
        if (depth === 0) return any ? count + 1 : 0;
      } else if (depth === 1) {
        if (t === "...") return -1;
        if (t === ",") count++;
        else any = true;
      }
    }
    return -1;
  };
  const openerOf = (close: number) => {
    let depth = 0;
    for (let j = close; j >= 0; j--) {
      const t = text(j);
      if (t === ")" || t === "]" || t === "}") depth++;
      else if (t === "(" || t === "[" || t === "{") {
        depth--;
        if (depth === 0) return j;
      }
    }
    return -1;
  };
  const chainRoot = (k: number) => {
    let j = k;
    for (;;) {
      const t = text(j);
      if (t === "]" || t === ")") {
        const o = openerOf(j);
        if (o <= 0) return -1;
        j = o - 1;
        if (text(j) === "?.") j--;
        continue;
      }
      if (tokens[j] && tokens[j]!.identifierRole === null && (text(j - 1) === "." || text(j - 1) === "?.")) {
        j -= 2;
        continue;
      }
      return j;
    }
  };
  const enclosingBrace = (k: number) => {
    let depth = 0;
    for (let j = k - 1; j >= 0; j--) {
      const t = text(j);
      if (t === ")" || t === "]" || t === "}") depth++;
      else if (t === "(" || t === "[" || t === "{") {
        if (depth === 0) return t === "{" ? j : -1;
        depth--;
      }
    }
    return -1;
  };
  const kitProps = (ob: number) =>
    text(ob - 1) === "," && KIT_HOSTS.has(text(ob - 2)) && text(ob - 3) === "." && NAMESPACE_RE.test(text(ob - 4)) && text(ob - 5) === "(" && text(ob - 6) === "__h";
  const handlerValue = (v: number) => {
    if (text(v - 1) !== ":" || tokens[v - 2]?.identifierRole !== ROLE_OBJECT_KEY || !HANDLER_RE.test(text(v - 2))) return false;
    const ob = enclosingBrace(v - 2);
    return ob >= 0 && kitProps(ob);
  };

  const reads = (start: number, end: number, out: Map<string, { tok: number; scope: number } | null>, depth: number, seen: Set<number>) => {
    if (depth > 6) throw new Unfit("deep");
    const lazyEnd = new Map<number, number>();
    for (let k = start + 1; k < end; k++) {
      if (!handlerValue(k)) continue;
      const fn = functionAt(k);
      if (fn) lazyEnd.set(k, fn.end);
      else if (isAccess(tokens[k]!.identifierRole) && (text(k + 1) === "," || text(k + 1) === "}")) {
        const d = resolve(text(k), k);
        if (d !== null && declaredFunction(d.tok)) lazyEnd.set(k, k + 1);
      }
    }
    if (lazyEnd.size > 0) for (let k = start; k < end; k++) if (text(k) === "let" || text(k) === "var") throw new Unfit("let");
    for (let k = start; k < end; k++) {
      const skipTo = lazyEnd.get(k);
      if (skipTo !== undefined) {
        k = skipTo - 1;
        continue;
      }
      const tok = tokens[k]!;
      const t = text(k);
      const member = text(k - 1) === "." || text(k - 1) === "?.";
      if (BANNED_WORDS.has(t) && tok.identifierRole !== ROLE_OBJECT_KEY && !member) throw new Unfit(t);
      if (HOOK_RE.test(t) && tok.identifierRole !== ROLE_OBJECT_KEY) throw new Unfit("hook");
      if (ASSIGN_OPS.has(t)) {
        const before = k - 1;
        const plainName = (tokens[before]!.identifierRole !== null && tokens[before]!.identifierRole !== undefined) && text(before - 1) !== "." && text(before - 1) !== "?.";
        if (plainName && (isDecl(tokens[before]!.identifierRole) || ownAt(text(before), before, start, end))) continue;
        if (t === "=" && (text(before) === "}" || text(before) === "]")) {
          const o = openerOf(before);
          let declares = o >= 0;
          for (let j = o; declares && j < before; j++) if (isAccess(tokens[j]!.identifierRole)) declares = false;
          if (declares && (text(o - 1) === "const" || text(o - 1) === "let" || text(o - 1) === "var" || text(o - 1) === "(" || text(o - 1) === ",")) continue;
        }
        throw new Unfit("writes");
      }
      if (t === "++" || t === "--") {
        const prev = k - 1;
        const next = k + 1;
        const postfix = tokens[prev] && isAccess(tokens[prev]!.identifierRole) && text(prev - 1) !== "." && text(prev - 1) !== "?.";
        const prefix = tokens[next] && isAccess(tokens[next]!.identifierRole) && text(next + 1) !== "." && text(next + 1) !== "[" && text(next + 1) !== "?.";
        if (postfix && ownAt(text(prev), prev, start, end)) continue;
        if (prefix && ownAt(text(next), next, start, end)) continue;
        throw new Unfit("writes");
      }
      if (MUTATORS.has(t) && member && text(k + 1) === "(") {
        const root = k - 2;
        const d = isAccess(tokens[root]!.identifierRole) ? resolve(text(root), root) : null;
        if (d && d.tok >= start && d.tok < end && text(d.tok - 1) === "const" && text(d.tok + 1) === "=" && ((text(d.tok + 2) === "[" && text(d.tok + 3) === "]") || (text(d.tok + 2) === "{" && text(d.tok + 3) === "}") || text(d.tok + 2) === "new")) continue;
        throw new Unfit("mutates");
      }
      if (!isAccess(tok.identifierRole)) continue;
      if (FRAME_NAMES.has(t)) continue;
      if (ownAt(t, k, start, end)) continue;
      const d = resolve(t, k);
      if (d === null) {
        if (!PURE_GLOBALS.has(t)) throw new Unfit("global " + t);
        if (t === "Math" && (text(k + 1) !== "." || text(k + 2) === "random")) throw new Unfit("random");
        continue;
      }
      if (NAMESPACE_RE.test(t)) {
        if (text(k + 1) !== "." || !(KIT_HOSTS.has(text(k + 2)) || SAFE_KIT.has(text(k + 2)))) throw new Unfit("kit " + text(k + 2));
        continue;
      }
      if (/^_interop/u.test(t) || /^_[a-z]+\d*$/u.test(t) && text(k + 1) === "." && decls.get(t)?.every((x) => x.scope < 0)) continue;
      const fn = declaredFunction(d.tok);
      if (fn) {
        if (seen.has(d.tok)) continue;
        seen.add(d.tok);
        reads(fn.start, fn.end, out, depth + 1, seen);
        continue;
      }
      if (text(k + 1) === "(") throw new Unfit("calls " + t);
      for (let j = k + 1; text(j) === "." || text(j) === "?."; j += 2) {
        if (text(j + 2) === "(" && !BUILTIN_METHODS.has(text(j + 1))) throw new Unfit("calls ." + text(j + 1));
        if (text(j + 2) === "[") break;
      }
      if (out.has(t)) {
        if (out.get(t)?.tok !== d.tok) throw new Unfit("shadowed " + t);
        continue;
      }
      out.set(t, d);
    }
  };  const isChainEnd = (k: number) => {
    const o = openerOf(k);
    const t = text(o - 1);
    return o > 0 && (tokens[o - 1]!.identifierRole !== undefined && tokens[o - 1]!.identifierRole !== null || t === ")" || t === "]");
  };
  const ownAt = (name: string, k: number, start: number, end: number) => {
    const d = resolve(name, k);
    return d !== null && d.tok >= start && d.tok < end;
  };
  const declaredFunction = (tok: number): { start: number; end: number } | null => {
    if (text(tok - 1) === "function") {
      const fn = functionAt(tok - 1);
      return fn && text(fn.params) === "(" ? fn : null;
    }
    if (text(tok - 1) === "const" && text(tok + 1) === "=") {
      const fn = functionAt(tok + 2);
      if (fn && (text(fn.end) === ";" || text(fn.end) === "," || fn.end >= tokens.length || tokens[fn.end]!.start > code.lastIndexOf("\n", tokens[fn.end]!.start))) return fn;
    }
    return null;
  };

  const inserts: Array<[number, number, string]> = [];
  const skipped: Record<string, number> = {};
  let sites = 0;
  for (let m = 2; m < tokens.length - 2; m++) {
    if (text(m) !== "map" || (text(m - 1) !== "." && text(m - 1) !== "?.") || text(m + 1) !== "(") continue;
    const fn = functionAt(m + 2);
    if (!fn || text(fn.end) !== ")") continue;
    let makes = false;
    for (let k = fn.start; k < fn.end && !makes; k++) makes = text(k) === "__h" && text(k + 1) === "(";
    if (!makes) continue;
    const params = paramCount(fn);
    if (params < 0 || params > 2) {
      skipped.params = (skipped.params ?? 0) + 1;
      continue;
    }
    const captured = new Map<string, { tok: number; scope: number } | null>();
    try {
      reads(fn.start, fn.end, captured, 0, new Set());
      for (const [name, d] of captured) {
        if (!d || d.tok > m || resolve(name, m)?.tok !== d.tok) throw new Unfit("binding " + name);
      }
    } catch (error) {
      if (!(error instanceof Unfit)) throw error;
      const why = error.message.split(" ")[0]!;
      skipped[why] = (skipped[why] ?? 0) + 1;
      continue;
    }
    const site = sites++;
    inserts.push([tokens[fn.start]!.start, 0, "__sv_rows("]);
    inserts.push([tokens[fn.end - 1]!.end, 0, `, ${captured.size ? `() => [${[...captured.keys()].join(", ")}]` : "null"}, ${site})`]);
  }
  if (sites === 0) return { ...none, skipped };
  inserts.sort((a, b) => a[0] - b[0]);
  let out = "";
  let last = 0;
  const placed: Array<[number, number]> = [];
  for (const [at, , text_] of inserts) {
    out += code.slice(last, at);
    placed.push([out.length, text_.length]);
    out += text_;
    last = at;
  }
  out += code.slice(last);
  return { code: out, inserts: placed, sites, skipped };
}