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

// Only follow expressions feeding a link or media slot. The compiler host has
// no filesystem, imports or executable code. Symbol lookup respects shadowing.
function script(ts: typeof TS, text: string, offset: number, html: boolean, add: Reference, fields: Set<string>) {
  const name = html ? "/view.js" : "/view.tsx";
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.ESNext, true);
  let checker: TS.TypeChecker | undefined;
  const seen = new Set<TS.Node>();
  function follow(node: TS.Node | undefined, md = false): void {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
      const quote = ts.isJsxText(node) ? 0 : 1;
      const start = offset + node.getStart(file) + quote;
      const end = offset + node.end - quote;
      if (md) markdown(text.slice(start - offset, end - offset), start, add);
      else add(start, end, node.text);
    } else if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      follow(node.expression, md);
    } else if (ts.isConditionalExpression(node)) {
      follow(node.whenTrue, md);
      follow(node.whenFalse, md);
    } else if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      checker ??= ts.createProgram([name], { noLib: true, noResolve: true, allowJs: true, types: [] }, {
        getSourceFile: (path) => path === name ? file : undefined,
        fileExists: (path) => path === name, readFile: () => undefined, writeFile: () => {},
        getDefaultLibFileName: () => "", getCurrentDirectory: () => "/", getCanonicalFileName: (p) => p,
        useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
      }).getTypeChecker();
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (decl && (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl))) follow(decl.initializer, md);
      // A named gallery: pictures.map(picture => <image src={picture}/>).
      if (decl && ts.isParameter(decl) && decl.parent.parameters[0] === decl &&
          (ts.isArrowFunction(decl.parent) || ts.isFunctionExpression(decl.parent))) {
        const call = decl.parent.parent;
        if (ts.isCallExpression(call) && call.arguments[0] === decl.parent && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map") {
          follow(call.expression.expression, md);
        }
      }
      if (!md && ts.isPropertyAccessExpression(node) && /^(?:window\.)?stella\.data$/u.test(node.expression.getText(file))) fields.add(node.name.text);
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const child of node.elements) follow(child, md);
    }
  }
  function visit(node: TS.Node) {
    if (ts.isJsxAttribute(node)) {
      const tag = node.parent.parent.tagName.getText(file).split(".").pop()!;
      const attr = node.name.getText(file);
      if (attr === "href" || (attr === "src" && mediaTag.test(tag))) follow(node.initializer);
    } else if (ts.isJsxElement(node) && node.openingElement.tagName.getText(file) === "Markdown") {
      for (const child of node.children) follow(child, true);
    } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && /^(src|href)$/u.test(node.name.text)) {
      follow(node.initializer);
    } else if (html && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && /^(src|href)$/u.test(node.left.name.text)) {
      follow(node.right);
    } else if (html && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first, second] = node.arguments;
      if (node.expression.name.text === "setAttribute" && first && ts.isStringLiteralLike(first) && /^(src|href)$/iu.test(first.text)) follow(second);
      if (/^(?:window\.)?stella$/u.test(node.expression.expression.getText(file))) {
        if (node.expression.name.text === "audio") follow(first);
        // Plain openDrive paths already name Drive files. Never reinterpret
        // those as relative to a task directory on this computer.
        if (node.expression.name.text === "openDrive" && first && ts.isStringLiteralLike(first) && /^(?:file:|~?\/|[a-z]:[\\/])/iu.test(first.text)) follow(first);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

function documentReferences(ts: typeof TS, source: string, add: Reference, fields: Set<string>) {
  // Consume entire tags (including quoted values) and raw-text blocks, not
  // arbitrary HTML-looking fragments in comments, strings or data attributes.
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/giu;
  let tag;
  while ((tag = tags.exec(source))) {
    if (!tag[1]) continue;
    const name = tag[1].toLowerCase();
    if (/^(script|style|textarea|title)$/u.test(name)) {
      const end = new RegExp(`</${name}\\s*>`, "giu");
      end.lastIndex = tags.lastIndex;
      const close = end.exec(source);
      if (!close) break;
      if (name === "script") script(ts, source.slice(tags.lastIndex, close.index), tags.lastIndex, true, add, fields);
      tags.lastIndex = end.lastIndex;
      continue;
    }
    if (name !== "a" && !mediaTag.test(name)) continue;
    for (const attr of tag[2]!.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu)) {
      if (attr[1]!.toLowerCase() !== (name === "a" ? "href" : "src")) continue;
      const value = attr[2] ?? attr[3] ?? attr[4]!;
      const at = tag.index + 1 + name.length + attr.index! + attr[0].lastIndexOf(value);
      add(at, at + value.length, value.replace(/&amp;/gu, "&"));
    }
  }
}

/** Only call for authored source/data, never a show, restore or imported View.
 * The runtime, not this parser, decides which files it may publish. */
export async function rewriteViewFileReferences(
  source: string, data: unknown, resolve: (literal: string) => string | null,
  publish: (paths: string[]) => Promise<Record<string, string>>, authored?: (start: number, end: number) => boolean,
) {
  const paths = new Set<string>();
  const fields = new Set<string>();
  const replacements = new Map<number, { end: number; path: string }>();
  const add: Reference = (start, end, literal) => {
    if (!literal || (authored && !authored(start, end))) return;
    const path = resolve(literal);
    if (!path) return;
    paths.add(path);
    replacements.set(start, { end, path });
  };
  if (/src|href|Markdown|\.audio|\.openDrive/iu.test(source)) {
    const mod = await import("typescript");
    const ts = (mod as { default?: typeof TS }).default ?? mod;
    if (isHtmlViewSource(source)) documentReferences(ts, source, add, fields);
    else script(ts, source, 0, false, add, fields);
  }
  const urls = new Map<string, string>();
  const dataPaths = new Map<string, string>();
  function mapData(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) return value.map((item) => mapData(item, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapData(v, k)]));
    if (typeof value === "string" && (fileField.test(key) || fields.has(key))) {
      if (urls.size) return urls.get(dataPaths.get(value) ?? "") ?? value;
      const path = resolve(value);
      if (path) {
        paths.add(path);
        dataPaths.set(value, path);
      }
    }
    return value;
  }
  if (authored) fields.clear(); // Existing code cannot nominate new data fields.
  mapData(data);
  if (!paths.size) return { source, data, changed: false };
  const published = await publish([...paths]);
  for (const path of paths) {
    const url = published[path];
    if (!url || /["<>`\s${}]/u.test(url) || !viewDriveHrefPath(url)) throw new Error("A local file could not be linked.");
    urls.set(path, url.replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16)}`));
  }
  let result = "", cursor = 0;
  for (const [start, { end, path }] of [...replacements].sort(([a], [b]) => a - b)) {
    result += source.slice(cursor, start) + urls.get(path);
    cursor = end;
  }
  return { source: result + source.slice(cursor), data: dataPaths.size ? mapData(data) : data, changed: true };
}
