import { useEffect, useMemo, useRef } from "react";
import { journalRecordReactions, nextPiJournalTurn } from "@stella/contracts/conversation-journal-projection";
import { modelUnavailableIsFinal } from "@stella/contracts/gateway/model-unavailable";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { piUserHidden, type PiSendResult } from "@stella/contracts/pi-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { reactionEntryData, readMessageReaction, splitMessageReplyRefs } from "@stella/contracts/reply-refs";
import { geminiOffersRetry } from "@/features/chat/streaming/stella-provider-error-classifier";
import { localSendOutcome } from "@/features/anonymous-counts/answered-sends";
import { dismissComposerNotice, showComposerNotice, useComposerNotice, type ComposerNoticeAction, type ComposerNoticeKind } from "@/features/chat/composer-notice-store";
import { hasHeldSend } from "@/features/chat/held-send";
import { deriveTurnViewPayloads } from "@/features/chat/lib/derive-turn-resource";
import { onPiChatEvents, piChatSnapshot } from "@/features/chat/pi/pi-chat-store";
import { userMessageEventId } from "@/features/cloud/sent-message-ids";
import { useAwaitingFirstAnswer } from "@/features/welcome/first-run";
import { openModelPickerAt } from "@/global/billing/byok-action";
import { uiState } from "@/platform/ui-state";
import { useT } from "@/shared/i18n";

const NOTICE_PREFIX = "unanswered:";
const dismissedKey = (conversationId: string) => `stella:unanswered-dismissed:${conversationId}`;

type Shown = "nothing" | "error" | "reply";
type Request = { continued: boolean; id: string; originId?: string; text: string; at: number; shown: Shown };

const isTurnNotice = (message: MessageRecord) =>
  message.payload?.source === "cloud-turn-notice" || message.payload?.source === "pi-turn-notice";

const lastRequest = (messages: readonly MessageRecord[]): Request | undefined => {
  let shown: Shown = "nothing";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const { payload } = message;
    const hidden = isUiHiddenChatMessagePayload(payload ?? null);
    if (message.type === "assistant_message" && !hidden) {
      if (!isTurnNotice(message)) shown = "reply";
      else if (shown === "nothing") shown = "error";
      continue;
    }
    if (message.type !== "user_message") continue;
    if (deriveTurnViewPayloads(message.toolEvents).length > 0) shown = "reply";
    if (hidden) continue;
    // Spoken, scheduled and channel messages have their own surfaces for a reply.
    if (!payload || payload.sendFailed || payload.source || message.channelEnvelope) return;
    if (readMessageReaction(payload)) return;
    return {
      id: message._id,
      continued: payload.continuesRun === true,
      ...(typeof payload.originUserMessageId === "string" ? { originId: payload.originUserMessageId } : {}),
      text: typeof payload.text === "string" ? payload.text : "",
      at: message.timestamp,
      shown,
    };
  }
};

type Turn = { requestId: string; usedTools: boolean; wokeSince: boolean; result?: PiSendResult };

/** Null when the turn answered with a reaction; undefined when this computer didn't run it. */
const localTurn = (conversationId: string, request: Request): Turn | null | undefined => {
  const state = piChatSnapshot(conversationId);
  let usedTools = request.continued;
  let wokeSince = false;
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = state.entries[index]!;
    const target = reactionEntryData(entry)?.clientMsgId;
    if (target && (target === request.id || target === request.originId)) return null;
    const message = entry.model?.[0];
    if (entry.kind === "stella.safeguard" || message?.role === "toolResult") usedTools = true;
    else if (message?.role === "assistant") usedTools ||= message.content.some((block) => block.type === "toolCall");
    else if (message?.role === "user" && piUserHidden(message)) wokeSince = true;
    else if (message?.role === "user") {
      if (typeof (entry.data as { journalSeq?: unknown } | undefined)?.journalSeq === "number") return;
      const marked = typeof message.content === "string" ? undefined : message.content.flatMap((part) =>
        (part.type === "text" || part.type === "image") && part.stella?.clientMsgId ? [part.stella.clientMsgId] : [])[0];
      const requestId = state.requestIds[entry.id] ?? marked;
      const sameRow = requestId === request.id || requestId === request.originId ||
        request.id === `pi:${conversationId}:${entry.conversationId}:${entry.id}`;
      return requestId && sameRow ? { requestId, usedTools, wokeSince } : undefined;
    }
  }
};

