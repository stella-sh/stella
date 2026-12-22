import type { DrawnPart } from "./drawn-parts.js";

// What a drawn part says, for where it can't draw: notifications, previews, copy, search, voice, Slack. It reads the
// part's own literals, setup and ordinary arithmetic with a small interpreter of the subset replies use (no host access,
// bounded steps); a line it can't work out is left out rather than shown half-read or as code.

interface Fn {
  call: (args: Value[]) => Value;
}
interface Node {
  tag: string;
  props: Record<string, Value>;
  children: Value[];
}
type Value = undefined | null | boolean | number | string | Value[] | { [key: string]: Value } | Fn | Node;

class Unread extends Error {}
const unread = (): never => {
  throw new Unread();
};

const MAX_STEPS = 40_000;
const MAX_DEPTH = 60;
const MAX_TEXT = 4_000;
const NODE = Symbol("node");
const FN = Symbol("fn");

const node = (tag: string, props: Record<string, Value>, children: Value[]): Node => Object.assign(Object.create({ [NODE]: true }) as object, { tag, props, children }) as Node;
const fn = (call: Fn["call"]): Fn => Object.assign(Object.create({ [FN]: true }) as object, { call }) as Fn;
const isNode = (v: Value): v is Node => typeof v === "object" && v !== null && NODE in v;
const isFn = (v: Value): v is Fn => typeof v === "object" && v !== null && FN in v;
const isRecord = (v: Value): v is { [key: string]: Value } => typeof v === "object" && v !== null && !Array.isArray(v) && !isNode(v) && !isFn(v);

const NUMBER_RE = /0[xX][\da-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/uy;
const WORD_RE = /[A-Za-z_$][\w$]*/uy;
const PUNCTUATION = ["===", "!==", "...", "**", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?."];
const BINARY: Record<string, number> = { "??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "===": 4, "!==": 4, "<": 5, ">": 5, "<=": 5, ">=": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7, "**": 8 };
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", ndash: "–", mdash: "—", hellip: "…", times: "×", deg: "°", euro: "€", pound: "£" };

type Scope = Map<string, Value | Unread>;

const lookup = (scopes: readonly Scope[], name: string): Value => {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i]!.has(name)) {
      const value = scopes[i]!.get(name);
      return value instanceof Unread ? unread() : (value as Value);
    }
  }
  return unread();
};

const text = (v: Value): string => (v === null || v === undefined || typeof v === "boolean" || typeof v === "number" || typeof v === "string" ? String(v) : Array.isArray(v) ? v.map((item) => (item == null ? "" : text(item))).join(",") : unread());
const num = (v: Value): number => (typeof v === "number" ? v : typeof v === "string" || typeof v === "boolean" ? Number(v) : unread());

const MATH = new Set(["abs", "ceil", "floor", "round", "trunc", "max", "min", "sqrt", "pow", "log", "log10", "log2", "exp", "sign", "sin", "cos", "tan", "hypot"]);
const TEXT_METHODS = new Set(["toUpperCase", "toLowerCase", "trim", "slice", "padStart", "padEnd", "repeat", "charAt", "includes", "startsWith", "endsWith", "split", "replace", "replaceAll", "toString"]);

class Reader {
  i = 0;
  steps: { left: number };
  // Reads without working anything out: the branch not taken, a function's body until it is called.
  skip = 0;
  depth = 0;
  constructor(
    readonly source: string,
    readonly scopes: Scope[],
    steps: { left: number },
    at = 0,
  ) {
    this.steps = steps;
    this.i = at;
  }

  space(): void {
    for (;;) {
      while (/\s/u.test(this.source[this.i] ?? "")) this.i++;
      if (this.source.startsWith("//", this.i)) {
        const end = this.source.indexOf("\n", this.i);
        this.i = end < 0 ? this.source.length : end;
      } else if (this.source.startsWith("/*", this.i)) {
        const end = this.source.indexOf("*/", this.i + 2);
        if (end < 0) unread();
        this.i = end + 2;
      } else return;
    }
  }
  peek(): string {
    this.space();
    return PUNCTUATION.find((p) => this.source.startsWith(p, this.i)) ?? this.source[this.i] ?? "";
  }
  eat(token: string): boolean {
    if (this.peek() !== token) return false;
    this.i += token.length;
    return true;
  }
  need(token: string): void {
    if (!this.eat(token)) unread();
  }
  word(): string | null {
    this.space();
    WORD_RE.lastIndex = this.i;
    return WORD_RE.exec(this.source)?.[0] ?? null;
  }
  tick(): void {
    if (--this.steps.left < 0) unread();
  }

