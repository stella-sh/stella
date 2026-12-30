import { detectLlmRouteFailureKind } from "@stella/contracts/llm-route-failure";
import { modelUnavailableIsFinal, modelUnavailableNamesModel } from "@stella/contracts/gateway/model-unavailable";
import { splitMessageReplyRefs } from "@stella/contracts/reply-refs";
import { chatHead } from "@stella/contracts/chat-head";
import { serverNow } from "@stella/contracts/server-clock";
import type { DesktopThreadActivityRecord } from "@/features/chat/thread-activity-types";
import { presentStellaProviderError } from "@/features/chat/streaming/stella-provider-error-toast";
import { dismissClaudeLoginHeld, presentClaudeLoginHeld } from "@/features/claude/claude-login-notice";
import { presentAllowanceConnectPlan } from "@/features/chat/connect-plan/connect-plan";
import { notify } from "@/features/notifications/notification-store";
import { translateNow } from "@/shared/i18n/active-translator";
import { desktopSendOutbox, runtimeUnavailable, type QueuedSend, type SendHolder } from "./desktop-send-outbox";
import { writeSent } from "@/platform/view-state/write-sent";
import {
  dismissUsageLimitCard,
  presentUsageLimitPaused,
  presentUsageLimitResumed,
} from "@/features/chat/usage-limit-card";
import { usageLimitNoticeId, type UsageLimitChoice } from "@stella/contracts/claude-usage-limit";
import { presentSafeguardBlock } from "@/features/chat/safeguard-card";
import {
  classifyStellaProviderError,
  geminiOffersRetry,
  heldTurnCause,
  turnErrorCause,
} from "@/features/chat/streaming/stella-provider-error-classifier";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { noteChatEvents, resumeLocalSends, submitFromHere } from "@/features/anonymous-counts/answered-sends";
import { noteStellaReply } from "@/features/nudges/usage-nudges-store";
import { firstAnswerPending, noteFirstAnswer } from "@/features/welcome/first-run";
import { isSafeguardBlock, type SafeguardAction } from "@stella/contracts/safeguard-block";
import {
  clearComposerNotices,
  hasComposerNoticeSurface,
  dismissComposerNotice,
  showComposerNotice,
  VOICE_FAILURE_NOTICE_ID,
} from "@/features/chat/composer-notice-store";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import {
  emptyPiChat,
  reducePiChat,
  type PiChatAgentsResult,
  type PiChatEvent,
  type PiChatEventsPayload,
  type PiChatImportLocalResult,
  type PiChatPlacedResult,
  type PiChatSend,
  type PiChatSendStatus,
  type PiChatState,
  type PiChatWatchResult,
} from "@stella/contracts/pi-chat";

type Watched = {
  state: PiChatState;
  watchers: number;
  listeners: Set<() => void>;
  generation: number;
  held?: PiChatEvent[][];
  // Whether the runtime counts a watch of ours. Only a watch it took is ours to give back: an unwatch for one that
  // failed would end another watcher's (the voice feed's) instead.
  acquired: boolean;
  retry?: { timer: ReturnType<typeof setTimeout>; delayMs: number };
};

const WATCH_RETRY_FIRST_MS = 500;
const WATCH_RETRY_MAX_MS = 15_000;

const EMPTY: PiChatState = emptyPiChat();
const watched = new Map<string, Watched>();
let unsubscribeEvents: (() => void) | undefined;

const api = () => (typeof window === "undefined" ? undefined : window.desktop?.piChat);

export const piChatAvailable = (): boolean => api() !== undefined;

const publish = (entry: Watched) => {
  for (const listener of entry.listeners) listener();
};

const LATEST_ENTRY_MARKS = 64;
const latestEntryMarks = new Map<string, number>();

const latestEntryId = (state: PiChatState): number | undefined => {
  let latest: number | undefined;
  for (const entry of state.entries) if (latest === undefined || entry.id > latest) latest = entry.id;
  return latest;
};

