export const CONTEXT_HANDOFF_TOOL = "handoff";

const NOTES_CONTENT =
  "the goal and what done looks like; rules and instructions from the user, Stella or your lead that still bind, in their words and with who gave them; decisions and why; exact paths, commands, ids, numbers and errors that still matter, with the file or command each came from; what is finished, what is in progress, and what failed and must not be retried; and your very next action, concrete enough to run.";

const NUDGE_NOTES_CONTENT =
  "the goal and what done looks like; rules and instructions that still bind, in their words and with who gave them; decisions and why; exact paths, commands, ids, numbers and errors that still matter, with where each came from; what is finished, in progress, or failed and must not be retried; and your very next action.";

const ATTACHED =
  "Stella adds your original task, this turn's messages and the work still running; say which parts of the original task are done or superseded.";

const BE_COMPLETE =
  "Be complete rather than brief: the notes replace everything you have read, so copy exactly every value the remaining work will use (ids, refs, sizes, ports, patterns, commands, line ranges) and your own observations not yet written down anywhere; long notes are fine.";

const description = (agent: boolean): string =>
  [
    "Hand your work to a fresh context in this same conversation. Call it when a Stella reminder says your context is large, or when a long task moves to a clearly new phase.",
    `\`notes\` is the brief you'd give yourself to carry on: ${NOTES_CONTENT}`,
    ATTACHED,
    ...(agent ? [BE_COMPLETE] : []),
    "Afterwards only these notes and what follows are in your context; the conversation's history stays searchable.",
  ].join(" ");

export const CONTEXT_HANDOFF_AGENT_DESCRIPTION = description(true);

export const CONTEXT_HANDOFF_NOTES_DESCRIPTION = "Your handoff notes, plain text or markdown.";

export const CONTEXT_HANDOFF_PREFIX =
  "[Context handoff] Your earlier context was replaced by the notes below, which you wrote just before the switch. Older messages are no longer in your context; search this conversation's history when you need one.";

const HANDOFF_FRACTION = 0.8;
const HANDOFF_MAX_TOKENS = 500_000;
const HANDOFF_MIN_WINDOW = 32_000;
const NUDGE_STEP_FRACTION = 0.05;

export const CONTEXT_HANDOFF_NOTES_MAX_CHARS = 60_000;

const ATTACHED_TASK_MAX_CHARS = 4_000;
const ATTACHED_TASK_LABEL = "Your original brief, as first given. Your notes above say what is done or superseded.";
const ATTACHED_TURN_MAX_CHARS = 24_000;
const ATTACHED_RUNNING_MAX = 40;

/**
 * The window Stella gives Claude Code (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`) for each role, and sizes its own handoff by.
 * Left to itself, Claude Code compacts a 1M-window model at about 380k tokens (CLI 2.1.336, while its own
 * `get_context_usage` still reports 967k), below Stella's 500k background handoff, so the user saw a blocking
 * "Compacting" instead. With these set, Stella hands off in the background at 80% of the window and Claude Code's
 * compaction stays the ceiling past it. Claude Code still takes the smaller of this and the model's own window.
 */
export const CLAUDE_CODE_AGENT_AUTO_COMPACT_WINDOW = 433_000;
export const CLAUDE_CODE_ORCHESTRATOR_AUTO_COMPACT_WINDOW = Math.ceil(HANDOFF_MAX_TOKENS / HANDOFF_FRACTION);

export const claudeCodeAutoCompactWindow = (role: "orchestrator" | "worker"): number =>
  role === "orchestrator" ? CLAUDE_CODE_ORCHESTRATOR_AUTO_COMPACT_WINDOW : CLAUDE_CODE_AGENT_AUTO_COMPACT_WINDOW;

export const CONTEXT_SIZE_DIAGNOSTIC = "stella.context";

export const contextHandoffThreshold = (window: number, override?: number): number | undefined => {
  if (override !== undefined && Number.isFinite(override) && override > 0) return Math.floor(override);
  if (!(window >= HANDOFF_MIN_WINDOW)) return undefined;
  return Math.min(Math.floor(window * HANDOFF_FRACTION), HANDOFF_MAX_TOKENS);
};

export const parseHandoffTokens = (value: unknown): number | undefined => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
};

export const isContextHandoffText = (text: string): boolean => text.startsWith(CONTEXT_HANDOFF_PREFIX);

const kilo = (tokens: number): string => `${Math.round(tokens / 1000)}k`;

const elapsedText = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
};

/**
 * The one-line live gauge appended to a task's tool results: how full its context is and how long its run has gone.
 * It rides on the newest tool result, so the cached prefix (system prompt and earlier messages) never changes.
 */
export const contextGaugeLine = (args: { tokens: number; window?: number; elapsedMs?: number }): string | undefined => {
  if (!(args.tokens > 0)) return undefined;
  const parts =
    args.window !== undefined && args.window > 0
      ? [`${Math.min(100, Math.round((args.tokens / args.window) * 100))}%`, `${kilo(args.tokens)}/${kilo(args.window)} tokens`]
      : [`${kilo(args.tokens)} tokens`];
  if (args.elapsedMs !== undefined && args.elapsedMs >= 0) parts.push(elapsedText(args.elapsedMs));
  return `[context: ${parts.join(" · ")}]`;
};

