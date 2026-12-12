export const STEP_LIMITS = {
  maxSteps: 12,
  maxTextChars: 80,
  maxOutcomeChars: 120,
  maxOpsPerCall: 20,
} as const;

export type StepStatus = "pending" | "in_progress" | "done" | "skipped";

export type TaskStep = {
  /** Stable per task: Claude's task number, or the plan's position. */
  key: string;
  subject: string;
  activeForm?: string;
  status: StepStatus;
  outcome?: string;
};

export type StepOp =
  /** A plan (re)written: steps already done or skipped with the same subject keep their state. */
  | { plan: Array<{ subject: string; activeForm?: string }> }
  /** Step n (1-based) finished; the next pending step starts by itself. */
  | { done: number; outcome?: string }
  | { skip: number }
  /** Claude Code's TaskCreate. */
  | { add: { key: string; subject: string; activeForm?: string } }
  /** Claude Code's TaskUpdate; `deleted` removes the step. */
  | { set: { key: string; status?: StepStatus | "completed" | "deleted"; subject?: string; activeForm?: string; outcome?: string } }
  /** Claude Code's TodoWrite: the whole list. */
  | { todos: Array<{ content: string; activeForm?: string; status: string }> };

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
  /** Step checklists per task (thread id). */
  steps: Record<string, { steps: TaskStep[]; updatedAt: number }>;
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
  "activity.steps": {
    args: { conversationId: string; agentId: string; ops: StepOp[] };
    result: { steps: TaskStep[] };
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

const clip = (text: string, max: number): string => {
  const flat = plainLine(text);
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const stepText = (value: unknown, max: number = STEP_LIMITS.maxTextChars): string =>
  typeof value === "string" ? clip(value, max) : "";

const normalizeStatus = (status: unknown): StepStatus | "deleted" | undefined => {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "in_progress";
    case "done":
    case "completed":
      return "done";
    case "skipped":
      return "skipped";
    case "deleted":
      return "deleted";
    default:
      return undefined;
  }
};

/** At most one step runs, and when none does and work is left, the first pending one starts. */
const settleSteps = (steps: TaskStep[]): TaskStep[] => {
  let running = false;
  const settled = steps.map((step) => {
    if (step.status !== "in_progress") return step;
    if (running) return { ...step, status: "pending" as const };
    running = true;
    return step;
  });
  if (!running) {
    const first = settled.findIndex((step) => step.status === "pending");
    if (first >= 0) settled[first] = { ...settled[first]!, status: "in_progress" };
  }
  return settled.slice(0, STEP_LIMITS.maxSteps);
};

/** Applies a task's step ops (its `steps` tool, or Claude Code's own task tools) to its checklist. */
export const applyStepOps = (current: readonly TaskStep[], ops: readonly unknown[]): TaskStep[] => {
  let steps = current.map((step) => ({ ...step }));
  for (const raw of ops.slice(0, STEP_LIMITS.maxOpsPerCall)) {
    if (!raw || typeof raw !== "object") continue;
    const op = raw as Record<string, unknown>;
    if (Array.isArray(op.plan)) {
      const previous = new Map(steps.map((step) => [step.subject.toLowerCase(), step]));
      steps = op.plan
        .map((entry, index): TaskStep | undefined => {
          const e = (entry ?? {}) as Record<string, unknown>;
          const subject = stepText(typeof entry === "string" ? entry : e.subject);
          if (!subject) return undefined;
          const activeForm = stepText(e.activeForm);
          const before = previous.get(subject.toLowerCase());
          const kept = before && (before.status === "done" || before.status === "skipped") ? before : undefined;
          return {
            key: String(index + 1),
            subject,
            ...(activeForm ? { activeForm } : {}),
            status: kept?.status ?? "pending",
            ...(kept?.outcome ? { outcome: kept.outcome } : {}),
          };
        })
        .filter((step): step is TaskStep => step !== undefined)
        .slice(0, STEP_LIMITS.maxSteps);
      // A new plan's first open step is what runs next.
      steps = settleSteps(steps.map((step) => (step.status === "in_progress" ? { ...step, status: "pending" } : step)));
      continue;
    }
    if (typeof op.done === "number" || typeof op.skip === "number") {
      const n = (typeof op.done === "number" ? op.done : op.skip) as number;
      const index = Math.trunc(n) - 1;
      const step = steps[index];
      if (!step) continue;
      const outcome = stepText(op.outcome, STEP_LIMITS.maxOutcomeChars);
      steps[index] = {
        ...step,
        status: typeof op.done === "number" ? "done" : "skipped",
        ...(outcome ? { outcome } : {}),
      };
      if (steps.some((s, i) => i !== index && s.status === "in_progress")) continue;
      const next = steps.findIndex((s, i) => i > index && s.status === "pending");
      const fallback = next >= 0 ? next : steps.findIndex((s) => s.status === "pending");
      if (fallback >= 0) steps[fallback] = { ...steps[fallback]!, status: "in_progress" };
      continue;
    }
    if (op.add && typeof op.add === "object") {
      const add = op.add as Record<string, unknown>;
      const subject = stepText(add.subject);
      const key = typeof add.key === "string" && add.key ? add.key.slice(0, 40) : String(steps.length + 1);
      if (!subject || steps.length >= STEP_LIMITS.maxSteps) continue;
      const activeForm = stepText(add.activeForm);
      steps = steps.filter((step) => step.key !== key);
      steps.push({ key, subject, ...(activeForm ? { activeForm } : {}), status: "pending" });
      continue;
    }
    if (op.set && typeof op.set === "object") {
      const set = op.set as Record<string, unknown>;
      const key = typeof set.key === "string" ? set.key : undefined;
      const index = key === undefined ? -1 : steps.findIndex((step) => step.key === key);
      if (index < 0) continue;
      const status = normalizeStatus(set.status);
      if (status === "deleted") {
        steps = steps.filter((_, i) => i !== index);
        continue;
      }
      const subject = stepText(set.subject);
      const activeForm = stepText(set.activeForm);
      const outcome = stepText(set.outcome, STEP_LIMITS.maxOutcomeChars);
      steps[index] = {
        ...steps[index]!,
        ...(status ? { status } : {}),
        ...(subject ? { subject } : {}),
        ...(activeForm ? { activeForm } : {}),
        ...(outcome ? { outcome } : {}),
      };
      continue;
    }
    if (Array.isArray(op.todos)) {
      steps = op.todos
        .map((entry, index): TaskStep | undefined => {
          const e = (entry ?? {}) as Record<string, unknown>;
          const subject = stepText(e.content ?? e.subject);
          if (!subject) return undefined;
          const activeForm = stepText(e.activeForm);
          const status = normalizeStatus(e.status);
          return {
            key: String(index + 1),
            subject,
            ...(activeForm ? { activeForm } : {}),
            status: status && status !== "deleted" ? status : "pending",
          };
        })
        .filter((step): step is TaskStep => step !== undefined)
        .slice(0, STEP_LIMITS.maxSteps);
      continue;
    }
  }
  // Claude's own updates say exactly which step runs; only a plan's own ops start the next by themselves.
  const running = steps.filter((step) => step.status === "in_progress").length;
  return running > 1 ? settleSteps(steps) : steps.slice(0, STEP_LIMITS.maxSteps);
};

/** What a checklist is on now ("Running the tests"), undefined between steps or without one. */
export const currentStepText = (steps: readonly TaskStep[] | undefined): string | undefined => {
  const current = steps?.find((step) => step.status === "in_progress");
  const text = current ? plainLine(current.activeForm ?? current.subject) : "";
  return text || undefined;
};
