import { parseRemoteConversationId } from "./p2p.js";

export type ReplySegment =
  | { kind: "markdown"; text: string }
  | {
      kind: "view";
      index: number;
      title: string;
      source: string;
      closed: boolean;
    };

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/u;
const QUICK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*view(?=\s|$)/iu;

export const hasInlineViews = (text: string): boolean => /view/iu.test(text) && QUICK_RE.test(text);

const titleFrom = (info: string): string => {
  const quoted = /title\s*=\s*"([^"]*)"|title\s*=\s*'([^']*)'/u.exec(info);
  const named = quoted ? (quoted[1] ?? quoted[2] ?? "") : (/^\s*([\w][\w .-]{0,60})\s*$/u.exec(info)?.[1] ?? "");
  return named.trim().slice(0, 60);
};

export function splitInlineViews(text: string): ReplySegment[] {
  if (!hasInlineViews(text)) return [{ kind: "markdown", text }];
  const out: ReplySegment[] = [];
  let prose: string[] = [];
  let index = 0;
  let open: { char: string; len: number; view: { title: string; body: string[] } | null } | null = null;
  const flushProse = () => {
    const joined = prose.join("\n");
    if (joined.trim()) out.push({ kind: "markdown", text: joined });
    prose = [];
  };
  for (const line of text.split("\n")) {
    if (open) {
      const close = FENCE_RE.exec(line);
      const closes = close !== null && close[1]![0] === open.char && close[1]!.length >= open.len && close[2] === "" && close[3]!.trim() === "";
      if (open.view) {
        if (closes) {
          out.push({ kind: "view", index: index++, title: open.view.title, source: open.view.body.join("\n"), closed: true });
          open = null;
        } else open.view.body.push(line);
        continue;
      }
      prose.push(line);
      if (closes) open = null;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (!fence) {
      prose.push(line);
      continue;
    }
    const marker = fence[1]!;
    // A backtick fence's info string can't hold a backtick; such a line isn't a fence.
    if (marker[0] === "`" && fence[3]!.includes("`")) {
      prose.push(line);
      continue;
    }
    if (fence[2]!.toLowerCase() === "view") {
      flushProse();
      open = { char: marker[0]!, len: marker.length, view: { title: titleFrom(fence[3]!), body: [] } };
      continue;
    }
    open = { char: marker[0]!, len: marker.length, view: null };
    prose.push(line);
  }
  if (open?.view) {
    flushProse();
    out.push({ kind: "view", index: index++, title: open.view.title, source: open.view.body.join("\n"), closed: false });
  } else flushProse();
  return out;
}

export const stripInlineViews = (text: string): string =>
  hasInlineViews(text)
    ? splitInlineViews(text)
        .flatMap((segment) => (segment.kind === "markdown" ? [segment.text.trim()] : []))
        .join("\n\n")
    : text;

export const inlineViewTitles = (text: string): string[] =>
  hasInlineViews(text) ? splitInlineViews(text).flatMap((segment) => (segment.kind === "view" ? [segment.title] : [])) : [];

export const inlineViewsAsText = (text: string, label: (title: string) => string = (title) => (title ? `[${title}]` : "")): string =>
  hasInlineViews(text)
    ? splitInlineViews(text)
        .flatMap((segment) => {
          const line = segment.kind === "markdown" ? segment.text.trim() : label(segment.title).trim();
          return line ? [line] : [];
        })
        .join("\n\n")
    : text;

const slugOf = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40) || "widget";

const shortHash = (value: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};

const INLINE_VIEW_ROOT = "/stella-inline-views/";
const NO_CONVERSATION = "-";
const CONVERSATION_ID_RE = /^[\w.:-]{1,160}$/u;
const INLINE_PATH_RE = /^\/stella-inline-views\/([\w.:-]{1,160})\/([0-9a-z]{1,8}-\d{1,4})\/[\w-]+\.view\.tsx$/u;

export const inlineViewPath = (conversationId: string | null, messageKey: string, index: number, title: string): string => {
  const conversation = conversationId && CONVERSATION_ID_RE.test(conversationId) ? conversationId : NO_CONVERSATION;
  return `${INLINE_VIEW_ROOT}${conversation}/${shortHash(messageKey)}-${index}/${slugOf(title)}.view.tsx`;
};

/** The synced view-storage id (`<conversation>/<slug>`) for one block of one reply; a computer's chat seen from the phone shares its computer's id. */
export const inlineViewStorageId = (filePath: string): string | null => {
  const match = INLINE_PATH_RE.exec(filePath);
  if (!match || match[1] === NO_CONVERSATION) return null;
  return `${parseRemoteConversationId(match[1])?.conversationId ?? match[1]}/inline.${match[2]}`;
};

export const isInlineViewPath = (filePath: string): boolean => filePath.startsWith(INLINE_VIEW_ROOT);
