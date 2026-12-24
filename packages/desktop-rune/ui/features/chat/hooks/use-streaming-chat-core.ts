import { useCallback, useEffect, useRef, useState } from "react";
import { serverNow } from "@stella/contracts/server-clock";
import { translateNow } from "@/shared/i18n";
import { chatHead } from "@stella/contracts/chat-head";
import { aliasSentMessageId } from "@/features/cloud/sent-message-ids";
import { sentPlaces } from "@/features/chat/lib/sent-places";
import { getPlatform } from "@/platform/desktop/platform";
import { useChatStore } from "@/context/chat-store-context";
import { getOrCreateDeviceId } from "@/platform/desktop/device-id";
import { holdSentDraft } from "@/platform/view-state/write-sent";
import type { SendMessageArgs } from "../streaming/chat-types";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { resolveComposerContextState } from "../composer-context";
import {
  buildAllLocalAttachments,
  toDisplayAttachments,
} from "../streaming/message-context";
import { prepareSentContext, sentMessageContent } from "../lib/sent-message-content";
import { typedTextAsPasted } from "@stella/contracts/pasted-text";
import { rememberSentAttachmentPreviews } from "@/features/cloud/drive-attachment-previews";
import { useLocalAgentStream } from "../streaming/use-local-agent-stream";
import { acceptedUserMessageIds } from "../lib/accepted-user-message-ids";
import { onPiChatEvents } from "@/features/chat/pi/pi-chat-store";
import { desktopSendOutbox } from "@/features/chat/pi/desktop-send-outbox";
import { showToast } from "@/kit";
import {
  clearHeldSend,
  dismissHeldSendNotice,
  heldSendSettling,
  holdSend,
  presentHeldSendNotice,
  retryHeldSend,
} from "@/features/chat/held-send";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";

type UseStreamingChatOptions = {
  conversationId: string | null;
  locale: string;
  notifyTierRestrictedModel?: () => void | Promise<void>;
  persistedMessages: MessageRecord[];
  retryHeld?: (sent: SendMessageArgs, from: HeldSendOrigin) => Promise<boolean>;
};

export type HeldSendOrigin = { conversationId: string; signedOut: boolean };

const createLocalMessageId = () => `local-${crypto.randomUUID()}`;

const visibleUserMessageText = (userPrompt: string): string => userPrompt.trim();

const buildOptimisticUserEvent = (args: {
  id: string;
  text: string;
  timestamp: number;
  platform?: string;
  timezone?: string;
  locale?: string;
  metadata?: SendMessageArgs["metadata"];
  attachments: ReturnType<typeof buildAllLocalAttachments>;
  mode?: string;
  sentAfterSequence?: number;
}): EventRecord => ({
  _id: args.id,
  type: "user_message",
  timestamp: args.timestamp,
  payload: {
    text: args.text,
    ...(args.attachments.length ? { attachments: args.attachments } : {}),
    ...(args.platform ? { platform: args.platform } : {}),
    ...(args.timezone ? { timezone: args.timezone } : {}),
    ...(args.locale ? { locale: args.locale } : {}),
    ...(args.metadata ? { metadata: args.metadata } : {}),
    ...(args.mode ? { mode: args.mode } : {}),
    ...(args.sentAfterSequence !== undefined ? { sentAfterSequence: args.sentAfterSequence } : {}),
  },
});

