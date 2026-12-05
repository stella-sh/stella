import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const extensions = [gfm()];
const mdastExtensions = [gfmFromMarkdown()];

export const parseMarkdown = (text: string): ReturnType<typeof fromMarkdown> => fromMarkdown(text, { extensions, mdastExtensions });
