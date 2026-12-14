import { VIEW_RUNE_TOKENS as TokenType } from "./runtime.gen";
import { loadSucraseParse } from "./sucrase-loader";

// Half-open token ranges in Sucrase's *output*. Never move any author code out
// of the map callback: only the literal tree and reads of the snapshot go in
// the builder. In particular, a handler is a fresh value, not a cached closure.
type Span = [number, number];
const INTRINSICS = new Set(["row", "col", "box", "spacer", "text", "icon", "glass"]);
const VARIABLE_HEIGHT = new Set(["grow", "shrink", "minH", "maxH", "m", "my", "mt", "mb", "pin", "aspect"]);
const breaks = (s: string) => s.replace(/[^\r\n\u2028\u2029]/gu, "");

export function lowerRuneRows(code: string): string {
  if (!code.includes("scrollY") || !code.includes("map")) return code;
  try {
    return lower(code);
  } catch {
    // This is an optional optimization, never a second source validator.
    return code;
  }
}

function lower(code: string): string {
  const { tokens } = loadSucraseParse()(code, false, false, false);
  // Template chunks are data, even if they contain just a comma or brace.
  const t = tokens.map(tok => tok.type === TokenType.template ? "" : code.slice(tok.start, tok.end));
  const mate = new Int32Array(t.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const word = t[i]!;
    // The builder must call the intrinsic factory, never a local binding.
    if (word === "__stellaRows" || word === "eval" || word === "with" ||
        (tokens[i]!.type === TokenType.name && word.includes("\\")) ||
        (word === "__rune_jsx" && (tokens[i]!.identifierRole !== 0 || t[i - 1] === "new" || t[i + 1] !== "("))) return code;
    if (word === "(" || word === "[" || word === "{" || word === "${") stack.push(i);
    if (word === ")" || word === "]" || word === "}") {
      const j = stack.pop();
      if (j === undefined) return code;
      mate[i] = j;
      mate[j] = i;
    }
  }
  if (stack.length) return code;

  function parts(open: number): Span[] {
    const spans: Span[] = [];
    const end = mate[open]!;
    let start = open + 1;
    for (let i = start; i < end; i++) {
      if (mate[i]! > i) i = mate[i]!;
      else if (t[i] === ",") {
        spans.push([start, i]);
        start = i + 1;
      }
    }
    if (start < end) spans.push([start, end]);
    return spans;
  }
  function unwrap([a, b]: Span): Span {
    while (t[a] === "(" && mate[a] === b - 1) { a++; b--; }
    return [a, b];
  }
  function props([a, b]: Span) {
    const out = new Map<string, Span>();
    if (t[a] === "null" && b === a + 1) return out;
    if (t[a] !== "{" || mate[a] !== b - 1) return null;
    for (const [k, end] of parts(a)) {
      const key = t[k]!;
      if (tokens[k]!.type !== TokenType.name || tokens[k]!.identifierRole !== 10 || t[k + 1] !== ":" || k + 2 >= end ||
          key === "__proto__" || out.has(key)) return null;
      out.set(key, [k + 2, end]);
    }
    return out;
  }
  const single = (s?: Span) => s && s[1] === s[0] + 1 ? t[s[0]] : undefined;
  const number = (s?: Span) => s && tokens[s[0]]!.type === TokenType.num ? Number(single(s)) : NaN;
  const string = (s?: Span) => s && tokens[s[0]]!.type === TokenType.string ? single(s)?.slice(1, -1) : undefined;
  const isMap = (i: number) => t[i] === "map" && t[i + 1] === "(" && (t[i - 1] === "." || t[i - 1] === "?.");

  // Only a single synchronous arrow result. Block bodies may bind local
  // values first; Sucrase marks the end of each initializer (including ASI).
  function result([a, b]: Span): Span | null {
    const arrow = t[a] === "(" ? mate[a]! + 1 : a + 1;
    if (t[arrow] !== "=>") return null;
    const params: Span[] = t[a] === "(" ? parts(a) : [[a, a + 1]];
    if (params.length > 2 || params.some(s => !single(s) || tokens[s[0]]!.identifierRole !== 3)) return null;
    let i = arrow + 1;
    if (t[i] !== "{") return unwrap([i, b]);
    b--;
    if (mate[i] !== b) return null;
    i++;
    while (t[i] === "const" || t[i] === "let") {
      do {
        i++;
        if (tokens[i]?.identifierRole !== 4 || t[i + 1] !== "=") return null;
        const end = tokens[i + 1]!.rhsEndIndex;
        if (!end || end <= i + 2 || end >= b) return null;
        i = end;
      } while (t[i] === ",");
      if (t[i] === ";") i++;
    }
    if (t[i] !== "return" || breaks(code.slice(tokens[i]!.end, tokens[i + 1]!.start))) return null;
    if (t[b - 1] === ";") b--;
    return unwrap([i + 1, b]);
  }

  function template(row: Span) {
    const slots: Span[] = [];
    let height = 0, nodes = 0, fields = 0, staticBytes = 0;
    function value([a, b]: Span, text = false, handler = false): string | null {
      if (a >= b || t[a] === "...") return null;
      const word = t[a]!;
      if (b === a + 1 && tokens[a]!.type === TokenType.string && !breaks(word)) {
        staticBytes += word.length * 3;
        return word;
      }
      if (b === a + 1 && (word === "true" || word === "false" || word === "null")) return word;
      if ((b === a + 1 || (b === a + 2 && word === "-")) && tokens[b - 1]!.type === TokenType.num) {
        if (text) staticBytes += 32;
        return b === a + 1 ? word : `-${t[b - 1]}`;
      }
      for (let i = a; i < b; i++) {
        if (t[i] === "__rune_jsx" || t[i] === "__rune_frag" ||
            (!handler && t[i] === "{" && tokens[i]!.contextId != null) ||
            (!handler && t[i] === "[" && tokens[i]!.subscriptStartIndex == null)) return null;
      }
      return `v[${slots.push([a, b]) - 1}]`;
    }
    function node([a, b]: Span, root: boolean): string | null {
      if (++nodes > 32 || t[a] !== "__rune_jsx" || t[a + 1] !== "(" || mate[a + 1] !== b - 1) return null;
      const [name, attrs, ...children] = parts(a + 1);
      const tag = string(name);
      if (!tag || !INTRINSICS.has(tag) || !attrs) return null;
      const propsMap = props(attrs);
      if (!propsMap) return null;
      fields += propsMap.size;
      if (fields > 110) return null;
      if (root) {
        height = number(propsMap.get("h"));
        if ((tag !== "row" && tag !== "col") || !propsMap.has("key") ||
            !Number.isInteger(height) || height < 1 || height > 4096) return null;
      }
      const entries: string[] = [];
      for (const [key, span] of propsMap) {
        if (key === "scrollY" || key === "scrollX" || (root && VARIABLE_HEIGHT.has(key))) return null;
        const expr = value(span, false, /^on[A-Z]/u.test(key));
        if (!expr) return null;
        entries.push(`${key}:${expr}`);
      }
      const args = [single(name)!, single(attrs) === "null" ? "null" : `{${entries.join(",")}}`];
      for (const child of children) {
        const [start, end] = unwrap(child);
        // A check mark toggled by a scalar is part of the template. Never
        // hoist dynamic work out of a short-circuited expression.
        if (tag !== "text" && t[start + 1] === "&&" && tokens[start]?.identifierRole === 0) {
          const test = value([start, start + 1]);
          const n = slots.length;
          const fixed = node(unwrap([start + 2, end]), false);
          if (!test || !fixed || n !== slots.length) return null;
          args.push(`${test}&&${fixed}`);
          continue;
        }
        const expr = tag === "text" ? value(child, true) : node([start, end], false);
        if (!expr) return null;
        args.push(expr);
      }
      return `__rune_jsx(${args.join(",")})`;
    }
    const build = node(row, true);
    return build && { build, height, slots, nodes, staticBytes };
  }

  let out = "", cursor = 0, site = 0;
  for (let i = 0; i < t.length; i++) {
    // Never register another list inside a map, even an ineligible one.
    if (isMap(i)) { i = mate[i + 1]!; continue; }
    if (t[i] !== "__rune_jsx") continue;
    const args = parts(i + 1);
    if (args.length < 3 || string(args[0]) !== "col") continue;
    const list = props(args[1]!);
    if (!list || single(list.get("scrollY")) !== "true" ||
        !(number(list.get("grow")) > 0 || number(list.get("h")) > 0 || string(list.get("h")) === "full")) continue;
    // Rune permits leading content above a virtual stack. The stack
    // must be the final child, or later siblings could overlap its rows.
    const map = args[args.length - 1]!;
    const [start, end] = unwrap(map);
    const call = mate[end - 1]!;
    if (call <= start || !isMap(call - 1) || t[call - 2] !== "." || tokens[call]!.subscriptStartIndex !== start) continue;
    const callbacks = parts(call);
    if (callbacks.length !== 1) continue;
    const row = result(callbacks[0]!);
    if (!row || row[0] >= row[1]) continue;
    const from = tokens[row[0]]!.start, to = tokens[row[1] - 1]!.end;
    if (to - from > 3072) continue;
    let safe = true;
    for (let k = start; k < end; k++) {
      if ((isMap(k) && k !== call - 1) || (k < row[0] && t[k] === "__rune_jsx") ||
          (k < call && t[k] === "?.")) { safe = false; break; }
    }
    if (!safe) continue;
    const plan = template(row);
    if (!plan) continue;

    // Leave dynamic expressions on their original lines. Only literal markup
    // moves, and the builder is emitted on one line after the original map.
    const attrStart = tokens[args[1]![0]]!.start;
    const comma = tokens[args[1]![1]]!.end;
    out += code.slice(cursor, tokens[i]!.start) + `__stellaRows(${site++},` + breaks(code.slice(tokens[i]!.start, attrStart));
    if (args.length > 3) {
      out += `[${code.slice(attrStart, tokens[map[0]]!.start)}],${plan.height},` + code.slice(tokens[map[0]]!.start, from);
    } else {
      out += code.slice(attrStart, comma) + `${plan.height},` + code.slice(comma, from);
    }
    out += "[";
    cursor = from;
    for (const [a, b] of plan.slots) {
      out += breaks(code.slice(cursor, tokens[a]!.start)) + code.slice(tokens[a]!.start, tokens[b - 1]!.end) + ",";
      cursor = tokens[b - 1]!.end;
    }
    out += breaks(code.slice(cursor, to));
    cursor = tokens[map[1] - 1]!.end;
    out += "]" + code.slice(to, cursor) + `,v=>${plan.build},${plan.nodes},${plan.staticBytes}`;
    i = mate[i + 1]!;
  }
  return out + code.slice(cursor);
}
