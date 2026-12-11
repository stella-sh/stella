import { chatHead } from "@stella/contracts/chat-head";
import { serverNow } from "@stella/contracts/server-clock";
import type { DesktopThreadActivityRecord } from "@/features/chat/thread-activity-types";
import { presentStellaProviderError } from "@/features/chat/streaming/stella-provider-error-toast";
import { dismissClaudeLoginHeld, presentClaudeLoginHeld } from "@/features/claude/claude-login-notice";
import { presentAllowanceConnectPlan } from "@/features/chat/connect-plan/connect-plan";
import { notify } from "@/features/notifications/notification-store";
import { translateNow } from "@/shared/i18n/active-translator";
import { desktopSendOutbox, runtimeUnavailable } from "./desktop-send-outbox";
import {
  dismissUsageLimitCard,
  presentUsageLimitPaused,
  presentUsageLimitResumed,
} from "@/features/chat/usage-limit-card";
import { usageLimitNoticeId } from "@stella/contracts/claude-usage-limit";
import { presentSafeguardBlock } from "@/features/chat/safeguard-card";
import {
  classifyStellaProviderError,
  turnErrorCause,
} from "@/features/chat/streaming/stella-provider-error-classifier";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { noteChatEvents, noteSendAccepted } from "@/features/anonymous-counts/answered-sends";
import { noteStellaReply } from "@/features/nudges/usage-nudges-store";
import { isSafeguardBlock, type SafeguardAction } from "@stella/contracts/safeguard-block";
import {
  clearComposerNotices,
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
  type PiChatPlacedResult,
  type PiChatSend,
  type PiChatState,
  type PiChatWatchResult,
} from "@stella/contracts/pi-chat";

type Watched = {
  state: PiChatState;
  watchers: number;
  listeners: Set<() => void>;
  /** Which watch owns `held` and may apply its snapshot; a newer watch, or the last unwatch, moves it on. */
  generation: number;
  held?: PiChatEvent[][];
};

const EMPTY: PiChatState = emptyPiChat();
const watched = new Map<string, Watched>();
let unsubscribeEvents: (() => void) | undefined;

const api = () => (typeof window === "undefined" ? undefined : window.desktop?.piChat);

export const piChatAvailable = (): boolean => api() !== undefined;

const publish = (entry: Watched) => {
  for (const listener of entry.listeners) listener();
};

const entryFor = (conversationId: string): Watched => {
  let entry = watched.get(conversationId);
  if (!entry) {
    entry = { state: EMPTY, watchers: 0, listeners: new Set(), generation: 0 };
    watched.set(conversationId, entry);
  }
  return entry;
};

