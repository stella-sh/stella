// Inline Stella Views in a reply: a fenced ```view block in an assistant message is a small view
// drawn natively inside the reply's bubble, among its prose, instead of a card of its own.
//
//   Here's the split:
//
//   ```view title="Rent split"
//   export default function App() { ... }
//   ```
//
// The fence is ```view or ~~~view (three or more, any longer run closes only with as many). The
// info string after `view` may name it, `title="Rent split"` (or single quotes) or a bare name
// (`view rent-split`); the name is the view's title. The body is a .view.tsx module; when it
// imports nothing from the kit, the kit names it uses are imported for it (compileView). A fence
// the reply hasn't closed yet is still streaming in. Fences of any other kind, and anything inside
// them, are left alone, so a reply can still show view source as code with ```tsx.
//
// Every surface that shows or summarises reply text goes through here: the Rune chat draws the
// views (desktop and web), and everything that can't (the React Native phone app, the Electron
// fallback, previews, peeks, copy, read-aloud, Slack) shows the prose with each view as its title,
// never the view's source.

export type ReplySegment =
  | { kind: "markdown"; text: string }
  | {
      kind: "view";
      /** Which inline view of the reply this is (0-based), stable while the reply streams. */
      index: number;
      /** The name the fence gave it, or "". */
      title: string;
      source: string;
      /** False while the fence is still open (the reply is streaming it in). */
      closed: boolean;
    }
  | { kind: "next"; text: string; closed: boolean };

export const NEXT_STEP_FENCE = "next";

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/u;
const QUICK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*view(?=\s|$)/iu;
const BLOCK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*(?:view|next)(?=\s|$)/iu;

/** Whether `text` has an inline view at all (cheap, before splitting). */
export const hasInlineViews = (text: string): boolean => /view/iu.test(text) && QUICK_RE.test(text);

export const hasInlineBlocks = (text: string): boolean => /view|next/iu.test(text) && BLOCK_RE.test(text);

const oneLine = (lines: readonly string[]): string => lines.join(" ").replace(/\s+/gu, " ").trim();

const titleFrom = (info: string): string => {
  const quoted = /title\s*=\s*"([^"]*)"|title\s*=\s*'([^']*)'/u.exec(info);
  const named = quoted ? (quoted[1] ?? quoted[2] ?? "") : (/^\s*([\w][\w .-]{0,60})\s*$/u.exec(info)?.[1] ?? "");
  return named.trim().slice(0, 60);
};