  expression(): Value {
    this.tick();
    if (++this.depth > MAX_DEPTH) unread();
    try {
      const arrow = this.arrow();
      if (arrow) return arrow;
      const value = this.binary(0);
      if (!this.eat("?")) return value;
      const yes = this.branch(Boolean(value));
      this.need(":");
      const no = this.branch(!value);
      return value ? yes : no;
    } finally {
      this.depth--;
    }
  }

  branch(taken: boolean): Value {
    if (taken && !this.skip) return this.expression();
    this.skip++;
    try {
      this.expression();
    } finally {
      this.skip--;
    }
    return undefined;
  }

  /** `(a, [b, c]) => …`, or null (and nothing read) when this isn't one. */
  arrow(): Fn | null {
    const from = this.i;
    const word = this.word();
    let params: string[] = [];
    if (word && word !== "function") {
      this.i += word.length;
      if (this.peek() !== "=>") {
        this.i = from;
        return null;
      }
      params = [word];
    } else if (this.peek() === "(") {
      const end = this.groupEnd();
      const after = new Reader(this.source, this.scopes, this.steps, end);
      if (after.peek() !== "=>") return null;
      params = splitTop(this.source.slice(this.i + 1, end - 1));
      this.i = end;
    } else return null;
    this.need("=>");
    this.space();
    const block = this.source[this.i] === "{";
    const start = this.i;
    this.i = block ? this.groupEnd() : this.expressionEnd();
    const { source, scopes, steps } = this;
    const held = scopes.slice();
    return fn((args) => {
      const scope: Scope = new Map();
      const body = new Reader(source, [...held, scope], steps, start);
      params.forEach((param, i) => bind(param, args[i], scope, body));
      return block ? body.block() : body.expression();
    });
  }

  expressionEnd(): number {
    const ahead = new Reader(this.source, this.scopes, this.steps, this.i);
    ahead.depth = this.depth;
    ahead.skip = 1;
    ahead.expression();
    return ahead.i;
  }

  /** From an opening bracket to just past its closing one, over strings and templates. */
  groupEnd(): number {
    let open = 0;
    for (let i = this.i; i < this.source.length; i++) {
      this.tick();
      const c = this.source[i]!;
      if (c === '"' || c === "'" || c === "`") {
        for (i++; i < this.source.length && this.source[i] !== c; i++) if (this.source[i] === "\\") i++;
      } else if (c === "(" || c === "[" || c === "{") open++;
      else if ((c === ")" || c === "]" || c === "}") && --open === 0) return i + 1;
    }
    return unread();
  }

  /** `{ const x = …; return …; }` with only those statements. */
  block(): Value {
    this.need("{");
    for (;;) {
      const word = this.word();
      if (word === "const" || word === "let") this.statement();
      else if (word === "return") {
        this.i += 6;
        return this.expression();
      } else return unread();
    }
  }

  /** One `const`, `let` or `function`; a value it can't work out leaves its names unread. */
  statement(): void {
    const scope = this.scopes[this.scopes.length - 1]!;
    const word = this.word();
    if (word === "function") {
      this.i += 8;
      const name = this.word() ?? unread();
      this.i += name.length;
      this.space();
      const end = this.groupEnd();
      const params = splitTop(this.source.slice(this.i + 1, end - 1));
      this.i = end;
      this.space();
      const start = this.i;
      this.i = this.groupEnd();
      const { source, steps } = this;
      const held = this.scopes.slice();
      scope.set(name, fn((args) => {
        const own: Scope = new Map();
        const body = new Reader(source, [...held, own], steps, start);
        params.forEach((param, i) => bind(param, args[i], own, body));
        return body.block();
      }));
      return;
    }
    if (word !== "const" && word !== "let" && word !== "var") unread();
    this.i += word!.length;
    do {
      this.space();
      const from = this.i;
      this.i = this.source[from] === "[" || this.source[from] === "{" ? this.groupEnd() : from + (this.word() ?? unread()).length;
      const pattern = this.source.slice(from, this.i);
      if (this.peek() === ":") this.i = this.source.indexOf("=", this.i);
      this.need("=");
      const start = this.i;
      try {
        bind(pattern, this.expression(), scope, this);
      } catch (error) {
        if (!(error instanceof Unread)) throw error;
        for (const name of pattern.match(/[A-Za-z_$][\w$]*/gu) ?? []) scope.set(name, new Unread());
        this.i = start;
        this.i = this.expressionEnd();
      }
    } while (this.eat(","));
    this.eat(";");
  }

