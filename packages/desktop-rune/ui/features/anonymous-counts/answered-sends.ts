import type { PiChatEvent, PiChatPlacedResult, PiSendResult, PiEntry } from "@stella/contracts/pi-chat";
import { sha256Hex } from "@stella/contracts/placement-thread-id";
import { nextPiJournalTurn } from "@stella/contracts/conversation-journal-projection";
import { messageText, type JournalRecord, type JournalTurnRecord } from "@stella/contracts/conversation-protocol";
import { splitMessageReplyRefs } from "@stella/contracts/reply-refs";
import { isSafeguardBlock, isSafeguardBlockText } from "@stella/contracts/safeguard-block";
import { answerEngineOf, type AnswerEngine } from "@stella/contracts/telemetry/answer-engine";
import { engineFailureMarkOf } from "@stella/contracts/engine-failure-marks";
import { isMessageDiagnostic, type MessageDiagnostic, messageErrorOutcome, type MessageOutcome } from "@stella/contracts/telemetry/anonymous-counts";
import { classifyStellaProviderError, geminiWarningCause, turnErrorCause } from "@/features/chat/streaming/stella-provider-error-classifier";
import { userMessageEventId } from "@/features/cloud/sent-message-ids";
import { uiState } from "@/platform/ui-state";
import { recordAnonymousCountNow } from "./record-anonymous-count";

type Outcome = Exclude<MessageOutcome, "pending">;
type Send = {
  conversationId: string;
  sendId: string;
  origin?: string;
  journalId?: string;
  accepted?: Promise<boolean>;
  outcome?: Outcome;
  diagnostic?: MessageDiagnostic;
  answeredBy?: AnswerEngine;
};

const waiting = new Map<string, Send>();
const MAX_WAITING = 512;

// Only local digests survive a restart. Match them to user entries already on this computer.
let recovery: Promise<Set<string>> | undefined;
const pendingKeys = () => recovery ??= (async () => {
  const keys = await window.desktop?.system?.pendingSendKeys?.().catch(() => []);
  return new Set(keys);
})();

const resume = (keys: Set<string>, conversationId: string, sendId: string): boolean => {
  if (!keys.size || waiting.has(sendId) || !keys.delete(sha256Hex(sendId))) return false;
  waiting.set(sendId, { conversationId, sendId, accepted: Promise.resolve(true) });
  return true;
};

export const resumeLocalSends = async (conversationId: string, entries: readonly PiEntry[]): Promise<void> => {
  const keys = await pendingKeys();
  if (!keys.size) return;
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "text" && part.type !== "image") continue;
      const requestId = part.stella?.clientMsgId;
      if (!requestId || !resume(keys, conversationId, requestId)) continue;
      void window.desktop?.piChat?.request({ op: "sendResult", conversationId, requestId }).catch(() => undefined);
    }
  }
};

const settle = (send: Send, outcome: Outcome, answeredBy?: AnswerEngine, diagnostic?: MessageDiagnostic): void => {
  if (!send.outcome) {
    send.outcome = outcome;
    send.diagnostic = diagnostic;
    send.answeredBy = answeredBy;
  }
  if (!send.accepted || waiting.get(send.sendId) !== send) return;
  waiting.delete(send.sendId);
  const result = send.outcome;
  void send.accepted.then(async () => {
    const taken = await recordAnonymousCountNow({ type: "message_result", sendId: send.origin ?? send.sendId, outcome: result, ...(send.diagnostic ? { diagnostic: send.diagnostic } : {}), ...(send.answeredBy ? { answeredBy: send.answeredBy } : {}) });
    if (taken && result === "answered") uiState.setItem("stella:anonymous-counts:first-reply", "1");
  });
};

