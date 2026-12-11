import {
  piMessageText,
  type PiChatEvent,
  type PiEntry,
  type PiMessage,
} from "@stella/contracts/pi-chat";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { uiState } from "@/platform/ui-state";
import { userMessageEventId } from "@/features/cloud/sent-message-ids";
import { recordAnonymousCount, recordAnonymousCountNow } from "./record-anonymous-count";

/**
 * The sends and the first reply the anonymous counts see, taken from the request itself rather
 * than from what the chat shows.
 *
 * A send counts once the computer that runs the chat accepted it: this computer's runtime took it
 * (straight away or later from the outbox), or the paired computer it was written to did. A message
 * still waiting in the outbox isn't counted until it goes.
 *
 * The first reply is the answer to one of those sends, seen as it arrives: the runtime settled that
 * very request as answered and the answer finished with text (stopped normally, or cut off at the
 * output limit), or on a paired computer the request's turn completed with an assistant message.
 * A failed turn's "Stella couldn't answer" notice, a stopped turn, earlier or synced history and
 * messages sent from another device never count.
 */

const FIRST_REPLY_KEY = "stella:anonymous-counts:first-reply";
/** At most this many accepted sends wait for their answer; older ones are forgotten. */
const MAX_WAITING = 50;

/** Accepted sends from this window, by request id (this computer) or client message id (paired). */
const waiting = new Set<string>();
/** Answer entries of settled sends whose entry hasn't arrived yet, as `conversation \0 entry`. */
const answers = new Set<string>();
/** This window's recently ended assistant entries, so an answer that ended before its settle is found. */
const ended = new Map<string, PiEntry>();
let counting = false;

const counted = (): boolean => uiState.getItem(FIRST_REPLY_KEY) === "1";

/** Makes room for one more, forgetting the oldest. */
const makeRoom = (into: Set<string> | Map<string, unknown>): void => {
  while (into.size >= MAX_WAITING) {
    const oldest = into.keys().next();
    if (oldest.done) return;
    into.delete(oldest.value);
  }
};

const answerKey = (conversationId: string, entryId: number): string => `${conversationId}\u0000${entryId}`;

const countFirstReply = (): void => {
  if (counting || counted()) return;
  counting = true;
  void recordAnonymousCountNow({ type: "first_reply" })
    .then((taken) => {
      if (!taken) return;
      uiState.setItem(FIRST_REPLY_KEY, "1");
      waiting.clear();
      answers.clear();
      ended.clear();
    })
    .finally(() => {
      counting = false;
    });
};

/** A message this computer's runtime accepted, now or from the outbox. */
export const noteSendAccepted = (requestId: string): void => {
  recordAnonymousCount({ type: "message_sent" });
  if (counted()) return;
  makeRoom(waiting);
  waiting.add(requestId);
};

/** A message the paired computer it was written to accepted. */
export const notePairedSendAccepted = (clientMsgId: string): void => {
  recordAnonymousCount({ type: "message_sent" });
  if (counted()) return;
  makeRoom(waiting);
  waiting.add(clientMsgId);
};

const finishedAnswer = (message: PiMessage | undefined): boolean =>
  message?.role === "assistant" &&
  (message.stopReason === "stop" || message.stopReason === "length") &&
  !message.stella?.hidden &&
  piMessageText(message).trim().length > 0;

const answered = (entry: PiEntry): boolean =>
  entry.kind === "pi.assistant" && finishedAnswer(entry.model?.find((message) => message.role === "assistant"));

/** Live events of a chat on this computer, with the entries its state holds after them. */
export const noteChatEvents = (
  conversationId: string,
  events: readonly PiChatEvent[],
  entries: readonly PiEntry[],
): void => {
  if (counted() || (waiting.size === 0 && answers.size === 0)) return;
  for (const event of events) {
    if (event.type === "message_end" && event.entry.kind === "pi.assistant") {
      const key = answerKey(conversationId, event.entry.id);
      makeRoom(ended);
      ended.set(key, event.entry);
      continue;
    }
    if (event.type !== "submission") continue;
    const { record } = event;
    if (record.type !== "input" || !record.requestId || !waiting.has(record.requestId)) continue;
    if (record.status === "unanswered") waiting.delete(record.requestId);
    if (record.status !== "done" || record.answer === undefined) continue;
    waiting.delete(record.requestId);
    answers.add(answerKey(conversationId, record.answer));
  }
  if (answers.size === 0) return;
  for (const key of answers) {
    if (!key.startsWith(`${conversationId}\u0000`)) continue;
    const entryId = Number(key.slice(conversationId.length + 1));
    const entry = ended.get(key) ?? entries.find((candidate) => candidate.id === entryId);
    if (!entry) continue;
    answers.delete(key);
    if (answered(entry)) return countFirstReply();
  }
};

const journalText = (payload: Record<string, unknown>): string =>
  typeof payload.text === "string"
    ? payload.text
    : Array.isArray(payload.content) || typeof payload.content === "string"
      ? piMessageText({ role: "assistant", ...(payload as object) } as PiMessage)
      : "";

/** A paired computer's chat records: the first sent message of this window whose turn completed with an answer. */
export const noteJournalRecords = (records: readonly JournalRecord[]): void => {
  if (counted() || waiting.size === 0) return;
  const sentTurns = new Map<string, string>();
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "user") continue;
    const clientMsgId = userMessageEventId(record);
    if (waiting.has(clientMsgId)) sentTurns.set(record.turnId, clientMsgId);
  }
  if (sentTurns.size === 0) return;
  const phases = new Map<string, string>();
  const withText = new Set<string>();
  for (const record of records) {
    if (!sentTurns.has(record.turnId)) continue;
    if (record.kind === "turn") phases.set(record.turnId, record.phase);
    if (record.kind === "message" && record.role === "assistant" && !record.hidden) {
      const stopReason = record.payload.stopReason;
      if (stopReason === "error" || stopReason === "aborted") continue;
      if (journalText(record.payload).trim()) withText.add(record.turnId);
    }
  }
  for (const [turnId, clientMsgId] of sentTurns) {
    const phase = phases.get(turnId);
    if (phase === undefined || phase === "started") continue;
    waiting.delete(clientMsgId);
    if (phase === "completed" && withText.has(turnId)) return countFirstReply();
  }
};