  binary(min: number): Value {
    let left = this.unary();
    for (;;) {
      const op = this.peek();
      const level = BINARY[op];
      if (level === undefined || level <= min) return left;
      this.i += op.length;
      const short = op === "&&" ? !left : op === "||" ? Boolean(left) : op === "??" ? left != null : false;
      if (short) this.skip++;
      const right = this.binary(op === "**" ? level - 1 : level);
      if (short) this.skip--;
      this.tick();
      if (this.skip || short) continue;
      left = apply(op, left, right);
    }
  }

  unary(): Value {
    const op = this.peek();
    if (op === "!" || op === "-" || op === "+") {
      this.i++;
      const value = this.unary();
      return this.skip ? undefined : op === "!" ? !value : op === "-" ? -num(value) : num(value);
    }
    return this.postfix(this.primary());
  }

  postfix(start: Value): Value {
    let value = start;
    for (;;) {
      this.tick();
      const op = this.peek();
      const optional = op === "?.";
      if (op === "." || optional) {
        this.i += op.length;
        if (optional && (this.source[this.i] === "[" || this.source[this.i] === "(")) unread();
        const name = this.word() ?? unread();
        this.i += name.length;
        if (this.source[this.i] === "(") {
          const args = this.args();
          value = this.skip || (optional && value == null) ? undefined : method(value, name, args);
        } else value = this.skip || (optional && value == null) ? undefined : member(value, name);
      } else if (op === "[") {
        this.i++;
        const key = this.expression();
        this.need("]");
        value = this.skip ? undefined : member(value, typeof key === "number" ? String(key) : text(key));
      } else if (op === "(") {
        const args = this.args();
        value = this.skip ? undefined : isFn(value) ? value.call(args) : unread();
      } else return value;
    }
  }

  args(): Value[] {
    this.need("(");
    const out: Value[] = [];
    while (!this.eat(")")) {
      if (this.eat("...")) {
        const list = this.expression();
        if (!this.skip) out.push(...(Array.isArray(list) ? list : unread()));
      } else out.push(this.expression());
      if (!this.eat(",") && this.peek() !== ")") unread();
    }
    return out;
  }

  primary(): Value {
    this.space();
    const c = this.source[this.i] ?? "";
    if (c === '"' || c === "'") return this.quoted(c);
    if (c === "`") return this.template();
    if (/[\d.]/u.test(c)) {
      NUMBER_RE.lastIndex = this.i;
      const digits = NUMBER_RE.exec(this.source)?.[0] ?? unread();
      this.i += digits.length;
      return Number(digits.replace(/_/gu, ""));
    }
    if (c === "(") {
      this.i++;
      const value = this.expression();
      this.need(")");
      return value;
    }
    if (c === "[") {
      this.i++;
      const out: Value[] = [];
      while (!this.eat("]")) {
        if (this.eat("...")) {
          const list = this.expression();
          if (!this.skip) out.push(...(Array.isArray(list) ? list : unread()));
        } else out.push(this.expression());
        if (!this.eat(",") && this.peek() !== "]") unread();
      }
      return out;
    }
    if (c === "{") return this.object();
    if (c === "<") return this.element();
    const word = this.word() ?? unread();
    this.i += word.length;
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    if (word === "undefined") return undefined;
    if (this.skip) return undefined;
    return lookup(this.scopes, word);
  }