const releaseIfIdle = (conversationId: string, entry: Watched) => {
  if (entry.watchers > 0 || entry.listeners.size > 0 || watched.get(conversationId) !== entry) return;
  entry.generation += 1;
  entry.held = undefined;
  watched.delete(conversationId);
  const latest = latestEntryId(entry.state);
  latestEntryMarks.delete(conversationId);
  if (latest === undefined) return;
  latestEntryMarks.set(conversationId, latest);
  if (latestEntryMarks.size > LATEST_ENTRY_MARKS) latestEntryMarks.delete(latestEntryMarks.keys().next().value!);
};

const entryFor = (conversationId: string): Watched => {
  let entry = watched.get(conversationId);
  if (!entry) {
    entry = { state: EMPTY, watchers: 0, listeners: new Set(), generation: 0, acquired: false };
    watched.set(conversationId, entry);
  }
  return entry;
};

const stopRetry = (entry: Watched) => {
  if (entry.retry) clearTimeout(entry.retry.timer);
  entry.retry = undefined;
};

const release = (conversationId: string, entry: Watched): Promise<unknown> => {
  if (!entry.acquired) return Promise.resolve();
  entry.acquired = false;
  return api()?.request({ op: "unwatch", conversationId }).catch(() => undefined) ?? Promise.resolve();
};

const attach = (conversationId: string, entry: Watched) => {
  const chat = api();
  if (!chat) return;
  if (entry.retry) clearTimeout(entry.retry.timer);
  const generation = ++entry.generation;
  const held: PiChatEvent[][] = [];
  entry.held = held;
  void chat.request({ op: "watch", conversationId }).then(
    (result) => {
      if (entry.generation !== generation || entry.watchers === 0) {
        // Superseded or left while it was on its way: the runtime still counted it.
        void chat.request({ op: "unwatch", conversationId }).catch(() => undefined);
        return;
      }
      entry.acquired = true;
      const { snapshot, hasOlder, remote } = result as PiChatWatchResult;
      let state = reducePiChat({ ...entry.state, hasOlder, remote: remote ?? [] }, [snapshot]);
      for (const events of held) state = reducePiChat(state, events);
      entry.held = undefined;
      entry.retry = undefined;
      entry.state = state;
      void resumeLocalSends(conversationId, state.entries);
      publish(entry);
    },
    (error: unknown) => {
      if (entry.generation !== generation) return;
      entry.held = undefined;
      entry.state = { ...entry.state, failure: error instanceof Error ? error.message : String(error) };
      publish(entry);
      // Nothing reaches this window for a chat it isn't watching: runs, replies and tools would all go unseen while
      // the chat stays open (the working indicator then ends when the send is placed). Keep asking until it's watched.
      if (entry.watchers === 0) return;
      const delayMs = entry.retry ? Math.min(entry.retry.delayMs * 2, WATCH_RETRY_MAX_MS) : WATCH_RETRY_FIRST_MS;
      entry.retry = {
        delayMs,
        timer: setTimeout(() => {
          if (entry.generation === generation && entry.watchers > 0) attach(conversationId, entry);
        }, delayMs),
      };
    },
  );
};

const clearStaleNotices = (
  conversationId: string,
  options: { keepVoiceFailure?: boolean } = {},
) => {
  const usageLimit = usageLimitNoticeId(conversationId);
  clearComposerNotices(
    conversationId,
    (notice) =>
      notice.id === usageLimit ||
      (options.keepVoiceFailure === true &&
        notice.id === VOICE_FAILURE_NOTICE_ID),
  );
};

export const PI_RUNTIME_MISSING = "Stella's runtime isn't available.";
export const PI_RUNTIME_UNAVAILABLE = "Stella's runtime is not available.";
export const PI_SEND_HOLD_FAILED = "Couldn't hold this message behind the one before it. Send it again in a moment.";

