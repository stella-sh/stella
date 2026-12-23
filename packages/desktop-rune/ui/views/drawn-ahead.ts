// A reply's drawings, run before the reply is shown: the chat gives a reply its row once what it draws is known
// (chat/use-drawn-rows.tsx), so the bubble arrives at its final size, words and drawings together. The rows read what
// was drawn here from inline-view-memory.ts on their first render, at the same width and in the same theme.
import { drawnPartsModule, PART_PROBLEM_LABEL, type DrawnPart as Part } from "@stella/contracts/drawn-parts";
import { fitDrawnPart, isCompactPart, isCompactView } from "@stella/views/layout";
import type { ViewChild, ViewNode } from "@stella/views/protocol";
import type { ViewRelease } from "@stella/views/session";
import { hasInlineBlocks, inlineViewPath, splitReply, type ReplySegment } from "../chat/inline-views";
import { drawnTree, rememberedProblem, rememberedTree, rememberProblem, rememberTree, type InlineProblem } from "./inline-view-memory";

/** The height a fenced view is told it has (`stella.viewport`). It draws as tall as it is. */
export const INLINE_MAX_H = 480;
/** Nothing caps a drawn part's height: it is part of the text, and the chat scrolls. */
export const UNCAPPED_H = 100_000;
/** How many replies further back are drawn at a time. */
const AT_ONCE = 4;

export type InlineTheme = { dark: boolean; accent: string; platform: "desktop" };
export type InlineRun = { filePath: string; title: string; source: string; maxHeight: number };
export type IndexedPart = Part & { index: number };
type Views = NonNullable<typeof globalThis.stella.views>;

const NONE: ReadonlySet<number> = new Set();

/** Gives the views host a run's source, under a path no file is at. */
export function offerRun(views: Views, { filePath, title, source }: Pick<InlineRun, "filePath" | "title" | "source">): void {
  const at = Date.now();
  views.offerMessages(
    [{ toolEvents: [{ type: "tool_result", timestamp: at, payload: { toolName: "view", details: { filePath, title: title || undefined, source, createdAt: at } } }] }],
    null,
  );
}

/** The one run all the parts drawn in a reply's prose share, without the ones in `out`. */
export function partsRun(conversationId: string | null, messageKey: string, parts: readonly IndexedPart[], out: ReadonlySet<number>): InlineRun & { partAtLine: (line: number) => number } {
  const { source, partAtLine } = drawnPartsModule(parts, out);
  return { filePath: inlineViewPath(conversationId, messageKey, parts[0]!.index, out.size > 0 ? `parts-${[...out].join("-")}` : "parts"), title: "", source, maxHeight: UNCAPPED_H, partAtLine };
}

/** The part that keeps the whole run from compiling, to leave out so the others still draw; -1 when none does. */
export function partInTheWay(problem: InlineProblem, partAtLine: (line: number) => number, parts: readonly IndexedPart[], out: ReadonlySet<number>): number {
  const at = problem.phase === "compile" && problem.line ? partAtLine(problem.line) : -1;
  return at >= 0 && !out.has(at) && out.size + 1 < parts.length ? at : -1;
}

/** The parts already known not to compile. */
export function partsLeftOut(conversationId: string | null, messageKey: string, parts: readonly IndexedPart[]): ReadonlySet<number> {
  let out = NONE;
  for (;;) {
    const run = partsRun(conversationId, messageKey, parts, out);
    const problem = rememberedProblem(run.filePath, run.source);
    const at = problem ? partInTheWay(problem, run.partAtLine, parts, out) : -1;
    if (at < 0) return out;
    out = new Set(out).add(at);
  }
}

export const partNode = (tree: ViewChild | null, at: number): ViewNode | null => {
  const node = tree && typeof tree === "object" ? tree.c?.[at] : null;
  return node && typeof node === "object" ? node : null;
};

export const partProblem = (node: ViewNode | null): string | null => {
  const label = node?.p?.label;
  return typeof label === "string" && label.startsWith(PART_PROBLEM_LABEL) ? label.slice(PART_PROBLEM_LABEL.length) : null;
};

const partsOf = (segments: readonly ReplySegment[]): IndexedPart[] => segments.flatMap((segment) => (segment.kind === "part" ? [segment] : []));

/** Everything a reply runs to draw itself, as far as it is known to compile. */
function replyRuns(segments: readonly ReplySegment[], conversationId: string | null, messageKey: string): InlineRun[] {
  const parts = partsOf(segments);
  return [
    ...segments.flatMap((segment) =>
      segment.kind === "view" && segment.closed ? [{ filePath: inlineViewPath(conversationId, messageKey, segment.index, segment.title), title: segment.title, source: segment.source, maxHeight: INLINE_MAX_H }] : [],
    ),
    ...(parts.length > 0 ? [partsRun(conversationId, messageKey, parts, partsLeftOut(conversationId, messageKey, parts))] : []),
  ];
}