  quoted(quote: string): string {
    let out = "";
    for (this.i++; this.i < this.source.length; this.i++) {
      const c = this.source[this.i]!;
      if (c === quote) {
        this.i++;
        return out;
      }
      if (c === "\\") out += this.escape();
      else out += c;
    }
    return unread();
  }
  escape(): string {
    const c = this.source[++this.i] ?? "";
    if (c === "n") return "\n";
    if (c === "t") return "\t";
    if (c === "\n") return "";
    if (c !== "u" && c !== "x") return c;
    const code = c === "x" ? /^[\da-f]{2}/iu : /^(?:\{([\da-f]{1,6})\}|[\da-f]{4})/iu;
    const match = code.exec(this.source.slice(this.i + 1)) ?? unread();
    this.i += match[0].length;
    return String.fromCodePoint(Math.min(0x10ffff, parseInt(match[1] ?? match[0], 16)));
  }
  template(): string {
    let out = "";
    for (this.i++; this.i < this.source.length; this.i++) {
      const c = this.source[this.i]!;
      if (c === "`") {
        this.i++;
        return out;
      }
      if (c === "\\") out += this.escape();
      else if (c === "$" && this.source[this.i + 1] === "{") {
        this.i += 2;
        const value = this.expression();
        if (this.peek() !== "}") unread();
        if (!this.skip) out += text(value);
      } else out += c;
    }
    return unread();
  }

  object(): Value {
    this.need("{");
    const out: { [key: string]: Value } = Object.create(null) as { [key: string]: Value };
    while (!this.eat("}")) {
      if (this.eat("...")) {
        const from = this.expression();
        if (!this.skip) Object.assign(out, isRecord(from) ? from : unread());
      } else {
        const c = this.peek();
        let key: string;
        let bare = false;
        if (c === '"' || c === "'") key = this.quoted(c);
        else if (c === "[") {
          this.i++;
          key = this.skip ? (this.expression(), "") : text(this.expression());
          this.need("]");
        } else if (/\d/u.test(c)) key = String(this.primary());
        else {
          key = this.word() ?? unread();
          this.i += key.length;
          bare = true;
        }
        if (this.eat(":")) out[key] = this.expression();
        else if (bare && !this.skip) out[key] = lookup(this.scopes, key);
        else if (!bare) unread();
      }
      if (!this.eat(",") && this.peek() !== "}") unread();
    }
    return out;
  }

  element(): Value {
    this.tick();
    this.i++;
    const name = /^[\w$.:-]*/u.exec(this.source.slice(this.i, this.i + 80))![0];
    this.i += name.length;
    const props: Record<string, Value> = Object.create(null) as Record<string, Value>;
    let closed = false;
    for (;;) {
      this.space();
      if (this.source.startsWith("/>", this.i)) {
        this.i += 2;
        closed = true;
        break;
      }
      if (this.eat(">")) break;
      if (this.eat("{")) {
        this.need("...");
        const more = this.expression();
        this.need("}");
        if (!this.skip && isRecord(more)) Object.assign(props, more);
        continue;
      }
      const attribute = /^[\w$:-]+/u.exec(this.source.slice(this.i, this.i + 80))?.[0] ?? unread();
      this.i += attribute.length;
      if (!this.eat("=")) {
        props[attribute] = true;
        continue;
      }
      this.space();
      const c = this.source[this.i];
      if (c === '"' || c === "'") {
        const end = this.source.indexOf(c, this.i + 1);
        if (end < 0) unread();
        props[attribute] = entities(this.source.slice(this.i + 1, end));
        this.i = end + 1;
      } else {
        // Presses and other callbacks say nothing, and one odd prop doesn't silence the element.
        const start = this.i;
        const end = this.groupEnd();
        if (!/^on[A-Z]/u.test(attribute) && !this.skip) {
          try {
            this.i = start + 1;
            props[attribute] = this.expression();
          } catch (error) {
            if (!(error instanceof Unread)) throw error;
            props[attribute] = undefined;
          }
        }
        this.i = end;
      }
    }
    const children: Value[] = closed ? [] : this.children();
    return this.skip ? undefined : node(name, props, children);
  }

