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
  Cards: String.raw`(O)=>{let{col:u,row:i,box:W,text:f,icon:y}=ui,v=()=>stella.theme.dark,z=()=>v()?"#ffffff0f":"#ffffffa6",A=560,b=()=>ui.picture?{w:"full",maxW:560}:{w:"full"},w=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),x={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},g=(n)=>{let e=Object.hasOwn(x,n||"")?x[n]:null;return e?e[v()?1:0]:null},m=(n,e)=>f(n,{size:13,color:"text-secondary",...e}),p=(n)=>Math.max(0,...String(n).split(/\s+/).map((e)=>e.length)),k=(n)=>{let e=Array.isArray(n)?{name:n[0],value:n[1],note:n[2],tone:n[3]}:n&&typeof n==="object"?n:{name:n};return{...e,name:d(e.name),value:d(e.value),note:d(e.note)}};function S(n,e){let o=stella.storage.get(n);return[o==null?e:o,(l)=>stella.storage.set(n,l)]}function C({items:n}){let e=n.map(k),o=e.length,l=(t,r)=>{let s=(w()-8*(t-1))/t-28;return e.every((c)=>p(c.name)*7.2+(c.icon?20:0)<=s&&p(c.note)*7.2<=s&&(r>17?c.value.length:p(c.value))*r*0.6<=s)},a=[o,...o===4?[2]:[]].find((t)=>t<=4&&l(t,17));if(!a)return L({items:n});let h=l(a,24)&&e.every((t)=>t.value.length<=12)?24:l(a,20)&&e.every((t)=>t.value.length<=14)?20:e.every((t)=>t.value.length<=18)?17:15,N=(t,r)=>u({key:r,grow:1,w:0,minW:0,px:14,py:12,gap:3,radius:14,fill:z(),borderWidth:1,border:"separator"},[i({gap:6,align:"center"},[...t.icon?[y({name:t.icon,size:14,color:g(t.tone)||"text-secondary"})]:[],m(t.name,{grow:1,w:0,minW:0})]),...t.value?[f(t.value,{size:h,weight:"semibold",tabular:!0,color:g(t.tone)||"text"})]:[],...t.note?[m(t.note)]:[]]),M=[];for(let t=0;t<o;t+=a)M.push(i({key:"line"+t,w:"full",gap:8,align:"stretch"},e.slice(t,t+a).map((r,s)=>N(r,t+s))));return u({...b(),gap:8},M)}function L({items:n}){return u(b(),n.map(k).flatMap((e,o)=>{let l=e.value&&e.value.length*8<=w()*0.42,a=(h)=>f(e.value,{size:14,weight:"medium",tabular:!0,color:g(e.tone)||"text",...h});return[...o?[W({key:"rule"+o,w:"full",h:1,fill:"separator"})]:[],i({key:o,w:"full",gap:12,pt:o?9:2,pb:o<n.length-1?9:2,align:"center"},[...e.icon?[y({name:e.icon,size:18,color:g(e.tone)||"text-secondary"})]:[],u({grow:1,w:0,minW:0,gap:1},[f(e.name,{size:15,weight:"medium"}),...e.value&&!l?[a()]:[],...e.note?[m(e.note)]:[]]),...l?[a({noWrap:!0,textAlign:"end"})]:[]])]}))}function d(n){return n==null?"":n===!0?"yes":n===!1?"no":String(n)}return C(O)}`,
  List: String.raw`(i)=>{let{col:r,row:f,box:m,text:l,icon:g}=ui,d=()=>stella.theme.dark,w=560,p=()=>ui.picture?{w:"full",maxW:560}:{w:"full"},h=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),s={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},c=(e)=>{let n=Object.hasOwn(s,e||"")?s[e]:null;return n?n[d()?1:0]:null},b=(e,n)=>l(e,{size:13,color:"text-secondary",...n}),y=(e)=>{let n=Array.isArray(e)?{name:e[0],value:e[1],note:e[2],tone:e[3]}:e&&typeof e==="object"?e:{name:e};return{...n,name:a(n.name),value:a(n.value),note:a(n.note)}};function M(e,n){let t=stella.storage.get(e);return[t==null?n:t,(o)=>stella.storage.set(e,o)]}function x({items:e}){return r(p(),e.map(y).flatMap((n,t)=>{let o=n.value&&n.value.length*8<=h()*0.42,u=(v)=>l(n.value,{size:14,weight:"medium",tabular:!0,color:c(n.tone)||"text",...v});return[...t?[m({key:"rule"+t,w:"full",h:1,fill:"separator"})]:[],f({key:t,w:"full",gap:12,pt:t?9:2,pb:t<e.length-1?9:2,align:"center"},[...n.icon?[g({name:n.icon,size:18,color:c(n.tone)||"text-secondary"})]:[],r({grow:1,w:0,minW:0,gap:1},[l(n.name,{size:15,weight:"medium"}),...n.value&&!o?[u()]:[],...n.note?[b(n.note)]:[]]),...o?[u({noWrap:!0,textAlign:"end"})]:[]])]}))}function a(e){return e==null?"":e===!0?"yes":e===!1?"no":String(e)}return x(i)}`,
  Split: String.raw`(z)=>{let{col:f,row:d,box:p,text:h}=ui,i=()=>stella.theme.dark,j=()=>i()?"#ffffff1a":"#1523481a",T=560,v=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),b={good:["#23824f","#5fcb92"],warn:["#a5650a","#e8b25c"],bad:["#cb3a3f","#ff8078"]},N=(n)=>{let e=Object.hasOwn(b,n||"")?b[n]:null;return e?e[i()?1:0]:null},M={good:"#3aa374",warn:"#e2a43f",bad:"#e35d61"},A=(n,e)=>{let c=i()?["#8db1fa","#5f88dc","#40619f","#32466c"]:["#2f5fc6","#6c95e8","#a3bdf0","#c5d3f0"];return e>1&&n>=Math.min(e,5)-1&&e>3?j():c[Math.min(n,3)]},m=(n,e)=>h(n,{size:13,color:"text-secondary",...e}),C=(n,e,c)=>{let l=/^\s?[$\u20ac\u00a3\u00a5]$/.test(c),r=l?c.trim():e,o=l?"":c,u=/[$\u20ac\u00a3\u00a5]$/.test(r)&&n.some((s)=>Math.round(s*100)%100!==0);return(s)=>(s<0?"\u2212":"")+r+(u?Math.abs(s).toFixed(2):String(Math.round(Math.abs(s)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+o};function E({data:n,prefix:e="",suffix:c="",tones:l={}}){let r=Object.keys(n),o=r.map((t)=>n[t]),u=o.reduce((t,a)=>t+a,0),s=r.length;if(!(u>0)||o.some((t)=>!(t>=0)))throw Error("Split needs non-negative numbers that add up to more than 0.");let L=r.some((t)=>N(l[t])),W=(t)=>L?Object.hasOwn(M,l[r[t]]||"")?M[l[r[t]]]:i()?"#ffffff40":"#15234840":A(t,s),g=C(o,e,c),w=c.trim()==="%"||!e&&!c&&Math.abs(u-100)<1,k=(t)=>{let a=t/u*100;return a>0&&a<1?"<1%":Math.round(a)+"%"},y=(v()-12*(s-1))/s,O=s<=4&&r.every((t,a)=>t.length*7.2+14<=y&&g(o[a]).length*12+(w?0:36)<=y),S=(t,a)=>p({w:8,h:8,radius:2,fill:W(t),...a});return f({...column(),gap:O?10:6},[d({w:"full",h:12,gap:2},r.flatMap((t,a)=>o[a]>0?[p({key:t,grow:o[a]/u,w:0,minW:3,h:12,radius:3,fill:W(a)})]:[])),O?d({w:"full",gap:12},r.map((t,a)=>f({key:t,grow:1,w:0,minW:0},[d({gap:6,align:"center"},[S(a),m(t,{noWrap:!0})]),d({gap:6,align:"end"},[h(g(o[a]),{size:20,weight:"semibold",tabular:!0,noWrap:!0}),...w?[]:[m(k(o[a]),{noWrap:!0,tabular:!0,pb:2})]])]))):f({w:"full"},r.map((t,a)=>d({key:t,w:"full",gap:9,py:4,align:"start"},[S(a,{mt:7}),h(t,{size:15,grow:1,w:0,minW:0}),h(g(o[a]),{size:15,weight:"medium",noWrap:!0,tabular:!0}),...w?[]:[m(k(o[a]),{noWrap:!0,tabular:!0,minW:34,textAlign:"end",mt:2})]])))])}return E(z)}`,
  Stepper: String.raw`(c)=>{let{row:u,box:l,text:r,icon:d}=ui,m=()=>stella.theme.dark,g=()=>m()?"#ffffff0f":"#ffffffa6";function h({label:o,value:e,onChange:b,min:n=0,max:i=999,step:s=1,prefix:w="",suffix:p=""}){let x=(t)=>()=>b(Math.min(i,Math.max(n,Number((e+t).toFixed(8))))),f=(t,a,k)=>l({w:36,h:36,radius:18,center:!0,fill:g(),borderWidth:1,border:"separator",role:"button",label:(a>0?"More ":"Fewer ")+(o||""),pressScale:0.94,...k?{opacity:0.4}:{onPress:x(a)}},[d({name:t,size:16})]);return u({...column(),align:"center",gap:10},[r(o||"",{grow:1,minW:0,w:0,weight:"medium"}),f("minus",-s,e<=n),r(w+e+p,{minW:34,textAlign:"center",weight:"semibold",size:18,tabular:!0}),f("plus",s,e>=i)])}return h(c)}`,
  Play: String.raw`(()=>{let{col:u,row:l,text:m,icon:p}=ui,n=()=>stella.theme.dark,w=()=>n()?"#7ba5f7":"#3f70d6",f=(e,a=[])=>{if(Array.isArray(e))e.forEach((r)=>f(r,a));else if(e!=null&&typeof e!=="boolean")a.push(e);return a},y={};function d({id:e,seconds:a=3,loop:r=!0,label:o="Play",children:h}){let t=y[e||o]??={at:0,timer:0},g=f(h).find((s)=>typeof s==="function"),c=()=>{stella.clearInterval(t.timer),t.timer=0},P=()=>{let s=Date.now()-(t.at>=1?0:t.at)*a*1000,k=Date.now()+60000;t.timer=stella.setInterval(()=>{let i=(Date.now()-s)/(a*1000);if(t.at=r?i%1:Math.min(1,i),!r&&i>=1||Date.now()>k)c()},40)};return u({w:"full",gap:12},[g(t.at),l({w:"full"},[l({align:"center",gap:8,radius:20,px:16,h:40,fill:w(),role:"button",label:t.timer?"Pause":o,pressScale:0.97,onPress:()=>t.timer?c():P()},[p({name:t.timer?"pause":"play",size:16,color:n()?"#101723":"#ffffff"}),m(t.timer?"Pause":o,{size:15,weight:"medium",color:n()?"#101723":"#ffffff"})])])])}return d})()`,
  Svg: String.raw`(()=>{let{box:B,text:tt}=ui,H=()=>stella.theme.dark,et=()=>H()?"#7ba5f7":"#3f70d6",ft=560,ht=()=>ui.picture?{w:"full",maxW:560}:{w:"full"},rt=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),pt=(t,e,l)=>{let A=/^\s?[$\u20ac\u00a3\u00a5]$/.test(l),g=A?l.trim():e,h=A?"":l,p=/[$\u20ac\u00a3\u00a5]$/.test(g)&&t.some((c)=>Math.round(c*100)%100!==0);return(c)=>(c<0?"\u2212":"")+g+(p?Math.abs(c).toFixed(2):String(Math.round(Math.abs(c)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+h},u=(t,e=0)=>{let l=parseFloat(t);return l===l?l:e},N=(t,e=[])=>{if(Array.isArray(t))t.forEach((l)=>N(l,e));else if(t!=null&&typeof t!=="boolean")e.push(t);return e},C=(t,e)=>[t[0]*e[0]+t[2]*e[1],t[1]*e[0]+t[3]*e[1],t[0]*e[2]+t[2]*e[3],t[1]*e[2]+t[3]*e[3],t[0]*e[4]+t[2]*e[5]+t[4],t[1]*e[4]+t[3]*e[5]+t[5]];function G(t,e){for(let[,l,A]of String(e||"").matchAll(/(\w+)\s*\(([^)]*)\)/g)){let[g=0,h,p=0,c,r,f]=(A.match(/-?[\d.]+(?:e-?\d+)?/g)||[]).map(Number),i=g*Math.PI/180;if(l==="translate")t=C(t,[1,0,0,1,g,h||0]);else if(l==="scale")t=C(t,[g,0,0,h??g,0,0]);else if(l==="rotate")t=C(C(C(t,[1,0,0,1,h||0,p]),[Math.cos(i),Math.sin(i),-Math.sin(i),Math.cos(i),0,0]),[1,0,0,1,-(h||0),-p]);else if(l==="matrix")t=C(t,[g,h,p,c,r,f]);else if(l==="skewX")t=C(t,[1,0,Math.tan(i),1,0,0]);else if(l==="skewY")t=C(t,[1,Math.tan(i),0,1,0,0])}return t}let it={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7,Z:0};function T(t,e){let l=[],A=Math.sqrt(Math.abs(e[0]*e[3]-e[1]*e[2]))||1,g=Math.atan2(e[1],e[0])*180/Math.PI,h=0,p=0,c=0,r=0;for(let[,f,i]of String(t||"").matchAll(/([a-zA-Z])([^a-zA-Z]*(?:e-?\d+[^a-zA-Z]*)*)/g)){let n=f.toUpperCase(),s=it[n],o=f!==n;if(s===void 0)continue;let d=(n==="A"?i.replace(/^|\s+|,/g," ").replace(/((?:\s*-?[\d.]+){3})\s*([01])\s*([01])\s*(-?[\d.]+)\s*(-?[\d.]+)/g,"$1 $2 $3 $4 $5 "):i).match(/-?(?:\d*\.\d+|\d+)(?:e-?\d+)?/g)?.map(Number)||[];if(n==="Z"){l.push(["Z"]),h=c,p=r;continue}for(let a=0;a+s<=d.length;a+=s){let b=d.slice(a,a+s),y=o?h:0,m=o?p:0;if(n==="H"||n==="V"){if(n==="H")h=b[0]+y;else p=b[0]+m;l.push(["L",...on(e,h,p)]);continue}if(n==="A"){h=b[5]+y,p=b[6]+m,l.push(["A",b[0]*A,b[1]*A,b[2]+g,b[3],e[0]*e[3]<e[1]*e[2]?1-b[4]:b[4],...on(e,h,p)]);continue}let w=[];for(let k=0;k<s;k+=2)w.push(...on(e,b[k]+y,b[k+1]+m));if(h=b[s-2]+y,p=b[s-1]+m,n==="M"&&!a)c=h,r=p;l.push([n==="M"&&a?"L":n,...w])}}return l}let F=0.5523;function q(t,e){let l=u(e.x),A=u(e.y),g=u(e.width),h=u(e.height),p=u(e.cx),c=u(e.cy);if(t==="path")return e.d;if(t==="line")return"M"+u(e.x1)+" "+u(e.y1)+"L"+u(e.x2)+" "+u(e.y2);if(t==="polyline"||t==="polygon")return"M"+String(e.points||"").trim()+(t==="polygon"?"Z":"");if(t==="rect"){let r=Math.min(u(e.rx??e.ry),g/2,h/2);return r>0?"M"+(l+r)+" "+A+"h"+(g-2*r)+"a"+[r,r,0,0,1,r,r]+"v"+(h-2*r)+"a"+[r,r,0,0,1,-r,r]+"h"+(2*r-g)+"a"+[r,r,0,0,1,-r,-r]+"v"+(2*r-h)+"a"+[r,r,0,0,1,r,-r]+"Z":"M"+l+" "+A+"h"+g+"v"+h+"h"+-g+"Z"}if(t==="circle"||t==="ellipse"){let r=u(e.r??e.rx),f=u(e.r??e.ry),i=r*F,n=f*F;return r>0&&f>0?"M"+(p-r)+" "+c+"C"+[p-r,c-n,p-i,c-f,p,c-f,p+i,c-f,p+r,c-n,p+r,c,p+r,c+n,p+i,c+f,p,c+f,p-i,c+f,p-r,c+n,p-r,c]+"Z":""}return""}let nt=/^(defs|clipPath|mask|filter|pattern|symbol|marker|title|desc|style|.*Gradient)$/,st=["fill","stroke","strokeWidth","fontSize","fontWeight","textAnchor","fillOpacity","strokeOpacity"],z=(t,e)=>t[e]??t[e.replace(/[A-Z]/g,(l)=>"-"+l.toLowerCase())],W=(t)=>t.c.map((e)=>typeof e==="object"?W(e):e).join("");function D(t,e,l,A){if(!t||typeof t!=="object"||!t.svg||nt.test(t.svg))return null;let g=t.a,h={...l,opacity:(l.opacity??1)*u(z(g,"opacity"),1)};for(let f of st)if(z(g,f)!=null)h[f]=z(g,f);let p=G(e,g.transform),c=null,r=(f,i,n=0)=>{c=c?[Math.min(c[0],f-n),Math.min(c[1],i-n),Math.max(c[2],f+n),Math.max(c[3],i+n)]:[f-n,i-n,f+n,i+n]};if(t.svg==="text"){let f=u(h.fontSize,13),i=W(t).length*f*0.54,n=u(g.x??t.c[0]?.a?.x)+u(g.dx),s=u(g.y??t.c[0]?.a?.y)+u(g.dy),o=h.textAnchor==="middle"?n-i/2:h.textAnchor==="end"?n-i:n;for(let[d,a]of[[o,s-f*0.8],[o+i,s-f*0.8],[o,s+f*0.25],[o+i,s+f*0.25]])r(...on(p,d,a))}else for(let[f,...i]of T(q(t.svg,g),p))if(f==="A")r(i[5],i[6]);else for(let n=0;n<i.length;n+=2)r(i[n],i[n+1]);if(c)A(t,p,h,c);else for(let f of t.c){let i=D(f,p,h,A);if(i)r(i[0],i[1]),r(i[2],i[3])}return c}let ot=(t)=>({children:e,style:l,...A}={})=>({svg:t,a:{...A,...l},c:N(e)}),I=[1,0,0,1,0,0];function V(t){let{children:e,viewBox:l,onDrag:A,onPress:g,onClick:h,style:p,label:c,...r}=t,f=typeof l==="string"?l.trim().split(/[\s,]+/).map(Number):l||[0,0,u(r.width,320),u(r.height,200)],[i,n,s,o]=f;if(!(s>0&&o>0))throw Error('svg needs a viewBox, like "0 0 340 220"');let d={svg:"g",a:{...r,x:void 0,y:void 0,...p},c:N(e)},a=[],b=[];(function M(x){if(!x||!x.a||/^(filter|mask|pattern|.*Gradient)$/.test(x.svg))return;for(let[S,v]of[[["x","width","cx","x1","x2","rx"],s],[["y","height","cy","y1","y2","ry"],o],[["r"],Math.min(s,o)]])for(let O of S)if(/^-?[\d.]+%$/.test(x.a[O]))x.a[O]=u(x.a[O])/100*v;x.c.forEach(M)})(d);let[y,m,w,k]=[i,n,i+s,n+o],P=[[y,m],[w,m],[y,k],[w,k]].map((M)=>[M,!1]);D(d,I,{},(M,x,S,v)=>{if(/^(text|line|polyline)$/.test(M.svg)||S.fill==="none"||S.opacity*u(S.fillOpacity,1)<0.6)return;for(let O of P)if(v[0]<=O[0][0]+1&&v[2]>=O[0][0]-1&&v[1]<=O[0][1]+1&&v[3]>=O[0][1]-1)O[1]=!0});let K=P.every((M)=>M[1]);if(!K)D(d,I,{},(M,x,S,v)=>{if(M.svg==="text"||S.opacity>0.1&&v[2]-v[0]<s&&v[3]-v[1]<o)y=Math.min(y,v[0]-2),m=Math.min(m,v[1]-1),w=Math.max(w,v[2]+2),k=Math.max(k,v[3]+2)});y=Math.max(y,i-s*0.4),m=Math.max(m,n-o*0.4),w=Math.min(w,i+s*1.4),k=Math.min(k,n+o*1.4);let L=typeof r.width==="number"||/^\d+(px)?$/.test(r.width||"")?u(r.width):0,lt=(L&&L!==s?L:s<200?280:Math.max(s*1.2,Math.min(s*1.65,460*s/o)))*(w-y)/s;[i,n,s,o]=[y,m,w-y,k-m];let E=Math.round(Math.min(rt(),Math.max(24,lt))),Z=E/s,U=Math.round(o*Z),Q=(M,x)=>{if(!M||typeof M!=="object"||!M.svg)return;let{a:S}=M,v=S.onPress||S.onClick;if(S.onDrag)a.push(S.onDrag);if(v){let j=D(M,x,{},()=>{});if(j)b.push([v,j,String(S.label??S["aria-label"]??"")])}let O=G(x,S.transform);for(let j of M.c)Q(j,O)};Q(d,I);let R=A||a[0],X=g||h,Y=(M,x,S)=>Math.min(x+S,Math.max(x,M)),J=12/Z;return B({w:E,h:U,...K?{radius:14,clip:!0}:{},...c?{label:c}:{},...X?{onPress:X}:{},...R?{cursor:"grab",onDrag:(M)=>R({...M,x:Y(i+M.fx*s,i,s),y:Y(n+M.fy*o,n,o)})}:{}},[...ui.picture?[ui.picture({w:E,h:U,viewBox:[i,n,s,o],least:J,accent:et(),art:_(d)})]:at(d,[i,n,s,o],E,U,Z,J),...b.map(([M,x,S],v)=>{let O=Math.max(36,(x[2]-x[0])*Z),j=Math.max(36,(x[3]-x[1])*Z);return B({key:"press"+v,w:O,h:j,radius:10,role:"button",label:S||"Option "+(v+1),onPress:M,pin:{left:((x[0]+x[2])/2-i)*Z-O/2,top:((x[1]+x[3])/2-n)*Z-j/2}})})])}for(let t of["g","path","circle","ellipse","line","rect","polygon","polyline","text","tspan","textPath","defs","linearGradient","radialGradient","stop","clipPath","mask","use","symbol","pattern","marker","title","desc","filter","feGaussianBlur","feOffset","feBlend","feFlood","feComposite","feMerge","feMergeNode","feColorMatrix","feDropShadow","feTurbulence","feDisplacementMap"])V[t]=ot(t);let _=(t)=>typeof t!=="object"?String(t):{svg:t.svg,a:Object.fromEntries(Object.entries(t.a).filter(([,e])=>typeof e==="string"||typeof e==="number")),c:t.c.filter((e)=>typeof e!=="object"||e.svg).map(_)},ct={white:"#ffffff",black:"#111111",red:"#e35d61",orange:"#e2a43f",yellow:"#f2c94c",gold:"#e0b040",green:"#3aa374",blue:"#4878db",navy:"#1f3a6e",purple:"#8d6bd6",pink:"#e58fb5",brown:"#8a5a3c",silver:"#c4c8d0"};function at(t,[e,l],A,g,h,p){let c={},r=[],f=[];(function s(o){if(o&&o.a){if(o.a.id)c[o.a.id]=o;o.c.forEach(s)}})(t);let i=(s)=>Math.round(Math.min(255,Math.max(0,s))).toString(16).padStart(2,"0"),n=(s,o,d)=>{let a=String(s??(d?"currentColor":"#808080")).trim(),b=/^url\(["']?#([^"')]+)/.exec(a);if(b){let m=c[b[1]]?.c.filter((k)=>k.svg==="stop")||[],w=m[Math.floor(m.length/2)];a=String(w?z(w.a,"stopColor"):"#9aa3b2"),o*=u(w&&z(w.a,"stopOpacity"),1)}if(a==="none"||a==="transparent"||o<0.02)return null;if(a==="currentColor"||a==="text")a=H()?"#f1f1f4":"#1c1d22";let y=/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?/.exec(a);if(y)a="#"+i(+y[1])+i(+y[2])+i(+y[3]),o*=y[4]?+y[4]:1;if(a=ct[a]||a,/^#[\da-f]{3}$/i.test(a))a="#"+a.slice(1).replace(/./g,"$&$&");if(/^#[\da-f]{8}$/i.test(a))o*=parseInt(a.slice(7),16)/255,a=a.slice(0,7);return(/^#[\da-f]{6}$/i.test(a)?a:"#8d93a1")+(o<0.995?i(o*255):"")};return D(t,[h,0,0,h,-e*h,-l*h],{},(s,o,d,a)=>{if(s.svg==="text"){let w=Math.max(12,u(d.fontSize,13)*h),k=d.textAnchor==="middle",P=d.textAnchor==="end";f.push(tt(W(s),{key:"said"+f.length,size:w,lineHeight:Math.round(w*1.25),color:n(d.fill,1,!0)||"text",weight:u(d.fontWeight,d.fontWeight==="bold"?700:400)>=600?"semibold":"regular",noWrap:!0,pin:{left:k?(a[0]+a[2])/2-150:P?a[2]-300:a[0],top:a[1]-w*0.1},...k||P?{w:300,textAlign:k?"center":"end"}:{}}));return}let b=T(q(s.svg,s.a),o).map(([w,...k])=>w+k.map((P)=>Math.round(P*100)/100).join(" ")).join(""),y=/^(line|polyline)$/.test(s.svg)&&d.fill==null?null:n(d.fill,d.opacity*u(d.fillOpacity,1)),m=d.stroke?n(d.stroke,d.opacity*u(d.strokeOpacity,1)):null;if(b&&(y||m)&&r.length<128)r.push({d:b,...y?{fill:y}:{},...m?{stroke:m,strokeWidth:Math.max(0.5,u(d.strokeWidth,1)*Math.sqrt(Math.abs(o[0]*o[3]-o[1]*o[2])))}:{}})}),[...r.length?[ui.vector({w:A,h:g,paths:r})]:[],...f]}return V})()`,
  Pie: String.raw`(y)=>{let{col:z,row:f,box:w,text:u}=ui,M=()=>stella.theme.dark,A=()=>M()?"#ffffff1a":"#1523481a",F=(e,r)=>{let n=M()?["#8db1fa","#5f88dc","#40619f","#32466c"]:["#2f5fc6","#6c95e8","#a3bdf0","#c5d3f0"];return r>1&&e>=Math.min(r,5)-1&&r>3?A():n[Math.min(e,3)]},v=(e,r)=>u(e,{size:13,color:"text-secondary",...r}),I=(e,r,n)=>{let s=/^\s?[$\u20ac\u00a3\u00a5]$/.test(n),c=s?n.trim():r,l=s?"":n,d=/[$\u20ac\u00a3\u00a5]$/.test(c)&&e.some((a)=>Math.round(a*100)%100!==0);return(a)=>(a<0?"\u2212":"")+c+(d?Math.abs(a).toFixed(2):String(Math.round(Math.abs(a)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+l};function _({data:e,prefix:r="",suffix:n=""}){let s=Object.keys(e),c=s.map((t)=>e[t]),l=c.reduce((t,o)=>t+o,0);if(!(l>0)||c.some((t)=>!(t>=0)))throw Error("Pie needs non-negative numbers that add up to more than 0.");let d=I(c,r,n),a=(t)=>F(t,s.length),b=(t)=>{let o=t/l*100;return o>0&&o<1?"<1%":Math.round(o)+"%"},p=n.trim()==="%"||!r&&!n&&Math.abs(l-100)<1,i=(t,o)=>(50+o*Math.sin(t*2*Math.PI)).toFixed(2)+" "+(50-o*Math.cos(t*2*Math.PI)).toFixed(2),k=0,j=s.flatMap((t,o)=>{let W=k,h=e[t]/l;k+=h;let P=Math.min(0.004,h/4),g=h>0.995?0:W+P,m=h>0.995?0.9999:W+h-P,x=m-g>0.5?1:0;return h>0?[{d:"M"+i(g,50)+" A50 50 0 "+x+" 1 "+i(m,50)+" L"+i(m,36)+" A36 36 0 "+x+" 0 "+i(g,36)+" Z",fill:a(o)}]:[]});return f({w:"full",gap:20,align:"center"},[w({w:100,h:100},[ui.vector({w:100,h:100,paths:j})]),z({grow:1,w:0,maxW:320,gap:6},s.map((t,o)=>f({key:t,w:"full",gap:9,align:"start"},[w({w:8,h:8,mt:6,radius:2,fill:a(o)}),u(t,{size:14,grow:1,w:0,minW:0}),u(p?b(e[t]):d(e[t]),{size:14,noWrap:!0,tabular:!0,weight:"medium"}),...p?[]:[v(b(e[t]),{noWrap:!0,tabular:!0,minW:34,textAlign:"end"})]])))])}return _(y)}`,
  Line: String.raw`(v)=>{let{box:W,text:N}=ui,b=()=>stella.theme.dark,j=()=>b()?"#7ba5f7":"#3f70d6",B=560,C=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),H=(i,M,h)=>{let d=/^\s?[$\u20ac\u00a3\u00a5]$/.test(h),e=d?h.trim():M,r=d?"":h,c=/[$\u20ac\u00a3\u00a5]$/.test(e)&&i.some((n)=>Math.round(n*100)%100!==0);return(n)=>(n<0?"\u2212":"")+e+(c?Math.abs(n).toFixed(2):String(Math.round(Math.abs(n)*100)/100)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g,",")+r};function U({data:i,prefix:M="",suffix:h=""}){let d=Object.keys(i),e=d.map((t)=>i[t]);if(e.length<2||e.some((t)=>!Number.isFinite(t)))throw Error("Line needs two or more numbers.");let r=Math.round(Math.min(560,C())),c=124,n=j(),s=e.length-1,l=Math.min(...e),f=Math.max(...e),a=(t)=>5+t*(r-12)/s,u=(t)=>104-(f>l?(t-l)/(f-l):0.5)*72,p=H(e,M,h),w=e.map((t,o)=>(o?"L":"M")+a(o).toFixed(1)+" "+u(t).toFixed(1)).join(" "),k=(t,o)=>"M"+(a(t)-o).toFixed(1)+" "+u(e[t]).toFixed(1)+" a"+o+" "+o+" 0 1 0 "+2*o+" 0 a"+o+" "+o+" 0 1 0 "+-2*o+" 0",x=(t,o,F,L,_)=>{let O=o.length*L*0.6+4;return N(o,{key:F+"-"+t,size:L,noWrap:!0,tabular:!0,pin:{left:Math.round(Math.min(r-O,Math.max(0,a(t)-O/2))),top:F},..._})},m=[s];for(let t of[0,e.indexOf(f),e.indexOf(l)])if(m.every((o)=>Math.abs(a(t)-a(o))>64))m.push(t);let g=[0,s],y=Math.round(s/2);if(s>1&&[0,s].every((t)=>Math.abs(a(y)-a(t))>72))g.push(y);return W({w:r,h:c+18},[ui.vector({w:r,h:c,paths:[{d:w+" L"+a(s).toFixed(1)+" 118 L5 118 Z",fill:n+"10"},{d:"M0 118.5 H"+r,stroke:b()?"#ffffff1f":"#1523481f",strokeWidth:1},{d:w,stroke:n,strokeWidth:2},{d:k(s,7),fill:n+"33"},...m.map((t)=>({d:k(t,t===s?4:3),fill:n}))]}),...m.map((t)=>t===s?x(t,p(e[t]),Math.round(u(e[t]))-30,16,{weight:"semibold"}):x(t,p(e[t]),Math.round(u(e[t]))-23,13,{color:"text-secondary"})),...g.map((t)=>x(t,d[t],c,12,{color:"text-secondary"}))])}return U(v)}`,
  Flow: String.raw`(k)=>{let{col:f,row:h,box:g,text:a,icon:z}=ui,w=()=>stella.theme.dark,u=()=>w()?"#7ba5f7":"#3f70d6",M=()=>w()?"#ffffff0f":"#ffffffa6",d=()=>w()?"#ffffff1a":"#1523481a",F=560,W=()=>Math.min(ui.picture?560:1/0,Math.max(200,stella.viewport.width||280)),p=(c,n)=>a(c,{size:13,color:"text-secondary",...n}),y=(c)=>Math.max(0,...String(c).split(/\s+/).map((n)=>n.length));function v({steps:c,at:n}){let o=c.map((t)=>{let[e,...r]=(Array.isArray(t)?t:[t]).filter((x)=>x!=null&&x!=="").map(String);return[e||"",r.join(" \u00b7 ")]}),i=o.length-1;if(i<1)throw Error("Flow needs two or more steps.");let l=typeof n==="string"?o.findIndex(([t])=>t===n):typeof n==="number"?n:-1,s=o.every(([t,e])=>e&&t.length<=9&&/\d/.test(t)),A=w()?"#101723":"#ffffff",b=(t)=>s?g({w:9,h:9,m:0,mt:6,radius:5,fill:t===l||l<0?u():d()}):g({w:22,h:22,radius:11,center:!0,fill:t===l?u():t<l?d():M(),borderWidth:1,border:t===l?u():"separator"},[t<l?z({name:"check",size:13,color:"text-secondary"}):a(t+1,{size:12,weight:"semibold",tabular:!0,color:t===l?A:"text-secondary"})]),m=(W()-10*i)/o.length;if(!s&&o.length<5&&o.every(([t,e])=>y(t)*8<=m&&y(e)*7.2<=m&&t.length*8<=m*2&&e.length*7<=m*2))return h({w:"full",gap:10,align:"start"},o.map(([t,e],r)=>f({key:r,grow:1,w:0,minW:0,gap:7},[h({w:"full",gap:10,align:"center"},[b(r),g({grow:1,w:0,h:1,fill:r<i?"control-off":"#00000000"})]),f({w:"full",gap:1},[a(t,{size:14,weight:"medium"}),...e?[p(e)]:[]])])));let C=s?Math.max(...o.map(([t])=>t.length))*8.4+2:0;return f({w:"full"},o.map(([t,e],r)=>h({key:r,w:"full",gap:12,align:"stretch"},[...s?[a(t,{w:Math.ceil(C),size:14,noWrap:!0,tabular:!0,textAlign:"end",color:"text-secondary"})]:[],f({w:s?9:22,align:"center",gap:s?3:4},[b(r),...r<i?[g({w:1,grow:1,minH:6,fill:"control-off",mb:s?-3:4})]:[]]),f({grow:1,w:0,minW:0,gap:1,pb:r<i?14:0},s?[a(e,{size:15,weight:r===l?"semibold":"regular"})]:[a(t,{size:15,weight:"medium"}),...e?[p(e)]:[]])])))}return v(k)}`,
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