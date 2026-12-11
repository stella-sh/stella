type Render = (source: string, callbacks: Record<string, (children: string) => string>, options?: Record<string, boolean>) => string;

const LINE = "\uE001";
const PARA = "\uE002";
const MARK_RUN = /[\uE001\uE002]+/g;

const block = (mark: string, text = "") => `${mark}${text}${mark}`;
const same = (children: string) => children;
const none = () => "";

const CALLBACKS: Record<string, (children: string) => string> = {
  paragraph: (children) => block(PARA, children),
  heading: (children) => block(LINE, children),
  code: (children) => block(LINE, children.replace(/\n$/, "")),
  hr: () => block(LINE),
  table: (children) => block(LINE, children.replace(/\n$/, "")),
  thead: same,
  tbody: same,
  tr: (children) => `${children.replace(/\t$/, "")}\n`,
  th: (children) => `${children}\t`,
  td: (children) => `${children}\t`,
  list: (children) => block(LINE, children),
  listItem: (children) => block(LINE, children),
  blockquote: same,
  codespan: same,
  strong: same,
  emphasis: same,
  strikethrough: same,
  link: same,
  image: none,
  html: none,
  softbreak: () => "\n",
  hardbreak: () => "\n",
  text: same,
};
const OPTIONS = { tables: true, strikethrough: true, tasklists: true };
/** The engine's markdown (pulldown-cmark) when the UI runs inside the engine; Bun's otherwise. */
const nativeMarkdown = (globalThis as { __stellaNative?: { markdown?: { inlineText(source: string, options?: Record<string, boolean>): string; plainText(source: string, options?: Record<string, boolean>): string } } }).__stellaNative?.markdown;


export function markdownPlainText(source: string): string {
  if (nativeMarkdown) return nativeMarkdown.plainText(source, OPTIONS);
  const render = (Bun as unknown as { markdown: { render: Render } }).markdown.render;
  const marked = render(source, CALLBACKS, OPTIONS);
  let out = "";
  let pending = 0;
  let at = 0;
  for (const run of marked.matchAll(MARK_RUN)) {
    const text = marked.slice(at, run.index);
    if (text) {
      if (out && pending) out += "\n".repeat(pending);
      out += text;
      pending = 0;
    }
    pending = Math.max(pending, run[0].includes(PARA) ? 2 : 1);
    at = run.index! + run[0].length;
  }
  const tail = marked.slice(at);
  if (tail) out += (out && pending ? "\n".repeat(pending) : "") + tail;
  return out;
}
