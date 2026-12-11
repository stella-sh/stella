export const TRACE_SLOT_MS = 20_000;
export const TRACE_SLOTS = 36;
export const TRACE_LIMITS = { maxLineChars: 120, maxTimesPerCall: 400 } as const;

export type TaskTrace = {
  line?: string;
  lineAt?: number;
  acts: number[];
  at: number;
};

export type ActivityTaskStatus = {
  status: "running" | "waiting" | "completed" | "failed" | "canceled";
  title?: string;
  result?: string;
  finishedAt?: number;
  reportedAt?: number;
};

export type ActivitySnapshot = {
  /**
   * Always empty. The conversation board this held was removed; apps from before that still read
   * the field, so it stays as an empty list.
   */
  items: readonly never[];
  /** Always empty: the step checklists this held were replaced by `trace`. Apps from before read it. */
  steps: Record<string, never>;
  trace: Record<string, TaskTrace>;
  tasks: Record<string, ActivityTaskStatus>;
};

/** What the removed board's call answers apps from before its removal: nothing is kept. */
export type LegacyBoardOpResult = { id?: string; ok: false; error: string };

export type TraceUpdate = { line?: string; lineAt?: number; times: number[] };

export type ActivityCalls = {
  /** Kept only so apps from before the board's removal get an answer; it stores nothing. */
  "activity.board": {
    args: { conversationId: string; ops: unknown[]; defaultSeq?: number };
    result: { results: LegacyBoardOpResult[]; items: readonly never[] };
  };
  /** Kept only so apps from before the checklist's removal get an answer; it stores nothing. */
  "activity.steps": {
    args: { conversationId: string; agentId: string; ops: unknown[] };
    result: { steps: readonly never[] };
  };
  "activity.trace": {
    args: { conversationId: string; agentId: string } & TraceUpdate;
    result: { ok: true };
  };
};

export type ActivityViews = {
  "activity.get": { args: { conversationId: string }; result: ActivitySnapshot };
};
export const LEGACY_BOARD_REMOVED = "The board was removed: keep open loops in the Open section of main.md instead.";

const FENCED_CODE_RE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/gmu;
const ESCAPED_RE = /\\([!-/:-@[-`{-~])/gu;
const ESCAPE_BASE = 0xe000;

const plainMarkdownLine = (line: string): string =>
  line
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/u, "")
    .replace(/^[ \t]*(?:>[ \t]?)+/u, "")
    .replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/u, "")
    .replace(/^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/u, "")
    .replace(/^\[[ xX]\][ \t]+/u, "")
    .replace(/[ \t]#+[ \t]*$/u, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/u, "$1")
    .replace(/[ \t]*\|[ \t]*/gu, (bar) => (bar.trim() === "|" ? " · " : bar));

export const plainLine = (text: string): string => {
  const protectedText = text.replace(ESCAPED_RE, (_, char: string) => String.fromCharCode(ESCAPE_BASE + char.charCodeAt(0)));
  const lines = protectedText.replace(FENCED_CODE_RE, " ").replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gmu, "").split(/\r?\n/u).map(plainMarkdownLine);
  return lines
    .join(" ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/giu, "$1")
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/giu, "")
    .replace(/(`+)([^`]*?[^`])\1(?!`)/gu, "$2")
    .replace(/`+/gu, "")
    .replace(/(\*{1,3}|_{1,3})(?=\S)([^*_]*?\S)\1(?![\p{L}\p{N}])/gu, (match, marks: string, inner: string, offset: number, all: string) =>
      marks.startsWith("_") && /[\p{L}\p{N}]/u.test(all[offset - 1] ?? "") ? match : inner,
    )
    .replace(/~~(?=\S)(.*?\S)~~/gu, "$1")
    .replace(/\*{2,}|_{2,}|~{2,}/gu, "")
    .replace(/(^|\s)[*_]+(?=\S)/gu, "$1")
    .replace(/(?<=\S)[*_]+(?=\s|$|[.,;:!?)])/gu, (marks, offset: number, all: string) => (marks.startsWith("_") && /[\p{L}\p{N}]/u.test(all[offset + marks.length] ?? "") ? marks : ""))
    .replace(/[\ue000-\ue07f]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - ESCAPE_BASE))
    .replace(/\s+/gu, " ")
    .trim();
};

export const addTraceTimes = (trace: TaskTrace | undefined, times: readonly number[], now: number): Pick<TaskTrace, "acts" | "at"> => {
  const nowSlot = Math.floor(now / TRACE_SLOT_MS);
  const counts = new Map<number, number>();
  if (trace) {
    const first = Math.floor(trace.at / TRACE_SLOT_MS) - trace.acts.length + 1;
    trace.acts.forEach((count, index) => {
      if (count > 0) counts.set(first + index, count);
    });
  }
  for (const time of times.slice(0, TRACE_LIMITS.maxTimesPerCall)) {
    if (!Number.isFinite(time)) continue;
    const slot = Math.min(nowSlot, Math.floor(time / TRACE_SLOT_MS));
    if (slot <= nowSlot - TRACE_SLOTS) continue;
    counts.set(slot, (counts.get(slot) ?? 0) + 1);
  }
  const last = Math.max(nowSlot, ...counts.keys());
  const acts = Array.from({ length: TRACE_SLOTS }, (_, index) => counts.get(last - TRACE_SLOTS + 1 + index) ?? 0);
  const firstBusy = acts.findIndex((count) => count > 0);
  return { acts: firstBusy < 0 ? [] : acts.slice(firstBusy), at: last * TRACE_SLOT_MS };
};