// A fast turn can settle before the submit RPC returns. Only its originating
// window can arm a count, and only after admission succeeds.
export const submitFromHere = async <T>(
  conversationId: string,
  sendId: string,
  submit: () => Promise<T>,
  origin?: string,
): Promise<T> => {
  if (!window.desktop || waiting.has(sendId)) return await submit();
  if (waiting.size >= MAX_WAITING) waiting.delete(waiting.keys().next().value!);
  const send: Send = { conversationId, sendId, origin };
  waiting.set(sendId, send);
  try {
    const result = await submit();
    const response = result as Partial<PiChatPlacedResult> & { withdrawn?: boolean } | undefined;
    if (response?.withdrawn) {
      waiting.delete(sendId);
      return result;
    }
    send.journalId ??= response?.placed?.userMessageId;
    if (origin) waiting.delete(origin);
    send.accepted = recordAnonymousCountNow({ type: "message_sent", sendId: origin ?? sendId, alias: send.journalId ?? sendId });
    if (send.outcome) settle(send, send.outcome, send.answeredBy);
    return result;
  } catch (error) {
    waiting.delete(sendId);
    throw error;
  }
};

const NETWORK_CAUSES = new Set([
  "enotfound", "econnreset", "econnrefused", "etimedout", "eai_again", "connection_error", "certificate", "self_signed",
  "unable_to_connect", "socket_closed", "failed_to_open_socket", "fetch_failed", "socket_hang_up", "premature_close", "unexpected_eof",
]);

const errorDiagnostic = (error?: string): MessageDiagnostic => {
  const mark = engineFailureMarkOf(error ?? "");
  const diagnostic = mark?.engine === "antigravity" ? `agy-${mark.reason}` : undefined;
  return isMessageDiagnostic(diagnostic) ? diagnostic : "model-error";
};

const sendDiagnostic = (result: PiSendResult): MessageDiagnostic | undefined => {
  if (result.status === "no_reply") return result.reason;
  if (result.status !== "unanswered") return;
  switch (result.reason) {
    case "model_error": return errorDiagnostic(result.detail);
    case "faulted": case "interrupted": return result.reason;
    case "restart_limit": return "restart-limit";
  }
};

const ACCOUNT_REFUSALS = new Set(["account_disabled", "verification_required", "location_refused", "access_denied"]);

const failed = (error?: string): Outcome => {
  if (isSafeguardBlockText(error)) return "blocked:content-blocked";
  const code = turnErrorCause(error).split(":").at(-1);
  if (code === "budget_exhausted" || /spending budget is exhausted/i.test(error ?? "")) return "usage:billing";
  if (code && NETWORK_CAUSES.has(code)) return "technical:network";
  const { kind } = classifyStellaProviderError(error);
  // A CLI warning can be a Google-side execution problem too. Do not infer an account wall from its shape.
  if (kind === "provider-access" && errorDiagnostic(error) === "agy-warning" && !ACCOUNT_REFUSALS.has(geminiWarningCause(error!.toLowerCase()))) return "no_reply";
  // Unlike an unmarked error, these identify a confirmed engine failure, not a possibly deliberate quiet turn.
  if (kind === "unknown" && !["agy-empty-result", "agy-spawn-failed", "agy-process-ended", "agy-result-error"].includes(errorDiagnostic(error))) return "no_reply";
  return messageErrorOutcome(kind);
};

export const localSendOutcome = (result: PiSendResult): Outcome => {
  if (result.status !== "unanswered") return result.status;
  switch (result.reason) {
    case "model_error":
      return failed(result.detail);
    case "faulted":
    case "restart_limit":
    case "interrupted":
      return "technical:unknown";
    case "no_model":
      return "setup:no-engine";
    default:
      return "no_reply";
  }
};

export const noteChatEvents = (conversationId: string, events: readonly PiChatEvent[]): void => {
  if (!waiting.size) return;
  for (const event of events) {
    if (event.type !== "send_settled" && event.type !== "send_moved") continue;
    const send = waiting.get(event.requestId);
    if (!send || send.conversationId !== conversationId) continue;
    if (event.type === "send_moved") send.journalId = event.userMessageId;
    else settle(send, localSendOutcome(event.result), event.result.status === "answered" ? event.result.answeredBy : undefined, sendDiagnostic(event.result));
  }
};

type Turn = { send: Send; seq: number; next?: string; hidden?: boolean; visible?: boolean; answeredBy?: AnswerEngine; error?: string; blocked?: boolean };