/** The reply as prose and inline views, in order. Text with no inline view is one markdown segment. */
export function splitInlineViews(text: string): ReplySegment[] {
  if (!hasInlineBlocks(text)) return [{ kind: "markdown", text }];
  const out: ReplySegment[] = [];
  let prose: string[] = [];
  let index = 0;
  /** An open fence: a view being collected, or any other code block being passed through. */
  let open: { char: string; len: number; view: { title: string; body: string[] } | null; next?: string[] } | null = null;
  const flushProse = () => {
    const joined = prose.join("\n");
    if (joined.trim()) out.push({ kind: "markdown", text: joined });
    prose = [];
  };
  for (const line of text.split("\n")) {
    if (open) {
      const close = FENCE_RE.exec(line);
      const closes = close !== null && close[1]![0] === open.char && close[1]!.length >= open.len && close[2] === "" && close[3]!.trim() === "";
      if (open.next) {
        if (closes) {
          const step = oneLine(open.next);
          if (step) out.push({ kind: "next", text: step, closed: true });
          open = null;
        } else open.next.push(line);
        continue;
      }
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
    if (fence[2]!.toLowerCase() === NEXT_STEP_FENCE) {
      flushProse();
      open = { char: marker[0]!, len: marker.length, view: null, next: [] };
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
  } else if (open?.next) {
    flushProse();
    out.push({ kind: "next", text: oneLine(open.next), closed: false });
  } else flushProse();
  return out;
}

/** The reply's prose without its inline views (what copying, replying to or reading a reply aloud takes). */
export const stripInlineViews = (text: string): string =>
  hasInlineBlocks(text)
    ? splitInlineViews(text)
        .flatMap((segment) => (segment.kind === "markdown" ? [segment.text.trim()] : []))
        .join("\n\n")
    : text;

/** The titles of a reply's inline views, in order ("" for an unnamed one). */
export const inlineViewTitles = (text: string): string[] =>
  hasInlineViews(text) ? splitInlineViews(text).flatMap((segment) => (segment.kind === "view" ? [segment.title] : [])) : [];

/**
 * The reply as plain text for a surface that can't draw views (a preview, a notification, a Slack
 * post): its prose, with each view as one line naming it (`label(title)`; an unnamed view gets
 * `label("")`, and a label of "" drops the line).
 */
export const inlineViewsAsText = (text: string, label: (title: string) => string = (title) => (title ? `[${title}]` : "")): string =>
  hasInlineBlocks(text)
    ? splitInlineViews(text)
        .flatMap((segment) => {
          if (segment.kind === "next") return [];
          const line = segment.kind === "markdown" ? segment.text.trim() : label(segment.title).trim();
          return line ? [line] : [];
        })
        .join("\n\n")
    : text;

/** A path-safe slug for a view title. */
const slugOf = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40) || "widget";

const fnv = (value: string, seed: number, prime: number): number => {
  let h = seed;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), prime);
  return h >>> 0;
};
const DIGEST_HALF = 7;
const half = (h: number): string => h.toString(36).padStart(DIGEST_HALF, "0");

const INLINE_VIEW_ROOT = "/stella-inline-views/";
const NO_CONVERSATION = "-";
const CONVERSATION_ID_RE = /^[\w.:-]{1,160}$/u;
const INLINE_PATH_RE = /^\/stella-inline-views\/([\w.:-]{1,160})\/([0-9a-z]{7})([0-9a-z]{7})-(\d{1,4})\/([\w-]+\.view\.tsx)$/u;

/**
 * Where a views host keeps an inline view's run: a path no file is at, so the host runs the source
 * the reply carries, one run per reply and block. It isn't in a chat's views folder, so it never
 * joins the chat's views, their history, or the Apps list, and its saved values stay on the device.
 */
export const inlineViewPath = (conversationId: string | null, messageKey: string, index: number, title: string): string => {
  const conversation = conversationId && CONVERSATION_ID_RE.test(conversationId) ? conversationId : NO_CONVERSATION;
  const digest = half(fnv(messageKey, 0x811c9dc5, 0x01000193)) + half(fnv(messageKey, 0x9747b28c, 0x5bd1e995));
  return `${INLINE_VIEW_ROOT}${conversation}/${digest}-${index}/${slugOf(title)}.view.tsx`;
};

/** Synced view storage for one block of one reply (`<conversation>/inline.<message digest>-<block>`); a computer's chat on the phone keeps its tagged id, which the owner route maps to that computer. */
export const inlineViewStorageId = (filePath: string): string | null => {
  const match = INLINE_PATH_RE.exec(filePath);
  return match && match[1] !== NO_CONVERSATION ? `${match[1]}/inline.${match[2]}${match[3]}-${match[4]}` : null;
};

/** Where the same block kept its values before they were per conversation. */
export const inlineViewLegacyPath = (filePath: string): string | null => {
  const match = INLINE_PATH_RE.exec(filePath);
  return match ? `${INLINE_VIEW_ROOT}${Number.parseInt(match[2]!, 36).toString(36)}-${match[4]}/${match[5]}` : null;
};

/**
 * Whether a views host's path is an inline view's run. Hosts run those contained
 * (`ViewSessionOptions.inline`): a reply's block draws and answers presses, and reaches no network,
 * model, Drive, clipboard, location or notifications.
 */
export const isInlineViewPath = (filePath: string): boolean => filePath.startsWith(INLINE_VIEW_ROOT);
