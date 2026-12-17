import { htmlAssetRefs, cssAssetRefs, srcsetAssetRefs } from "@stella/contracts/html-relative-assets";
import type * as TS from "typescript";
import { isHtmlViewSource } from "./html-view";
import { viewDriveHrefPath } from "./links";

type Reference = (start: number, end: number, literal: string) => void;
const mediaTag = /^(?:img|image|video|audio|source)$/iu;
const fileField = /^(?:src|href|images?|photos?|videos?|audio|clips?|cover|poster|thumbnail|imageUrl|videoUrl|audioUrl)$/iu;

function markdown(text: string, offset: number, add: Reference) {
  for (const match of text.matchAll(/\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))\s*\)/gu)) {
    const value = match[1] ?? match[2]!;
    const at = offset + match.index! + match[0].lastIndexOf(value);
    add(at, at + value.length, value);
  }
}

type Slot = "url" | "css" | "srcset" | "markdown" | "html" | "drive";
const attributeSlot = (name: string): Slot | undefined => {
  if (/^(src|href|poster)$/iu.test(name)) return "url";
  if (/^srcset$/iu.test(name)) return "srcset";
  if (/^(style|background|backgroundImage|cssText|maskImage)$/iu.test(name)) return "css";
};

type Rewrite = (urls: Map<string, string>) => string;
type Sink = (start: number, end: number, slot: Slot, value: string, expression: boolean) => void;