  children(): Value[] {
    const out: Value[] = [];
    let run = "";
    const flush = () => {
      const lines = entities(run).split("\n");
      const said = lines.map((line, i) => (i === 0 ? line : line.replace(/^[ \t]+/u, "")).replace(i === lines.length - 1 ? /$^/u : /[ \t]+$/u, "")).filter(Boolean).join(" ");
      if (said) out.push(said);
      run = "";
    };
    while (this.i < this.source.length) {
      const c = this.source[this.i]!;
      if (c === "{") {
        flush();
        const end = this.groupEnd();
        this.i++;
        this.space();
        if (this.i < end - 1) {
          try {
            out.push(this.expression());
            if (this.peek() !== "}") unread();
          } catch (error) {
            if (!(error instanceof Unread) || this.skip) throw error;
            out.push(LOST);
          }
        }
        this.i = end;
      } else if (c === "<") {
        flush();
        if (this.source[this.i + 1] === "/") {
          const end = this.source.indexOf(">", this.i);
          if (end < 0) unread();
          this.i = end + 1;
          return out;
        }
        out.push(this.element());
      } else {
        run += c;
        this.i++;
      }
    }
    return unread();
  }
}

/** A child that couldn't be worked out: the text around it isn't said, since it would read as half a sentence. */
const LOST: Value = fn(() => undefined);

const entities = (value: string): string =>
  value.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/giu, (all, decimal?: string, hex?: string, name?: string) =>
    name ? (ENTITIES[name] ?? all) : String.fromCodePoint(Math.min(0x10ffff, decimal ? Number(decimal) : parseInt(hex!, 16))));

const splitTop = (code: string): string[] => {
  const out: string[] = [];
  let open = 0;
  let from = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") open++;
    else if (c === ")" || c === "]" || c === "}") open--;
    else if (c === "," && open === 0) {
      out.push(code.slice(from, i).trim());
      from = i + 1;
    }
  }
  if (code.slice(from).trim()) out.push(code.slice(from).trim());
  return out;
};

function bind(pattern: string, value: Value, scope: Scope, reader: Reader): void {
  const p = pattern.trim();
  if (p[0] !== "[" && p[0] !== "{") {
    const name = /^[A-Za-z_$][\w$]*/u.exec(p)?.[0] ?? unread();
    const fallback = /^[^=]*=(?!=)([\s\S]*)$/u.exec(p.slice(name.length))?.[1];
    scope.set(name, value === undefined && fallback ? new Reader(fallback, reader.scopes, reader.steps).expression() : value);
    return;
  }
  const items = splitTop(p.slice(1, p.lastIndexOf(p[0] === "[" ? "]" : "}")));
  if (p[0] === "[") {
    if (!Array.isArray(value)) return unread();
    items.forEach((item, i) => {
      if (item.startsWith("...")) scope.set(item.slice(3).trim(), value.slice(i));
      else if (item) bind(item, value[i], scope, reader);
    });
    return;
  }
  if (!isRecord(value)) return unread();
  for (const item of items) {
    const match = /^([A-Za-z_$][\w$]*)\s*(?::([\s\S]+)|(=[\s\S]+))?$/u.exec(item) ?? unread();
    bind(match[2] ?? `${match[1]!}${match[3] ?? ""}`, Object.hasOwn(value, match[1]!) ? value[match[1]!] : undefined, scope, reader);
  }
}

function apply(op: string, a: Value, b: Value): Value {
  switch (op) {
    case "??": case "||": case "&&": return b;
    case "+": return typeof a === "string" || typeof b === "string" ? text(a) + text(b) : num(a) + num(b);
    case "-": return num(a) - num(b);
    case "*": return num(a) * num(b);
    case "/": return num(a) / num(b);
    case "%": return num(a) % num(b);
    case "**": return num(a) ** num(b);
    case "==": case "===": return a === b;
    case "!=": case "!==": return a !== b;
    case "<": return typeof a === "string" && typeof b === "string" ? a < b : num(a) < num(b);
    case ">": return typeof a === "string" && typeof b === "string" ? a > b : num(a) > num(b);
    case "<=": return num(a) <= num(b);
    default: return num(a) >= num(b);
  }
}

function member(value: Value, name: string): Value {
  if (Array.isArray(value) || typeof value === "string") {
    if (name === "length") return value.length;
    return /^\d+$/u.test(name) ? value[Number(name)] : unread();
  }
  return isRecord(value) ? (Object.hasOwn(value, name) ? value[name] : undefined) : unread();
}

