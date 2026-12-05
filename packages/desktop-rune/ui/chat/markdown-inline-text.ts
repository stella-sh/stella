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

const asInline = (raw: string): string => {
  const s = raw.trimStart();
  if (/^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|`{3,}[^`]*$|~{3,}|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(s)) return `\\${s}`;
  return s.replace(/^(\d{1,9})([.)])(?=\s|$)/, "$1\\$2");
};

export function markdownInlineText(raw: string): string {
  const render = (Bun as unknown as { markdown: { render: Render } }).markdown.render;
  return render(asInline(raw), CALLBACKS, OPTIONS);
}