// A small read-only evaluator, not a JS runtime. Only inspect values at media
// sinks. Bind a row at a time so album + file never mixes two different rows.
function script(
  ts: typeof TS,
  text: string,
  offset: number,
  html: boolean,
  data: unknown,
  sink: Sink,
  authored?: (start: number, end: number) => boolean,
) {
  const name = html ? "/view.js" : "/view.tsx";
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, true);
  let checker: TS.TypeChecker | undefined;
  function declaration(node: TS.Node) {
    checker ??= ts
      .createProgram(
        [name],
        { noLib: true, noResolve: true, allowJs: true, types: [] },
        {
          getSourceFile: (path) => (path === name ? file : undefined),
          fileExists: (path) => path === name,
          readFile: () => undefined,
          writeFile: () => {},
          getDefaultLibFileName: () => "",
          getCurrentDirectory: () => "/",
          getCanonicalFileName: (p) => p,
          useCaseSensitiveFileNames: () => true,
          getNewLine: () => "\n",
        },
      )
      .getTypeChecker();
    if (ts.isShorthandPropertyAssignment(node.parent)) return checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration;
    return checker.getSymbolAtLocation(node)?.valueDeclaration;
  }
  function viewApi(node: TS.Expression) {
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(file) === "window" && node.name.text === "stella")
      return !declaration(node.expression);
    if (!ts.isIdentifier(node)) return false;
    const decl = declaration(node);
    if (!decl) return node.text === "stella";
    const init = ts.isVariableDeclaration(decl) && decl.initializer;
    return (
      !html &&
      init &&
      ts.isCallExpression(init) &&
      init.expression.getText(file) === "require" &&
      init.arguments[0] &&
      ts.isStringLiteral(init.arguments[0]) &&
      init.arguments[0].text === "@stella/view"
    );
  }
  const bindings = new Map<TS.Node, unknown>();
  // Don't treat the initial value of a changing slideshow index as the only
  // reachable slide, or a reassigned path as its obsolete initializer.
  const changed = new Set<TS.Node>();
  function writes(node: TS.Node) {
    const target =
      ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ? node.left
        : (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
            (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
          ? node.operand
          : undefined;
    if (target && ts.isIdentifier(target)) {
      const decl = declaration(target);
      if (decl) changed.add(decl);
    }
    ts.forEachChild(node, writes);
  }
  writes(file);
  const supplied = (node: TS.Node) => !authored || authored(offset + node.getStart(file), offset + node.end);
  const scalar = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";
  const field = (obj: unknown, key: unknown) =>
    obj && typeof obj === "object" && scalar(key) && Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  // Bound cyclic declarations, repeated concatenation and nested loops.
  let budget = 100_000;
  let gallery: { index: TS.Node; count: number } | undefined;
  function value(node: TS.Node | undefined, depth = 0): unknown {
    if (!node || --budget < 0 || depth > 32 || !supplied(node)) return;
    const read = (child?: TS.Node) => value(child, depth + 1);
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return read(node.expression);
    if (ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (!decl) return;
      if (bindings.has(decl)) return bindings.get(decl);
      if (ts.isVariableDeclaration(decl)) {
        if (changed.has(decl) || ts.isForStatement(decl.parent.parent)) return;
        return read(decl.initializer);
      }
      if (ts.isBindingElement(decl) && !decl.dotDotDotToken && ts.isObjectBindingPattern(decl.parent)) {
        const parent = decl.parent.parent;
        const obj = bindings.has(parent) ? bindings.get(parent) : ts.isVariableDeclaration(parent) ? read(parent.initializer) : undefined;
        const key = decl.propertyName ?? decl.name;
        if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return field(obj, key.text);
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : read(node.argumentExpression);
      if (key === "data" && viewApi(node.expression)) return data;
      const base = read(node.expression);
      if (Array.isArray(base) && key === undefined && ts.isElementAccessExpression(node) && ts.isIdentifier(node.argumentExpression)) {
        // A gallery with a changing index. Resolve only declared array members,
        // never arbitrary object keys or files from the containing directory.
        const index = declaration(node.argumentExpression);
        if (index && !bindings.has(index)) gallery ??= { index, count: base.length };
      }
      return field(base, key);
    } else if (
      ts.isCallExpression(node) &&
      !html &&
      node.expression.getText(file) === "useData" &&
      !node.arguments.length &&
      !declaration(node.expression)
    ) {
      return data;
    } else if (ts.isArrayLiteralExpression(node)) {
      if (node.elements.length > budget || node.elements.some(ts.isSpreadElement)) return;
      return node.elements.map((child) => read(child));
    } else if (ts.isObjectLiteralExpression(node)) {
      const obj = Object.create(null);
      for (const prop of node.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) obj[prop.name.text] = read(prop.name);
        else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)))
          obj[prop.name.text] = read(prop.initializer);
        else return;
      }
      return obj;
    } else if (ts.isBinaryExpression(node)) {
      const a = read(node.left);
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken) return a || undefined;
      if (node.operatorToken.kind !== ts.SyntaxKind.PlusToken || !scalar(a)) return;
      const b = read(node.right);
      if (!scalar(b)) return;
      if (typeof a === "number" && typeof b === "number") return a + b;
      const joined = `${a}${b}`;
      if (joined.length <= 65536) return joined;
    } else if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const part = read(span.expression);
        if (!scalar(part)) return;
        result += part + span.literal.text;
        if (result.length > 65536) return;
      }
      return result;
    }
  }

  function rows(list: TS.Expression, binding: TS.Node, body: () => void) {
    const items = value(list);
    if (!Array.isArray(items) || !supplied(binding)) return false;
    const index = ts.isParameter(binding) ? binding.parent.parameters[1] : undefined;
    for (const [i, item] of items.entries()) {
      if (--budget < 0) break;
      bindings.set(binding, item);
      if (index) bindings.set(index, i);
      body();
    }
    bindings.delete(binding);
    if (index) bindings.delete(index);
    return true;
  }
  function follow(node: TS.Node | undefined, slot?: Slot) {
    if (!node || !slot) return;
    if (ts.isJsxExpression(node)) return follow(node.expression, slot);
    if (ts.isConditionalExpression(node)) {
      follow(node.whenTrue, slot);
      follow(node.whenFalse, slot);
      return;
    }
    // innerHTML = pictures.map(p => `<img src="${p.file}">`).join('')
    if (slot === "html" && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") {
      const call = node.expression.expression;
      if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map") {
        const fn = call.arguments[0];
        if (fn && ts.isArrowFunction(fn) && fn.parameters[0]) rows(call.expression.expression, fn.parameters[0], () => follow(fn.body, slot));
      }
      return;
    }
    const literal = ts.isStringLiteralLike(node) || ts.isJsxText(node);
    const quote = literal && !ts.isJsxText(node) ? 1 : 0;
    const start = offset + node.getStart(file) + quote;
    const end = offset + node.end - quote;
    if (literal) {
      const raw = text.slice(start - offset, end - offset);
      if (!ts.isJsxText(node) && !ts.isJsxAttribute(node.parent) && raw !== node.text) {
        sink(start - 1, end + 1, slot, node.text, true);
      } else sink(start, end, slot, raw, false);
      return;
    }
    // A literal may have been edited at its declaration rather than its use.
    // Never compose it with a prefix or suffix from unedited source.
    if (authored && !supplied(node) && ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isStringLiteralLike(decl.initializer)) follow(decl.initializer, slot);
      return;
    }
    const collect = () => {
      gallery = undefined;
      const result = value(node);
      if (typeof result === "string") sink(start, end, slot, result, true);
    };
    collect();
    if (gallery) {
      const { index, count } = gallery;
      for (let i = 0; i < count && budget > 0; i++) {
        bindings.set(index, i);
        collect();
      }
      bindings.delete(index);
    }
  }
  function props(obj: TS.ObjectLiteralExpression) {
    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)))
        follow(prop.initializer, attributeSlot(prop.name.text));
    }
  }
  function visit(node: TS.Node) {
    if (--budget < 0) return;
    if (
      ts.isForOfStatement(node) &&
      ts.isVariableDeclarationList(node.initializer) &&
      rows(node.expression, node.initializer.declarations[0]!, () => visit(node.statement))
    )
      return;
    if (ts.isJsxSpreadAttribute(node) && ts.isObjectLiteralExpression(node.expression)) props(node.expression);
    else if (ts.isJsxAttribute(node)) {
      const tag = node.parent.parent.tagName.getText(file).split(".").pop()!;
      const attr = node.name.getText(file);
      if (attr !== "src" || mediaTag.test(tag)) follow(node.initializer, attributeSlot(attr));
    } else if (ts.isJsxElement(node) && node.openingElement.tagName.getText(file) === "Markdown") {
      for (const child of node.children) follow(child, "markdown");
    } else if (
      html &&
      ts.isBinaryExpression(node) &&
      ts.isPropertyAccessExpression(node.left) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        (node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && node.left.name.text === "innerHTML"))
    ) {
      const key = node.left.name.text;
      follow(node.right, key === "innerHTML" ? "html" : attributeSlot(key));
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first, second] = node.arguments;
      const method = node.expression.name.text;
      if (
        /^(map|forEach)$/u.test(method) &&
        first &&
        (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) &&
        first.parameters[0] &&
        rows(node.expression.expression, first.parameters[0], () => visit(first.body))
      )
        return;
      if (html && method === "assign" && node.expression.expression.getText(file) === "Object" && second && ts.isObjectLiteralExpression(second)) {
        props(second);
      }
      if (html && method === "setAttribute" && first && ts.isStringLiteralLike(first)) follow(second, attributeSlot(first.text));
      if (html && method === "insertAdjacentHTML") follow(second, "html");
      if (viewApi(node.expression.expression)) {
        if (method === "audio") follow(first, "url");
        if (method === "openDrive") follow(first, "drive");
      }
    } else if (html && ts.isNewExpression(node) && node.expression.getText(file) === "Audio") follow(node.arguments?.[0], "url");
    ts.forEachChild(node, visit);
  }
  visit(file);
}
function references(slot: Slot, value: string, add: Reference) {
  switch (slot) {
    case "html":
      htmlAssetRefs(value, add);
      break;
    case "srcset":
      srcsetAssetRefs(value, add);
      break;
    case "css":
      cssAssetRefs(value, add);
      break;
    case "markdown":
      markdown(value, 0, add);
      break;
    // Plain openDrive paths are Drive-relative, not local paths.
    case "drive":
      if (/^(?:file:|~?\/|[a-z]:[\\/])/iu.test(value)) add(0, value.length, value);
      break;
    case "url":
      add(0, value.length, value);
      break;
  }
}

