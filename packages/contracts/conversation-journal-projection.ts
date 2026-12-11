import {
  messageText,
  type JournalMessageRecord,
  type JournalRecord,
  type JournalTurnRecord,
} from "./conversation-protocol.js";
import type { AgentAttemptOutcome } from "./agent-status.js";
import { agentNoteSender } from "./agent-titles.js";
import { wakePromptOf } from "./agent-wake-prompt.js";
import { EMAIL_CARD_TYPE } from "./email-card.js";
import { REMINDER_CARD_TYPE } from "./reminders.js";
import { WELCOME_CARD_TYPE } from "./welcome-message.js";
import { splitMessageReplyRefs, type ReplyRef } from "./reply-refs.js";
import { SAFEGUARD_CARD_TYPE } from "./safeguard-block.js";
import { SCHEDULE_NOTICE_CARD_TYPE } from "./schedule-notice.js";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const recordReactions = new WeakMap<
  JournalMessageRecord,
  readonly { sequence: number; emoji: string }[]
>();

export const journalRecordReactions = (
  record: JournalMessageRecord,
): readonly { sequence: number; emoji: string }[] => reactionsOf(record);

const reactionsOf = (
  record: JournalMessageRecord,
): readonly { sequence: number; emoji: string }[] => {
  let reactions = recordReactions.get(record);
  if (!reactions) {
    reactions = splitMessageReplyRefs(record.payload).reactions;
    recordReactions.set(record, reactions);
  }
  return reactions;
};

const WRITER_CLOCK_TOLERANCE_MS = 5 * 60_000;

export const journalMessageTimestamp = (
  record: JournalMessageRecord,
  prompt?: JournalMessageRecord,
): number => {
  const written = record.payload.timestamp;
  if (typeof written !== "number" || !Number.isFinite(written)) return record.createdAtMs;
  if (record.createdAtMs <= 0) return written;
  if (written > record.createdAtMs + WRITER_CLOCK_TOLERANCE_MS) return record.createdAtMs;
  if (record.turnId.startsWith("import:")) return written;
  const earliest =
    record.role === "user"
      ? record.createdAtMs
      : prompt && prompt !== record
        ? prompt.createdAtMs
        : undefined;
  return earliest === undefined || written >= earliest - WRITER_CLOCK_TOLERANCE_MS
    ? written
    : earliest;
};

const SHOWN_CARD_TYPES: ReadonlySet<string> = new Set([
  REMINDER_CARD_TYPE,
  SCHEDULE_NOTICE_CARD_TYPE,
  SAFEGUARD_CARD_TYPE,
  EMAIL_CARD_TYPE,
  WELCOME_CARD_TYPE,
]);

const showsInChat = (record: JournalRecord): boolean =>
  record.kind === "message" || (record.kind === "card" && SHOWN_CARD_TYPES.has(record.card.type));

export const journalTurnSeq = (turnRecords: readonly JournalRecord[]): number =>
  (turnRecords.find(showsInChat) ?? turnRecords[0]!).seq;

export type JournalMirroredWake = {
  record: JournalMessageRecord;
  threadId: string;
  description?: string;
  outcome: { kind: AgentAttemptOutcome; body: string };
};

const wakePrompts = new WeakMap<
  JournalMessageRecord,
  ReturnType<typeof wakePromptOf>
>();

const cachedWakePrompt = (record: JournalMessageRecord) => {
  if (wakePrompts.has(record)) return wakePrompts.get(record)!;
  const prompt = wakePromptOf(record.payload, record.clientMsgId);
  wakePrompts.set(record, prompt);
  return prompt;
};

export const journalMirroredWake = (
  turnRecords: readonly JournalRecord[],
): JournalMirroredWake | null => {
  const carded = new Set<string>();
  for (const record of turnRecords) {
    if (record.kind === "card" && record.card.type === "agent-lifecycle") {
      carded.add(record.card.event.payload.agentId);
    }
  }
  let wake: JournalMirroredWake | null = null;
  for (const record of turnRecords) {
    if (record.kind !== "message" || record.role !== "user" || !record.hidden) {
      continue;
    }
    const prompt = cachedWakePrompt(record);
    if (!prompt || carded.has(prompt.threadId)) continue;
    wake = {
      record,
      threadId: prompt.threadId,
      ...(prompt.description ? { description: prompt.description } : {}),
      outcome: { kind: prompt.outcome, body: prompt.body },
    };
  }
  return wake;
};