const journalTurn = (records: readonly JournalRecord[], request: Request): Turn | undefined => {
  const at = records.findLastIndex((record) =>
    record.kind === "message" && record.role === "user" && !record.hidden && userMessageEventId(record) === request.id);
  if (at < 0) return;
  const prompt = records[at]!;
  if (prompt.kind !== "message") return;
  let turnId = nextPiJournalTurn(prompt) ?? prompt.turnId;
  const seq = prompt.seq;
  let usedTools = request.continued;
  let wokeSince = false;
  let result: PiSendResult | undefined;
  for (const record of records.slice(at + 1)) {
    if (record.kind === "message") {
      if (record.turnId === turnId) turnId = nextPiJournalTurn(record) ?? turnId;
      if (record.role === "user") wokeSince = true;
      else if (record.role === "toolResult") usedTools = true;
      else if (!record.hidden && journalRecordReactions(record).some((reaction) => reaction.sequence === seq)) return;
      else if (record.turnId === turnId && !record.hidden && splitMessageReplyRefs(record.payload).text) return;
      else if (Array.isArray(record.payload.content)) {
        usedTools ||= record.payload.content.some((block: { type?: unknown } | null) => block?.type === "toolCall");
      }
    } else if (record.kind === "turn" && record.turnId === turnId && record.phase !== "started") {
      if (record.phase === "canceled" || record.notice || record.stellaLimit || record.safeguard) return;
      result = record.phase === "completed"
        ? { status: "no_reply" }
        : { status: "unanswered", reason: record.phase };
    }
  }
  return result && { requestId: request.id, usedTools, wokeSince, result };
};

type Offer = { title: string; description?: string; kind: ComposerNoticeKind; chooseModel?: true };

const COULDNT_ANSWER: Offer = { title: "chat.providerError.couldntAnswer.title", kind: "retry" };

const offerFor = (result: PiSendResult, shown: Shown, awaitingFirst: boolean): Offer | undefined => {
  if (result.status === "no_reply") return shown === "nothing" || (shown === "error" && awaitingFirst) ? COULDNT_ANSWER : undefined;
  if (result.status !== "unanswered") return;
  if (result.reason === "reset") return;
  if (result.reason === "no_model") {
    return { title: "chat.providerError.noModel.title", description: "chat.providerError.noModel.description", kind: "provider", chooseModel: true };
  }
  if (result.reason === "timeout") return { ...COULDNT_ANSWER, title: "chat.providerError.timeout.title" };
  if (result.reason !== "model_error") return COULDNT_ANSWER;
  // Said in the chat already, and asking again gets the same answer.
  if (modelUnavailableIsFinal(result.detail)) return;
  // A later Gemini turn can stop after thinking or using tools, too. Its chat line explains
  // why; the action here uses Continue instead of resubmitting work if a tool ran.
  if (shown === "reply" || (shown === "error" && !awaitingFirst && !geminiOffersRetry(result.detail))) return;
  const outcome = localSendOutcome(result);
  if (outcome === "technical:network") return { ...COULDNT_ANSWER, title: "chat.providerError.network.title" };
  if (outcome === "technical:timeout") return { ...COULDNT_ANSWER, title: "chat.providerError.timeout.title" };
  return outcome === "no_reply" || outcome.startsWith("technical:") ? COULDNT_ANSWER : undefined;
};

const busyHere = (conversationId: string): boolean => {
  const state = piChatSnapshot(conversationId);
  return state.running || state.queued.length > 0 || state.remote.length > 0 || Boolean(state.retry) ||
    Boolean(state.safeguard) || hasHeldSend();
};