const resumeUsageLimit = async (conversationId: string, choice?: UsageLimitChoice) => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_MISSING);
  await chat.request({ op: "resumeUsageLimit", conversationId, ...(choice ? { choice } : {}) });
};

const presentUsageLimit = (conversationId: string, event: PiChatEvent & { type: "engine_status" }) => {
  if (event.state === "usage-limit") {
    presentUsageLimitPaused(
      conversationId,
      event.paused ?? { reply: true, tasks: 0, ...(event.until !== undefined ? { until: event.until } : {}) },
      (choice) => resumeUsageLimit(conversationId, choice),
    );
    return;
  }
  if (event.state !== "usage-limit-end") return;
  if (event.resumed) presentUsageLimitResumed(conversationId);
  else dismissUsageLimitCard(conversationId);
};

const resolveSafeguard = async (conversationId: string, action: SafeguardAction) => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_MISSING);
  await chat.request({ op: "safeguard", conversationId, action });
};

const presentCutOff = (conversationId: string) => {
  const id = `cut-off:${conversationId}`;
  const label = translateNow("shell.notifications.cutOff.continue");
  showComposerNotice({
    id,
    conversationId,
    kind: "limit",
    title: translateNow("shell.notifications.cutOff.title"),
    action: {
      label,
      onClick: () => {
        dismissComposerNotice(id);
        window.dispatchEvent(
          new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text: label } }),
        );
      },
    },
  });
};

const providerErrorNoticeId = (conversationId: string) => `provider-error:${conversationId}`;

const presentEvents = (conversationId: string, events: readonly PiChatEvent[], retrying: boolean) => {
  for (const event of events) {
    if (event.type === "auto_retry_start") {
      retrying = true;
      dismissComposerNotice(providerErrorNoticeId(conversationId));
      continue;
    }
    if (event.type === "model_picked") {
      window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
      continue;
    }
    if (event.type === "safeguard") {
      presentSafeguardBlock(conversationId, event.notice, (action) => resolveSafeguard(conversationId, action));
      continue;
    }
    if (event.type === "engine_status" && (event.state === "usage-limit" || event.state === "usage-limit-end")) {
      if (event.state === "usage-limit" && event.here) recordAnonymousCount({ type: "turn_error", kind: "usage-limit-paused", cause: heldTurnCause("usage-limit") });
      presentUsageLimit(conversationId, event);
      continue;
    }
    if (event.type === "engine_status" && event.state === "login-required") {
      recordAnonymousCount({ type: "turn_error", kind: "login-required", cause: heldTurnCause("login-required", event.cause) });
      presentClaudeLoginHeld(conversationId, event.email, event.cause);
      continue;
    }
    if (event.type === "engine_status" && event.state === "login-required-end") {
      dismissClaudeLoginHeld(conversationId);
      continue;
    }
    if (event.type === "engine_status" && event.state === "model-fallback") {
      notify({
        id: `model-fallback:${conversationId}`,
        kind: "info",
        title: translateNow("shell.notifications.fallbackModel.title"),
        detail: event.text || translateNow("shell.notifications.fallbackModel.description"),
      });
      continue;
    }
    if (event.type !== "message_end" || event.entry.kind !== "pi.assistant") continue;
    const askingAgain = retrying;
    retrying = false;
    const message = event.entry.model?.[0];
    if (message?.role !== "assistant") continue;
    if (isSafeguardBlock(message)) continue;
    if (message.stopReason === "error") {
      if (!askingAgain) {
        const { kind, detail } = classifyStellaProviderError(message.errorMessage);
        if (!(event.entry.data as { mirroredDesktop?: boolean } | undefined)?.mirroredDesktop) {
          recordAnonymousCount({
            type: "turn_error",
            kind,
            cause: turnErrorCause(message.errorMessage ?? null),
          });
        }
        if (presentAllowanceConnectPlan(message.errorMessage ?? null, conversationId)) continue;
        // The chat's own line already says it, a retry can't change it and there is nothing else to offer.
        if (kind === "model-unavailable" && modelUnavailableIsFinal(message.errorMessage)) continue;
        const retryInChat = kind === "network" || kind === "timeout" || kind === "service-unavailable" ||
          (kind === "unknown" && !detectLlmRouteFailureKind(message.errorMessage ?? "")) ||
          (kind === "model-unavailable" && !modelUnavailableNamesModel(detail));
        if (retryInChat && (firstAnswerPending() || geminiOffersRetry(message.errorMessage)) && hasComposerNoticeSurface()) continue;
        presentStellaProviderError(message.errorMessage ?? null, {
          conversationId,
          noticeId: providerErrorNoticeId(conversationId),
        });
      }
    } else if (message.stopReason !== "aborted") {
      if ((message.stopReason === "stop" || message.stopReason === "length") && !message.stella?.hidden &&
          !("welcome" in message) && !("reminder" in message) && !("viewRestore" in message) && splitMessageReplyRefs(message).text) {
        noteStellaReply();
        noteFirstAnswer();
      }
      clearStaleNotices(conversationId, { keepVoiceFailure: true });
      if (message.stopReason === "length") presentCutOff(conversationId);
    }
  }
};

