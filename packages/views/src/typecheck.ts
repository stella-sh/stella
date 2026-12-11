// Checks how a view uses the kit's components against the kit's own types (types/view.d.ts):
// props a component doesn't have, values of the wrong type or outside the allowed set, and
// required props left out, each with the line and what the component takes. TypeScript does the
// checking; nothing here lists props or values of its own. Loaded only when a view is checked.
import type * as TS from "typescript";
import { ES5_LIB, HABIT_TYPES, KIT_TYPES } from "./kit-texts.js";
import { LUCIDE_ALIASES } from "./icon-aliases.gen";
import { VIEW_ICONS } from "./icons";
import { VIEW_MODULE_EXPORTS, VIEW_REACT_EXTRAS } from "./protocol";

export type ViewTypeProblem = { line: number; message: string };

const VIEW = "/view.tsx";
const KIT = "/kit/view.d.ts";
const HABITS = "/kit/habits.d.ts";
const AMBIENT = "/kit/ambient.d.ts";
const LUCIDE = "/kit/lucide.d.ts";
const LIB = "/kit/lib.es5.d.ts";
const MAX_PROBLEMS = 30;

/**
 * What every device gives a view without an import, as the compiler does: the kit's names (it
 * imports those a view uses for it) and lucide-react's icon components by every name React has.
 */
function ambientGlobals(): string {
  const globals = [...VIEW_MODULE_EXPORTS, ...VIEW_REACT_EXTRAS].filter((name) => name !== "h").map((name) => `  const ${name}: typeof V.${name};`).join("\n");
  // A module (it imports), so `declare global` adds globals.
  return [`import type * as V from "@stella/view";`, `declare global {\n${globals}\n  const React: typeof import("react").default;\n}`, ""].join("\n");
}

function ambientLucide(): string {
  const pascal = (kebab: string) => kebab.replace(/(^|-)([a-z0-9])/gu, (_, __, c: string) => c.toUpperCase());
  const icons = new Set<string>();
  for (const key of Object.keys(VIEW_ICONS)) {
    const name = pascal(key);
    if (!/^[A-Z][\w$]*$/u.test(name)) continue;
    icons.add(name);
    icons.add(`${name}Icon`);
    icons.add(`Lucide${name}`);
  }
  for (const key of Object.keys(LUCIDE_ALIASES)) {
    const name = pascal(key);
    if (!/^[A-Z][\w$]*$/u.test(name)) continue;
    icons.add(name);
    icons.add(`${name}Icon`);
    icons.add(`Lucide${name}`);
  }
  const lucide = [...icons].map((name) => `  export const ${name}: LucideIcon;`).join("\n");
  const lucideModule = (from: string) =>
    `declare module "${from}" {\n  export type LucideProps = { size?: number | string; color?: string; strokeWidth?: number | string; className?: string; style?: StellaWeb.Style; onClick?: (event: StellaWeb.Event) => void; key?: import("@stella/view").Key };\n  export type LucideIcon = (props: LucideProps) => import("@stella/view").Element;\n  export const Icon: LucideIcon;\n${lucide}\n}\n`;
  // A script, so these declare the modules rather than augment them.
  return ["lucide-react", "lucide", "lucide-react-native"].map(lucideModule).join("\n");
}

type Checker = {
  ts: typeof TS;
  files: Map<string, TS.SourceFile>;
  baseRoots: string[];
  lucideFile: TS.SourceFile | null;
  lucideRoots: string[] | null;
  options: TS.CompilerOptions;
  lastPlain?: TS.Program;
  lastLucide?: TS.Program;
};
let loaded: Promise<Checker> | null = null;

/** TypeScript and the kit's parsed types, once per process: each check parses only the view. */
const checker = (): Promise<Checker> =>
  (loaded ??= import("typescript").then((mod) => {
    const ts = ((mod as { default?: typeof TS }).default ?? mod) as typeof TS;
    const files = new Map<string, TS.SourceFile>();
    const texts: [string, string][] = [[LIB, ES5_LIB], [KIT, KIT_TYPES], [HABITS, HABIT_TYPES], [AMBIENT, ambientGlobals()]];
    for (const [name, text] of texts) files.set(name, ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true));
    const options: TS.CompilerOptions = {
      strict: true,
      noEmit: true,
      noLib: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.Preserve,
      types: [],
      skipLibCheck: true,
      noResolve: true,
    };
    const baseRoots = [VIEW, LIB, KIT, HABITS, AMBIENT];
    return { ts, files, baseRoots, lucideFile: null, lucideRoots: null, options };
  }));