const isDrawn = (run: InlineRun, room: number, dark: boolean): boolean => drawnTree(run.filePath, run.source, dark, room) !== null || rememberedProblem(run.filePath, run.source) !== null;

/** Replies whose runs all ended without leaving anything to read (a page of its own, a host that went away). */
const ended = new Set<string>();
const replyKey = (text: string, messageKey: string, room: number, dark: boolean) => `${messageKey}\n${room}\n${dark}\n${text}`;

/** Whether everything a reply draws is known at this width and in this theme. */
export function isReplyDrawn(text: string, conversationId: string | null, messageKey: string, room: number, dark: boolean): boolean {
  if (!hasInlineBlocks(text) || !globalThis.stella.views) return true;
  if (room <= 0) return false;
  return ended.has(replyKey(text, messageKey, room, dark)) || replyRuns(splitReply(text), conversationId, messageKey).every((run) => isDrawn(run, room, dark));
}

/** Whether a reply has drawn at some width, so its row has something to stand on while it draws again. */
export function hasReplyDrawn(text: string, conversationId: string | null, messageKey: string, dark: boolean): boolean {
  return replyRuns(splitReply(text), conversationId, messageKey).every((run) => rememberedTree(run.filePath, dark) !== null || rememberedProblem(run.filePath, run.source) !== null);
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
        else if (next.measuring) views.viewport(run.filePath, room, run.maxHeight);
      },
      { shown: false },
    );
    views.viewport(run.filePath, room, run.maxHeight);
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
      const segments = splitReply(text);
      const tried = new Set<string>();
      // A part that doesn't compile leaves a run without it to draw.
      for (;;) {
        const left = replyRuns(segments, conversationId, messageKey).filter((run) => !tried.has(run.filePath) && !isDrawn(run, room, theme.dark));
        if (left.length === 0) return;
        for (const run of left) tried.add(run.filePath);
        await Promise.all(left.map((run) => drawRun(globalThis.stella.views!, run, room, theme)));
      }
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

/** The parts of a reply as its bubble lays them out, from what was last drawn. */
export function drawnParts(text: string, conversationId: string | null, messageKey: string, room: number, dark: boolean): ViewNode[] {
  const parts = partsOf(splitReply(text));
  if (parts.length === 0) return [];
  const tree = rememberedTree(partsRun(conversationId, messageKey, parts, partsLeftOut(conversationId, messageKey, parts)).filePath, dark);
  return parts.flatMap((_, at) => {
    const node = partNode(tree, at);
    return node ? [fitDrawnPart(node, dark, room)] : [];
  });
}

export type ReplyAhead = { compact: ReadonlyMap<number, boolean>; dropped: ReadonlySet<number> };

/** What a reply's bubble needs to know of its drawings before they mount: which are small, and which are left out. */
export function replyAhead(segments: readonly ReplySegment[], conversationId: string | null, messageKey: string, room: number, dark: boolean): ReplyAhead {
  const compact = new Map<number, boolean>();
  const dropped = new Set<number>();
  for (const segment of segments) {
    if (segment.kind !== "view" || !segment.closed) continue;
    const path = inlineViewPath(conversationId, messageKey, segment.index, segment.title);
    const tree = rememberedTree(path, dark);
    if (tree) compact.set(segment.index, isCompactView(tree));
    else if (rememberedProblem(path, segment.source)) dropped.add(segment.index);
  }
  const parts = partsOf(segments);
  if (parts.length > 0) {
    const out = partsLeftOut(conversationId, messageKey, parts);
    const run = partsRun(conversationId, messageKey, parts, out);
    const tree = rememberedTree(run.filePath, dark);
    const failed = !tree && rememberedProblem(run.filePath, run.source) !== null;
    parts.forEach((part, at) => {
      const node = partNode(tree, at);
      if (failed || out.has(at) || partProblem(node)) dropped.add(part.index);
      if (node) compact.set(part.index, isCompactPart(fitDrawnPart(node, dark, room)));
    });
  }
  return { compact, dropped };
}

/** Whether every block of a reply drew as something small. */
export const drewSmall = (segments: readonly ReplySegment[], compact: ReadonlyMap<number, boolean>): boolean => {
  const views = segments.filter((segment) => segment.kind === "view" || segment.kind === "part");
  return views.length > 0 && views.every((segment) => (segment.kind === "part" || (segment.kind === "view" && segment.closed)) && compact.get(segment.index) === true);
};