function method(value: Value, name: string, args: Value[]): Value {
  if (isRecord(value)) {
    const own = Object.hasOwn(value, name) ? value[name] : undefined;
    return own !== undefined && isFn(own) ? own.call(args) : unread();
  }
  if (typeof value === "number") {
    if (name === "toFixed") return value.toFixed(Math.min(20, Math.max(0, num(args[0] ?? 0))));
    if (name === "toString" && !args.length) return String(value);
    if (name === "toLocaleString") return localeNumber(value, args[1]);
    return unread();
  }
  if (typeof value === "string") {
    if (!TEXT_METHODS.has(name) || !args.every((arg) => typeof arg === "string" || typeof arg === "number") || ((name === "repeat" || name.startsWith("pad")) && num(args[0]!) > 200)) return unread();
    return (value as unknown as Record<string, (...a: unknown[]) => Value>)[name]!(...args);
  }
  if (!Array.isArray(value)) return unread();
  const call = isFn(args[0]) ? args[0].call : null;
  switch (name) {
    case "join": return value.map((item) => (item == null ? "" : text(item))).join(args.length ? text(args[0]) : ",");
    case "slice": return value.slice(args[0] === undefined ? 0 : num(args[0]), args[1] === undefined ? undefined : num(args[1]));
    case "concat": return value.concat(...args);
    case "includes": return value.includes(args[0]);
    case "indexOf": return value.indexOf(args[0]);
    case "reverse": return value.slice().reverse();
    case "flat": return value.flat() as Value[];
  }
  if (!call) return unread();
  switch (name) {
    case "map": return value.map((item, i) => call([item, i, value]));
    case "flatMap": return value.flatMap((item, i) => call([item, i, value]) as Value[]);
    case "filter": return value.filter((item, i) => call([item, i, value]));
    case "find": return value.find((item, i) => call([item, i, value]));
    case "findIndex": return value.findIndex((item, i) => call([item, i, value]));
    case "some": return value.some((item, i) => call([item, i, value]));
    case "every": return value.every((item, i) => call([item, i, value]));
    case "sort": return value.slice().sort((a, b) => num(call([a, b])));
    case "reduce": return args.length > 1 ? value.reduce<Value>((sum, item, i) => call([sum, item, i, value]), args[1]) : value.reduce((sum, item, i) => call([sum, item, i, value]));
    default: return unread();
  }
}

const localeNumber = (value: number, options: Value): string => {
  try {
    return value.toLocaleString("en-US", isRecord(options as Value) ? (options as Intl.NumberFormatOptions) : undefined);
  } catch {
    return String(value);
  }
};

const record = (entries: Array<[string, Value]>): Value => Object.assign(Object.create(null) as object, Object.fromEntries(entries)) as { [key: string]: Value };

const globals = (): Scope =>
  new Map<string, Value>([
    ["Math", record([["PI", Math.PI], ["E", Math.E], ...[...MATH].map((name): [string, Value] => [name, fn((args) => (Math as unknown as Record<string, (...n: number[]) => number>)[name]!(...args.map(num)))])])],
    ["Object", record([
      ["keys", fn(([v]) => (isRecord(v) ? Object.keys(v) : unread()))],
      ["values", fn(([v]) => (isRecord(v) ? Object.values(v) : unread()))],
      ["entries", fn(([v]) => (isRecord(v) ? Object.entries(v) : unread()))],
    ])],
    ["Number", fn(([v]) => num(v))],
    ["String", fn(([v]) => text(v))],
    ["ui", record([["value", fn(([, initial]) => [initial, fn(() => undefined)])]])],
    ["view", record([["dark", false]])],
  ]);

const squash = (value: string): string => value.replace(/\s+/gu, " ").trim();

const row = (cells: readonly string[]): string => cells.map(squash).filter(Boolean).join(" ");

const cell = (v: Value): string => {
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (isNode(v) || Array.isArray(v)) return lines(v).join(" ");
  return isRecord(v) ? cell(v.text ?? v.label ?? v.value) : "";
};

const labelled = (v: Value): Array<[string, Value]> => (isRecord(v) ? Object.entries(v) : []);

