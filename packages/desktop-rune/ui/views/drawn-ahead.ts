// A reply's drawings, run before the reply is shown: the chat gives a reply its row once what it draws is known
// (chat/use-drawn-rows.tsx), so the bubble arrives at its final size, words and drawings together. The rows read what
// was drawn here from inline-view-memory.ts on their first render, at the same width and in the same theme.
import { isCompactView } from "@stella/views/layout";
import type { ViewRelease } from "@stella/views/session";
import { hasInlineViews, inlineViewPath, splitInlineViews, type ReplySegment } from "../chat/inline-views";
import { drawnTree, rememberedProblem, rememberedTree, rememberProblem, rememberTree } from "./inline-view-memory";

/** The height a reply's view is told it has (`stella.viewport`). It draws as tall as it is; only an HTML page of its own scrolls inside past this. */
export const INLINE_MAX_H = 480;
/** How many replies further back are drawn at a time. */
const AT_ONCE = 4;

export type InlineTheme = { dark: boolean; accent: string; platform: "desktop" };
export type InlineRun = { filePath: string; title: string; source: string };
type Views = NonNullable<typeof globalThis.stella.views>;

/** Gives the views host a run's source, under a path no file is at. */
export function offerRun(views: Views, { filePath, title, source }: InlineRun): void {
  const at = Date.now();
  views.offerMessages(
    [{ toolEvents: [{ type: "tool_result", timestamp: at, payload: { toolName: "view", details: { filePath, title: title || undefined, source, createdAt: at } } }] }],
    null,
  );
}

/** Everything a reply runs to draw itself. */
const replyRuns = (segments: readonly ReplySegment[], conversationId: string | null, messageKey: string): InlineRun[] =>
  segments.flatMap((segment) =>
    segment.kind === "view" && segment.closed ? [{ filePath: inlineViewPath(conversationId, messageKey, segment.index, segment.title), title: segment.title, source: segment.source }] : [],
  );

const isDrawn = (run: InlineRun, room: number, dark: boolean): boolean => drawnTree(run.filePath, run.source, dark, room) !== null || rememberedProblem(run.filePath, run.source) !== null;

/** Replies whose runs all ended without leaving anything to read (an HTML page, a host that went away). */
const ended = new Set<string>();
const replyKey = (text: string, messageKey: string, room: number, dark: boolean) => `${messageKey}\n${room}\n${dark}\n${text}`;

/** Whether everything a reply draws is known at this width and in this theme. */
export function isReplyDrawn(text: string, conversationId: string | null, messageKey: string, room: number, dark: boolean): boolean {
  if (!hasInlineViews(text) || !globalThis.stella.views) return true;
  if (room <= 0) return false;
  return ended.has(replyKey(text, messageKey, room, dark)) || replyRuns(splitInlineViews(text), conversationId, messageKey).every((run) => isDrawn(run, room, dark));
}

/** Whether a reply has drawn at some width, so its row has something to stand on while it draws again. */
export function hasReplyDrawn(text: string, conversationId: string | null, messageKey: string, dark: boolean): boolean {
  return replyRuns(splitInlineViews(text), conversationId, messageKey).every((run) => rememberedTree(run.filePath, dark) !== null || rememberedProblem(run.filePath, run.source) !== null);
}

/** Runs one drawing without a row, until its first tree or its problem. */
function drawRun(views: Views, run: InlineRun, room: number, theme: InlineTheme): Promise<void> {
  return new Promise((done) => {
    let release: ViewRelease | null = null;
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      // The host keeps the run a while, so the row that comes for it takes it over as it is.
      queueMicrotask(() => release?.());
      done();
    };
    offerRun(views, run);
    release = views.subscribe(
      run.filePath,
      theme,
      (next) => {
        if (over) return;
        if (next.tree && !next.measuring) {
          rememberTree(run.filePath, next.tree, theme.dark, room, run.source);
          end();
        } else if (next.problem) {
          rememberProblem(run.filePath, next.problem, run.source);
          end();
        } else if (next.status === "running" && !next.measuring) end();
        else if (next.measuring) views.viewport(run.filePath, room, INLINE_MAX_H);
      },
      { shown: false },
    );
    views.viewport(run.filePath, room, INLINE_MAX_H);
  });
}

let running = 0;
const waiting: Array<() => void> = [];
const drawing = new Map<string, Promise<void>>();

/** Draws all of a reply. A `next` one (about to be shown) starts at once; one further back takes its turn. */
export function drawReply(text: string, conversationId: string | null, messageKey: string, room: number, theme: InlineTheme, next: boolean): Promise<void> {
  const key = replyKey(text, messageKey, room, theme.dark);
  const already = drawing.get(key);
  if (already) return already;
  const draw = async () => {
    if (!next && running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
    running += 1;
    try {
      const left = replyRuns(splitInlineViews(text), conversationId, messageKey).filter((run) => !isDrawn(run, room, theme.dark));
      await Promise.all(left.map((run) => drawRun(globalThis.stella.views!, run, room, theme)));
    } finally {
      if (!isReplyDrawn(text, conversationId, messageKey, room, theme.dark)) ended.add(key);
      running -= 1;
      waiting.shift()?.();
      drawing.delete(key);
    }
  };
  const promise = draw();
  drawing.set(key, promise);
  return promise;
}

export type ReplyAhead = { compact: ReadonlyMap<number, boolean>; dropped: ReadonlySet<number> };

/** What a reply's bubble needs to know of its drawings before they mount: which are small, and which are left out. */
export function replyAhead(segments: readonly ReplySegment[], conversationId: string | null, messageKey: string, dark: boolean): ReplyAhead {
  const compact = new Map<number, boolean>();
  const dropped = new Set<number>();
  for (const segment of segments) {
    if (segment.kind !== "view" || !segment.closed) continue;
    const path = inlineViewPath(conversationId, messageKey, segment.index, segment.title);
    const tree = rememberedTree(path, dark);
    if (tree) compact.set(segment.index, isCompactView(tree));
    else if (rememberedProblem(path, segment.source)) dropped.add(segment.index);
  }
  return { compact, dropped };
}

/** Whether every block of a reply drew as something small. */
export const drewSmall = (segments: readonly ReplySegment[], compact: ReadonlyMap<number, boolean>): boolean => {
  const views = segments.filter((segment) => segment.kind === "view");
  return views.length > 0 && views.every((segment) => segment.kind === "view" && segment.closed && compact.get(segment.index) === true);
};
