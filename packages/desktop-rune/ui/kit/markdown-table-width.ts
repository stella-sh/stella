import { derive, mix, type Tokens } from "../theme";

/** A GFM table's delimiter row (`| --- | :-: |`, `---|---`), in a quote or list too. */
export const DELIMITER_ROW = /^[ \t>]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*\r?$/;

export function markdownHasTable(text: string): boolean {
  if (!text.includes("|")) return false;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end < 0 ? text.length : end);
    if (line.includes("|") && line.includes("-") && DELIMITER_ROW.test(line)) return true;
    if (end < 0) break;
    start = end + 1;
  }
  return false;
}

export function tableWidthStyle(t: Tokens, width: number) {
  const bar = derive(t, "markdown-table-scroll-bar", (k) => [mix(k.c.foreground, 28, "transparent"), mix(k.c.foreground, 35, "transparent")] as const);
  return { textWidth: Math.max(1, Math.floor(width)), tableFullWidth: false, tableShrink: "widestFirst", tableScrollBar: bar };
}