/** The lines a drawn tree says, in reading order. */
function lines(v: Value): string[] {
  if (typeof v === "string" || typeof v === "number") return squash(String(v)) ? [squash(String(v))] : [];
  if (Array.isArray(v)) return v.flatMap(lines);
  if (!isNode(v)) return [];
  const { tag, props, children } = v;
  const flat = children.flat(8) as Value[];
  if (tag === "text" || tag === "rich") {
    if (flat.some((child) => isFn(child) || isNode(child))) return [];
    const said = squash(flat.map((child) => (isRecord(child) ? cell(child) : typeof child === "string" || typeof child === "number" ? String(child) : "")).join(""));
    return said ? [said] : [];
  }
  if (tag === "ui.Bars" || tag === "ui.Split" || tag === "ui.Pie" || tag === "ui.Line") {
    const suffix = typeof props.suffix === "string" ? props.suffix : "";
    const sign = /^\s?[$€£¥]$/u.test(suffix);
    const before = sign ? suffix.trim() : typeof props.prefix === "string" ? props.prefix : "";
    const figure = (n: number) => `${before}${String(Math.round(n * 100) / 100).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}${sign ? "" : suffix}`;
    return labelled(props.data).flatMap(([name, n]) => (typeof n === "number" ? [`${name}: ${figure(n)}`] : []));
  }
  if (tag === "ui.Slider") return typeof props.label === "string" && props.value !== undefined && props.value !== null ? [`${props.label}: ${cell(props.value)}`] : [];
  if (tag === "ui.Choices") return Array.isArray(props.options) ? [props.options.map(cell).filter(Boolean).join(" / ")] : [];
  if (tag === "ui.Checklist") return Array.isArray(props.items) ? props.items.map(cell).filter(Boolean) : [];
  if (tag === "ui.Flow") return Array.isArray(props.steps) ? props.steps.map((step) => (Array.isArray(step) ? step.map(cell).map(squash).filter(Boolean).join(": ") : squash(cell(step)))).filter(Boolean) : [];
  if (tag === "ui.Svg" || tag.startsWith("ui.Svg.") || tag === "ui.Play") return typeof props.label === "string" && tag === "ui.Svg" ? [props.label] : [];
  if (tag === "ui.Cards" || tag === "ui.List") return Array.isArray(props.items) ? props.items.map((item) => itemLine(item)).filter(Boolean) : [];
  if (tag.startsWith("ui.")) return tableLines(props);
  if (tag === "input") return [];
  const inner = children.flatMap((child) => (Array.isArray(child) ? child.flatMap((c) => [lines(c)]) : [lines(child)]));
  // A row reads across, a column down.
  return tag === "row" ? [row(inner.flat())].filter(Boolean) : inner.flat();
}

/** One of a card row's or list's things: "name: value · note". */
function itemLine(item: Value): string {
  const [name, value, note] = (Array.isArray(item) ? item : isRecord(item) ? [item.name, item.value, item.note] : [item]).map((part) => squash(cell(part as Value)));
  const rest = [value, note].filter(Boolean).join(" · ");
  return name && rest ? `${name}: ${rest}` : name || rest;
}

/** A table however its rows are written: arrays, or records read in the columns' order. */
function tableLines(props: Record<string, Value>): string[] {
  const head = Array.isArray(props.columns) ? props.columns : Array.isArray(props.head) ? props.head : [];
  const keys = head.map((column) => (isRecord(column) ? (column.key ?? column.id ?? column.label) : column));
  const rows = Array.isArray(props.rows) ? props.rows : Array.isArray(props.data) ? props.data : [];
  const across = (cells: readonly Value[]) => cells.map((v) => (typeof v === "boolean" ? (v ? "yes" : "no") : cell(v))).map(squash).filter(Boolean).join(" · ");
  return [across(head), ...rows.map((r) => (Array.isArray(r) ? across(r) : isRecord(r) ? across(keys.length > 0 ? keys.map((key) => (typeof key === "string" ? r[key] : undefined)) : Object.values(r)) : ""))].filter(Boolean);
}

/** What each of a reply's drawn parts says, one line per line of text; empty when it says nothing readable. */
export function drawnPartWords(parts: readonly DrawnPart[]): string[] {
  const steps = { left: MAX_STEPS };
  const scopes: Scope[] = [globals()];
  return parts.map(({ setup, jsx }) => {
    scopes.push(new Map());
    try {
      const code = new Reader(setup, scopes, steps);
      while (code.peek()) code.statement();
    } catch {
      // What was read before it still counts.
    }
    try {
      return lines(new Reader(jsx, scopes, steps).element()).join("\n").slice(0, MAX_TEXT);
    } catch {
      return "";
    }
  });
}