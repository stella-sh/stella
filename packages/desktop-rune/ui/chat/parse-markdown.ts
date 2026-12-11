import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

// GFM's own strikethrough (`~one~` and `~~two~~`), as the Android 1.1.7 binary's engine (Rune
// d594f5dfd) draws chat Markdown: the selectable text must match what is drawn. Double tilde only
// came with the 1.1.9 engine's Rune (d4d98035d6).
const extensions = [gfm()];
const mdastExtensions = [gfmFromMarkdown()];

/** Markdown with GitHub's extensions to an mdast tree: what `unified().use(remarkParse).use(remarkGfm).parse` returns, without the processor or the Markdown writer remark-gfm brings along. */
export const parseMarkdown = (text: string): ReturnType<typeof fromMarkdown> => fromMarkdown(text, { extensions, mdastExtensions });