/** Tells the user when a message Stella took ended with nothing to see. It repeats the request only if no tool ran. */
export const useUnansweredRecovery = ({ conversationId, messages, records, localEntryId, helperStartedAt, send }: {
  conversationId: string | null;
  messages: readonly MessageRecord[];
  records: readonly JournalRecord[];
  localEntryId?: number;
  helperStartedAt?: number;
  send: (text: string) => Promise<boolean>;
}) => {
  const awaitingFirst = useAwaitingFirstAnswer();
  const t = useT();
  const dismissed = useRef<string | null>(null);
  const notice = useComposerNotice(conversationId);
  const blocked = notice !== null && !notice.id.startsWith(NOTICE_PREFIX);
  const request = useMemo(() => (conversationId && !blocked ? lastRequest(messages) : undefined), [blocked, conversationId, messages]);
  const turn = useMemo(() => {
    if (!conversationId || !request) return;
    const local = localTurn(conversationId, request);
    if (local === null) return;
    if (!local) return journalTurn(records, request);
    // A durable mirrored completion also covers a missed local settlement or a closed worker.
    if (request.shown === "nothing") {
      const journal = journalTurn(records, request);
      if (journal?.result?.status === "no_reply") {
        return { ...journal, usedTools: local.usedTools || journal.usedTools, wokeSince: local.wokeSince || journal.wokeSince };
      }
    }
    return local;
  }, [conversationId, localEntryId, records, request]);
  const turnKey = turn && JSON.stringify(turn);
  const id = request?.id;
  const text = request?.text;
  const at = request?.at;
  const shown = request?.shown;

  useEffect(() => {
    if (!conversationId || !turnKey || id === undefined || text === undefined || at === undefined || shown === undefined) return;
    if (dismissed.current === id || uiState.getItem(dismissedKey(conversationId)) === id) return;
    const turn = JSON.parse(turnKey) as Turn;
    if (shown === "reply" && turn.wokeSince) return;
    // A helper started for this request still owes its report.
    if (helperStartedAt !== undefined && helperStartedAt >= at && !turn.wokeSince) return;
    const noticeId = `${NOTICE_PREFIX}${id}`;
    let live = true;
    let offered = false;
    const offer = (result: PiSendResult) => {
      const found = offerFor(result, shown, awaitingFirst);
      if (!found || !live || offered || busyHere(conversationId)) return;
      offered = true;
      const again = (): ComposerNoticeAction => {
        // Work may already have been done on the user's behalf, so the request itself is never sent a second time.
        const label = t(turn.usedTools ? "shell.notifications.cutOff.continue" : "common.tryAgain");
        let taken = false;
        return {
          label,
          onClick: () => {
            if (!live || taken || busyHere(conversationId)) return;
            taken = true;
            void send(turn.usedTools ? label : text || label).then((accepted) => {
              if (accepted) return;
              offered = false;
              offer(result);
            });
          },
        };
      };
      showComposerNotice({
        id: noticeId,
        conversationId,
        kind: found.kind,
        title: t(found.title),
        ...(found.description ? { description: t(found.description) } : {}),
        onClose: () => {
          dismissed.current = id;
          uiState.setItem(dismissedKey(conversationId), id);
        },
        action: found.chooseModel
          ? { label: t("chat.providerError.chooseModel"), onClick: () => openModelPickerAt() }
          : again(),
      });
    };
    let stop = () => {};
    if (turn.result) offer(turn.result);
    else {
      stop = onPiChatEvents((batch) => {
        if (batch.conversationId !== conversationId) return;
        for (const event of batch.events) {
          if (event.type === "send_settled" && event.requestId === turn.requestId) offer(event.result);
        }
      });
      // The worker re-emits the durable outcome even if the window missed it or restarted. Never infer failure from elapsed time.
      void window.desktop?.piChat?.request({ op: "sendResult", conversationId, requestId: turn.requestId }).catch(() => undefined);
    }
    return () => {
      live = false;
      stop();
      dismissComposerNotice(noticeId);
    };
  }, [at, awaitingFirst, conversationId, helperStartedAt, id, send, shown, t, text, turnKey]);
};