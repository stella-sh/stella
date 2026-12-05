type Render = (source: string, callbacks: Record<string, (children: string) => string>, options?: Record<string, boolean>) => string;

const same = (children: string) => children;
const none = () => "";
const CALLBACKS: Record<string, (children: string) => string> = {
  paragraph: same,
  text: same,
  codespan: same,
  strong: same,
  emphasis: same,
  strikethrough: same,
  link: same,
  image: none,
  html: none,
  softbreak: () => "\n",
  hardbreak: none,
};
const OPTIONS = { strikethrough: true };
/** The engine's markdown (pulldown-cmark) when the UI runs inside the engine; Bun's otherwise. */
const nativeMarkdown = (globalThis as { __stellaNative?: { markdown?: { inlineText(source: string, options?: Record<string, boolean>): string; plainText(source: string, options?: Record<string, boolean>): string } } }).__stellaNative?.markdown;


const asInline = (raw: string): string => {
  const s = raw.trimStart();
  if (/^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|`{3,}[^`]*$|~{3,}|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(s)) return `\\${s}`;
  return s.replace(/^(\d{1,9})([.)])(?=\s|$)/, "$1\\$2");
};

export function markdownInlineText(raw: string): string {
  if (nativeMarkdown) return nativeMarkdown.inlineText(asInline(raw), OPTIONS);
  const render = (Bun as unknown as { markdown: { render: Render } }).markdown.render;
  return render(asInline(raw), CALLBACKS, OPTIONS);
}