/**
 * The window without its leading turn when that turn's prompt is in the older records not loaded yet (the rule
 * `journalLeadingTurnCut` keeps for the chat's rows).
 */
export const completeJournalWindowRecords = (
  records: readonly JournalRecord[],
  hasOlder: boolean,
): JournalRecord[] => {
  const leadingTurnId = hasOlder ? records[0]?.turnId : undefined;
  if (leadingTurnId === undefined) return [...records];
  const leadingTurn = records.filter((record) => record.turnId === leadingTurnId);
  return journalTurnLacksPrompt(leadingTurn)
    ? records.filter((record) => record.turnId !== leadingTurnId)
    : [...records];
};

const PROMPT_CARD_TYPES: ReadonlySet<string> = new Set([
  REMINDER_CARD_TYPE,
  SCHEDULE_NOTICE_CARD_TYPE,
  EMAIL_CARD_TYPE,
  WELCOME_CARD_TYPE,
]);

/**
 * A turn whose replies show with nothing above them: it has replies or a status but no prompt (a user message or a
 * card that stands for one). A turn of cards alone stands on its own.
 */
export const journalTurnLacksPrompt = (turnRecords: readonly JournalRecord[]): boolean =>
  !turnRecords.some(
    (record) =>
      (record.kind === "message" && record.role === "user") ||
      (record.kind === "card" && PROMPT_CARD_TYPES.has(record.card.type)),
  ) && turnRecords.some((record) => (record.kind === "message" && record.role !== "user") || record.kind === "turn");

export const journalTerminalNotice = (
  turnRecords: readonly JournalRecord[],
): (JournalTurnRecord & { notice: string }) | null => {
  let terminal: JournalTurnRecord | undefined;
  for (const record of turnRecords) {
    if (record.kind === "turn" && record.phase !== "started") terminal = record;
  }
  if (!terminal?.notice) return null;
  const notice = terminal.notice;
  const alreadyReplied = turnRecords.some(
    (record) =>
      record.kind === "message" &&
      record.role === "assistant" &&
      messageText(record.payload) === notice,
  );
  return alreadyReplied ? null : { ...terminal, notice };
};

type TurnAgent = { threadId: string; title?: string } | null;

const turnAgents = new WeakMap<object, TurnAgent>();

/**
 * The agent whose report or message woke this turn. A reply on such a turn is
 * about that agent's work, so it links to the agent without the model citing it.
 */
export const journalTurnAgent = (
  prompt: Pick<JournalMessageRecord, "payload" | "hidden" | "clientMsgId">,
): TurnAgent => {
  if (turnAgents.has(prompt)) return turnAgents.get(prompt)!;
  const agent = readTurnAgent(prompt);
  turnAgents.set(prompt, agent);
  return agent;
};

const readTurnAgent = (
  prompt: Pick<JournalMessageRecord, "payload" | "hidden" | "clientMsgId">,
): TurnAgent => {
  const wake = prompt.hidden ? wakePromptOf(prompt.payload, prompt.clientMsgId) : null;
  if (wake) return { threadId: wake.threadId, ...(wake.description ? { title: wake.description } : {}) };
  const note = agentNoteSender(messageText(prompt.payload));
  return note ? { threadId: note.threadId, title: note.title } : null;
};

export const storedJournalReplyRefs = (
  payload: Record<string, unknown>,
): ReplyRef[] => {
  const runtime = asRecord(asRecord(payload.metadata)?.runtime);
  if (!runtime || !Array.isArray(runtime.replyRefs)) return [];
  return runtime.replyRefs.flatMap((entry: unknown): ReplyRef[] => {
    const ref = asRecord(entry);
    if (!ref) return [];
    if (ref.kind === "agent" && typeof ref.threadId === "string") {
      return [
        {
          kind: "agent",
          threadId: ref.threadId,
          title: typeof ref.title === "string" ? ref.title : "",
        },
      ];
    }
    if (
      ref.kind === "message" &&
      typeof ref.id === "string" &&
      typeof ref.sequence === "number" &&
      (ref.role === "user" || ref.role === "assistant")
    ) {
      return [
        {
          kind: "message",
          id: ref.id,
          sequence: ref.sequence,
          role: ref.role,
          preview: typeof ref.preview === "string" ? ref.preview : "",
        },
      ];
    }
    return [];
  });
};
