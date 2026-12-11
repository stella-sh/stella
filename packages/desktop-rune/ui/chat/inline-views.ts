// Inline Stella Views in a reply: the fence format, its parsing and where each one's run lives are
// in @stella/contracts/inline-views. The Rune chat draws them live inside the bubble (ReplyBody,
// views/InlineView), on the desktop and the web.
export { hasInlineBlocks, hasInlineViews, inlineViewPath, inlineViewTitles, inlineViewsAsText, splitInlineViews, stripInlineViews, type ReplySegment } from "@stella/contracts/inline-views";
