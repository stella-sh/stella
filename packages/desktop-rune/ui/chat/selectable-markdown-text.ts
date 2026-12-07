import { parseMarkdown } from "./parse-markdown";

/** packages/mobile's `selectableMarkdownText` (lib/selectable-message-text.ts) over remark's tree. */

type Node = { type: string; value?: string; alt?: string; children?: Node[]; ordered?: boolean; start?: number | null; checked?: boolean | null };

const parse = parseMarkdown;

const BLOCK_TYPES = new Set(["paragraph", "heading", "code", "blockquote", "list", "table", "thematicBreak", "math", "html"]);

const inlineText = (node: Node): string => {
  switch (node.type) {
    // A soft line break stays inside remark's text value; packages/mobile's parser reads it as a space.
    case "text":
      return (node.value ?? "").replace(/\n/g, " ");
    case "inlineCode":
    case "inlineMath":
    case "html":
      return node.value ?? "";
    case "break":
      return "\n";
    case "image":
      return node.alt ?? "";
    default:
      return (node.children ?? []).map(inlineText).join("");
  }
};

const blocksText = (nodes: readonly Node[], indent: string): string => {
  const blocks: string[] = [];
  let inline = "";
  const flushInline = () => {
    const trimmed = inline.trim();
    if (trimmed) blocks.push(indent + trimmed);
    inline = "";
  };
  for (const node of nodes) {
    if (BLOCK_TYPES.has(node.type)) {
      flushInline();
      const text = blockText(node, indent);
      if (text.trim()) blocks.push(text);
    } else {
      inline += inlineText(node);
    }
  }
  flushInline();
  return blocks.join("\n\n");
};

const listText = (node: Node, indent: string): string => {
  const start = node.start ?? 1;
  return (node.children ?? [])
    .map((item, index) => {
      const marker = typeof item.checked === "boolean" ? (item.checked ? "☑ " : "☐ ") : node.ordered ? `${start + index}. ` : "• ";
      const body = blocksText(item.children ?? [], `${indent}  `)
        .replace(/\n\n+/g, "\n")
        .trimStart();
      return `${indent}${marker}${body}`;
    })
    .join("\n");
};

const tableText = (node: Node, indent: string): string =>
  (node.children ?? []).map((row) => indent + (row.children ?? []).map((cell) => inlineText(cell).trim()).join("  |  ")).join("\n");

const blockText = (node: Node, indent: string): string => {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return indent + inlineText(node).trim();
    case "code":
    case "math":
    case "html":
      return (node.value ?? "")
        .replace(/\n+$/, "")
        .split("\n")
        .map((line) => indent + line)
        .join("\n");
    case "blockquote":
      return blocksText(node.children ?? [], indent);
    case "list":
      return listText(node, indent);
    case "table":
      return tableText(node, indent);
    case "thematicBreak":
      return "";
    default:
      return blocksText(node.children ?? [], indent);
  }
};

/** A reply as Select shows it: the words without Markdown syntax, list markers kept. */
export function selectableMarkdownText(markdown: string): string {
  const root = parse(markdown) as unknown as Node;
  return blocksText(root.children ?? [], "").trim() || markdown.trim();
}
