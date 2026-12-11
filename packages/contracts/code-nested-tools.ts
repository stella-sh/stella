import type { JournalMessageRecord, JournalRecord } from "./conversation-protocol";

/**
 * Tools the orchestrator reaches only inside `code`, as `tools.<name>(...)`: listed in code's catalog, never offered as
 * tools of their own. Tasks keep them as their own tools.
 */
export const ORCHESTRATOR_CODE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "drive",
  "email",
  "html",
  "image_gen",
  "video_gen",
  "view",
]);

/** Tools whose call the chat shows (an image, a canvas, a view). A call to one inside `code` shows as its own call. */
export const CHAT_SHOWN_TOOLS: ReadonlySet<string> = new Set(["html", "image_gen", "video_gen", "view"]);

const CODE_TOOL_NAMES: ReadonlySet<string> = new Set(["code", "node_repl"]);

/** The arguments a chat-shown call keeps: all but an `html` call's document, which the chat reads from the saved file. */
export const shownCallArgs = (toolName: string, args: Record<string, unknown>): Record<string, unknown> => {
  if (toolName !== "html") return args;
  const { html: _html, ...rest } = args;
  return rest;
};

/**
 * The details key under which a chat-shown tool gives the arguments the chat should record for its call, when
 * they differ from what was passed: a `view` Stella shows by its slug alone records the source it showed, so
 * every device runs the view from her reply. It never stays in the recorded details.
 */
export const SHOWN_ARGS_KEY = "shownArgs";

/** The arguments and details the chat records for a chat-shown call (see `SHOWN_ARGS_KEY`). */
export const shownCallParts = (
  toolName: string,
  args: Record<string, unknown>,
  details: unknown,
): { args: Record<string, unknown>; details: unknown } => {
  const record = asRecord(details);
  const given = asRecord(record?.[SHOWN_ARGS_KEY]);
  if (!record || !(SHOWN_ARGS_KEY in record)) return { args: shownCallArgs(toolName, args), details };
  const { [SHOWN_ARGS_KEY]: _shown, ...rest } = record;
  return { args: shownCallArgs(toolName, given ?? args), details: rest };
};

/** A chat-shown call made inside one `code` call, carried in that call's result details under `shownCalls`. */
export type CodeShownCall = {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  text: string;
  details?: unknown;
  isError?: true;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const parseShownCall = (value: unknown): CodeShownCall | undefined => {
  const call = asRecord(value);
  if (!call || typeof call.id !== "string" || !call.id || typeof call.toolName !== "string") return undefined;
  if (!CHAT_SHOWN_TOOLS.has(call.toolName)) return undefined;
  return {
    id: call.id,
    toolName: call.toolName,
    args: asRecord(call.args) ?? {},
    text: typeof call.text === "string" ? call.text : "",
    ...(call.details !== undefined ? { details: call.details } : {}),
    ...(call.isError === true ? { isError: true as const } : {}),
  };
};

/** The chat-shown calls a `code` call's result details carry; none for any other tool. */
export const codeShownCalls = (toolName: unknown, details: unknown): CodeShownCall[] => {
  if (typeof toolName !== "string" || !CODE_TOOL_NAMES.has(toolName)) return [];
  const calls = asRecord(details)?.shownCalls;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((call) => {
    const parsed = parseShownCall(call);
    return parsed ? [parsed] : [];
  });
};

const resultShownCalls = new WeakMap<JournalMessageRecord, readonly CodeShownCall[]>();

const shownCallsOfResult = (record: JournalMessageRecord): readonly CodeShownCall[] => {
  let calls = resultShownCalls.get(record);
  if (!calls) {
    calls = codeShownCalls(record.payload.toolName, record.payload.details);
    resultShownCalls.set(record, calls);
  }
  return calls;
};

const sameCalls = (left: readonly CodeShownCall[], right: readonly CodeShownCall[]): boolean =>
  left.length === right.length && left.every((call, index) => call === right[index]);

const callingRecords = new WeakMap<
  JournalMessageRecord,
  { shown: readonly CodeShownCall[]; record: JournalMessageRecord }
>();
const shownResultRecords = new WeakMap<
  JournalMessageRecord,
  { shown: readonly CodeShownCall[]; records: readonly JournalMessageRecord[] }
>();

/** The `code` call's assistant message with its chat-shown calls added, the same object for the same calls. */
const withShownToolCalls = (
  record: JournalMessageRecord,
  content: readonly unknown[],
  shown: readonly CodeShownCall[],
): JournalMessageRecord => {
  const cached = callingRecords.get(record);
  if (cached && sameCalls(cached.shown, shown)) return cached.record;
  const rewritten: JournalMessageRecord = {
    ...record,
    payload: {
      ...record.payload,
      content: [
        ...content,
        ...shown.map((call) => ({ type: "toolCall", id: call.id, name: call.toolName, arguments: call.args })),
      ],
    },
  };
  callingRecords.set(record, { shown, record: rewritten });
  return rewritten;
};

/** The tool results written out for a `code` result's chat-shown calls, the same objects for the same calls. */
const shownToolResults = (
  record: JournalMessageRecord,
  codeCallId: string,
  shown: readonly CodeShownCall[],
): readonly JournalMessageRecord[] => {
  const cached = shownResultRecords.get(record);
  if (cached && sameCalls(cached.shown, shown)) return cached.records;
  const records = shown.map(
    (call): JournalMessageRecord => ({
      ...record,
      payload: {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.toolName,
        content: [{ type: "text", text: call.text }],
        ...(call.details !== undefined ? { details: call.details } : {}),
        isError: call.isError === true,
        shownIn: codeCallId,
      },
    }),
  );
  shownResultRecords.set(record, { shown, records });
  return records;
};

/**
 * Journal records with each chat-shown call made inside `code` written out as its own call: a tool call on the
 * assistant message that made the `code` call (after its other calls) and a tool result right after the `code`
 * result, marked with `shownIn` (the `code` call's id). Every projection then shows it as it shows a direct call.
 * A record written out again for the same calls is the same object, so projections can keep what they made of it.
 */
export const withCodeShownCalls = (records: readonly JournalRecord[]): JournalRecord[] => {
  const byCodeCall = new Map<string, readonly CodeShownCall[]>();
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "toolResult") continue;
    const id = record.payload.toolCallId;
    const calls = shownCallsOfResult(record);
    if (typeof id === "string" && calls.length > 0) byCodeCall.set(id, calls);
  }
  if (byCodeCall.size === 0) return [...records];
  const out: JournalRecord[] = [];
  for (const record of records) {
    if (record.kind !== "message") {
      out.push(record);
      continue;
    }
    if (record.role === "assistant" && Array.isArray(record.payload.content)) {
      const content: unknown[] = record.payload.content;
      const shown = content.flatMap((block) => {
        const call = asRecord(block);
        return call?.type === "toolCall" && typeof call.id === "string" ? (byCodeCall.get(call.id) ?? []) : [];
      });
      out.push(shown.length === 0 ? record : withShownToolCalls(record, content, shown));
      continue;
    }
    out.push(record);
    const codeCallId = record.role === "toolResult" ? record.payload.toolCallId : undefined;
    const shown = typeof codeCallId === "string" ? byCodeCall.get(codeCallId) : undefined;
    if (shown && typeof codeCallId === "string") out.push(...shownToolResults(record, codeCallId, shown));
  }
  return out;
};