const attach = (conversationId: string, entry: Watched) => {
  const chat = api();
  if (!chat) return;
  const generation = ++entry.generation;
  const held: PiChatEvent[][] = [];
  entry.held = held;
  void chat.request({ op: "watch", conversationId }).then(
    (result) => {
      if (entry.generation !== generation) return;
      const { snapshot, hasOlder, remote } = result as PiChatWatchResult;
      let state = reducePiChat({ ...entry.state, hasOlder, remote: remote ?? [] }, [snapshot]);
      for (const events of held) state = reducePiChat(state, events);
      entry.held = undefined;
      entry.state = state;
      publish(entry);
    },
    (error: unknown) => {
      if (entry.generation !== generation) return;
      entry.held = undefined;
      entry.state = { ...entry.state, failure: error instanceof Error ? error.message : String(error) };
      publish(entry);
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

const resumeUsageLimit = async (conversationId: string) => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime isn't available.");
  await chat.request({ op: "resumeUsageLimit", conversationId });
};

const presentUsageLimit = (conversationId: string, event: PiChatEvent & { type: "engine_status" }) => {
  if (event.state === "usage-limit") {
    presentUsageLimitPaused(
      conversationId,
      event.paused ?? { reply: true, tasks: 0, ...(event.until !== undefined ? { until: event.until } : {}) },
      () => resumeUsageLimit(conversationId),
    );
    return;
  }
  if (event.state !== "usage-limit-end") return;
  if (event.resumed) presentUsageLimitResumed(conversationId);
  else dismissUsageLimitCard(conversationId);
};

const resolveSafeguard = async (conversationId: string, action: SafeguardAction) => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime isn't available.");
  await chat.request({ op: "safeguard", conversationId, action });
};

// Continuing is the person's call: the cut-off text stays as it is, and nothing is sent until they ask.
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

// `retrying`: the runtime already said it will ask again, so the failed attempt that ends next
// isn't where the turn stops; only the last attempt's failure is shown.
const presentEvents = (conversationId: string, events: readonly PiChatEvent[], retrying: boolean) => {
  for (const event of events) {
    if (event.type === "auto_retry_start") {
      retrying = true;
      dismissComposerNotice(providerErrorNoticeId(conversationId));
      continue;
    }
    if (event.type === "model_picked") {
      // The runtime saved the pick; the pickers and the account's model re-read it.
      window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
      continue;
    }
    if (event.type === "safeguard") {
      presentSafeguardBlock(conversationId, event.notice, (action) => resolveSafeguard(conversationId, action));
      continue;
    }
    if (event.type === "engine_status" && (event.state === "usage-limit" || event.state === "usage-limit-end")) {
      // Counted once, on the computer whose engine was paused: every open desktop shows the pause.
      if (event.state === "usage-limit" && event.here) recordAnonymousCount({ type: "turn_error", kind: "usage-limit-paused" });
      presentUsageLimit(conversationId, event);
      continue;
    }
    if (event.type === "engine_status" && event.state === "login-required") {
      recordAnonymousCount({ type: "turn_error", kind: "login-required" });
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
      // Counted where the turn ends: an attempt the runtime asks again isn't a failed turn.
      if (!askingAgain) {
        recordAnonymousCount({
          type: "turn_error",
          kind: classifyStellaProviderError(message.errorMessage ?? null).kind,
          cause: turnErrorCause(message.errorMessage ?? null),
        });
      }
      if (!askingAgain && !presentAllowanceConnectPlan(message.errorMessage ?? null, conversationId)) {
        presentStellaProviderError(message.errorMessage ?? null, {
          conversationId,
          noticeId: providerErrorNoticeId(conversationId),
        });
      }
    } else if (message.stopReason !== "aborted") {
      if (message.stopReason === "stop") noteStellaReply();
      clearStaleNotices(conversationId, { keepVoiceFailure: true });
      if (message.stopReason === "length") presentCutOff(conversationId);
    }
  }
};

const changesWhatShows = (event: PiChatEvent) => event.type !== "message_update" && event.type !== "agents_changed";

let runtimeReady = true;

const listen = () => {
  if (unsubscribeEvents) return;
  unsubscribeEvents = api()?.onEvents(({ conversationId, events }) => {
    // A send the runtime took but couldn't run comes back as not sent, whichever chat is open.
    for (const event of events) {
      if (event.type === "send_failed") desktopSendOutbox.failedLater(event.requestId, event.message);
    }
    const entry = watched.get(conversationId);
    if (!entry || entry.watchers === 0) return;
    presentEvents(conversationId, events, entry.state.retry !== undefined);
    if (entry.held) {
      entry.held.push(events);
      noteChatEvents(conversationId, events, entry.state.entries);
      return;
    }
    entry.state = reducePiChat(entry.state, events);
    noteChatEvents(conversationId, events, entry.state.entries);
    if (events.some(changesWhatShows)) publish(entry);
  });
  window.desktop?.agent?.onAvailability?.((snapshot) => {
    const ready = snapshot.connected && snapshot.ready;
    if (ready && !runtimeReady) {
      desktopSendOutbox.wake();
      for (const [conversationId, entry] of watched) {
        if (entry.watchers === 0) continue;
        void api()
          ?.request({ op: "unwatch", conversationId })
          .catch(() => undefined)
          .then(() => attach(conversationId, entry));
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
    void chat.request({ op: "unwatch", conversationId }).catch(() => undefined);
  };
};

export const subscribePiChat = (conversationId: string, listener: () => void): (() => void) => {
  const entry = entryFor(conversationId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
};

export const piChatSnapshot = (conversationId: string | null): PiChatState =>
  (conversationId ? watched.get(conversationId)?.state : undefined) ?? EMPTY;

export const submitPiChat = async (
  conversationId: string,
  requestId: string,
  text: string,
  send?: PiChatSend,
  /** When Send was pressed, if that was before now (a sent dictation, once its transcript is in). */
  sentAt?: number,
): Promise<PiChatPlacedResult["placed"] | undefined> => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime is not available.");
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
  if (desktopSendOutbox.behind(conversationId, requestId)) {
    void desktopSendOutbox.flush(conversationId);
    if (kept) return undefined;
    // An earlier message to this chat is still waiting, and this one couldn't be saved to wait
    // behind it (storage full, say): sending it now would put it first. It stays in the composer.
    throw new Error("Couldn't hold this message behind the one before it. Send it again in a moment.");
  }
  desktopSendOutbox.claim(requestId);
  // Whatever this offer's outcome, the chat's queue goes on after it, unless the runtime went away:
  // then the outbox's retry owns the queue.
  let parked = false;
  try {
    const result = await chat.request({ op: "submit", conversationId, requestId, text, ...(send ? { send } : {}) });
    noteSendAccepted(requestId);
    desktopSendOutbox.taken(requestId);
    return (result as Partial<PiChatPlacedResult> | undefined)?.placed;
  } catch (error) {
    if (kept && runtimeUnavailable(error)) {
      parked = true;
      desktopSendOutbox.later();
      return undefined;
    }
    // Already shown as not sent while it hung: the row keeps its Retry instead of vanishing.
    if (kept && desktopSendOutbox.shownNotSent(requestId)) return undefined;
    // Turned down: it stays in the chat as not sent, with Retry, rather than vanishing with a toast.
    if (kept) desktopSendOutbox.fail(requestId, error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    desktopSendOutbox.release(requestId);
    if (!parked) queueMicrotask(() => void desktopSendOutbox.flush(conversationId));
  }
};

// A send offered before without an answer (the runtime restarted mid-request, say) is looked up by its
// request id before it is offered again, so a reply lost on the way doesn't become a second turn. One a
// Retry gave a fresh id is looked up under every id it went out under before.
desktopSendOutbox.setRecheck(async (entry) => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime is not available.");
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

desktopSendOutbox.setDeliver(async (entry) => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime is not available.");
  await chat.request({
    op: "submit",
    conversationId: entry.conversationId,
    requestId: entry.requestId,
    text: entry.text,
    ...(entry.send ? { send: entry.send } : {}),
  });
  noteSendAccepted(entry.requestId);
});

export const importLocalPiChat = async (conversationId: string, fromConversationId: string): Promise<number> => {
  const chat = api();
  if (!chat) throw new Error("Stella's runtime is not available.");
  const result = (await chat.request({ op: "importLocal", conversationId, fromConversationId })) as
    | { imported?: number }
    | undefined;
  return result?.imported ?? 0;
};

// Null when Stella's runtime isn't reachable yet, so the caller can try again.
export const seedPiChatWelcome = async (conversationId: string): Promise<boolean | null> => {
  const chat = api();
  if (!chat) return null;
  // The stella.sh guide this install came from, when there is one, shapes the welcome.
  const guide = await window.desktop?.system?.getInstallGuide?.().catch(() => null);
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
      ...(agent.status === "waiting" ? { waitingFor: agent.waitingFor?.trim() || "a message" } : {}),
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
