import { RESULTS_FENCE, RESULTS_VIEW_MARKER, readResultCard, resultCardFromViewSource, resultCardText, resultCardViewBlock, type ResultCard } from "./result-cards.js";
import { drawnPartWords } from "./drawn-part-words.js";
import { drawnPartBlock, drawnPartFromView, findDrawnParts, hasDrawnPartMarker, linkedParts, linkedPartsBlock, mayHaveDrawnParts, unlinkParts, type DrawnPart } from "./drawn-parts.js";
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
  /** Rune written straight into the prose (drawn-parts.ts). All of a reply's parts are drawn from one run; `index` counts with the views. */
  | ({ kind: "part"; index: number } & DrawnPart)
  | { kind: "next"; text: string; closed: boolean }
  | { kind: "results"; index: number; card: ResultCard | null; problem: string | null; closed: boolean };

export const NEXT_STEP_FENCE = "next";

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/u;
const QUICK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*view(?=\s|$)/iu;
const BLOCK_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*(?:view|next|results)(?=\s|$)/iu;
const RESULTS_RE = /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*results(?=\s|$)/iu;

export const hasInlineViews = (text: string): boolean => /view/iu.test(text) && QUICK_RE.test(text);

/** Whether a reply has parts drawn in its prose, as written or as synced history carries them. */
export const hasDrawnParts = (text: string): boolean => (hasDrawnPartMarker(text) && hasInlineViews(text)) || (mayHaveDrawnParts(text) && findDrawnParts(text).length > 0);

export const hasInlineBlocks = (text: string): boolean => (/view|next|results/iu.test(text) && BLOCK_RE.test(text)) || hasDrawnParts(text);

export const hasResultCards = (text: string): boolean => (/results/iu.test(text) && RESULTS_RE.test(text)) || (text.includes(RESULTS_VIEW_MARKER) && QUICK_RE.test(text));

const oneLine = (lines: readonly string[]): string => lines.join(" ").replace(/\s+/gu, " ").trim();

const titleFrom = (info: string): string => {
  const quoted = /title\s*=\s*"([^"]*)"|title\s*=\s*'([^']*)'/u.exec(info);
  const named = quoted ? (quoted[1] ?? quoted[2] ?? "") : (/^\s*([\w][\w .-]{0,60})\s*$/u.exec(info)?.[1] ?? "");
  return named.trim().slice(0, 60);
};

/** Prose beside a drawn part, without the blank lines around it. */
const proseChunk = (text: string): string => text.replace(/^(?:[ \t]*\n)+|\s+$/gu, "");

export function splitReply(stored: string): ReplySegment[] {
  const { text, standIns } = unlinkParts(stored);
  const segments = splitWritten(text);
  const first = segments.findIndex((segment) => segment.kind === "part");
  if (standIns.length > 0 && first >= 0) segments[first] = { ...(segments[first] as ReplySegment & { kind: "part" }), standIns };
  return segments;
}

function splitWritten(text: string): ReplySegment[] {
  const parts = findDrawnParts(text);
  if (parts.length === 0) {
    const out = splitBlocks(text, { views: 0, results: 0 });
    return hasDrawnPartMarker(text) ? out.map((segment) => (segment.kind === "markdown" ? { ...segment, text: proseChunk(segment.text) } : segment)) : out;
  }
  const out: ReplySegment[] = [];
  const count = { views: 0, results: 0 };
  let from = 0;
  // A chunk between two parts holds whole fences only: a part never starts inside one.
  const prose = (to: number) => {
    const chunk = proseChunk(text.slice(from, to));
    if (chunk) out.push(...splitBlocks(chunk, count));
  };
  for (const { start, end, setup, jsx } of parts) {
    prose(start);
    if (jsx) out.push({ kind: "part", index: count.views++, setup, jsx });
    from = end;
  }
  prose(text.length);
  return out.map((segment) => (segment.kind === "markdown" ? { ...segment, text: proseChunk(segment.text) } : segment));
}