const NUDGE_MARK = "Stella hands work to a fresh context at";

export const isContextHandoffNudge = (text: string): boolean => text.includes(NUDGE_MARK);

const NOTES_REQUEST_MARK = "Stella is handing your work to a fresh context in the background";

export const isContextHandoffNotesRequest = (text: string): boolean => text.includes(NOTES_REQUEST_MARK);

/**
 * The request a background handoff appends to the context as it stood before the latest step, so the notes are written
 * on the same cached prefix the conversation's own requests use. The conversation carries on meanwhile; from that step
 * on it stays in the fresh context as it happened.
 */
export const contextHandoffNotesRequest = (args: { tokens: number; threshold: number; agent: boolean }): string => {
  const step = Math.max(1, Math.floor(args.threshold * NUDGE_STEP_FRACTION));
  const shown = Math.floor(args.tokens / step) * step;
  return [
    "<system-reminder>",
    `Your context is about ${kilo(shown)} tokens. ${NOTES_REQUEST_MARK} while the conversation carries on; this request only writes your notes for it, and nobody sees this reply.`,
    "Reply with only your handoff notes as plain text, and call no tools.",
    [
      `Write them as the brief you'd give yourself to continue: ${NUDGE_NOTES_CONTENT}`,
      "Keep word for word what the user told you that they may come back to: names, numbers, codes, preferences and facts.",
      "Notes from an earlier handoff above are replaced too, so carry forward everything in them that still matters.",
      "Stella adds your original task, this turn's earlier messages and the work still running; say which parts of the original task are done or superseded.",
      "Your step after the last message above, and everything after it, is already written and stays in the fresh context word for word, so your notes end where these messages end and that step is not your next action.",
      ...(args.agent ? [BE_COMPLETE] : []),
    ].join(" "),
    "</system-reminder>",
  ].join("\n");
};

export const contextHandoffNudge = (args: { tokens: number; threshold: number; agent: boolean; blocked?: string }): string => {
  const step = Math.max(1, Math.floor(args.threshold * NUDGE_STEP_FRACTION));
  const shown = Math.floor(args.tokens / step) * step;
  return [
    "<system-reminder>",
    `Your context is about ${kilo(shown)} tokens; ${NUDGE_MARK} ${kilo(args.threshold)}.`,
    args.blocked
      ? `Before you can, ${args.blocked} Then call \`${CONTEXT_HANDOFF_TOOL}\`.`
      : `Call \`${CONTEXT_HANDOFF_TOOL}\` now, before anything else, then carry on in the fresh context.`,
    [`Write the notes as the brief you'd give yourself to continue: ${NUDGE_NOTES_CONTENT}`, ATTACHED, ...(args.agent ? [BE_COMPLETE] : [])].join(" "),
    "</system-reminder>",
  ].join("\n");
};

const bounded = (text: string, max: number, keep: "head" | "tail"): string => {
  if (text.length <= max) return text;
  const note = `[… ${text.length - max} characters left out …]`;
  return keep === "head" ? `${text.slice(0, max)}\n${note}` : `${note}\n${text.slice(text.length - max)}`;
};

export const contextHandoffTaskOf = (handoff: string): string | undefined => {
  const open = `<your_task>\n${ATTACHED_TASK_LABEL}\n\n`;
  const start = handoff.indexOf(open);
  const end = start < 0 ? -1 : handoff.indexOf("\n</your_task>", start);
  return start < 0 || end < 0 ? undefined : handoff.slice(start + open.length, end);
};

export type ContextHandoffRunning = { kind: "helper" | "command"; id: string; description: string };

export const contextHandoffText = (args: {
  notes: string;
  task?: string;
  turn: readonly string[];
  running: readonly ContextHandoffRunning[];
  kept?: boolean;
}): string => {
  const parts = [CONTEXT_HANDOFF_PREFIX, "", "<handoff_notes>", args.notes.trim(), "</handoff_notes>"];
  const task = args.task?.trim();
  if (task) parts.push("", "<your_task>", ATTACHED_TASK_LABEL, "", bounded(task, ATTACHED_TASK_MAX_CHARS, "head"), "</your_task>");
  const turn = args.turn.map((text) => text.trim()).filter((text) => text && text !== task);
  if (turn.length > 0) {
    parts.push("", "<this_turn_messages>", bounded(turn.join("\n\n---\n\n"), ATTACHED_TURN_MAX_CHARS, "tail"), "</this_turn_messages>");
  }
  const running = args.running.slice(0, ATTACHED_RUNNING_MAX);
  parts.push(
    "",
    "<still_running>",
    ...(running.length === 0
      ? ["Nothing you started is still running."]
      : running.map((item) =>
          item.kind === "helper"
            ? `- Helper ${item.id}: ${item.description} (its report reaches you on its own)`
            : `- Background command ${item.id}: ${item.description} (you are told when it ends)`,
        )),
    ...(args.running.length > running.length ? [`- …and ${args.running.length - running.length} more`] : []),
    "</still_running>",
    "",
    args.kept
      ? "The conversation continues below, word for word, from where these notes leave off."
      : "Continue the work from these notes.",
  );
  return parts.join("\n");
};
