// A reply's drawn parts: ordinary Markdown with Rune JSX written straight into it, no fences. A line that starts at
// column 0 with a Rune tag (or <ui.Something>) starts a part, which runs to where its JSX closes; the `const` lines
// directly before it are its setup, and later parts see them too. Everything that doesn't parse as that stays prose.
//
// The chat draws all the parts of one reply from one run (flowModule), so they share their state. In synced history each
// part travels as a standalone ```view block (drawnPartBlock) that apps without this draw by itself.

export type DrawnPart = {
  /** The statements written with this part (not the ones it shares with earlier parts). */
  setup: string;
  jsx: string;
  /** From synced history: the controls it brings for apps whose own @rune/ui lacks them (CONTROL_STAND_INS). */
  standIns?: string[];
};

export type DrawnRange = DrawnPart & { start: number; end: number };

/** The tags a part can start with. Everything else a part holds is ordinary Rune. */
export const DRAWN_ROOT_TAGS = ["col", "row", "box", "text", "rich", "vector", "icon", "input", "glass", "spacer", "svg"] as const;

const ROOT = `(?:${DRAWN_ROOT_TAGS.join("|")}|ui\\.[A-Z][\\w$]*)(?=[\\s/>])`;
const ROOT_RE = new RegExp(`<${ROOT}`, "uy");
const QUICK_ROOT_RE = new RegExp(`(?:^|\\n)<${ROOT}`, "u");
const STATEMENT_RE = /(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\s*(?::[^=\n]+)?=(?!=)|[[{])|(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\()/uy;
/** What may follow a declaration in setup: a loop, a condition, or a change to something already declared. */
const FOLLOW_RE = /(?:(?:for|while|if)\s*\(|[A-Za-z_$][\w$]*(?:\.[\w$]+|\[[^\]\n]*\])*\s*(?:[-+*/%]?=(?![=>])|\+\+|--)|[A-Za-z_$][\w$]*\.(?:push|sort|reverse|forEach|unshift|splice|fill|set)\s*\()/uy;
const HEADER_RE = /\/\/ @stella\/rune 1[ \t]*(?=\n|$)/uy;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const NAME_RE = /[A-Za-z_$][\w$-]*(?:[.:][A-Za-z_$][\w$-]*)*/uy;
const ATTRIBUTE_RE = /[A-Za-z_$][\w$-]*(?::[\w$-]+)?/uy;
const WORD_RE = /[A-Za-z_$][\w$]*/uy;
const MAX_DEPTH = 200;
/** Starts that turn out not to close are each read once to the end; past this many the rest of the reply is prose. */
const MAX_MISSES = 40;

/** Words an expression can follow, so a `<` or `/` after them opens JSX or a regular expression. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "in", "of", "void", "delete", "await", "yield", "default", "else", "do", "new"]);
const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

class NotJsx extends Error {}
const fail = (): never => {
  throw new NotJsx();
};

const at = (re: RegExp, source: string, i: number): string | null => {
  re.lastIndex = i;
  return re.exec(source)?.[0] ?? null;
};

const skipSpace = (source: string, from: number): number => {
  let i = from;
  for (;;) {
    while (i < source.length && /\s/u.test(source[i]!)) i++;
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
    } else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return fail();
      i = end + 2;
    } else return i;
  }
};

const skipString = (source: string, from: number): number => {
  const quote = source[from]!;
  for (let i = from + 1; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === quote) return i + 1;
    else if (source[i] === "\n") break;
  }
  return fail();
};

const skipTemplate = (source: string, from: number, depth: number): number => {
  for (let i = from + 1; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "`") return i + 1;
    else if (source[i] === "$" && source[i + 1] === "{") i = skipGroup(source, i + 1, depth + 1) - 1;
  }
  return fail();
};

const skipRegex = (source: string, from: number): number => {
  let set = false;
  for (let i = from + 1; i < source.length && source[i] !== "\n"; i++) {
    const c = source[i];
    if (c === "\\") i++;
    else if (c === "[") set = true;
    else if (c === "]") set = false;
    else if (c === "/" && !set) {
      i++;
      while (i < source.length && /[a-z]/u.test(source[i]!)) i++;
      return i;
    }
  }
  return fail();
};

/**
 * Reads JavaScript from `from`, over nested groups, strings, templates, comments, regular expressions and JSX, until
 * `stops` answers true at depth 0 (or the source ends). Returns where it stopped.
 */
function skipCode(source: string, from: number, depth: number, stops: (i: number, operand: boolean) => boolean): number {
  if (depth > MAX_DEPTH) return fail();
  let i = from;
  // Whether the last token was a value, so a `<` after it compares and a `/` divides.
  let operand = false;
  while (i < source.length) {
    if (stops(i, operand)) return i;
    const c = source[i]!;
    if (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) i = skipSpace(source, i);
    else if (/\s/u.test(c)) i++;
    else if (c === '"' || c === "'") {
      i = skipString(source, i);
      operand = true;
    } else if (c === "`") {
      i = skipTemplate(source, i, depth);
      operand = true;
    } else if (c === "(" || c === "[" || c === "{") {
      i = skipGroup(source, i, depth + 1);
      operand = true;
    } else if (c === ")" || c === "]" || c === "}") return fail();
    else if (c === "<" && !operand && /[A-Za-z_$>]/u.test(source[i + 1] ?? "")) {
      i = skipElement(source, i, depth + 1);
      operand = true;
    } else if (c === "/" && !operand) {
      i = skipRegex(source, i);
      operand = true;
    } else {
      const word = at(WORD_RE, source, i);
      if (word) {
        i += word.length;
        operand = !BEFORE_EXPRESSION.has(word);
      } else {
        operand = /[\d.]/u.test(c) || !/[-+*/%=<>!&|^~?:;,@#\\]/u.test(c);
        i++;
      }
    }
  }
  return i;
}

/** From an opening bracket to just past the one that closes it. */
function skipGroup(source: string, from: number, depth: number): number {
  const close = CLOSER[source[from]!]!;
  const end = skipCode(source, from + 1, depth, (i) => source[i] === close);
  return end < source.length ? end + 1 : fail();
}

/** From the `<` of a JSX element (or fragment) to just past where it closes; throws when it isn't one. */
function skipElement(source: string, from: number, depth: number): number {
  if (depth > MAX_DEPTH) return fail();
  let i = from + 1;
  let name = "";
  if (source[i] === ">") i++;
  else {
    name = at(NAME_RE, source, i) ?? fail();
    i += name.length;
    for (;;) {
      const before = i;
      i = skipSpace(source, i);
      if (source.startsWith("/>", i)) return i + 2;
      if (source[i] === ">") {
        i++;
        break;
      }
      if (source[i] === "{") {
        if (!source.startsWith("...", skipSpace(source, i + 1))) return fail();
        i = skipGroup(source, i, depth + 1);
        continue;
      }
      const attribute = at(ATTRIBUTE_RE, source, i);
      if (!attribute || (i === before && !/[\s"'}]/u.test(source[i - 1]!))) return fail();
      i = skipSpace(source, i + attribute.length);
      if (source[i] !== "=") continue;
      i = skipSpace(source, i + 1);
      const c = source[i];
      if (c === '"' || c === "'") {
        const end = source.indexOf(c, i + 1);
        if (end < 0) return fail();
        i = end + 1;
      } else if (c === "{") {
        if (source[skipSpace(source, i + 1)] === "}") return fail();
        i = skipGroup(source, i, depth + 1);
      } else return fail();
    }
  }
  while (i < source.length) {
    if (source[i] === "{") i = skipGroup(source, i, depth + 1);
    else if (source[i] !== "<") i++;
    else if (source[i + 1] === "/") {
      const closing = /<\/\s*([\w$.:-]*)\s*>/uy;
      closing.lastIndex = i;
      const match = closing.exec(source);
      return match && match[1] === name ? closing.lastIndex : fail();
    } else i = skipElement(source, i, depth + 1);
  }
  return fail();
}

const CONTINUES_AFTER = /(?:[-+*/%=<>&|^~?:,.([{]|\b(?:return|typeof|new|in|of))$/u;
const CONTINUES_BEFORE = /^(?:[.?:&|*%=,)\]}]|[-+](?![-+])|\/(?![/*]))/u;

/** From a `const`, `let` or `function` to its end (past its `;`), the way a new line ends one. */
function skipStatement(source: string, from: number): number {
  if (/^(?:async\s+)?function\b/u.test(source.slice(from, from + 20))) {
    const params = source.indexOf("(", from);
    const body = skipSpace(source, skipGroup(source, params, 0));
    return source[body] === "{" ? skipGroup(source, body, 0) : fail();
  }
  if (/^(?:for|while|if)\s*\(/u.test(source.slice(from, from + 12))) {
    const body = skipSpace(source, skipGroup(source, source.indexOf("(", from), 0));
    const end = source[body] === "{" ? skipGroup(source, body, 0) : skipStatement(source, body);
    const next = skipSpace(source, end);
    if (!/^else\b/u.test(source.slice(next, next + 5))) return end;
    const other = skipSpace(source, next + 4);
    return source[other] === "{" ? skipGroup(source, other, 0) : skipStatement(source, other);
  }
  const end = skipCode(source, from, 0, (i) => {
    if (source[i] === ";") return true;
    if (source[i] !== "\n") return false;
    if (CONTINUES_AFTER.test(source.slice(Math.max(from, i - 40), i).replace(/\/\/[^\n]*$/u, "").trimEnd())) return false;
    return !CONTINUES_BEFORE.test(source.slice(skipSpace(source, i), skipSpace(source, i) + 2));
  });
  if (!/=|\+\+|--|\(/u.test(source.slice(from, end))) return fail();
  return source[end] === ";" ? end + 1 : end;
}

/** Splits setup code into its statements. */
function statementsOf(code: string): string[] {
  const out: string[] = [];
  let i = 0;
  try {
    for (;;) {
      i = skipSpace(code, i);
      if (i >= code.length) return out;
      const end = skipStatement(code, i);
      out.push(code.slice(i, end));
      i = end;
    }
  } catch {
    return [...out, code.slice(i)];
  }
}

const bindingNames = (pattern: string): string[] => {
  const p = pattern.trim();
  if (!p) return [];
  if (p.startsWith("...")) return bindingNames(p.slice(3));
  if (p[0] !== "[" && p[0] !== "{") return at(WORD_RE, p, 0) ? [at(WORD_RE, p, 0)!] : [];
  const inner = p.slice(1, skipGroup(p, 0, 0) - 1);
  return topLevelParts(inner, ",").flatMap((item) => {
    if (p[0] === "[") return bindingNames(item);
    const [key, alias] = topLevelParts(item, ":");
    return bindingNames(alias ?? key ?? "");
  });
};

const topLevelParts = (code: string, separator: string): string[] => {
  const out: string[] = [];
  let from = 0;
  while (from <= code.length) {
    const end = skipCode(code, from, 0, (i) => code[i] === separator);
    out.push(code.slice(from, end));
    from = end + 1;
  }
  return out;
};

const DECLARES_RE = /^(?:const|let|var|(?:async\s+)?function)\b/u;

/** The names one statement declares. */
export const declaredNames = (statement: string): string[] => {
  if (!DECLARES_RE.test(statement)) return [];
  const fn = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/u.exec(statement);
  if (fn) return [fn[1]!];
  try {
    return topLevelParts(statement.replace(/^(?:const|let|var)\s+/u, "").replace(/;\s*$/u, ""), ",").flatMap(bindingNames);
  } catch {
    return [];
  }
};

const usedNames = (code: string): Set<string> => new Set(code.match(/[A-Za-z_$][\w$]*/gu) ?? []);

type Setup = { start: number; end: number; code: string; names: string[] };

/** The run of statements (with blank lines and comments between them) at `from`, a line's start. */
function setupAt(source: string, from: number): Setup | null {
  const statements: string[] = [];
  let i = from;
  let end = from;
  try {
    for (;;) {
      i = skipSpace(source, i);
      if (at(STATEMENT_RE, source, i) === null && !(statements.length > 0 && at(FOLLOW_RE, source, i) !== null)) break;
      const next = skipStatement(source, i);
      statements.push(source.slice(i, next));
      i = end = next;
      // Only more code, or a comment, may share a statement's last line.
      const rest = source.slice(i, source.indexOf("\n", i) < 0 ? source.length : source.indexOf("\n", i)).trim();
      if (rest && !rest.startsWith("//") && !rest.startsWith("/*") && at(STATEMENT_RE, source, skipSpace(source, i)) === null && at(FOLLOW_RE, source, skipSpace(source, i)) === null) break;
    }
  } catch {
    return null;
  }
  return statements.length > 0 ? { start: from, end, code: statements.join("\n"), names: statements.flatMap(declaredNames) } : null;
}

/** Whether `i` sits in an inline code span that opened earlier in its paragraph and closes later in it. */
function inCodeSpan(source: string, paragraph: number, i: number): boolean {
  const before = source.slice(paragraph, i);
  if (!before.includes("`")) return false;
  let open = 0;
  for (const run of before.matchAll(/`+/gu)) {
    if (open === 0) open = run[0].length;
    else if (run[0].length === open) open = 0;
  }
  if (open === 0) return false;
  const end = source.slice(i).search(/\n[ \t]*(?:\n|$)/u);
  const rest = source.slice(i, end < 0 ? source.length : i + end);
  return [...rest.matchAll(/`+/gu)].some((run) => run[0].length === open);
}

/** What SVG calls its parts. Ones Rune also has (`text`) are SVG's only inside an `<svg>`, or when they are placed by x or y. */
const SVG_PART_TAGS =
  "g|path|circle|ellipse|line|rect|polygon|polyline|tspan|textPath|defs|linearGradient|radialGradient|stop|clipPath|mask|use|symbol|pattern|marker|title|desc|filter|feGaussianBlur|feOffset|feBlend|feFlood|feComposite|feMerge|feMergeNode|feColorMatrix|feDropShadow|feTurbulence|feDisplacementMap";
const SVG_ANY_RE = new RegExp(`<(?:svg|${SVG_PART_TAGS})[\\s/>]`, "u");
const SVG_TAG_RE = new RegExp(`<(/?)(svg|text|${SVG_PART_TAGS})(?=[\\s/>])`, "gu");

/**
 * Ordinary SVG written in a part, as the controls that draw it: `<svg>` is ui.Svg and `<circle>` ui.Svg.circle, which
 * an app without them gets as a stand-in. Nothing moves to another line.
 */
export function svgTags(code: string): string {
  if (!SVG_ANY_RE.test(code)) return code;
  let depth = 0;
  // Whether each open <text> is SVG's, so its closing tag follows it.
  const texts: boolean[] = [];
  return code.replace(SVG_TAG_RE, (match, closing: string, name: string, offset: number) => {
    const closesItself = () => /^<[\w.]+(?:[^<>"'{}]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})*\/>/u.test(code.slice(offset));
    if (name === "svg") {
      if (closing) depth = Math.max(0, depth - 1);
      else if (!closesItself()) depth++;
      return `<${closing}ui.Svg`;
    }
    if (name !== "text") return `<${closing}ui.Svg.${name}`;
    if (closing) return texts.pop() ?? depth > 0 ? "</ui.Svg.text" : match;
    const svg = depth > 0 || /^<text\s[^>]*?\b(?:x|y|textAnchor|text-anchor)=/u.test(code.slice(offset, offset + 300));
    if (!closesItself()) texts.push(svg);
    return svg ? "<ui.Svg.text" : match;
  });
}

/** Whether a reply may hold drawn parts; findDrawnParts says which. */
export const mayHaveDrawnParts = (text: string): boolean => text.includes("<") && QUICK_ROOT_RE.test(text);

/** The drawn parts written straight into a reply, in order, with the range each one takes up. */
export function findDrawnParts(text: string): DrawnRange[] {
  if (!mayHaveDrawnParts(text)) return [];
  const found: DrawnRange[] = [];
  // Setup with prose between it and the part that uses it.
  const loose: Setup[] = [];
  let fence: string | null = null;
  let misses = 0;
  let paragraph = 0;
  let i = 0;
  const lineEnd = (from: number) => {
    const end = text.indexOf("\n", from);
    return end < 0 ? text.length : end;
  };
  const elementAt = (from: number): number | null => {
    if (misses >= MAX_MISSES || at(ROOT_RE, text, from) === null) return null;
    try {
      return skipElement(text, from, 0);
    } catch {
      misses++;
      return null;
    }
  };
  while (i < text.length) {
    const end = lineEnd(i);
    const line = text.slice(i, end);
    const mark = FENCE_RE.exec(line);
    if (fence) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = null;
    } else if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) fence = mark[1]!;
    else if (!line.trim()) paragraph = end + 1;
    else if ((line[0] === "<" || line[0] === "c" || line[0] === "l" || line[0] === "v" || line[0] === "f" || line[0] === "a" || line[0] === "/") && !inCodeSpan(text, paragraph, i)) {
      const header = at(HEADER_RE, text, i);
      let from = i;
      if (header) from = Math.min(text.length, end + 1);
      const setup = setupAt(text, from);
      let root = from;
      try {
        root = skipSpace(text, setup ? setup.end : from);
      } catch {
        root = text.length;
      }
      let close = root === i || setup || header ? elementAt(root) : null;
      if (close !== null) {
        let start = i;
        let code = setup?.code ?? "";
        while (close !== null) {
          const jsx: string = text.slice(root, close);
          found.push({ setup: svgTags(code), jsx: svgTags(jsx), start, end: close });
          // `</col>;`, or another part on the same line.
          let after: number = close;
          while (text[after] === " " || text[after] === "\t" || text[after] === ";") after++;
          found[found.length - 1]!.end = after >= text.length || text[after] === "\n" ? after : close;
          i = after;
          close = text[after] === "<" ? elementAt(after) : null;
          start = root = after;
          code = "";
        }
        paragraph = i;
        if (text[i] === "\n") i++;
        continue;
      }
      if (setup) {
        loose.push(setup);
        i = Math.min(text.length, lineEnd(Math.max(i, setup.end - 1)) + 1);
        continue;
      }
    }
    i = end + 1;
  }
  if (found.length === 0) return [];
  // A run of statements further up belongs to the first later part, when a later part uses what it declares.
  const taken: DrawnRange[] = [];
  for (const setup of loose.reverse()) {
    const later = found.filter((part) => part.start >= setup.end);
    const uses = (code: string) => setup.names.some((name) => usedNames(code).has(name));
    if (later.length === 0 || !later.some((part) => uses(part.setup) || uses(part.jsx))) continue;
    later[0]!.setup = [svgTags(setup.code), later[0]!.setup].filter(Boolean).join("\n");
    taken.push({ setup: "", jsx: "", start: setup.start, end: setup.end });
  }
  return taken.length === 0 ? found : [...found, ...taken].sort((a, b) => a.start - b.start);
}

/** The part of earlier setup a part needs, so it stands alone: what it uses, what that uses, the latest of each name. */
function carriedSetup(earlier: readonly string[], part: DrawnPart): string[] {
  const needed = usedNames(`${part.setup}\n${part.jsx}`);
  for (const name of statementsOf(part.setup).flatMap(declaredNames)) needed.delete(name);
  const out: string[] = [];
  for (const statement of [...earlier].reverse()) {
    const names = declaredNames(statement);
    // A loop or a change after a declaration comes along with what it works on.
    if (!(names.length > 0 ? names : [...usedNames(statement)].filter((name) => !BEFORE_EXPRESSION.has(name))).some((name) => needed.has(name))) continue;
    for (const name of usedNames(statement)) needed.add(name);
    for (const name of names) needed.delete(name);
    out.unshift(statement);
  }
  return out;
}

const RUNE_HEADER = "// @stella/rune 1";
const PART_MARKER = "// @stella/part 1";
const PART_MARKER_RE = /^\uFEFF?\/\/ @stella\/rune 1[ \t]*\n\/\/ @stella\/part 1 carried=(\d+) setup=(\d+)[ \t]*(?:\n|$)/u;

/**
 * Controls newer than an app that draws parts one by one, each as a plain stand-in it can run: the block defines it
 * when the app's own @rune/ui has none.
 */
export const CONTROL_STAND_INS: Record<string, string> = {
  Table: String.raw`p=>{const s=v=>v==null?"":v===true?"yes":v===false?"no":String(v),R=p.head?p.rows:p.rows.slice(1),h=(p.head||p.rows[0]||[]).map(s),b=R.map(r=>r.map(s)),F=/^(|[-–—]|[−–\-+~≈<>]*\s?[$€£¥]?\d[\d.,:]*(\s?([-–−]|to)\s?[−\-]?[$€£¥]?\d[\d.,:]*)?\s?([%×x+]|[a-zA-Z/°]{1,5}(\/[a-z]{1,3})?)?(\s?\d+\s?[a-z]{1,3})?)$/,M=Math.max,c=[];for(let i=0;i<M(h.length,...b.map(r=>r.length));i++){const d=b.map(r=>r[i]||""),a=[h[i]||"",...d],e=i>0&&d.some(Boolean)&&d.every(v=>F.test(v));const q=(v,x)=>M(0,...(F.test(v)?[v]:v.split(/\s+/)).map(w=>w.length*x));c.push({e,k:Math.min(130,M(q(h[i]||"",7),...d.map(v=>q(v,F.test(v)?8.4:7.8)))),n:M(5,Math.min(26,M(...a.map(v=>v.length))),Math.min(18,(e?1.45:1.2)*M(...a.flatMap(v=>v.split(/\s+/).map(w=>w.length)))))})}const S=c.reduce((a,x)=>a+x.n,0),f=Math.min(1,(290-14*c.length)/c.reduce((a,x)=>a+x.k,0)),l=(r,k,t,z)=>ui.row({key:k,w:"full",gap:14,py:t?0:7,pb:7,align:"start"},c.map((x,i)=>ui.text(r[i]||"",{key:i,w:0,grow:x.n/S,minW:Math.floor(x.k*f),noWrap:f===1&&!t&&F.test(r[i]||"")&&(r[i]||"").length*8.4<=x.k,size:t?13:f===1?15:14,tabular:true,textAlign:x.e?"end":"start",weight:z?"semibold":t||i?"regular":"medium",color:t?"text-secondary":"text"})));return ui.col({w:"full"},[...(h.some(Boolean)?[l(h,"h",true,false)]:[]),...b.flatMap((r,i)=>[ui.box({key:"l"+i,w:"full",h:1,fill:"separator"}),l(r,"r"+i,false,!!p.total&&i===b.length-1)])])}`,
  Bars: String.raw`p=>{const d=stella.theme.dark,k=Object.keys(p.data),m=Math.max(0,...k.map(n=>p.data[n])),q=Math.ceil(Math.min(128,Math.max(0,...k.map(n=>Math.max(...n.split(/[\s-]+/).map(w=>w.length*7.6)))))),z=/[$€£¥]$/.test(p.prefix||"")&&k.some(n=>Math.round(p.data[n]*100)%100);return ui.col({w:"full",gap:12},k.map(n=>ui.row({key:n,w:"full",gap:10,minH:20,align:"center"},[ui.text(n,{w:"22%",minW:q,size:14}),ui.row({grow:1,w:0,h:9,radius:5,fill:d?"#ffffff12":"#1523480d"},[ui.box({w:(m?p.data[n]/m*100:0)+"%",h:9,radius:5,fill:p.color||(d?"#87b4ff":"#245ecd")})]),ui.text((p.prefix||"")+(z?p.data[n].toFixed(2):String(Math.round(p.data[n]*100)/100)).replace(/\B(?=(\d{3})+(?!\d))/g,",")+(p.suffix||""),{w:"22%",noWrap:true,textAlign:"end",weight:"medium",tabular:true,size:14})])))}`,
  Cards: String.raw`(()=>{var{col:c,row:d,box:W,text:f,icon:b}=ui,M=()=>stella.theme.dark;var z=()=>M()?"#ffffff0f":"#ffffffa6";var x=()=>Math.max(200,stella.viewport.width||280),y={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},u=(n)=>{let t=Object.hasOwn(y,n||"")?y[n]:null;return t?t[M()?1:0]:null};var w=(n,t)=>f(n,{size:13,color:"text-secondary",...t}),g=(n)=>Math.max(0,...String(n).split(/\s+/).map((t)=>t.length));var v=(n)=>{let t=Array.isArray(n)?{name:n[0],value:n[1],note:n[2],tone:n[3]}:n&&typeof n==="object"?n:{name:n};return{...t,name:p(t.name),value:p(t.value),note:p(t.note)}};function S({items:n}){let t=n.map(v),r=t.length,s=(e,l)=>{let a=(x()-8*(e-1))/e-28;return t.every((i)=>g(i.name)*7.2+(i.icon?20:0)<=a&&g(i.note)*7.2<=a&&(l>17?i.value.length:g(i.value))*l*0.6<=a)},o=[r,...r===4?[2]:[]].find((e)=>e<=4&&s(e,17));if(!o)return A({items:n});let h=s(o,24)&&t.every((e)=>e.value.length<=12)?24:s(o,20)&&t.every((e)=>e.value.length<=14)?20:t.every((e)=>e.value.length<=18)?17:15,k=(e,l)=>c({key:l,grow:1,w:0,minW:0,px:14,py:12,gap:3,radius:14,fill:z(),borderWidth:1,border:"separator"},[d({gap:6,align:"center"},[...e.icon?[b({name:e.icon,size:14,color:u(e.tone)||"text-secondary"})]:[],w(e.name,{grow:1,w:0,minW:0})]),...e.value?[f(e.value,{size:h,weight:"semibold",tabular:!0,color:u(e.tone)||"text"})]:[],...e.note?[w(e.note)]:[]]),m=[];for(let e=0;e<r;e+=o)m.push(d({key:"line"+e,w:"full",gap:8,align:"stretch"},t.slice(e,e+o).map((l,a)=>k(l,e+a))));return c({w:"full",gap:8},m)}function A({items:n}){return c({w:"full"},n.map(v).flatMap((t,r)=>{let s=t.value&&t.value.length*8<=x()*0.42,o=(h)=>f(t.value,{size:14,weight:"medium",tabular:!0,color:u(t.tone)||"text",...h});return[...r?[W({key:"rule"+r,w:"full",h:1,fill:"separator"})]:[],d({key:r,w:"full",gap:12,pt:r?9:2,pb:r<n.length-1?9:2,align:"center"},[...t.icon?[b({name:t.icon,size:18,color:u(t.tone)||"text-secondary"})]:[],c({grow:1,w:0,minW:0,gap:1},[f(t.name,{size:15,weight:"medium"}),...t.value&&!s?[o()]:[],...t.note?[w(t.note)]:[]]),...s?[o({noWrap:!0,textAlign:"end"})]:[]])]}))}function p(n){return n==null?"":n===!0?"yes":n===!1?"no":String(n)};return S})()`,
  List: String.raw`(()=>{var{col:a,row:u,box:h,text:o,icon:g}=ui,p=()=>stella.theme.dark;var d=()=>Math.max(200,stella.viewport.width||280),i={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},c=(t)=>{let e=Object.hasOwn(i,t||"")?i[t]:null;return e?e[p()?1:0]:null};var w=(t,e)=>o(t,{size:13,color:"text-secondary",...e});var m=(t)=>{let e=Array.isArray(t)?{name:t[0],value:t[1],note:t[2],tone:t[3]}:t&&typeof t==="object"?t:{name:t};return{...e,name:r(e.name),value:r(e.value),note:r(e.note)}};function y({items:t}){return a({w:"full"},t.map(m).flatMap((e,n)=>{let s=e.value&&e.value.length*8<=d()*0.42,l=(f)=>o(e.value,{size:14,weight:"medium",tabular:!0,color:c(e.tone)||"text",...f});return[...n?[h({key:"rule"+n,w:"full",h:1,fill:"separator"})]:[],u({key:n,w:"full",gap:12,pt:n?9:2,pb:n<t.length-1?9:2,align:"center"},[...e.icon?[g({name:e.icon,size:18,color:c(e.tone)||"text-secondary"})]:[],a({grow:1,w:0,minW:0,gap:1},[o(e.name,{size:15,weight:"medium"}),...e.value&&!s?[l()]:[],...e.note?[w(e.note)]:[]]),...s?[l({noWrap:!0,textAlign:"end"})]:[]])]}))}function r(t){return t==null?"":t===!0?"yes":t===!1?"no":String(t)};return y})()`,
  Split: String.raw`(()=>{var{col:d,row:f,box:v,text:u}=ui,h=()=>stella.theme.dark;var A=()=>h()?"#ffffff1a":"#1523481a",S=()=>Math.max(200,stella.viewport.width||280),k={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},j=(r)=>{let n=Object.hasOwn(k,r||"")?k[r]:null;return n?n[h()?1:0]:null},W={good:"#3aa374",warn:"#e2a43f",bad:"#e35d61"},O=(r,n)=>{let a=h()?["#8db1fa","#5f88dc","#40619f","#32466c"]:["#2f5fc6","#6c95e8","#a3bdf0","#c5d3f0"];return n>1&&r>=Math.min(n,5)-1&&n>3?A():a[Math.min(r,3)]},w=(r,n)=>u(r,{size:13,color:"text-secondary",...n});var P=(r,n,a)=>{let i=/^\s?[$€£¥]$/.test(a),o=i?a.trim():n,s=i?"":a,c=/[$€£¥]$/.test(o)&&r.some((l)=>Math.round(l*100)%100!==0);return(l)=>(l<0?"−":"")+o+(c?Math.abs(l).toFixed(2):String(Math.round(Math.abs(l)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+s};function E({data:r,prefix:n="",suffix:a="",tones:i={}}){let o=Object.keys(r),s=o.map((t)=>r[t]),c=s.reduce((t,e)=>t+e,0),l=o.length;if(!(c>0)||s.some((t)=>!(t>=0)))throw Error("Split needs non-negative numbers that add up to more than 0.");let z=o.some((t)=>j(i[t])),m=(t)=>z?Object.hasOwn(W,i[o[t]]||"")?W[i[o[t]]]:h()?"#ffffff40":"#15234840":O(t,l),g=P(s,n,a),p=a.trim()==="%"||!n&&!a&&Math.abs(c-100)<1,y=(t)=>{let e=t/c*100;return e>0&&e<1?"<1%":Math.round(e)+"%"},b=(S()-12*(l-1))/l,M=l<=4&&o.every((t,e)=>t.length*7.2+14<=b&&g(s[e]).length*12+(p?0:36)<=b),x=(t,e)=>v({w:8,h:8,radius:2,fill:m(t),...e});return d({w:"full",gap:M?10:6},[f({w:"full",h:12,gap:2},o.flatMap((t,e)=>s[e]>0?[v({key:t,grow:s[e]/c,w:0,minW:3,h:12,radius:3,fill:m(e)})]:[])),M?f({w:"full",gap:12},o.map((t,e)=>d({key:t,grow:1,w:0,minW:0},[f({gap:6,align:"center"},[x(e),w(t,{noWrap:!0})]),f({gap:6,align:"end"},[u(g(s[e]),{size:20,weight:"semibold",tabular:!0,noWrap:!0}),...p?[]:[w(y(s[e]),{noWrap:!0,tabular:!0,pb:2})]])]))):d({w:"full"},o.map((t,e)=>f({key:t,w:"full",gap:9,py:4,align:"start"},[x(e,{mt:7}),u(t,{size:15,grow:1,w:0,minW:0}),u(g(s[e]),{size:15,weight:"medium",noWrap:!0,tabular:!0}),...p?[]:[w(y(s[e]),{noWrap:!0,tabular:!0,minW:34,textAlign:"end",mt:2})]])))])};return E})()`,
  Stepper: String.raw`(()=>{var{row:p,box:d,text:i,icon:w}=ui,m=()=>stella.theme.dark;var y=()=>m()?"#ffffff0f":"#ffffffa6";function b({label:n,value:t,onChange:c,min:r=0,max:o=999,step:s=1,prefix:f="",suffix:u=""}){let h=(e)=>()=>c(Math.min(o,Math.max(r,Number((t+e).toFixed(8))))),l=(e,a,g)=>d({w:36,h:36,radius:18,center:!0,fill:y(),borderWidth:1,border:"separator",role:"button",label:(a>0?"More ":"Fewer ")+(n||""),pressScale:0.94,...g?{opacity:0.4}:{onPress:h(a)}},[w({name:e,size:16})]);return p({w:"full",align:"center",gap:10},[i(n||"",{grow:1,minW:0,w:0,weight:"medium"}),l("minus",-s,t<=r),i(f+t+u,{minW:34,textAlign:"center",weight:"semibold",size:18,tabular:!0}),l("plus",s,t>=o)])};return b})()`,
  Play: String.raw`(()=>{var{col:d,row:c,text:w,icon:m}=ui,a=()=>stella.theme.dark,b=()=>a()?"#7ba5f7":"#3f70d6";var f=(e,n=[])=>{if(Array.isArray(e))e.forEach((r)=>f(r,n));else if(e!=null&&typeof e!=="boolean")n.push(e);return n};var y={};function x({id:e,seconds:n=3,loop:r=!0,label:o="Play",children:u}){let t=y[e||o]??={at:0,timer:0},h=f(u).find((s)=>typeof s==="function"),i=()=>{stella.clearInterval(t.timer),t.timer=0},g=()=>{let s=Date.now()-(t.at>=1?0:t.at)*n*1000,p=Date.now()+60000;t.timer=stella.setInterval(()=>{let l=(Date.now()-s)/(n*1000);if(t.at=r?l%1:Math.min(1,l),!r&&l>=1||Date.now()>p)i()},40)};return d({w:"full",gap:12},[h(t.at),c({w:"full"},[c({align:"center",gap:8,radius:20,px:16,h:40,fill:b(),role:"button",label:t.timer?"Pause":o,pressScale:0.97,onPress:()=>t.timer?i():g()},[m({name:t.timer?"pause":"play",size:16,color:a()?"#101723":"#ffffff"}),w(t.timer?"Pause":o,{size:15,weight:"medium",color:a()?"#101723":"#ffffff"})])])])};return x})()`,
  Svg: String.raw`(()=>{var{box:_,text:st}=ui,tt=()=>stella.theme.dark,at=()=>tt()?"#7ba5f7":"#3f70d6";var it=()=>Math.max(200,stella.viewport.width||280);var g=(t,e=0)=>{let c=parseFloat(t);return c===c?c:e},R=(t,e=[])=>{if(Array.isArray(t))t.forEach((c)=>R(c,e));else if(t!=null&&typeof t!=="boolean")e.push(t);return e},F=(t,e)=>[t[0]*e[0]+t[2]*e[1],t[1]*e[0]+t[3]*e[1],t[0]*e[2]+t[2]*e[3],t[1]*e[2]+t[3]*e[3],t[0]*e[4]+t[2]*e[5]+t[4],t[1]*e[4]+t[3]*e[5]+t[5]],H=(t,e,c)=>[t[0]*e+t[2]*c+t[4],t[1]*e+t[3]*c+t[5]];function et(t,e){for(let[,c,A]of String(e||"").matchAll(/(\w+)\s*\(([^)]*)\)/g)){let[w=0,f,u=0,h,n,i]=(A.match(/-?[\d.]+(?:e-?\d+)?/g)||[]).map(Number),r=w*Math.PI/180;if(c==="translate")t=F(t,[1,0,0,1,w,f||0]);else if(c==="scale")t=F(t,[w,0,0,f??w,0,0]);else if(c==="rotate")t=F(F(F(t,[1,0,0,1,f||0,u]),[Math.cos(r),Math.sin(r),-Math.sin(r),Math.cos(r),0,0]),[1,0,0,1,-(f||0),-u]);else if(c==="matrix")t=F(t,[w,f,u,h,n,i]);else if(c==="skewX")t=F(t,[1,0,Math.tan(r),1,0,0]);else if(c==="skewY")t=F(t,[1,Math.tan(r),0,1,0,0])}return t}var ct={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7,Z:0};function rt(t,e){let c=[],A=Math.sqrt(Math.abs(e[0]*e[3]-e[1]*e[2]))||1,w=Math.atan2(e[1],e[0])*180/Math.PI,f=0,u=0,h=0,n=0;for(let[,i,r]of String(t||"").matchAll(/([a-zA-Z])([^a-zA-Z]*(?:e-?\d+[^a-zA-Z]*)*)/g)){let o=i.toUpperCase(),l=ct[o],s=i!==o;if(l===void 0)continue;let p=(o==="A"?r.replace(/^|\s+|,/g," ").replace(/((?:\s*-?[\d.]+){3})\s*([01])\s*([01])\s*(-?[\d.]+)\s*(-?[\d.]+)/g,"$1 $2 $3 $4 $5 "):r).match(/-?(?:\d*\.\d+|\d+)(?:e-?\d+)?/g)?.map(Number)||[];if(o==="Z"){c.push(["Z"]),f=h,u=n;continue}for(let a=0;a+l<=p.length;a+=l){let M=p.slice(a,a+l),y=s?f:0,W=s?u:0;if(o==="H"||o==="V"){if(o==="H")f=M[0]+y;else u=M[0]+W;c.push(["L",...H(e,f,u)]);continue}if(o==="A"){f=M[5]+y,u=M[6]+W,c.push(["A",M[0]*A,M[1]*A,M[2]+w,M[3],e[0]*e[3]<e[1]*e[2]?1-M[4]:M[4],...H(e,f,u)]);continue}let v=[];for(let z=0;z<l;z+=2)v.push(...H(e,M[z]+y,M[z+1]+W));if(f=M[l-2]+y,u=M[l-1]+W,o==="M"&&!a)h=f,n=u;c.push([o==="M"&&a?"L":o,...v])}}return c}var J=0.5523;function nt(t,e){let c=g(e.x),A=g(e.y),w=g(e.width),f=g(e.height),u=g(e.cx),h=g(e.cy);if(t==="path")return e.d;if(t==="line")return"M"+g(e.x1)+" "+g(e.y1)+"L"+g(e.x2)+" "+g(e.y2);if(t==="polyline"||t==="polygon")return"M"+String(e.points||"").trim()+(t==="polygon"?"Z":"");if(t==="rect"){let n=Math.min(g(e.rx??e.ry),w/2,f/2);return n>0?"M"+(c+n)+" "+A+"h"+(w-2*n)+"a"+[n,n,0,0,1,n,n]+"v"+(f-2*n)+"a"+[n,n,0,0,1,-n,n]+"h"+(2*n-w)+"a"+[n,n,0,0,1,-n,-n]+"v"+(2*n-f)+"a"+[n,n,0,0,1,n,-n]+"Z":"M"+c+" "+A+"h"+w+"v"+f+"h"+-w+"Z"}if(t==="circle"||t==="ellipse"){let n=g(e.r??e.rx),i=g(e.r??e.ry),r=n*J,o=i*J;return n>0&&i>0?"M"+(u-n)+" "+h+"C"+[u-n,h-o,u-r,h-i,u,h-i,u+r,h-i,u+n,h-o,u+n,h,u+n,h+o,u+r,h+i,u,h+i,u-r,h+i,u-n,h+o,u-n,h]+"Z":""}return""}var ft=/^(defs|clipPath|mask|filter|pattern|symbol|marker|title|desc|style|.*Gradient)$/,ut=["fill","stroke","strokeWidth","fontSize","fontWeight","textAnchor","fillOpacity","strokeOpacity"],Z=(t,e)=>t[e]??t[e.replace(/[A-Z]/g,(c)=>"-"+c.toLowerCase())],q=(t)=>t.c.map((e)=>typeof e==="object"?q(e):e).join("");function I(t,e,c,A){if(!t||typeof t!=="object"||!t.svg||ft.test(t.svg))return null;let w=t.a,f={...c,opacity:(c.opacity??1)*g(Z(w,"opacity"),1)};for(let i of ut)if(Z(w,i)!=null)f[i]=Z(w,i);let u=et(e,w.transform),h=null,n=(i,r,o=0)=>{h=h?[Math.min(h[0],i-o),Math.min(h[1],r-o),Math.max(h[2],i+o),Math.max(h[3],r+o)]:[i-o,r-o,i+o,r+o]};if(t.svg==="text"){let i=g(f.fontSize,13),r=q(t).length*i*0.54,o=g(w.x??t.c[0]?.a?.x)+g(w.dx),l=g(w.y??t.c[0]?.a?.y)+g(w.dy),s=f.textAnchor==="middle"?o-r/2:f.textAnchor==="end"?o-r:o;for(let[p,a]of[[s,l-i*0.8],[s+r,l-i*0.8],[s,l+i*0.25],[s+r,l+i*0.25]])n(...H(u,p,a))}else for(let[i,...r]of rt(nt(t.svg,w),u))if(i==="A")n(r[5],r[6]);else for(let o=0;o<r.length;o+=2)n(r[o],r[o+1]);if(h)A(t,u,f,h);else for(let i of t.c){let r=I(i,u,f,A);if(r)n(r[0],r[1]),n(r[2],r[3])}return h}var ht=(t)=>({children:e,style:c,...A}={})=>({svg:t,a:{...A,...c},c:R(e)}),L=[1,0,0,1,0,0];function pt(t){let{children:e,viewBox:c,onDrag:A,onPress:w,onClick:f,style:u,label:h,...n}=t,i=typeof c==="string"?c.trim().split(/[\s,]+/).map(Number):c||[0,0,g(n.width,320),g(n.height,200)],[r,o,l,s]=i;if(!(l>0&&s>0))throw Error('svg needs a viewBox, like "0 0 340 220"');let p={svg:"g",a:{...n,x:void 0,y:void 0,...u},c:R(e)},a=[],M=[];(function m(d){if(!d||!d.a||/^(filter|mask|pattern|.*Gradient)$/.test(d.svg))return;for(let[x,b]of[[["x","width","cx","x1","x2","rx"],l],[["y","height","cy","y1","y2","ry"],s],[["r"],Math.min(l,s)]])for(let k of x)if(/^-?[\d.]+%$/.test(d.a[k]))d.a[k]=g(d.a[k])/100*b;d.c.forEach(m)})(p);let[y,W,v,z]=[r,o,r+l,o+s],E=[[y,W],[v,W],[y,z],[v,z]].map((m)=>[m,!1]);I(p,L,{},(m,d,x,b)=>{if(/^(text|line|polyline)$/.test(m.svg)||x.fill==="none"||x.opacity*g(x.fillOpacity,1)<0.6)return;for(let k of E)if(b[0]<=k[0][0]+1&&b[2]>=k[0][0]-1&&b[1]<=k[0][1]+1&&b[3]>=k[0][1]-1)k[1]=!0});let N=E.every((m)=>m[1]);if(!N)I(p,L,{},(m,d,x,b)=>{if(m.svg==="text"||x.opacity>0.1&&b[2]-b[0]<l&&b[3]-b[1]<s)y=Math.min(y,b[0]-2),W=Math.min(W,b[1]-1),v=Math.max(v,b[2]+2),z=Math.max(z,b[3]+2)});y=Math.max(y,r-l*0.4),W=Math.max(W,o-s*0.4),v=Math.min(v,r+l*1.4),z=Math.min(z,o+s*1.4);let C=typeof n.width==="number"||/^\d+(px)?$/.test(n.width||"")?g(n.width):0,D=it(),G=(v-y)/l,j=l,lt=s;[r,o,l,s]=[y,W,v-y,z-W];let O;if(!ui.picture)O=Math.min(D,Math.max(24,(C&&C!==j?C:j<200?280:Math.max(j*1.2,Math.min(j*1.65,460*j/lt)))*G))/l;else if(C&&C!==j&&C*G<D*0.88)O=Math.max(24,C*G)/l;else if(O=Math.min(D/l,520/s,j<200?280/j:2.2),O*l>=D*0.88)O=D/l;else if(N){let m=[],d=D/O,x=r-(d-l)/2,b=!0;if(I(p,L,{},(k,S,B,P)=>{if(k.svg==="text"||P[0]>r+1&&P[2]<r+l-1)return;if((k.svg==="rect"||k.svg==="line"&&P[1]===P[3])&&P[0]<=r+1&&P[2]>=r+l-1&&!S[1]&&!S[2])m.push([k,S]);else b=!1}),b){for(let[k,S]of m){let B=(x-S[4])/S[0],P=(x+d-S[4])/S[0];Object.assign(k.a,k.svg==="rect"?{x:B,width:P-B}:{x1:B,x2:P})}r=x,l=d}}let T=Math.round(O*l),U=Math.round(s*O),K=(m,d)=>{if(!m||typeof m!=="object"||!m.svg)return;let{a:x}=m,b=x.onPress||x.onClick;if(x.onDrag)a.push(x.onDrag);if(b){let S=I(m,d,{},()=>{});if(S)M.push([b,S,String(x.label??x["aria-label"]??"")])}let k=et(d,x.transform);for(let S of m.c)K(S,k)};K(p,L);let V=A||a[0],Q=w||f,X=(m,d,x)=>Math.min(d+x,Math.max(d,m)),Y=12/O;return _({w:T,h:U,...N?{radius:14,clip:!0}:{},...h?{label:h}:{},...Q?{onPress:Q}:{},...V?{cursor:"grab",onDrag:(m)=>V({...m,x:X(r+m.fx*l,r,l),y:X(o+m.fy*s,o,s)})}:{}},[...ui.picture?[ui.picture({w:T,h:U,viewBox:[r,o,l,s],least:Y,accent:at(),art:ot(p)})]:dt(p,[r,o,l,s],T,U,O,Y),...M.map(([m,d,x],b)=>{let k=Math.max(36,(d[2]-d[0])*O),S=Math.max(36,(d[3]-d[1])*O);return _({key:"press"+b,w:k,h:S,radius:10,role:"button",label:x||"Option "+(b+1),onPress:m,pin:{left:((d[0]+d[2])/2-r)*O-k/2,top:((d[1]+d[3])/2-o)*O-S/2}})})])}for(let t of["g","path","circle","ellipse","line","rect","polygon","polyline","text","tspan","textPath","defs","linearGradient","radialGradient","stop","clipPath","mask","use","symbol","pattern","marker","title","desc","filter","feGaussianBlur","feOffset","feBlend","feFlood","feComposite","feMerge","feMergeNode","feColorMatrix","feDropShadow","feTurbulence","feDisplacementMap"])pt[t]=ht(t);var ot=(t)=>typeof t!=="object"?String(t):{svg:t.svg,a:Object.fromEntries(Object.entries(t.a).filter(([,e])=>typeof e==="string"||typeof e==="number")),c:t.c.filter((e)=>typeof e!=="object"||e.svg).map(ot)},gt={white:"#ffffff",black:"#111111",red:"#e35d61",orange:"#e2a43f",yellow:"#f2c94c",gold:"#e0b040",green:"#3aa374",blue:"#4878db",navy:"#1f3a6e",purple:"#8d6bd6",pink:"#e58fb5",brown:"#8a5a3c",silver:"#c4c8d0"};function dt(t,[e,c],A,w,f,u){let h={},n=[],i=[];(function l(s){if(s&&s.a){if(s.a.id)h[s.a.id]=s;s.c.forEach(l)}})(t);let r=(l)=>Math.round(Math.min(255,Math.max(0,l))).toString(16).padStart(2,"0"),o=(l,s,p)=>{let a=String(l??(p?"currentColor":"#808080")).trim(),M=/^url\(["']?#([^"')]+)/.exec(a);if(M){let W=h[M[1]]?.c.filter((z)=>z.svg==="stop")||[],v=W[Math.floor(W.length/2)];a=String(v?Z(v.a,"stopColor"):"#9aa3b2"),s*=g(v&&Z(v.a,"stopOpacity"),1)}if(a==="none"||a==="transparent"||s<0.02)return null;if(a==="currentColor"||a==="text")a=tt()?"#f1f1f4":"#1c1d22";let y=/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?/.exec(a);if(y)a="#"+r(+y[1])+r(+y[2])+r(+y[3]),s*=y[4]?+y[4]:1;if(a=gt[a]||a,/^#[\da-f]{3}$/i.test(a))a="#"+a.slice(1).replace(/./g,"$&$&");if(/^#[\da-f]{8}$/i.test(a))s*=parseInt(a.slice(7),16)/255,a=a.slice(0,7);return(/^#[\da-f]{6}$/i.test(a)?a:"#8d93a1")+(s<0.995?r(s*255):"")};return I(t,[f,0,0,f,-e*f,-c*f],{},(l,s,p,a)=>{if(l.svg==="text"){let v=Math.max(12,g(p.fontSize,13)*f),z=p.textAnchor==="middle",E=p.textAnchor==="end";i.push(st(q(l),{key:"said"+i.length,size:v,lineHeight:Math.round(v*1.25),color:o(p.fill,1,!0)||"text",weight:g(p.fontWeight,p.fontWeight==="bold"?700:400)>=600?"semibold":"regular",noWrap:!0,pin:{left:z?(a[0]+a[2])/2-150:E?a[2]-300:a[0],top:a[1]-v*0.1},...z||E?{w:300,textAlign:z?"center":"end"}:{}}));return}let M=rt(nt(l.svg,l.a),s).map(([v,...z])=>v+z.map((E)=>Math.round(E*100)/100).join(" ")).join(""),y=/^(line|polyline)$/.test(l.svg)&&p.fill==null?null:o(p.fill,p.opacity*g(p.fillOpacity,1)),W=p.stroke?o(p.stroke,p.opacity*g(p.strokeOpacity,1)):null;if(M&&(y||W)&&n.length<128)n.push({d:M,...y?{fill:y}:{},...W?{stroke:W,strokeWidth:Math.max(0.5,g(p.strokeWidth,1)*Math.sqrt(Math.abs(s[0]*s[3]-s[1]*s[2])))}:{}})}),[...n.length?[ui.vector({w:A,h:w,paths:n})]:[],...i]};return pt})()`,
  Pie: String.raw`(()=>{var{col:z,row:v,box:p,text:d}=ui,k=()=>stella.theme.dark;var A=()=>k()?"#ffffff1a":"#1523481a";var S=(n,r)=>{let o=k()?["#8db1fa","#5f88dc","#40619f","#32466c"]:["#2f5fc6","#6c95e8","#a3bdf0","#c5d3f0"];return r>1&&n>=Math.min(r,5)-1&&r>3?A():o[Math.min(n,3)]},j=(n,r)=>d(n,{size:13,color:"text-secondary",...r});var O=(n,r,o)=>{let l=/^\s?[$€£¥]$/.test(o),a=l?o.trim():r,i=l?"":o,u=/[$€£¥]$/.test(a)&&n.some((s)=>Math.round(s*100)%100!==0);return(s)=>(s<0?"−":"")+a+(u?Math.abs(s).toFixed(2):String(Math.round(Math.abs(s)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+i};function P({data:n,prefix:r="",suffix:o=""}){let l=Object.keys(n),a=l.map((t)=>n[t]),i=a.reduce((t,e)=>t+e,0);if(!(i>0)||a.some((t)=>!(t>=0)))throw Error("Pie needs non-negative numbers that add up to more than 0.");let u=O(a,r,o),s=(t)=>S(t,l.length),w=(t)=>{let e=t/i*100;return e>0&&e<1?"<1%":Math.round(e)+"%"},m=o.trim()==="%"||!r&&!o&&Math.abs(i-100)<1,f=(t,e)=>(50+e*Math.sin(t*2*Math.PI)).toFixed(2)+" "+(50-e*Math.cos(t*2*Math.PI)).toFixed(2),y=0,W=l.flatMap((t,e)=>{let b=y,c=n[t]/i;y+=c;let M=Math.min(0.004,c/4),h=c>0.995?0:b+M,g=c>0.995?0.9999:b+c-M,x=g-h>0.5?1:0;return c>0?[{d:"M"+f(h,50)+" A50 50 0 "+x+" 1 "+f(g,50)+" L"+f(g,36)+" A36 36 0 "+x+" 0 "+f(h,36)+" Z",fill:s(e)}]:[]});return v({w:"full",gap:20,align:"center"},[p({w:100,h:100},[ui.vector({w:100,h:100,paths:W})]),z({grow:1,w:0},l.flatMap((t,e)=>[...e?[p({key:"rule"+e,w:"full",h:1,fill:"separator"})]:[],v({key:t,w:"full",gap:9,py:5,align:"start"},[p({w:8,h:8,mt:6,radius:2,fill:s(e)}),d(t,{size:14,grow:1,w:0,minW:0}),d(m?w(n[t]):u(n[t]),{size:14,noWrap:!0,tabular:!0,weight:"medium"}),...m?[]:[j(w(n[t]),{noWrap:!0,tabular:!0,minW:34,textAlign:"end"})]])]))])};return P})()`,
  Line: String.raw`(()=>{var{box:S,text:j,icon:F}=ui,z=()=>stella.theme.dark,O=()=>z()?"#7ba5f7":"#3f70d6";var P=()=>Math.max(200,stella.viewport.width||280);var E=(f,p,i)=>{let c=/^\s?[$€£¥]$/.test(i),e=c?i.trim():p,l=c?"":i,n=/[$€£¥]$/.test(e)&&f.some((o)=>Math.round(o*100)%100!==0);return(o)=>(o<0?"−":"")+e+(n?Math.abs(o).toFixed(2):String(Math.round(Math.abs(o)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+l};function I({data:f,prefix:p="",suffix:i=""}){let c=Object.keys(f),e=c.map((t)=>f[t]);if(e.length<2||e.some((t)=>!Number.isFinite(t)))throw Error("Line needs two or more numbers.");let l=Math.round(Math.min(ui.picture?1/0:560,P())),n=Math.round(Math.min(172,Math.max(124,l*0.23))),o=O(),s=e.length-1,u=Math.min(...e),w=Math.max(...e),a=(t)=>5+t*(l-12)/s,h=(t)=>n-20-(w>u?(t-u)/(w-u):0.5)*(n-52),m=E(e,p,i),y=e.map((t,r)=>(r?"L":"M")+a(r).toFixed(1)+" "+h(t).toFixed(1)).join(" "),b=(t,r)=>"M"+(a(t)-r).toFixed(1)+" "+h(e[t]).toFixed(1)+" a"+r+" "+r+" 0 1 0 "+2*r+" 0 a"+r+" "+r+" 0 1 0 "+-2*r+" 0",d=(t,r,v,k,A)=>{let W=r.length*k*0.6+4;return j(r,{key:v+"-"+t,size:k,noWrap:!0,tabular:!0,pin:{left:Math.round(Math.min(l-W,Math.max(0,a(t)-W/2))),top:v},...A})},g=[s];for(let t of[0,e.indexOf(w),e.indexOf(u)])if(g.every((r)=>Math.abs(a(t)-a(r))>64))g.push(t);let M=[0,s],x=Math.round(s/2);if(s>1&&[0,s].every((t)=>Math.abs(a(x)-a(t))>72))M.push(x);return S({w:l,h:n+18},[ui.vector({w:l,h:n,paths:[{d:y+" L"+a(s).toFixed(1)+" "+(n-6)+" L5 "+(n-6)+" Z",fill:o+"10"},{d:"M0 "+(n-5.5)+" H"+l,stroke:z()?"#ffffff1f":"#1523481f",strokeWidth:1},{d:y,stroke:o,strokeWidth:2},{d:b(s,7),fill:o+"33"},...g.map((t)=>({d:b(t,t===s?4:3),fill:o}))]}),...g.map((t)=>t===s?d(t,m(e[t]),Math.round(h(e[t]))-30,16,{weight:"semibold"}):d(t,m(e[t]),Math.round(h(e[t]))-23,13,{color:"text-secondary"})),...M.map((t)=>d(t,c[t],n,12,{color:"text-secondary"}))])};return I})()`,
  Flow: String.raw`(()=>{var{col:f,row:p,box:h,text:a,icon:k}=ui,g=()=>stella.theme.dark,d=()=>g()?"#7ba5f7":"#3f70d6",W=()=>g()?"#ffffff0f":"#ffffffa6",y=()=>g()?"#ffffff1a":"#1523481a",z=()=>Math.max(200,stella.viewport.width||280);var b=(i,o)=>a(i,{size:13,color:"text-secondary",...o}),M=(i)=>Math.max(0,...String(i).split(/\s+/).map((o)=>o.length));function S({steps:i,at:o}){let r=i.map((t)=>{let[e,...n]=(Array.isArray(t)?t:[t]).filter((m)=>m!=null&&m!=="").map(String);return[e||"",n.join(" · ")]}),c=r.length-1;if(c<1)throw Error("Flow needs two or more steps.");let s=typeof o==="string"?r.findIndex(([t])=>t===o):typeof o==="number"?o:-1,l=r.every(([t,e])=>e&&t.length<=9&&/\d/.test(t)),x=g()?"#101723":"#ffffff",w=(t)=>l?h({w:9,h:9,m:0,mt:6,radius:5,fill:t===s||s<0?d():y()}):h({w:22,h:22,radius:11,center:!0,fill:t===s?d():t<s?y():W(),borderWidth:1,border:t===s?d():"separator"},[t<s?k({name:"check",size:13,color:"text-secondary"}):a(t+1,{size:12,weight:"semibold",tabular:!0,color:t===s?x:"text-secondary"})]),u=(z()-10*c)/r.length;if(!l&&r.length<5&&r.every(([t,e])=>M(t)*8<=u&&M(e)*7.2<=u&&t.length*8<=u*2&&e.length*7<=u*2))return p({w:"full",gap:10,align:"start"},r.map(([t,e],n)=>f({key:n,grow:1,w:0,minW:0,gap:7},[p({w:"full",gap:10,align:"center"},[w(n),h({grow:1,w:0,h:1,fill:n<c?"control-off":"#00000000"})]),f({w:"full",gap:1},[a(t,{size:14,weight:"medium"}),...e?[b(e)]:[]])])));let v=l?Math.max(...r.map(([t])=>t.length))*8.4+2:0;return f({w:"full"},r.map(([t,e],n)=>p({key:n,w:"full",gap:12,align:"stretch"},[...l?[a(t,{w:Math.ceil(v),size:14,noWrap:!0,tabular:!0,textAlign:"end",color:"text-secondary"})]:[],f({w:l?9:22,align:"center",gap:l?3:4},[w(n),...n<c?[h({w:1,grow:1,minH:6,fill:"control-off",mb:l?-3:4})]:[]]),f({grow:1,w:0,minW:0,gap:1,pb:n<c?14:0},l?[a(e,{size:15,weight:n===s?"semibold":"regular"})]:[a(t,{size:15,weight:"medium"}),...e?[b(e)]:[]])])))};return S})()`,
};

const STAND_IN_LINE_RE = /^if\(!ui\.(\w+)\)ui\.(\w+)=/u;

// What each stand-in is for. ui.Bars is older than its prefix, and came by it together with ui.Table.
const STAND_IN_USES: Record<string, RegExp> = { Bars: /\bui\.Bars\b[^]*\bprefix\b/u, Table: /\bui\.Table\b/u, Cards: /\bui\.Cards\b/u, List: /\bui\.List\b/u, Split: /\bui\.Split\b/u, Pie: /\bui\.Pie\b/u, Line: /\bui\.Line\b/u, Svg: /\bui\.Svg\b/u, Stepper: /\bui\.Stepper\b/u, Play: /\bui\.Play\b/u, Flow: /\bui\.Flow\b/u };

// Bars first: ui.Table missing is what tells an older app.
const standInLines = (code: string): string[] =>
  Object.keys(STAND_IN_USES)
    .filter((name) => STAND_IN_USES[name]!.test(code))
    .map((name) => `if(!ui.${name === "Bars" ? "Table" : name})ui.${name}=${CONTROL_STAND_INS[name]!};`);

const lineCount = (code: string): number => (code ? code.split("\n").length : 0);

// Apps without this centre a small block (one figure, a few choices) in the bubble; a full-width column keeps it at the text's left edge.
const EDGE_OPEN = '<col w="full">';
const EDGE_CLOSE = "</col>";

/** One part as a block of Rune complete by itself: what it carries from earlier parts, its own setup, its JSX. */
export function drawnPartSource(part: DrawnPart, earlier: readonly DrawnPart[]): string {
  const carried = carriedSetup(earlier.flatMap((other) => statementsOf(other.setup)), part);
  const code = [...carried, part.setup, part.jsx].join("\n");
  const before = [...standInLines(code), ...carried].join("\n");
  return [RUNE_HEADER, `${PART_MARKER} carried=${lineCount(before)} setup=${lineCount(part.setup)}`, before, part.setup, EDGE_OPEN + part.jsx + EDGE_CLOSE].filter(Boolean).join("\n");
}

/** One part as the ```view block synced history carries: complete by itself, and marked so apps that know parts read it back. */
export function drawnPartBlock(part: DrawnPart, earlier: readonly DrawnPart[]): string {
  return viewBlock(drawnPartSource(part, earlier));
}

function viewBlock(body: string): string {
  const longest = Math.max(2, ...[...body.matchAll(/`{3,}/gu)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}view\n${body}\n${fence}`;
}

export const hasDrawnPartMarker = (text: string): boolean => text.includes(PART_MARKER) || text.includes(LINKED_MARKER);

/** The part a ```view block carries, when it is one of those. */
export function drawnPartFromView(source: string): DrawnPart | null {
  const mark = PART_MARKER_RE.exec(source);
  if (!mark) return null;
  const body = source.slice(mark[0].length).split("\n");
  const standIns = body.slice(0, Number(mark[1])).filter((line) => STAND_IN_LINE_RE.test(line));
  const lines = body.slice(Number(mark[1]));
  const setup = lines.slice(0, Number(mark[2])).join("\n");
  const drawn = lines.slice(Number(mark[2])).join("\n").trim();
  const jsx = drawn.startsWith(EDGE_OPEN) && drawn.endsWith(EDGE_CLOSE) ? drawn.slice(EDGE_OPEN.length, -EDGE_CLOSE.length) : drawn;
  return jsx ? { setup, jsx, ...(standIns.length ? { standIns } : {}) } : null;
}
/** Marks the wrapper of a part that threw while drawing, in the tree drawnPartsModule's run draws. */
export const PART_PROBLEM_LABEL = "stella-part-problem:";

/**
 * All of a reply's parts as one Rune module, so they share state and setup: its root holds one column per part, in
 * order. A part that throws leaves its column empty with the error as its label; the others still draw. Parts in
 * `without` (the ones that don't compile) are left out.
 */
export function drawnPartsModule(parts: readonly DrawnPart[], without: ReadonlySet<number> = new Set(), gap = 0): { source: string; partAtLine: (line: number) => number } {
  // A control newer than this app still draws, from the stand-in its block brought. One that tests for another control
  // goes first, before that control's own stand-in makes it look present.
  const standIns = [...new Set(parts.flatMap((part) => part.standIns ?? []))];
  const own = (line: string) => STAND_IN_LINE_RE.exec(line)?.[1] === STAND_IN_LINE_RE.exec(line)?.[2];
  const lines = [
    RUNE_HEADER,
    'const ui=require("@rune/ui"),stella=require("@stella/view");module.exports={render(view){const $drawn=[],$problems=[],$said=(e)=>String(e&&e.message||e),$part=(i,draw)=>{try{$drawn[i]=[].concat(draw())}catch(e){$problems[i]=$said(e)}};let $at=0;try{',
    ...standIns.filter((line) => !own(line)),
    ...standIns.filter(own),
  ];
  const starts: number[] = [];
  parts.forEach((part, i) => {
    starts.push(lines.length + 1);
    if (without.has(i)) return;
    // Each part's setup opens a scope inside the last one: later parts see it, and may declare a name again.
    lines.push(`{$at=${i};`, ...(part.setup ? part.setup.split("\n") : []), `;$part(${i},()=>(`, ...part.jsx.split("\n"), "));");
  });
  lines.push(
    `${"}".repeat(parts.filter((_, i) => !without.has(i)).length)}}catch(e){for(let i=$at;i<${parts.length};i++)if(!$drawn[i]&&!$problems[i])$problems[i]=$said(e)}`,
    `return ui.col({w:"full"${gap ? `,gap:${gap}` : ""}},Array.from({length:${parts.length}},(_,i)=>ui.col({key:"part"+i,w:"full",label:$problems[i]?${JSON.stringify(PART_PROBLEM_LABEL)}+$problems[i]:undefined},($drawn[i]||[]).filter((c)=>c!=null&&typeof c!=="boolean"))))}};`,
  );
  return { source: lines.join("\n"), partAtLine: (line) => starts.findLastIndex((start) => start <= line) };
}

const LEAKED_RE = new RegExp(`^ {0,8}<${ROOT}(?:\\s+[\\w-]+=|[^<>]*\\/>|[^<>]*>\\s*(?:$|[<{]|.*<\\/))`, "u");

/** A control's own tag is never prose, wherever it sits in the line (setup and JSX wrapped together in braces, say). */
const CONTROL_RE = /<ui\.[A-Z][\w$]*[\s/>]/u;

/**
 * Lines of a reply's prose (outside code) that look like the start of a drawn part but didn't read as one, so the chat
 * shows them as text. `prose` is what is left around the drawn parts.
 */
export function leakedPartLines(prose: string): string[] {
  if (!prose.includes("<")) return [];
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of prose.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = null;
    } else if (mark) fence = mark[1]!;
    else if (LEAKED_RE.test(line) || CONTROL_RE.test(line.replace(/`[^`]*`/gu, ""))) out.push(line.trim().slice(0, 140));
  }
  return out;
}
// Apps without drawn parts run each block by itself, so a slider in one could not move a figure in the next: the two then
// disagreed on screen. Parts that share a ui.value travel as one block, with the prose between them drawn in it, and with
// what Stella wrote on its marker line, which is all that apps with drawn parts read.
const LINKED_MARKER = "// @stella/linked 1 ";
const LINKED_BLOCK_RE = /(^|\n)(`{3,})view\n\/\/ @stella\/rune 1\n\/\/ @stella\/linked 1 (.*)\n([\s\S]*?)\n\2(?=\n|$)/gu;
const VALUE_RE = /\bui\s*\.\s*value\s*\(\s*([^,()]+)/gu;
const LINKED_MAX_PROSE = 1500;
const LINKED_GAP = 14;

/** The run of parts, first to last, tied together by values they share; null when every part stands alone. */
export function linkedParts(parts: readonly DrawnPart[]): { from: number; to: number } | null {
  const seen = new Map<string, number>();
  let from = parts.length;
  let to = -1;
  parts.forEach((part, i) => {
    const carried = carriedSetup(parts.slice(0, i).flatMap((other) => statementsOf(other.setup)), part);
    for (const [, id] of [...carried, part.setup, part.jsx].join("\n").matchAll(VALUE_RE)) {
      const first = seen.get(id!.trim());
      if (first === undefined) seen.set(id!.trim(), i);
      else if (first !== i) {
        from = Math.min(from, first);
        to = i;
      }
    }
  });
  return to < 0 ? null : { from, to };
}

type Run = string | { text: string; bold?: true; italic?: true; mono?: true; strike?: true };

const INLINE_RE = /\\([\\`*_{}[\]()#+\-.!~|$])|`([^`\n]+)`|\*\*(\S(?:[^*]*\S)?)\*\*|~~(\S(?:[^~]*\S)?)~~|(?<![\w*])\*(\S(?:[^*]*\S)?)\*(?![\w*])|(?<![\w_])_(\S(?:[^_]*\S)?)_(?![\w_])/gu;

const proseRuns = (text: string): Run[] => {
  const plain = (part: string) => part.replace(/\\([\\`*_{}[\]()#+\-.!~|$])/gu, "$1");
  const out: Run[] = [];
  let from = 0;
  for (const found of text.matchAll(INLINE_RE)) {
    if (found.index > from) out.push(plain(text.slice(from, found.index)));
    from = found.index + found[0].length;
    if (found[1] !== undefined) out.push(found[1]);
    else if (found[2] !== undefined) out.push({ text: found[2], mono: true });
    else if (found[3] !== undefined) out.push({ text: plain(found[3]), bold: true });
    else if (found[4] !== undefined) out.push({ text: plain(found[4]), strike: true });
    else out.push({ text: plain((found[5] ?? found[6])!), italic: true });
  }
  if (from < text.length) out.push(plain(text.slice(from)));
  return out;
};

/** Prose as Rune: paragraphs, headings and flat lists. Null for anything else (a link, table, quote or fence), which only Markdown draws. */
function proseAsRune(text: string): string | null {
  if (/^[ \t]*(?:```|~~~|>|\||<)|^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$|\]\(|https?:\/\/|\$\$|\n[ \t]+(?:[-*+]|\d+[.)])[ \t]/mu.test(text)) return null;
  const rich = (said: string, props = "") => `<rich${props}>{${JSON.stringify(proseRuns(said.trim()))}}</rich>`;
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) out.push(rich(paragraph.join(" ")));
    paragraph = [];
  };
  for (const line of text.split("\n")) {
    const heading = /^(#{1,6})[ \t]+(.*)$/u.exec(line);
    const item = /^([-*+]|\d+[.)])[ \t]+(.*)$/u.exec(line);
    if (!line.trim() || heading || item) flush();
    if (heading) out.push(rich(heading[2]!, ` weight="semibold" size={${heading[1]!.length <= 2 ? 19 : 17}}`));
    else if (item) out.push(`<row w="full" gap={8} align="start"><text>${/\d/u.test(item[1]!) ? item[1]! : "•"}</text><col grow={1} w={0}>${rich(item[2]!)}</col></row>`);
    else if (line.trim()) paragraph.push(line.trim());
  }
  flush();
  return `<col w="full" gap={8}>${out.join("")}</col>`;
}

/** One block for linked parts and the prose between them (`between[i]` comes before `parts[i]`; the first is empty). */
export function linkedPartsBlock(written: string, parts: readonly DrawnPart[], between: readonly string[], earlier: readonly DrawnPart[]): string | null {
  if (between.reduce((n, text) => n + text.length, 0) > LINKED_MAX_PROSE) return null;
  const items: DrawnPart[] = [];
  for (const [i, part] of parts.entries()) {
    if (between[i]) {
      const jsx = proseAsRune(between[i]!);
      if (!jsx) return null;
      items.push({ setup: "", jsx });
    }
    const carried = i === 0 ? carriedSetup(earlier.flatMap((other) => statementsOf(other.setup)), { setup: parts.map((p) => p.setup).join("\n"), jsx: parts.map((p) => p.jsx).join("\n") }) : [];
    items.push({ setup: [...carried, part.setup].filter(Boolean).join("\n"), jsx: part.jsx });
  }
  const source = drawnPartsModule([{ ...items[0]!, standIns: standInLines(parts.map((part) => `${part.setup}\n${part.jsx}`).join("\n")) }, ...items.slice(1)], undefined, LINKED_GAP).source;
  // A line separator inside the JSON would end the comment.
  const kept = JSON.stringify(written).replace(/[\u2028\u2029]/gu, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`);
  return viewBlock(source.replace(`${RUNE_HEADER}\n`, () => `${RUNE_HEADER}\n${LINKED_MARKER}${kept}\n`));
}

/** Synced text with its linked parts back as Stella wrote them, and the stand-ins they brought. */
export function unlinkParts(text: string): { text: string; standIns: string[] } {
  const standIns: string[] = [];
  if (!text.includes(LINKED_MARKER)) return { text, standIns };
  const out = text.replace(LINKED_BLOCK_RE, (block, before: string, _fence, kept: string, body: string) => {
    try {
      const written: unknown = JSON.parse(kept);
      if (typeof written !== "string") return block;
      standIns.push(...body.split("\n").filter((line) => STAND_IN_LINE_RE.test(line)));
      return before + written;
    } catch {
      return block;
    }
  });
  return { text: out, standIns };
}