export function useStreamingChatCore({
  conversationId,
  locale,
  notifyTierRestrictedModel,
  persistedMessages,
  retryHeld,
}: UseStreamingChatOptions) {
  const activeConversationId = conversationId;
  const retryHeldRef = useRef(retryHeld);
  retryHeldRef.current = retryHeld;
  const [optimisticEvents, setOptimisticEvents] = useState<EventRecord[]>([]);
  const optimisticEventsRef = useRef(optimisticEvents);
  optimisticEventsRef.current = optimisticEvents;
  const pendingSendRef = useRef<symbol | null>(null);
  const [isSending, setIsSending] = useState(false);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const { isLocalStorage, storageMode } = useChatStore();

  const sentAfterByIdRef = useRef(new Map<string, number>());
  const reconcileAcceptedUserMessage = useCallback(
    (conversationId: string, optimisticId: string, acceptedId: string) => {
      if (optimisticId === acceptedId) return;
      aliasSentMessageId(acceptedId, optimisticId);
      const sentAfterSequence = sentAfterByIdRef.current.get(optimisticId);
      if (sentAfterSequence !== undefined && !sentPlaces.of(conversationId)?.has(optimisticId)) {
        sentPlaces.keep(conversationId, optimisticId, { sequence: sentAfterSequence });
      }
    },
    [],
  );

  const {
    pendingUserMessageId,
    setPendingUserMessageId,
    startStream,
    cancelCurrentStream,
  } = useLocalAgentStream({
    activeConversationId,
    storageMode,
  });

  useEffect(() => {
    pendingSendRef.current = null;
    setIsSending(false);
    setOptimisticEvents([]);
    setPendingUserMessageId(null);
  }, [activeConversationId, setPendingUserMessageId]);

  const clearOptimisticMessage = useCallback(
    (messageId: string) => {
      setOptimisticEvents((current) =>
        current.filter((event) => event._id !== messageId),
      );
      setPendingUserMessageId((current) =>
        current === messageId ? null : current,
      );
    },
    [setPendingUserMessageId],
  );

  useEffect(() => {
    if (!activeConversationId) return;
    return onPiChatEvents(({ conversationId, events }) => {
      if (conversationId !== activeConversationId) return;
      for (const event of events) {
        if (event.type === "send_moved") {
          reconcileAcceptedUserMessage(conversationId, event.requestId, event.userMessageId);
          continue;
        }
        if (event.type !== "send_failed") continue;
        if (desktopSendOutbox.failedLater(event.requestId, event.message)) {
          setPendingUserMessageId((current) =>
            current === event.requestId ? null : current,
          );
        } else if (optimisticEventsRef.current.some((shown) => shown._id === event.requestId)) {
          clearOptimisticMessage(event.requestId);
        } else {
          continue;
        }
        showToast({
          title: translateNow("chat.messageNotDelivered"),
          description: event.message,
          variant: "error",
        });
      }
    });
  }, [
    activeConversationId,
    clearOptimisticMessage,
    reconcileAcceptedUserMessage,
    setPendingUserMessageId,
  ]);

  useEffect(() => {
    if (!pendingUserMessageId) return;

    const hasAssistantReply = persistedMessages.some((message) => {
      if (message.type !== "assistant_message") return false;
      if (!message.payload || typeof message.payload !== "object") return false;
      const payload = message.payload as { userMessageId?: string };
      return payload.userMessageId === pendingUserMessageId;
    });
    if (hasAssistantReply) {
      setPendingUserMessageId(null);
    }
  }, [pendingUserMessageId, persistedMessages, setPendingUserMessageId]);

  const acknowledgeMessages = useCallback((messages: readonly MessageRecord[]) => {
    const persistedIds = acceptedUserMessageIds(messages);
    setOptimisticEvents((current) => {
      const next = current.filter((event) => !persistedIds.has(event._id));
      return next.length === current.length ? current : next;
    });
  }, []);

  useEffect(() => {
    if (optimisticEvents.length > 0) acknowledgeMessages(persistedMessages);
  }, [acknowledgeMessages, optimisticEvents, persistedMessages]);

  const sendMessageRef = useRef<(sent: SendMessageArgs) => Promise<boolean>>(
    async () => false,
  );

  const { hasConnectedAccount } = useAuthSessionState();
  const signedInRef = useRef(hasConnectedAccount);
  signedInRef.current = hasConnectedAccount;
  useEffect(() => {
    const onEngineChange = () => void retryHeldSend({ attempts: 2 });
    window.addEventListener("stella:local-model-preferences-changed", onEngineChange);
    return () =>
      window.removeEventListener("stella:local-model-preferences-changed", onEngineChange);
  }, []);

  const sendMessage = useCallback(
    async (sent: SendMessageArgs) => {
      const asPasted = typedTextAsPasted(sent.text, sent.chatContext?.pastedTexts);
      const options: SendMessageArgs = {
        ...sent,
        ...(asPasted ? { text: asPasted.text } : {}),
        chatContext: prepareSentContext(
          asPasted ? { ...(sent.chatContext ?? { window: null }), pastedTexts: asPasted.pastedTexts } : sent.chatContext,
        ),
      };
      const resolvedConversationId = activeConversationId;
      const cleanedText = options.text.trim();
      const contextState = resolveComposerContextState(
        options.chatContext,
        options.selectedText,
      );

      if (
        !resolvedConversationId ||
        activeConversationIdRef.current !== resolvedConversationId ||
        (!cleanedText && !contextState.hasSubmittableContext)
      ) {
        return false;
      }
      if (pendingSendRef.current) {
        return false;
      }

      const sendAttempt = Symbol("composer-send");
      pendingSendRef.current = sendAttempt;
      setIsSending(true);

      const { attachments, metadata: messageMetadata } = sentMessageContent(
        options.chatContext,
        options.selectedText,
        options.metadata,
        isLocalStorage,
      );
      const platform = getPlatform();
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const requestLocale = locale;
      const optimisticUserMessageId = options.clientMessageId ?? createLocalMessageId();
      const optimisticText = asPasted ? "" : visibleUserMessageText(cleanedText);

      const messageTimestamp = options.sentAt ?? serverNow();
      const sentAfterSequence = chatHead(resolvedConversationId);
      if (sentAfterSequence !== undefined) {
        const sentAfterById = sentAfterByIdRef.current;
        sentAfterById.set(optimisticUserMessageId, sentAfterSequence);
        while (sentAfterById.size > 40) sentAfterById.delete(sentAfterById.keys().next().value!);
      }
      const optimisticEvent = buildOptimisticUserEvent({
        id: optimisticUserMessageId,
        sentAfterSequence,
        text: optimisticText,
        timestamp: messageTimestamp,
        platform,
        timezone,
        locale: requestLocale,
        ...(messageMetadata ? { metadata: messageMetadata } : {}),
        attachments: toDisplayAttachments(attachments),
      });

      rememberSentAttachmentPreviews(
        optimisticUserMessageId,
        toDisplayAttachments(attachments),
      );
      setOptimisticEvents((current) => [...current, optimisticEvent]);
      setPendingUserMessageId(optimisticUserMessageId);

      let needsEngine = false;
      const releaseDraft = holdSentDraft(resolvedConversationId, optimisticUserMessageId);
      try {
        options.onClear({ id: optimisticUserMessageId, text: optimisticText });
        options.onOptimisticStart?.();
        const deviceId = await getOrCreateDeviceId();
        const accepted = await startStream({
          userPrompt: cleanedText,
          selectedText: options.selectedText,
          chatContext: options.chatContext,
          deviceId,
          platform,
          timezone,
          locale: requestLocale,
          ...(messageMetadata ? { messageMetadata } : {}),
          attachments,
          userMessageEventId: optimisticUserMessageId,
          onUserMessageAccepted: (acceptedId: string) =>
            reconcileAcceptedUserMessage(resolvedConversationId, optimisticUserMessageId, acceptedId),
          userMessageTimestamp: messageTimestamp,
          onNeedsEngine: () => {
            needsEngine = true;
          },
        });
        if (!accepted && needsEngine) {
          const heldSignedIn = signedInRef.current;
          if (!heldSignedIn || !heldSendSettling()) presentHeldSendNotice(resolvedConversationId);
          holdSend({
            conversationId: null,
            draft: sent.text,
            message: { text: sent.text, selectedText: sent.selectedText },
            retry: () =>
              retryHeldRef.current
                ? retryHeldRef.current(sent, { conversationId: resolvedConversationId, signedOut: !heldSignedIn })
                :
                  activeConversationIdRef.current === resolvedConversationId
                  ? sendMessageRef.current(sent)
                  : Promise.resolve(false),
          });
          if (signedInRef.current) void retryHeldSend({ attempts: 8, spacingMs: 1500 });
        } else {
          clearHeldSend();
          if (accepted) dismissHeldSendNotice();
        }
        if (!accepted) {
          if (desktopSendOutbox.shownNotSent(optimisticUserMessageId)) return true;
          clearOptimisticMessage(optimisticUserMessageId);
          options.onRestore?.();
          return false;
        }

        void notifyTierRestrictedModel?.();

        return true;
      } catch (error) {
        clearOptimisticMessage(optimisticUserMessageId);
        options.onRestore?.();
        console.error(
          "Failed to prepare local agent chat:",
          error instanceof Error ? error.message : String(error),
        );
        return false;
      } finally {
        releaseDraft();
        if (pendingSendRef.current === sendAttempt) {
          pendingSendRef.current = null;
          setIsSending(false);
        }
      }
    },
    [
      activeConversationId,
      isLocalStorage,
      clearOptimisticMessage,
      notifyTierRestrictedModel,
      startStream,
      reconcileAcceptedUserMessage,
      locale,
      setPendingUserMessageId,
    ],
  );

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  return {
    optimisticEvents,
    acknowledgeMessages,
    isSending,
    pendingUserMessageId,
    sendMessage,
    cancelCurrentStream,
  };
}