function splitBlocks(text: string, count: { views: number; results: number }): ReplySegment[] {
  if (!(/view|next|results/iu.test(text) && BLOCK_RE.test(text))) return [{ kind: "markdown", text }];
  const out: ReplySegment[] = [];
  let prose: string[] = [];
  let open: { char: string; len: number; view: { title: string; body: string[] } | null; next?: string[]; results?: string[] } | null = null;
  const pushResults = (body: readonly string[], closed: boolean) => {
    const read = closed ? readResultCard(body.join("\n")) : null;
    out.push({ kind: "results", index: count.results++, card: read && "card" in read ? read.card : null, problem: read && "problem" in read ? read.problem : null, closed });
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
          const part = carried ? null : drawnPartFromView(source);
          if (part) out.push({ kind: "part", index: count.views++, ...part });
          else if (carried) out.push({ kind: "results", index: count.results++, card: carried, problem: null, closed: true });
          else out.push({ kind: "view", index: count.views++, title: open.view.title, source, closed: true });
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
    if (open.view.body.join("\n").includes(RESULTS_VIEW_MARKER)) out.push({ kind: "results", index: count.results++, card: null, problem: null, closed: false });
    else out.push({ kind: "view", index: count.views++, title: open.view.title, source: open.view.body.join("\n"), closed: false });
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

/** What is prose from one place to another: not the setup lines that stand apart from their part. */
const proseBetween = (text: string, ranges: ReadonlyArray<{ start: number; end: number; jsx: string }>, from: number, to: number): string => {
  let out = "";
  for (const loose of ranges) {
    if (loose.jsx || loose.start < from || loose.start >= to) continue;
    out += text.slice(from, loose.start);
    from = loose.end;
  }
  return out + text.slice(from, to);
};

/**
 * The reply as synced history carries it: each part drawn in its prose becomes a ```view block complete by itself, which
 * apps without drawn parts draw on its own and apps with them read back into the same flowing reply.
 */
const drawnPartsForSyncedHistory = (text: string): string => {
  const ranges = findDrawnParts(text);
  if (ranges.length === 0) return text;
  const out: string[] = [];
  const earlier: DrawnPart[] = [];
  let from = 0;
  const prose = (to: number) => {
    const chunk = proseChunk(text.slice(from, to));
    if (chunk) out.push(chunk);
  };
  const drawn = ranges.filter((part) => part.jsx);
  const linked = linkedParts(drawn);
  const group = linked ? drawn.slice(linked.from, linked.to + 1) : [];
  const last = group.at(-1)?.end ?? 0;
  const between = group.map((part, i) => (i === 0 ? "" : proseChunk(proseBetween(text, ranges, group[i - 1]!.end, part.start))));
  const block = linked ? linkedPartsBlock(text.slice(group[0]!.start, last), group, between, drawn.slice(0, linked.from)) : null;
  for (const range of ranges) {
    const { start, end, setup, jsx } = range;
    if (block && start >= group[0]!.start && start < last) {
      if (range === group[0]) {
        prose(start);
        out.push(block);
        earlier.push(...group);
        from = last;
      }
      continue;
    }
    prose(start);
    from = end;
    if (!jsx) continue;
    out.push(drawnPartBlock({ setup, jsx }, earlier));
    earlier.push({ setup, jsx });
  }
  prose(text.length);
  return out.join("\n\n");
};

export const replyForSyncedHistory = (text: string): string => drawnPartsForSyncedHistory(resultsForSyncedHistory(text));

const PART_BLOCK_RE = /(^|\n)(`{3,})view\n(\/\/ @stella\/rune 1\n\/\/ @stella\/part 1 [\s\S]*?)\n\2(?=\n|$)/gu;

/** The other way around: a reply from synced history with its drawn parts as Stella wrote them, for her own context. */
export const replyAsWritten = (text: string): string =>
  hasDrawnPartMarker(text)
    ? unlinkParts(text).text.replace(PART_BLOCK_RE, (block, before: string, _fence, source: string) => {
        const part = drawnPartFromView(source);
        return part ? `${before}${part.setup ? `${part.setup}\n` : ""}${part.jsx}` : block;
      })
    : text;

/** What a reply says with its drawn parts put into words and the rest of it as it is. */
export const drawnPartsAsText = (text: string): string => {
  if (!hasDrawnParts(text)) return text;
  const written = replyAsWritten(text);
  const ranges = findDrawnParts(written);
  const words = drawnPartWords(ranges);
  const out: string[] = [];
  let from = 0;
  ranges.forEach(({ start, end }, i) => {
    out.push(proseChunk(written.slice(from, start)), words[i]!);
    from = end;
  });
  out.push(proseChunk(written.slice(from)));
  return out.filter(Boolean).join("\n\n");
};

const mapAssistantText = <M>(message: M, map: (text: string) => string): M => {
  const said = message as { role?: unknown; content?: unknown };
  if (said?.role !== "assistant" || !Array.isArray(said.content)) return message;
  let changed = false;
  const content = said.content.map((part: unknown) => {
    const block = part as { type?: unknown; text?: unknown };
    if (block?.type !== "text" || typeof block.text !== "string") return part;
    const text = map(block.text);
    if (text === block.text) return part;
    changed = true;
    return { ...block, text };
  });
  return changed ? ({ ...said, content } as M) : message;
};

/** An assistant message from synced history as Stella wrote it (see replyAsWritten), for her context. */
export const messageAsWritten = <M>(message: M): M => mapAssistantText(message, replyAsWritten);

/** An assistant message as synced history carries it (see replyForSyncedHistory); anything else unchanged. */
export const messageForSyncedHistory = <M>(message: M): M => mapAssistantText(message, replyForSyncedHistory);

/** What each segment says when it is a drawn part, in order. */
const partWords = (segments: readonly ReplySegment[]): Map<number, string> => {
  const parts = segments.flatMap((segment) => (segment.kind === "part" ? [segment] : []));
  const words = drawnPartWords(parts);
  return new Map(parts.map((part, i) => [part.index, words[i]!]));
};

/** A reply's prose without its blocks. What its drawn parts say is part of the prose. */
export const stripInlineViews = (text: string): string => {
  if (!hasInlineBlocks(text)) return text;
  const segments = splitReply(text);
  const words = partWords(segments);
  return segments
    .map((segment) => (segment.kind === "markdown" ? segment.text.trim() : segment.kind === "part" ? words.get(segment.index)! : ""))
    .filter(Boolean)
    .join("\n\n");
};

export const inlineViewTitles = (text: string): string[] =>
  hasInlineViews(text) ? splitReply(text).flatMap((segment) => (segment.kind === "view" ? [segment.title] : [])) : [];

export const inlineViewsAsText = (text: string, label: (title: string) => string = (title) => (title ? `[${title}]` : "")): string => {
  if (!hasInlineBlocks(text)) return text;
  const segments = splitReply(text);
  const words = partWords(segments);
  return segments
    .flatMap((segment) => {
      if (segment.kind === "next") return [];
      if (segment.kind === "results") return segment.card ? [resultCardText(segment.card)] : [];
      const line = segment.kind === "markdown" ? segment.text.trim() : segment.kind === "part" ? words.get(segment.index)! : label(segment.title).trim();
      return line ? [line] : [];
    })
    .join("\n\n");
};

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

/** A block or drawn part nobody named: its file name is ours ("widget", "parts"), so it is never shown as a title. */
export const isUntitledInlineView = (filePath: string): boolean => /^(?:widget|parts(?:-\d+)*)\.view\.tsx$/u.test(INLINE_PATH_RE.exec(filePath)?.[5] ?? "");

/**
 * A failure one computer saw while the person reads on another device, which drew the same reply itself: what they see is
 * not known here, so only a fault in the code itself is worth sending again.
 */
const elsewhereNote = (what: string, lines: readonly string[]): string =>
  wrapSystemReminder(
    [
      `${what} didn't draw on this computer. The user is reading on another device, which draws the reply by itself and may be showing it fine:`,
      ...lines,
      "Answer <no-reply/> unless that error is a fault in the code itself, which would fail on every device. Only then send the fixed part now as a message of its own, with every const it uses and no word about the failure.",
    ].join("\n"),
  );

/**
 * What goes back to Stella when blocks in her reply wouldn't draw (the chat leaves them out): their errors, and to send
 * each fixed block as a message of its own, or <no-reply/>.
 */
export const inlineViewFixNote = (broken: ReadonlyArray<{ title: string; problems: readonly string[] }>, readElsewhere = false): string =>
  readElsewhere ? elsewhereNote(broken.length === 1 ? "A ```view block in your reply" : `${broken.length} \`\`\`view blocks in your reply`, broken.flatMap(({ title, problems }) => [...(title ? [`"${title}"`] : []), ...problems.map((p) => `- ${p}`)])) : wrapSystemReminder(
    [
      broken.length === 1
        ? `The \`\`\`view block${broken[0]!.title ? ` "${broken[0]!.title}"` : ""} in your reply wouldn't draw, so the user sees the reply without it:`
        : `${broken.length} \`\`\`view blocks in your reply wouldn't draw, so the user sees the reply without them:`,
      ...broken.flatMap(({ title, problems }, i) => [...(broken.length > 1 ? [`Block ${title ? `"${title}"` : i + 1}:`] : []), ...problems.map((p) => `- ${p}`)]),
      "Send the fixed block now as a message of its own, with no text around it and no word about the failure (`tools.view_kit` gives Rune examples and checks a block). If your reply says enough without it, or you already sent the fix, answer <no-reply/> instead.",
    ].join("\n"),
  );

/** What goes back to Stella when parts drawn in her reply's prose wouldn't draw, or show as raw JSX. */
export const drawnPartsFixNote = ({ broken, leaked, readElsewhere = false }: { broken: ReadonlyArray<{ jsx: string; problems: readonly string[] }>; leaked: readonly string[]; readElsewhere?: boolean }): string =>
  readElsewhere && leaked.length === 0 ? elsewhereNote(broken.length === 1 ? "A part drawn in your reply" : `${broken.length} parts drawn in your reply`, broken.flatMap(({ jsx, problems }) => [oneLine([jsx]).slice(0, 100), ...problems.map((p) => `- ${p}`)])) : wrapSystemReminder(
    [
      ...(broken.length > 0 ? [`${broken.length === 1 ? "A part" : `${broken.length} parts`} drawn in your reply wouldn't draw, so the user sees the reply without ${broken.length === 1 ? "it" : "them"}:`] : []),
      ...broken.flatMap(({ jsx, problems }) => [`${oneLine([jsx]).slice(0, 100)}`, ...problems.map((p) => `- ${p}`)]),
      ...(leaked.length > 0
        ? ["This JSX in your reply didn't read as a drawn part, so the user sees it as raw code. A part starts at the start of a line with a Rune tag or <ui.Something> and every tag closes:", ...leaked.map((line) => `- ${line}`)]
        : []),
      "Send what is missing, fixed, now as a message of its own with every const it uses, and no word about the failure. If your reply says enough without it, or the code was meant to be read as code, answer <no-reply/> instead.",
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
