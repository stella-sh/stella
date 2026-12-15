import type { JournalMessageRecord, JournalRecord } from "./conversation-protocol";
import {
  LEGACY_IMAGE_TOOL,
  LEGACY_VIDEO_TOOL,
  MEDIA_GENERATE_TOOL,
  MEDIA_IMAGE_TOOL,
  NATIVE_API_TOOL_NAMES,
} from "./native-api-tools";

export const ORCHESTRATOR_CODE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "email",
  "html",
  "view",
  ...NATIVE_API_TOOL_NAMES,
]);

export const CHAT_SHOWN_TOOLS: ReadonlySet<string> = new Set([
  "html",
  MEDIA_IMAGE_TOOL,
  MEDIA_GENERATE_TOOL,
  "view",
  LEGACY_IMAGE_TOOL,
  LEGACY_VIDEO_TOOL,
]);

const CODE_TOOL_NAMES: ReadonlySet<string> = new Set(["code", "node_repl"]);

export const shownCallArgs = (toolName: string, args: Record<string, unknown>): Record<string, unknown> => {
  if (toolName !== "html") return args;
  const { html: _html, ...rest } = args;
  return rest;
};

export const SHOWN_ARGS_KEY = "shownArgs";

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

/** Keep a first-screen check in model context, never in the list of chat cards.
 * Code may await view without printing its return value: the author still needs
 * the finish instruction next to the picture. */
export function splitViewReviews(calls: readonly CodeShownCall[] = []) {
  const shownCalls: CodeShownCall[] = [];
  const notes: string[] = [];
  for (const call of calls) {
    const view = call.toolName === "view" ? asRecord(call.details) : undefined;
    if (typeof view?.viewWarning === "string") notes.push(view.viewWarning);
    if (view?.viewReview === true) notes.push(call.text);
    else shownCalls.push(call);
  }
  return {
    shownCalls,
    withReviews: (output: string) => [output, ...notes.filter((note) => !output.includes(note))].filter(Boolean).join("\n"),
  };
}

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
