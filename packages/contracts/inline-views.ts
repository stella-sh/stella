import { RESULTS_FENCE, RESULTS_VIEW_MARKER, readResultCard, resultCardFromViewSource, resultCardText, resultCardViewBlock, type ResultCard } from "./result-cards.js";
import { wrapSystemReminder } from "./system-reminders.js";
export type ReplySegment =
  | { kind: "markdown"; text: string }
  | {
      kind: "view";
      index: number;
      title: string;
      source: string;
      closed: boolean;
    }
  | { kind: "next"; text: string; closed: boolean }
  | { kind: "results"; index: number; card: ResultCard | null; problem: string | null; closed: boolean };

export const NEXT_STEP_FENCE = "next";

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/u;
const QUICK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*view(?=\s|$)/iu;
const BLOCK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*(?:view|next|results)(?=\s|$)/iu;
const RESULTS_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*results(?=\s|$)/iu;

export const hasInlineViews = (text: string): boolean => /view/iu.test(text) && QUICK_RE.test(text);

export const hasInlineBlocks = (text: string): boolean => /view|next|results/iu.test(text) && BLOCK_RE.test(text);

export const hasResultCards = (text: string): boolean => (/results/iu.test(text) && RESULTS_RE.test(text)) || (text.includes(RESULTS_VIEW_MARKER) && QUICK_RE.test(text));

const oneLine = (lines: readonly string[]): string => lines.join(" ").replace(/\s+/gu, " ").trim();

const titleFrom = (info: string): string => {
  const quoted = /title\s*=\s*"([^"]*)"|title\s*=\s*'([^']*)'/u.exec(info);
  const named = quoted ? (quoted[1] ?? quoted[2] ?? "") : (/^\s*([\w][\w .-]{0,60})\s*$/u.exec(info)?.[1] ?? "");
  return named.trim().slice(0, 60);
};