const changesWhatShows = (event: PiChatEvent) => event.type !== "message_update" && event.type !== "agents_changed" && event.type !== "send_settled";

let runtimeReady = true;

const ANSWERS_SEND = new Set<PiChatEvent["type"]>([
  "submission",
  "run_end",
  "send_moved",
  "snapshot",
  "journal",
  "entry_appended",
  "message_end",
]);

const mayAnswerSend = (event: PiChatEvent) => ANSWERS_SEND.has(event.type);

const holderOf = (result: unknown): SendHolder => {
  const placed = (result as Partial<PiChatPlacedResult> | undefined)?.placed;
  if (!placed) return {};
  return {
    ...(placed.runId.startsWith("placed:") ? { dispatchId: placed.runId.slice("placed:".length) } : {}),
    userMessageId: placed.userMessageId,
  };
};

const listen = () => {
  if (unsubscribeEvents) return;
  unsubscribeEvents = api()?.onEvents(({ conversationId, events }) => {
    noteChatEvents(conversationId, events);
    for (const event of events) {
      if (event.type === "send_failed") desktopSendOutbox.failedLater(event.requestId, event.message);
    }
    if (events.some(mayAnswerSend)) desktopSendOutbox.observed(conversationId);
    const entry = watched.get(conversationId);
    if (!entry || entry.watchers === 0) return;
    presentEvents(conversationId, events, entry.state.retry !== undefined);
    if (entry.held) {
      entry.held.push(events);
      return;
    }
    entry.state = reducePiChat(entry.state, events);
    if (events.some(changesWhatShows)) publish(entry);
  });
  window.desktop?.agent?.onAvailability?.((snapshot) => {
    const ready = snapshot.connected && snapshot.ready;
    if (ready && !runtimeReady) {
      desktopSendOutbox.wake();
      for (const [conversationId, entry] of watched) {
        if (entry.watchers === 0) continue;
        const generation = ++entry.generation;
        stopRetry(entry);
        entry.held = undefined;
        void release(conversationId, entry).then(() => {
          if (entry.generation === generation && entry.watchers > 0) attach(conversationId, entry);
        });
      }
    }
    runtimeReady = ready;
  });
};

export const watchPiChat = (conversationId: string): (() => void) => {
  const chat = api();
  if (!chat) return () => {};
  listen();
  const entry = entryFor(conversationId);
  entry.watchers += 1;
  if (entry.watchers === 1) attach(conversationId, entry);
  return () => {
    entry.watchers -= 1;
    if (entry.watchers > 0) return;
    entry.generation += 1;
    entry.held = undefined;
    stopRetry(entry);
    void release(conversationId, entry);
    releaseIfIdle(conversationId, entry);
  };
};

