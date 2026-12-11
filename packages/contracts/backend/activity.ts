// A conversation's activity: each task's step checklist (`steps`, or Claude Code's own TaskCreate /
// TaskUpdate / TodoWrite), and what the account knows of those tasks. The owner store keeps the
// checklists per conversation (`activity.*`) and every device watches `activity.get`.
// Everything here is pure so the server, the clients and the hosts agree on it.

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

/** A task's state, as the activity list needs it. */
export type ActivityTaskStatus = {
  status: "running" | "waiting" | "completed" | "failed" | "canceled";
  title?: string;
  /** The first line of its report, when finished. */
  result?: string;
  /** When it finished. */
  finishedAt?: number;
  /** When it last reported, even if it has started on more since. */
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
  /** What the server knows of the tasks with checklists; a device overlays its own. */
  tasks: Record<string, ActivityTaskStatus>;
};

/** What the removed board's call answers apps from before its removal: nothing is kept. */
export type LegacyBoardOpResult = { id?: string; ok: false; error: string };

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
};

export type ActivityViews = {
  "activity.get": { args: { conversationId: string }; result: ActivitySnapshot };
};

export const LEGACY_BOARD_REMOVED = "The board was removed: keep open loops in the Open section of main.md instead.";

const FENCED_CODE_RE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/gmu;
const ESCAPED_RE = /\\([!-/:-@[-`{-~])/gu;
const ESCAPE_BASE = 0xe000;

/** One line of markdown without its markup: block markers at its start, a table row's outer pipes. */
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

/**
 * Markdown as the plain words a one-line row shows: "**Fixed** the `build`, see [notes](…)" reads
 * "Fixed the build, see notes". Emphasis, code, links, images, headings, quotes, list markers, table
 * pipes and HTML tags go, and so do the markers a clip or a cut-off reply left unmatched; escaped
 * characters (`\*`) stay as written, and so does a lone `*` or `_` inside words (2*3, snake_case).
 * Lines join with spaces.
 */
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

export const stepProgress = (steps: readonly TaskStep[]): { done: number; total: number; current?: TaskStep } => {
  const total = steps.filter((step) => step.status !== "skipped").length;
  const done = steps.filter((step) => step.status === "done").length;
  const current = steps.find((step) => step.status === "in_progress");
  return { done, total, ...(current ? { current } : {}) };
};

/**
 * A finished task's checklist as it shows: a step still marked running when its task ended (the
 * task never ticked it off) rests as not done rather than spinning on.
 */

export const settleFinishedSteps = (steps: readonly TaskStep[]): readonly TaskStep[] =>
  steps.some((step) => step.status === "in_progress") ? steps.map((step) => (step.status === "in_progress" ? { ...step, status: "pending" } : step)) : steps;

/** Whether a task has ended (done, failed or stopped). */
export const taskFinished = (task: ActivityTaskStatus | undefined): boolean => task !== undefined && TERMINAL.has(task.status);

/** What a checklist is on now ("Running the tests"), undefined between steps or without one. */
export const currentStepText = (steps: readonly TaskStep[] | undefined): string | undefined => {
  const current = steps?.find((step) => step.status === "in_progress");
  const text = current ? plainLine(current.activeForm ?? current.subject) : "";
  return text || undefined;
};

/** Words that say a state or fill a sentence rather than carry what happened. */
const FILLER_WORDS = new Set(
  (
    "a an and the to of in on for with at by from as is it its this that be now so " +
    "no not yet later before after until you your yes answer reply ask asked asking await awaiting decision " +
    "done finish finished complete completed parked park working work started start starting begin began " +
    "background task tasks running run ran wait waiting step steps checklist all keep keeps kept " +
    "one two three four five six seven eight nine ten each every total"
  ).split(" "),
);

const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}/]+/u).filter((word) => word.length > 0);
const stem = (word: string): string =>
  word
    .replace(/(?:ing|ed|es|s)$/u, "")
    .replace(/([b-df-hj-np-tv-z])\1$/u, "$1")
    .slice(0, 5);
/** Words an outcome can add without saying anything new. */
const GENERIC_OUTCOME_STEMS = new Set(["completed", "done", "finished", "success", "successfully", "ok", "ran", "run", "worked", "sleep", "slept", "final", "first", "last", "then", "after"].map(stem));

/** A done step's outcome when it adds to the step's own words ("Count 1" → "Count 1 completed" adds nothing). */
export const stepOutcomeShown = (step: TaskStep): string | undefined => {
  const outcome = step.outcome ? plainLine(step.outcome) : "";
  if (!outcome) return undefined;
  const subjectStems = new Set(words(`${step.subject} ${step.activeForm ?? ""}`).map(stem));
  const novel = words(outcome).filter((word) => {
    // Counts and timings ("3", "25s", "2m") say nothing a step's title doesn't.
    if (/^[\p{N}/.]+[a-z]{0,3}$/u.test(word) || word.length < 3 || FILLER_WORDS.has(word)) return false;
    const root = stem(word);
    return !subjectStems.has(root) && !GENERIC_OUTCOME_STEMS.has(root);
  });
  return novel.length >= 2 ? outcome : undefined;
};

const TERMINAL: ReadonlySet<ActivityTaskStatus["status"]> = new Set(["completed", "failed", "canceled"]);

/**
 * A task as the account knows it, overlaid with this device's own view. A finish heard from either
 * side stands: a device that missed the end still holds the task as running.
 */
export const mergeTaskStatus = (account: ActivityTaskStatus | undefined, local: ActivityTaskStatus): ActivityTaskStatus =>
  account && TERMINAL.has(account.status) && !TERMINAL.has(local.status) ? { ...local, ...account } : { ...account, ...local };