type Patch = { end: number; write: Rewrite };
function apply(text: string, patches: Map<number, Patch>, urls: Map<string, string>) {
  let result = "",
    cursor = 0;
  for (const [start, { end, write }] of [...patches].sort(([a], [b]) => a - b)) {
    if (start < cursor) throw new Error("Overlapping View file references.");
    result += text.slice(cursor, start) + write(urls);
    cursor = end;
  }
  return result + text.slice(cursor);
}

// The authored expression may change at runtime. Evaluate it once and only
// substitute exact known values; do not alter gallery captions, ids or bases.
// Escaping '<' keeps a data value from terminating an HTML script element.
const quoted = (s: string) => JSON.stringify(s).replace(/</gu, "\\u003c");

/** Only call for authored source/data, never a show, restore or imported View.
 * The runtime, not this parser, decides which files it may publish. */
export async function rewriteViewFileReferences(
  source: string,
  data: unknown,
  resolve: (literal: string) => string | null,
  publish: (paths: string[]) => Promise<Record<string, string>>,
  authored?: (start: number, end: number) => boolean,
) {
  const paths = new Set<string>();
  const replacements = new Map<number, Patch>();
  const expressions = new Map<number, Map<string, Rewrite>>();
  const add: Reference = (start, end, literal) => {
    if (!literal || (authored && !authored(start, end))) return;
    const path = resolve(literal);
    if (!path) return;
    paths.add(path);
    replacements.set(start, { end, write: (urls) => urls.get(path)! });
  };
  const sink: Sink = (start, end, slot, value, expression) => {
    if (!expression) {
      references(slot, value, (a, b, v) => add(start + a, start + b, v));
      return;
    }
    if (authored && !authored(start, end)) return;
    if (expressions.get(start)?.has(value)) return;
    const parts = new Map<number, Patch>();
    references(slot, value, (a, b, v) => {
      const path = resolve(v);
      if (!path) return;
      paths.add(path);
      parts.set(a, { end: b, write: (urls) => urls.get(path)! });
    });
    if (!parts.size) return;
    const cases = expressions.get(start) ?? new Map<string, Rewrite>();
    cases.set(value, (urls) => apply(value, parts, urls));
    expressions.set(start, cases);
    replacements.set(start, {
      end,
      write: (urls) => {
        const body = [...cases].map(([input, output]) => `case ${quoted(input)}:return ${quoted(output(urls))};`).join("");
        return `((v)=>{switch(v){${body}default:return v}})(${source.slice(start, end)})`;
      },
    });
  };
  const urls = new Map<string, string>();
  const dataPaths = new Map<string, string>();
  function mapData(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) return value.map((item) => mapData(item, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapData(v, k)]));
    if (typeof value === "string" && fileField.test(key)) {
      if (urls.size) return urls.get(dataPaths.get(value) ?? "") ?? value;
      // In a source save an image name can be a suffix (base + item.src).
      // Only self-contained paths are links without tracing the expression.
      if (source && !/^(?:file:\/|~?\/(?!\/)|[a-z]:[\\/])/iu.test(value.trim())) return value;
      const path = resolve(value);
      if (path) {
        paths.add(path);
        dataPaths.set(value, path);
        // Already linked in data: don't also embed the original local path
        // in a switch at its use site or depend on tracing component props.
        return undefined;
      }
    }
    return value;
  }
  // Only the conventional fields of the supplied data are links in their
  // own right. Never ask existing source to nominate new data fields.
  const traceData = mapData(data);
  if (/src|href|poster|url\s*\(|Markdown|\.audio|\.openDrive|new\s+Audio|innerHTML|insertAdjacentHTML/iu.test(source)) {
    const mod = await import("typescript");
    const ts = (mod as { default?: typeof TS }).default ?? mod;
    if (isHtmlViewSource(source)) {
      htmlAssetRefs(source, add, (start, _end, body) => script(ts, body, start, true, traceData, sink, authored));
    } else script(ts, source, 0, false, traceData, sink, authored);
  }
  if (!paths.size) return { source, data, changed: false };
  const published = await publish([...paths]);
  for (const path of paths) {
    const url = published[path];
    if (!url || /["<>`\s${}]/u.test(url) || !viewDriveHrefPath(url)) throw new Error("A local file could not be linked.");
    urls.set(
      path,
      url.replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16)}`),
    );
  }
  return { source: apply(source, replacements, urls), data: dataPaths.size ? mapData(data) : data, changed: true };
}