const journalOutcome = (turn: Turn, end: JournalTurnRecord): Outcome | undefined => {
  if (end.phase === "started") return;
  if (end.phase === "canceled") return "cancelled";
  if (end.phase === "completed") return turn.visible ? "answered" : "no_reply";
  if (turn.visible) return "no_reply";
  if (end.safeguard || turn.blocked) return "blocked:content-blocked";
  if (end.stellaLimit) return end.stellaLimit === "plan_limit" ? "usage:billing" : "usage:free-allowance-exhausted";
  if (end.phase === "timeout") return "technical:timeout";
  return failed(turn.error ?? end.notice);
};

export const noteJournalRecords = async (conversationId: string, records: readonly JournalRecord[]): Promise<void> => {
  const keys = await pendingKeys();
  if (keys.size) {
    for (const record of records) {
      if (record.kind !== "message" || record.role !== "user" || record.hidden) continue;
      if (!resume(keys, conversationId, userMessageEventId(record)) && record.clientMsgId) {
        resume(keys, conversationId, record.clientMsgId);
      }
    }
  }
  if (!waiting.size) return;
  const byId = new Map<string, Send>();
  for (const send of waiting.values()) {
    if (send.conversationId !== conversationId) continue;
    byId.set(send.sendId, send);
    if (send.journalId) byId.set(send.journalId, send);
  }
  if (!byId.size) return;
  const turns = new Map<string, Turn[]>();
  const attach = (turnId: string, turn: Turn) => {
    const list = turns.get(turnId) ?? [];
    list.push(turn);
    turns.set(turnId, list);
  };
  for (const record of records) {
    if (record.kind !== "message" || record.role !== "user" || record.hidden) continue;
    const send = byId.get(userMessageEventId(record)) ?? byId.get(record.clientMsgId ?? "");
    if (send) attach(record.turnId, { send, seq: record.seq });
  }
  if (!turns.size) return;
  for (const record of records) {
    const pending = turns.get(record.turnId);
    if (!pending) continue;
    if (record.kind === "turn") {
      if (record.phase === "started") continue;
      for (const turn of pending) {
        // The mirror publishes the split before the next prompt, sometimes in a separate frame.
        // Wait for that exact continuation (or Pi's durable result), never an unrelated later reply.
        if (record.phase === "completed" && turn.next) {
          attach(turn.next, { ...turn, next: undefined });
          continue;
        }
        const outcome = journalOutcome(turn, record);
        if (!outcome) continue;
        const diagnostic = outcome !== "no_reply" ? undefined : turn.visible ? "journal-partial"
          : record.phase === "failed" || turn.error ? errorDiagnostic(turn.error ?? record.notice)
          : turn.hidden ? "hidden" : "journal-empty";
        settle(turn.send, outcome, outcome === "answered" ? turn.answeredBy : undefined, diagnostic);
      }
      turns.delete(record.turnId);
      continue;
    }
    if (record.kind !== "message") continue;
    const next = nextPiJournalTurn(record);
    if (next) for (const turn of pending) turn.next = next;
    if (record.role !== "assistant") continue;
    const { stopReason, errorMessage, rawStopReason, text, content, stella, api, provider } = record.payload;
    if (record.hidden || (stella && typeof stella === "object" && "hidden" in stella && stella.hidden)) {
      for (const turn of pending) turn.hidden = true;
      continue;
    }
    if (stopReason === "error") {
      for (const turn of pending) {
        turn.error = typeof errorMessage === "string" ? errorMessage : undefined;
        turn.blocked = isSafeguardBlock({ stopReason, errorMessage: turn.error, rawStopReason: typeof rawStopReason === "string" ? rawStopReason : undefined });
      }
    } else if (!stopReason || stopReason === "stop" || stopReason === "length" || stopReason === "toolUse") {
      const message = { content: content ?? text };
      const reply = splitMessageReplyRefs(message);
      for (const turn of pending) {
        if (turn.seq >= record.seq) continue;
        if (reply.text || reply.reactions.some((reaction) => reaction.sequence === turn.seq)) {
          turn.visible = true;
          turn.answeredBy = answerEngineOf({ api, provider }) ?? turn.answeredBy;
        } else if (messageText(message)) turn.hidden = true;
      }
    }
  }
};