/**
 * Problems in how `source` uses the kit's components, in source order. A check that can't run
 * (TypeScript failed to load) finds none rather than keep the view from being saved.
 */
export async function viewTypeProblems(source: string): Promise<ViewTypeProblem[]> {
  try {
    return await check(source);
  } catch (error) {
    loaded = null;
    console.warn(`[views] couldn't check the view's props: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

async function check(source: string): Promise<ViewTypeProblem[]> {
  const c = await checker();
  const { ts } = c;
  const usesLucide = source.indexOf("lucide") >= 0;
  if (usesLucide && !c.lucideFile) {
    c.lucideFile = ts.createSourceFile(LUCIDE, ambientLucide(), ts.ScriptTarget.ES2022, true);
    c.files.set(LUCIDE, c.lucideFile);
    c.lucideRoots = [...c.baseRoots, LUCIDE];
  }
  const rootNames = usesLucide ? c.lucideRoots! : c.baseRoots;
  const oldProgram = usesLucide ? c.lastLucide : c.lastPlain;
  const view = ts.createSourceFile(VIEW, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const host: TS.CompilerHost = {
    getSourceFile: (name) => (name === VIEW ? view : c.files.get(name)),
    getDefaultLibFileName: () => LIB,
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === VIEW || c.files.has(name),
    readFile: () => undefined,
  };
  const program = ts.createProgram({ rootNames, options: c.options, host, oldProgram });
  if (usesLucide) c.lastLucide = program;
  else c.lastPlain = program;
  const tc = program.getTypeChecker();
  const kitFile = c.files.get(KIT);
  const ambientFile = c.files.get(AMBIENT);
  const kitDeclared = (symbol: TS.Symbol | undefined) => !!symbol?.declarations?.some((d) => d.getSourceFile() === kitFile);
  type PropsSchema = {
    known: Map<string, TS.Symbol[]>;
    required: string[][];
    own: string[] | null;
  };
  const schemaCache = new Map<TS.Type, PropsSchema>();
  const getSchema = (props: TS.Type): PropsSchema => {
    let schema = schemaCache.get(props);
    if (schema) return schema;
    // A prop with alternatives (`title` or `label`) is a union of the shapes it takes.
    const shapes = props.isUnion() ? props.types : [props];
    const known = new Map<string, TS.Symbol[]>();
    const required: string[][] = [];
    for (const shape of shapes) {
      const req: string[] = [];
      for (const p of tc.getPropertiesOfType(shape)) {
        const list = known.get(p.name);
        if (list) list.push(p);
        else known.set(p.name, [p]);
        if (!(p.flags & ts.SymbolFlags.Optional)) req.push(p.name);
      }
      required.push(req);
    }
    schema = { known, required, own: null };
    schemaCache.set(props, schema);
    return schema;
  };
  const problems: ViewTypeProblem[] = [];
  const lineOf = (node: TS.Node) => view.getLineAndCharacterOfPosition(node.getStart(view)).line + 1;
  const shown = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
  const typeText = (type: TS.Type) =>
    (type.isUnion() ? type.types : [type])
      .filter((t) => !(t.flags & ts.TypeFlags.Undefined))
      .map((t) => tc.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation))
      .join(" | ")
      .replace(/string & \{\}/gu, "any string");

  // The deepest line of what TypeScript says is wrong inside a value (a column, a data row).
  let fileDiagnostics: readonly TS.Diagnostic[] | null = null;
  const reasonWithin = (node: TS.Node) => {
    fileDiagnostics ??= program.getSemanticDiagnostics(view);
    const hit = fileDiagnostics.find((d) => d.start !== undefined && d.start >= node.getStart(view) && d.start < node.getEnd());
    if (!hit) return "";
    let chain: string | TS.DiagnosticMessageChain = hit.messageText;
    while (typeof chain !== "string" && chain.next?.length) chain = chain.next[0]!;
    const text = typeof chain === "string" ? chain : chain.messageText;
    return text.replace(/ \| undefined'/gu, "'");
  };

  const visit = (node: TS.Node) => {
    if (problems.length >= MAX_PROBLEMS) return;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) checkElement(node);
    ts.forEachChild(node, visit);
  };

  const checkElement = (el: TS.JsxOpeningElement | TS.JsxSelfClosingElement) => {
    if (!ts.isIdentifier(el.tagName)) return;
    let symbol = tc.getSymbolAtLocation(el.tagName);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = tc.getAliasedSymbol(symbol);
    if (!symbol?.declarations?.some((d) => { const sf = d.getSourceFile(); return sf === kitFile || sf === ambientFile; })) return;
    const name = el.tagName.text;
    const props = tc.getContextualType(el.attributes);
    if (!props) return;
    const schema = getSchema(props);
    const { known, required } = schema;
    const given = new Set<string>();
    let spread = false;
    for (const attr of el.attributes.properties) {
      if (!ts.isJsxAttribute(attr)) {
        spread = true;
        continue;
      }
      const prop = attr.name.getText(view);
      given.add(prop);
      const declared = known.get(prop);
      if (!declared) {
        if (schema.own === null) {
          const own: string[] = [];
          for (const [k, syms] of known) if (k !== "key" && k !== "children" && syms.some(kitDeclared)) own.push(k);
          schema.own = own;
        }
        problems.push({ line: lineOf(attr), message: `${name} has no prop "${prop}". Its props: ${schema.own.join(", ")}.` });
        continue;
      }
      const value = attr.initializer;
      const expr = !value ? null : ts.isJsxExpression(value) ? value.expression : value;
      if (!value || !expr) continue;
      // A quoted value (`gap="lg"`) is that literal; TypeScript gives no type for the token itself.
      const actual = ts.isStringLiteral(expr) ? tc.getStringLiteralType(expr.text) : tc.getTypeAtLocation(expr);
      let ok = false;
      const expected: TS.Type[] = [];
      for (let i = 0; i < declared.length; i++) {
        const t = tc.getTypeOfSymbolAtLocation(declared[i]!, el);
        if (tc.isTypeAssignableTo(actual, t)) {
          ok = true;
          break;
        }
        expected.push(t);
      }
      if (ok) continue;
      const wanted = [...new Set(expected.map(typeText))].join(" | ");
      // A literal gets what the prop takes; a value with parts (columns, rows), what TypeScript found wrong in it.
      const reason = actual.flags & ts.TypeFlags.Object ? reasonWithin(attr) : "";
      problems.push({ line: lineOf(attr), message: `${name} ${prop}=${shown(value.getText(view))}: ${reason || `${prop} takes ${wanted}.`}` });
    }
    if (spread) return;
    // Required props it left out, against whichever shape it comes closest to.
    const hasChildren = ts.isJsxOpeningElement(el) && el.parent.children.length > 0;
    let bestLen = Infinity;
    let misses: string[][] | null = null;
    for (let i = 0; i < required.length; i++) {
      const req = required[i]!;
      let missing: string[] | null = null;
      for (let j = 0; j < req.length; j++) {
        const p = req[j]!;
        if (!given.has(p) && !(p === "children" && hasChildren)) (missing ??= []).push(p);
      }
      if (!missing) return;
      if (missing.length < bestLen) bestLen = missing.length;
      (misses ??= []).push(missing);
    }
    if (!misses || bestLen === 0) return;
    misses.sort((a, b) => a.length - b.length);
    const best = misses[0]!;
    const instead = [...new Set(misses.filter((m) => m.length === best.length).flat())].filter((p) => !best.includes(p));
    problems.push({ line: lineOf(el), message: `${name} needs ${best.join(", ")}${instead.length ? ` (or ${instead.join(" or ")})` : ""}.` });
  };

  visit(view);
  return problems.slice(0, MAX_PROBLEMS);
}

/**
 * What a saved view gets wrong about the kit's props, for the end of the tool's result: the view
 * runs with each of them ignored, so it doesn't look as written (a gap of "huge" is no gap).
 */
export const viewPropsNotice = (problems: string[]): string =>
  problems.length === 0
    ? ""
    : `\n\nBut ${problems.length === 1 ? "one of its props doesn't" : `${problems.length} of its props don't`} fit the kit's types, and the kit ignores what doesn't fit, so the view won't look as written. Fix ${problems.length === 1 ? "it" : "them"} now (edits are fine):\n${problems.join("\n")}`;
