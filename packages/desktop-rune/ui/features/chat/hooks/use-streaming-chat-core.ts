import { useCallback, useEffect, useRef, useState } from "react";
import { serverNow } from "@stella/contracts/server-clock";
import { chatHead } from "@stella/contracts/chat-head";
import { aliasSentMessageId } from "@/features/cloud/sent-message-ids";
import { sentPlaces } from "@/features/chat/lib/sent-places";
import { getPlatform } from "@/platform/desktop/platform";
import { useChatStore } from "@/context/chat-store-context";
import { getOrCreateDeviceId } from "@/platform/desktop/device-id";
import type { SendMessageArgs } from "../streaming/chat-types";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { resolveComposerContextState } from "../composer-context";
import { buildAllLocalAttachments } from "../streaming/message-context";
import { prepareSentContext, sentMessageContent, shownSentAttachments } from "../lib/sent-message-content";
import { rememberSentAttachmentPreviews } from "@/features/cloud/drive-attachment-previews";
import { useLocalAgentStream } from "../streaming/use-local-agent-stream";
import { acceptedUserMessageIds } from "../lib/accepted-user-message-ids";
import { onPiChatEvents } from "@/features/chat/pi/pi-chat-store";
import { desktopSendOutbox } from "@/features/chat/pi/desktop-send-outbox";
import { showToast } from "@/ui/toast";
import {
  clearHeldSend,
  dismissHeldSendNotice,
  holdSend,
  retryHeldSend,
} from "@/features/chat/held-send";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { carryMessageArrival } from "@/features/chat/lib/message-entry-animation-state";

type UseStreamingChatOptions = {
  conversationId: string | null;
  locale: string;
  notifyTierRestrictedModel?: () => void | Promise<void>;
  persistedMessages: MessageRecord[];
  /**
   * How a message held for a sign-in or an engine is sent again. The shell sends it to whichever
   * chat is open by then (signing in moves the signed-out chat into the account's); without it the
   * retry goes back through this chat.
   */
  retryHeld?: (sent: SendMessageArgs, from: HeldSendOrigin) => Promise<boolean>;
};

/** Where a held message was sent from: its chat, and whether that was before signing in. */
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
  /** The chat's newest record on screen at Send: what was there stays above it. */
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

  // The send was taken under another id (a cloud placement's `dsp:…`). Its bubble keeps the id it
  // showed under: renaming it would remount the row and play its entrance again. The record comes
  // back under the server's id and shows under this one (`aliasSentMessageId`), and keeps the place
  // it was sent at rather than the later one the cloud gives a message it queued behind a turn.
  const sentAfterByIdRef = useRef(new Map<string, number>());
  const reconcileAcceptedUserMessage = useCallback(
    (conversationId: string, optimisticId: string, acceptedId: string) => {
      if (optimisticId === acceptedId) return;
      // The same bubble under its accepted id keeps the arrival it had, so it doesn't animate in again.
      carryMessageArrival(optimisticId, acceptedId);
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
        // Kept in the chat as not sent, with Retry, when the outbox still has it; never just dropped.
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
          title: "Message not delivered",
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

  // Signing in sends a held message once the account's chat is open: the shell starts that retry
  // (`useFullShellChat`), since the chat it was held in is swapped for the account's.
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
      const options: SendMessageArgs = {
        ...sent,
        chatContext: prepareSentContext(sent.chatContext),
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
      const optimisticText = visibleUserMessageText(cleanedText);
      // Only a local chat sends `attachments` as refs; either way the bubble shows every picked preview.
      const shownAttachments = shownSentAttachments(options.chatContext);

      const messageTimestamp = options.sentAt ?? serverNow();
      // A dictation sent before its transcript keeps the place it had at Send (`voiceSends`).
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
        attachments: shownAttachments,
      });

      rememberSentAttachmentPreviews(optimisticUserMessageId, shownAttachments);
      setOptimisticEvents((current) => [...current, optimisticEvent]);
      setPendingUserMessageId(optimisticUserMessageId);
      options.onClear();
      options.onOptimisticStart?.();

      let needsEngine = false;
      try {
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
          // Held as the composer's draft, in whichever chat is open when it goes: editing the draft
          // lets it go, and signing in carries it into the account's chat.
          holdSend({
            conversationId: null,
            draft: sent.text,
            message: { text: sent.text, selectedText: sent.selectedText },
            retry: () =>
              retryHeldRef.current
                ? retryHeldRef.current(sent, { conversationId: resolvedConversationId, signedOut: !heldSignedIn })
                : // With no shell to ask, only back into the chat it was written in.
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
          // Turned down but kept in the chat as not sent, with Retry: it isn't put back in the composer
          // as well (two copies), and the caller treats it as handled.
          if (desktopSendOutbox.shownNotSent(optimisticUserMessageId)) return true;
          clearOptimisticMessage(optimisticUserMessageId);
          options.onRestore?.();
          return false;
        }

        void notifyTierRestrictedModel?.();

        console.log(
          `[stella:trace] sendMessage (steer) | textLength=${cleanedText.length}`,
        );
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
