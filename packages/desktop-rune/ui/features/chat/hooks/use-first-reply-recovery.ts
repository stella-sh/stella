import { useEffect, useRef } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type { PiSendResult } from "@stella/contracts/pi-chat";
import { localSendOutcome } from "@/features/anonymous-counts/answered-sends";
import { dismissComposerNotice, showComposerNotice, useComposerNotice } from "@/features/chat/composer-notice-store";
import { hasHeldSend } from "@/features/chat/held-send";
import { onPiChatEvents, piChatSnapshot } from "@/features/chat/pi/pi-chat-store";
import { useAwaitingFirstAnswer } from "@/features/welcome/first-run";
import { useT } from "@/shared/i18n";

const canRetry = (conversationId: string, entryId: number) => {
  const state = piChatSnapshot(conversationId);
  if (state.running || state.queued.length || state.remote.length || state.retry || state.safeguard || hasHeldSend()) return false;
  // Even a silent turn may already have acted on the user's behalf.
  for (let index = state.entries.length - 1; index >= 0; index--) {
    const entry = state.entries[index]!;
    if (entry.id <= entryId) return entry.id === entryId;
    const message = entry.model?.[0];
    if (message?.role === "user" || message?.role === "toolResult" || entry.kind === "stella.safeguard") return false;
    if (message?.role === "assistant" && message.content.some((block) => block.type === "toolCall")) return false;
  }
  return false;
};

const lastRequestText = (messages: readonly MessageRecord[], requestId: string) => {
  const last = messages.findLast(({ type, payload }) => type === "user_message" ||
    (type === "assistant_message" && payload?.source !== "cloud-turn-notice" && payload?.source !== "pi-turn-notice"));
  if (last?.type !== "user_message" || last.payload?.sendFailed) return;
  if (last._id !== requestId && last.payload?.originUserMessageId !== requestId) return;
  return typeof last.payload?.text === "string" ? last.payload.text : undefined;
};

const retryTitle = (result: PiSendResult) => {
  const outcome = localSendOutcome(result);
  if (outcome === "technical:network") return "chat.providerError.network.title";
  if (outcome === "technical:timeout") return "chat.providerError.timeout.title";
  if (outcome === "no_reply" || outcome.startsWith("technical:")) return "chat.providerError.couldntAnswer.title";
};

export const useFirstReplyRecovery = ({ conversationId, messages, entryId, requestId, send }: {
  conversationId: string | null;
  messages: readonly MessageRecord[];
  entryId?: number;
  requestId?: string;
  send: (text: string) => Promise<boolean>;
}) => {
  const awaiting = useAwaitingFirstAnswer();
  const t = useT();
  const dismissed = useRef<string | null>(null);
  const notice = useComposerNotice(conversationId);
  const blocked = notice !== null && notice.kind !== "retry";
  const text = awaiting && conversationId && requestId && !blocked ? lastRequestText(messages, requestId) : undefined;

  useEffect(() => {
    if (!conversationId || !requestId || entryId === undefined || text === undefined || dismissed.current === requestId) return;
    const id = `first-reply:${requestId}`;
    let live = true;
    let offered = false;
    const offer = (title: string) => {
      if (!live || offered || !canRetry(conversationId, entryId)) return;
      offered = true;
      let taken = false;
      showComposerNotice({
        id,
        conversationId,
        kind: "retry",
        title: t(title),
        onClose: () => { dismissed.current = requestId; },
        action: {
          label: t("common.tryAgain"),
          onClick: () => {
            if (!live || taken || !canRetry(conversationId, entryId)) return;
            taken = true;
            void send(text || t("common.tryAgain")).then((accepted) => {
              if (accepted) return;
              offered = false;
              offer(title);
            });
          },
        },
      });
    };
    const stop = onPiChatEvents((batch) => {
      if (batch.conversationId !== conversationId) return;
      for (const event of batch.events) {
        if (event.type !== "send_settled" || event.requestId !== requestId) continue;
        const title = retryTitle(event.result);
        if (title) offer(title);
      }
    });
    // The worker re-emits the durable outcome even if the window missed it or restarted. Never infer failure from elapsed time.
    void window.desktop?.piChat?.request({ op: "sendResult", conversationId, requestId }).catch(() => undefined);
    return () => {
      live = false;
      stop();
      dismissComposerNotice(id);
    };
  }, [conversationId, entryId, requestId, send, t, text]);
};