export function splitInlineViews(text: string): ReplySegment[] {
  if (!hasInlineBlocks(text)) return [{ kind: "markdown", text }];
  const out: ReplySegment[] = [];
  let prose: string[] = [];
  let index = 0;
  let results = 0;
  let open: { char: string; len: number; view: { title: string; body: string[] } | null; next?: string[]; results?: string[] } | null = null;
  const pushResults = (body: readonly string[], closed: boolean) => {
    const read = closed ? readResultCard(body.join("\n")) : null;
    out.push({ kind: "results", index: results++, card: read && "card" in read ? read.card : null, problem: read && "problem" in read ? read.problem : null, closed });
  };
  const flushProse = () => {
    const joined = prose.join("\n");
    if (joined.trim()) out.push({ kind: "markdown", text: joined });
    prose = [];
  };
  for (const line of text.split("\n")) {
    if (open) {
      const close = FENCE_RE.exec(line);
      const closes = close !== null && close[1]![0] === open.char && close[1]!.length >= open.len && close[2] === "" && close[3]!.trim() === "";
      if (open.results) {
        if (closes) {
          pushResults(open.results, true);
          open = null;
        } else open.results.push(line);
        continue;
      }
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
          const source = open.view.body.join("\n");
          const carried = resultCardFromViewSource(source);
          if (carried) out.push({ kind: "results", index: results++, card: carried, problem: null, closed: true });
          else out.push({ kind: "view", index: index++, title: open.view.title, source, closed: true });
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
    if (fence[2]!.toLowerCase() === RESULTS_FENCE) {
      flushProse();
      open = { char: marker[0]!, len: marker.length, view: null, results: [] };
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
    if (open.view.body.join("\n").includes(RESULTS_VIEW_MARKER)) out.push({ kind: "results", index: results++, card: null, problem: null, closed: false });
    else out.push({ kind: "view", index: index++, title: open.view.title, source: open.view.body.join("\n"), closed: false });
  } else if (open?.results) {
    flushProse();
    pushResults(open.results, false);
  } else if (open?.next) {
    flushProse();
    out.push({ kind: "next", text: oneLine(open.next), closed: false });
  } else flushProse();
  return out;
}

/**
 * The reply as synced history carries it: each readable ```results block becomes a ```view block that apps without
 * results cards draw as a plain list (apps with them draw the card it carries). An unfinished one is left out until it closes.
 */
export const resultsForSyncedHistory = (text: string): string => {
  if (!hasResultCards(text) || !RESULTS_RE.test(text)) return text;
  const out: string[] = [];
  let open: { char: string; len: number; body: string[] } | null = null;
  let other: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    const fence = FENCE_RE.exec(line);
    if (open) {
      if (fence && fence[1]![0] === open.char && fence[1]!.length >= open.len && fence[2] === "" && fence[3]!.trim() === "") {
        const read = readResultCard(open.body.join("\n"));
        out.push("card" in read ? resultCardViewBlock(read.card) : [`${open.char.repeat(open.len)}${RESULTS_FENCE}`, ...open.body, line].join("\n"));
        open = null;
      } else open.body.push(line);
      continue;
    }
    if (other) {
      if (fence && fence[1]![0] === other.char && fence[1]!.length >= other.len && fence[2] === "" && fence[3]!.trim() === "") other = null;
      out.push(line);
      continue;
    }
    if (fence && !(fence[1]![0] === "`" && fence[3]!.includes("`"))) {
      if (fence[2]!.toLowerCase() === RESULTS_FENCE) {
        open = { char: fence[1]![0]!, len: fence[1]!.length, body: [] };
        continue;
      }
      other = { char: fence[1]![0]!, len: fence[1]!.length };
    }
    out.push(line);
  }
  return out.join("\n");
};

/** An assistant message as synced history carries it (see resultsForSyncedHistory); anything else unchanged. */
export const messageForSyncedHistory = <M>(message: M): M => {
  const said = message as { role?: unknown; content?: unknown };
  if (said?.role !== "assistant" || !Array.isArray(said.content)) return message;
  let changed = false;
  const content = said.content.map((part: unknown) => {
    const block = part as { type?: unknown; text?: unknown };
    if (block?.type !== "text" || typeof block.text !== "string") return part;
    const text = resultsForSyncedHistory(block.text);
    if (text === block.text) return part;
    changed = true;
    return { ...block, text };
  });
  return changed ? ({ ...said, content } as M) : message;
};

export const stripInlineViews = (text: string): string =>
  hasInlineBlocks(text)
    ? splitInlineViews(text)
        .flatMap((segment) => (segment.kind === "markdown" ? [segment.text.trim()] : []))
        .join("\n\n")
    : text;

export const inlineViewTitles = (text: string): string[] =>
  hasInlineViews(text) ? splitInlineViews(text).flatMap((segment) => (segment.kind === "view" ? [segment.title] : [])) : [];

export const inlineViewsAsText = (text: string, label: (title: string) => string = (title) => (title ? `[${title}]` : "")): string =>
  hasInlineBlocks(text)
    ? splitInlineViews(text)
        .flatMap((segment) => {
          if (segment.kind === "next") return [];
          if (segment.kind === "results") return segment.card ? [resultCardText(segment.card)] : [];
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
export const isInlineViewPath = (filePath: string): boolean => filePath.startsWith(INLINE_VIEW_ROOT);

/**
 * What goes back to Stella when blocks in her reply wouldn't draw (the chat leaves them out): their errors, and to send
 * each fixed block as a message of its own, or <no-reply/>.
 */
export const inlineViewFixNote = (broken: ReadonlyArray<{ title: string; problems: readonly string[] }>): string =>
  wrapSystemReminder(
    [
      broken.length === 1
        ? `The \`\`\`view block${broken[0]!.title ? ` "${broken[0]!.title}"` : ""} in your reply wouldn't draw, so the user sees the reply without it:`
        : `${broken.length} \`\`\`view blocks in your reply wouldn't draw, so the user sees the reply without them:`,
      ...broken.flatMap(({ title, problems }, i) => [...(broken.length > 1 ? [`Block ${title ? `"${title}"` : i + 1}:`] : []), ...problems.map((p) => `- ${p}`)]),
      "Send the fixed block now as a message of its own, with no text around it and no word about the failure (`tools.view_kit` gives a component's props and checks a block). If your reply says enough without it, or you already sent the fix, answer <no-reply/> instead.",
    ].join("\n"),
  );

/** What goes back to Stella when ```results blocks in her reply couldn't be read (the chat leaves them out). */
export const resultsFixNote = (problems: readonly string[]): string =>
  wrapSystemReminder(
    [
      problems.length === 1 ? "The ```results block in your reply couldn't be read, so the user sees the reply without it:" : `${problems.length} \`\`\`results blocks in your reply couldn't be read, so the user sees the reply without them:`,
      ...problems.map((problem) => `- ${problem}`),
      "Send the fixed block now as a message of its own, with no text around it and no word about the failure. If your reply says enough without it, answer <no-reply/> instead.",
    ].join("\n"),
  );

/**
 * Whether the reply guard (which checks blocks before an answer stands) already sent this problem back: a compile error,
 * or a component the kit doesn't have. The chat reports only the rest, the failures that show only when a block runs.
 */
export const replyGuardSeesProblem = (problem: { phase: string; message: string }, source: string): boolean => {
  if (problem.phase === "compile") return true;
  const name = /\b([A-Z][\w$]*) is not defined\b|can't find variable:? ([A-Z][\w$]*)/iu.exec(problem.message);
  const tag = name?.[1] ?? name?.[2];
  return Boolean(tag && source.includes(`<${tag}`));
};