export const subscribePiChat = (conversationId: string, listener: () => void): (() => void) => {
  const entry = entryFor(conversationId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    releaseIfIdle(conversationId, entry);
  };
};

export const piChatSnapshot = (conversationId: string | null): PiChatState =>
  (conversationId ? watched.get(conversationId)?.state : undefined) ?? EMPTY;

export const piChatLatestEntryId = (conversationId: string): number | undefined => {
  const entry = watched.get(conversationId);
  return entry ? latestEntryId(entry.state) : latestEntryMarks.get(conversationId);
};

export const submitPiChat = async (
  conversationId: string,
  requestId: string,
  text: string,
  send?: PiChatSend,
  sentAt?: number,
): Promise<PiChatPlacedResult["placed"] | undefined> => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_UNAVAILABLE);
  clearStaleNotices(conversationId);
  const sentAfterSequence = chatHead(conversationId);
  const kept = desktopSendOutbox.keep({
    conversationId,
    requestId,
    text,
    ...(send ? { send } : {}),
    ...(sentAfterSequence !== undefined ? { sentAfterSequence } : {}),
    createdAtMs: sentAt ?? serverNow(),
  });
  if (kept) writeSent(conversationId, requestId);
  if (desktopSendOutbox.behind(conversationId, requestId)) {
    void desktopSendOutbox.flush(conversationId);
    if (kept) return undefined;
    throw new Error(PI_SEND_HOLD_FAILED);
  }
  desktopSendOutbox.claim(requestId);
  let parked = false;
  try {
    listen();
    const result = await submitFromHere(conversationId, requestId, () =>
      chat.request({ op: "submit", conversationId, requestId, text, ...(send ? { send } : {}) }),
    );
    desktopSendOutbox.taken(requestId, holderOf(result));
    return (result as Partial<PiChatPlacedResult> | undefined)?.placed;
  } catch (error) {
    if (kept && runtimeUnavailable(error)) {
      parked = true;
      desktopSendOutbox.later();
      return undefined;
    }
    if (kept && desktopSendOutbox.shownNotSent(requestId)) return undefined;
    if (kept) desktopSendOutbox.fail(requestId, error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    desktopSendOutbox.release(requestId);
    if (!parked) queueMicrotask(() => void desktopSendOutbox.flush(conversationId));
  }
};

desktopSendOutbox.setRecheck(async (entry) => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_UNAVAILABLE);
  for (const requestId of [...(entry.predecessors ?? []), entry.requestId]) {
    const result = (await chat.request({
      op: "journaled",
      conversationId: entry.conversationId,
      requestId,
    })) as { journaled?: unknown } | undefined;
    if (result?.journaled === true) return true;
  }
  return false;
});

const askSend = async (op: "sendStatus" | "sendFence", entry: QueuedSend, wake = true): Promise<PiChatSendStatus> => {
  const chat = api();
  if (!chat) return { status: "unknown" };
  const answer = (await chat.request({
    op,
    conversationId: entry.conversationId,
    requestId: entry.requestId,
    ...(entry.taken?.dispatchId ? { dispatchId: entry.taken.dispatchId } : {}),
    ...(op === "sendStatus" && !wake ? { wake: false } : {}),
  })) as PiChatSendStatus | undefined;
  return answer?.status ? answer : { status: "unknown" };
};

desktopSendOutbox.setStatus(async (entry, wake) => await askSend("sendStatus", entry, wake));
desktopSendOutbox.setFence(async (entry) => await askSend("sendFence", entry));

desktopSendOutbox.setDeliver(async (entry) => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_UNAVAILABLE);
  listen();
  const result = await submitFromHere(entry.conversationId, entry.requestId, () => chat.request({
    op: "submit",
    conversationId: entry.conversationId,
    requestId: entry.requestId,
    text: entry.text,
    ...(entry.send ? { send: entry.send } : {}),
  }), entry.predecessors?.[0]);
  return holderOf(result);
});

