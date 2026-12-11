export type WalkElement = {
  readonly tagName: string;
  getAttribute(name: string): string | null;
  onEndTag(handler: () => void): void;
};
export type WalkText = { readonly text: string };
export type WalkHandlers = { element?(element: WalkElement): void; text?(chunk: WalkText): void };
export type HtmlRewriterLike = { on(selector: string, handlers: WalkHandlers): HtmlRewriterLike; transform(html: string): unknown };

type Compound = { tag: string | null; classes: string[]; attrs: Array<{ name: string; op: "" | "=" | "*=" | "^=" | "$=" | "~="; value: string }> };
type OpenElement = { name: string; attrs: Map<string, string>; classes: string[]; ends: Array<() => void> };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);

function parseSelector(selector: string): Compound[] {
  return selector.split(",").map((part) => {
    const compound: Compound = { tag: null, classes: [], attrs: [] };
    const re = /([a-zA-Z][\w-]*|\*)|\.([\w-]+)|\[\s*([\w-]+)\s*(?:([*^$~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*)))?\s*\]/g;
    for (let m = re.exec(part.trim()); m; m = re.exec(part.trim())) {
      if (m[1]) compound.tag = m[1] === "*" ? null : m[1].toLowerCase();
      else if (m[2]) compound.classes.push(m[2]);
      else if (m[3]) compound.attrs.push({ name: m[3].toLowerCase(), op: (m[4] ?? "") as Compound["attrs"][number]["op"], value: m[5] ?? m[6] ?? m[7] ?? "" });
    }
    return compound;
  });
}

const matches = (selector: Compound[], el: OpenElement) =>
  selector.some((c) =>
    (c.tag === null || c.tag === el.name) &&
    c.classes.every((name) => el.classes.includes(name)) &&
    c.attrs.every(({ name, op, value }) => {
      const actual = el.attrs.get(name);
      if (actual === undefined) return false;
      switch (op) {
        case "": return true;
        case "=": return actual === value;
        case "*=": return actual.includes(value);
        case "^=": return actual.startsWith(value);
        case "$=": return actual.endsWith(value);
        case "~=": return actual.split(/\s+/).includes(value);
      }
    }),
  );

const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/**
 * The part of Bun's HTMLRewriter this app reads documents with, in plain JS: simple selector lists (tag, `.class`,
 * `[attr]`, `[attr*=v]`), element handlers with `getAttribute` / `onEndTag`, and text chunks inside matched elements.
 * It only reads; `transform` returns the input.
 */
export class HtmlWalker implements HtmlRewriterLike {
  private readonly rules: Array<{ selector: Compound[]; handlers: WalkHandlers }> = [];

  on(selector: string, handlers: WalkHandlers): this {
    this.rules.push({ selector: parseSelector(selector), handlers });
    return this;
  }

  transform(html: string): string {
    const stack: OpenElement[] = [];
    const matched = this.rules.map(() => 0);
    const marks = new Map<OpenElement, number[]>();
    const close = (el: OpenElement) => {
      for (const end of el.ends) end();
      for (const i of marks.get(el) ?? []) matched[i]!--;
      marks.delete(el);
    };
    const text = (raw: string) => {
      if (!raw) return;
      const chunk: WalkText = { text: raw };
      this.rules.forEach((rule, i) => {
        if (matched[i]! > 0) rule.handlers.text?.(chunk);
      });
    };
    let at = 0;
    while (at < html.length) {
      const lt = html.indexOf("<", at);
      if (lt < 0) {
        text(html.slice(at));
        break;
      }
      if (lt > at) text(html.slice(at, lt));
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        at = end < 0 ? html.length : end + 3;
        continue;
      }
      if (html[lt + 1] === "!" || html[lt + 1] === "?") {
        const end = html.indexOf(">", lt);
        at = end < 0 ? html.length : end + 1;
        continue;
      }
      const tag = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(lt, lt + 256));
      if (!tag) {
        text("<");
        at = lt + 1;
        continue;
      }
      let gt = lt + tag[0].length;
      for (let quote = ""; gt < html.length; gt++) {
        const c = html[gt]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      const name = tag[2]!.toLowerCase();
      const inner = html.slice(lt + tag[0].length, gt);
      at = gt + 1;
      if (tag[1]) {
        const found = stack.map((el) => el.name).lastIndexOf(name);
        if (found >= 0) for (const el of stack.splice(found).reverse()) close(el);
        continue;
      }
      const attrs = new Map<string, string>();
      ATTR.lastIndex = 0;
      for (let m = ATTR.exec(inner); m; m = ATTR.exec(inner)) {
        const key = m[1]!.toLowerCase();
        if (!attrs.has(key)) attrs.set(key, m[2] ?? m[3] ?? m[4] ?? "");
      }
      const el: OpenElement = { name, attrs, classes: (attrs.get("class") ?? "").split(/\s+/).filter(Boolean), ends: [] };
      const view: WalkElement = { tagName: name, getAttribute: (key) => attrs.get(key.toLowerCase()) ?? null, onEndTag: (handler) => void el.ends.push(handler) };
      const hits: number[] = [];
      this.rules.forEach((rule, i) => {
        if (!matches(rule.selector, el)) return;
        hits.push(i);
        rule.handlers.element?.(view);
      });
      const selfClosing = VOID.has(name) || inner.trimEnd().endsWith("/");
      if (selfClosing) {
        for (const end of el.ends) end();
        continue;
      }
      for (const i of hits) matched[i]!++;
      marks.set(el, hits);
      stack.push(el);
      if (RAW_TEXT.has(name)) {
        const end = html.toLowerCase().indexOf(`</${name}`, at);
        const stop = end < 0 ? html.length : end;
        text(html.slice(at, stop));
        at = stop;
      }
    }
    for (const el of stack.splice(0).reverse()) close(el);
    return html;
  }
}