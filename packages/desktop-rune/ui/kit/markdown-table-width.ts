import { derive, mix, type Tokens } from "../theme";

/** A GFM table's delimiter row (`| --- | :-: |`, `---|---`), in a quote or list too. */
export const DELIMITER_ROW = /^[ \t>]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*\r?$/;

/** Whether `text` has a Markdown table, so only Markdown with one listens for the width it may take. */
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

/**
 * The `mdStyle` keys that lay a `scrollWide` Markdown's tables out as a browser's automatic table
 * layout does, given `width`, the most the Markdown may take (not what it takes): columns at their
 * content's width while it fits; when it doesn't, short columns (a size, a date) stay on one line
 * and prose columns wrap (`tableShrink: "widestFirst"`); and only a table whose columns' longest
 * words don't fit scrolls sideways, with a scroll bar under it while the pointer is over it.
 * Without a width the engine keeps every column on one line and the table runs past the
 * Markdown's edge.
 *
 * Tables stay at their content's width (`tableFullWidth: false`), as they were while they
 * scrolled: a short table doesn't widen a chat bubble to the whole column.
 */
export function tableWidthStyle(t: Tokens, width: number) {
  const bar = derive(t, "markdown-table-scroll-bar", (k) => [mix(k.c.foreground, 28, "transparent"), mix(k.c.foreground, 35, "transparent")] as const);
  return { textWidth: Math.max(1, Math.floor(width)), tableFullWidth: false, tableShrink: "widestFirst", tableScrollBar: bar };
}