const IMPORT_ANSWER_CHECK_MS = 1_000;

/** Copies the chat, then the reply it was still writing. "kept" when it belongs to another server and stays here, null
 * when `wanted` ended first. */
export const importLocalPiChat = async (
  conversationId: string,
  fromConversationId: string,
  wanted: () => boolean,
): Promise<number | "kept" | null> => {
  const chat = api();
  if (!chat) throw new Error(PI_RUNTIME_UNAVAILABLE);
  while (wanted()) {
    const result = (await chat.request({ op: "importLocal", conversationId, fromConversationId })) as
      | Partial<PiChatImportLocalResult>
      | undefined;
    if (!wanted()) return null;
    if (result?.kept) return "kept";
    if (!result?.answering) return result?.imported ?? 0;
    await new Promise((resolve) => setTimeout(resolve, IMPORT_ANSWER_CHECK_MS));
  }
  return null;
};

export const seedPiChatWelcome = async (conversationId: string): Promise<boolean | null> => {
  const chat = api();
  if (!chat) return null;
  // A slow download lookup mustn't leave chat empty. The welcome picks up a late task while still unsent.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const guide = await Promise.race([
    window.desktop?.system?.getInstallGuide?.().catch(() => null),
    new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), 1_200); }),
  ]);
  clearTimeout(timeout);
  const result = (await chat.request({ op: "welcome", conversationId, ...(guide ? { guide } : {}) })) as
    | { seeded?: boolean }
    | undefined;
  return result?.seeded === true;
};

export const abortPiChat = (conversationId: string): void => {
  const dispatchIds = (watched.get(conversationId)?.state.remote ?? []).flatMap((turn) =>
    turn.clientMsgId ? [turn.clientMsgId] : [],
  );
  void api()
    ?.request({ op: "abort", conversationId, ...(dispatchIds.length > 0 ? { dispatchIds } : {}) })
    .catch(() => undefined);
};

export const piChatAgents = async (conversationId: string): Promise<DesktopThreadActivityRecord[]> => {
  const chat = api();
  if (!chat) return [];
  const { agents } = (await chat.request({ op: "agents", conversationId })) as PiChatAgentsResult;
  return agents.map((agent) => {
    const latest = agent.assistantMessages[agent.assistantMessages.length - 1];
    return {
      source: "stella",
      pi: true,
      threadId: agent.threadId,
      conversationId,
      agentType: "general",
      description: agent.description,
      status: agent.agentStatus === "canceled" ? "canceled" : agent.status === "waiting" ? "running" : agent.status,
      ...(agent.status === "waiting" ? { waitingFor: agent.waitingFor?.trim() || translateNow("app.chat.activity.aMessage"), ...(agent.wakers ? { wakers: agent.wakers } : {}) } : {}),
      ...(agent.status === "running" && agent.helperAtWork ? { helperAtWork: agent.helperAtWork } : {}),
      ...(agent.status === "running" && agent.paused ? { paused: agent.paused } : {}),
      ...(agent.status === "running" && agent.longCall ? { longCall: agent.longCall } : {}),
      startedAt: agent.startedAt,
      updatedAt: agent.updatedAt,
      ...(agent.status === "running" || agent.status === "waiting" ? {} : { completedAt: agent.updatedAt }),
      ...(agent.status === "completed" && latest ? { result: latest } : {}),
      ...(agent.error ? { error: agent.error } : {}),
      assistantMessages: agent.assistantMessages,
      assistantMessagesUpdatedAt: agent.updatedAt,
    };
  });
};

export const onPiChatEvents = (listener: (payload: PiChatEventsPayload) => void): (() => void) =>
  api()?.onEvents(listener) ?? (() => {});
