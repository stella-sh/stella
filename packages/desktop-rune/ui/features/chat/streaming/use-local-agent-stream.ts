import { useCallback, useEffect, useRef, useState } from "react";
import { showToast } from "@/kit";
import { resolveAgentNotReadyToast } from "./agent-stream-errors";
import {
  isStellaLimitOrAuthReason,
  resolveStellaProviderErrorToast,
} from "./stella-provider-error-toast";
import {
  classifyStellaProviderError,
  turnErrorCause,
} from "./stella-provider-error-classifier";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { abortPiChat, submitPiChat } from "@/features/chat/pi/pi-chat-store";
import { desktopSendOutbox } from "@/features/chat/pi/desktop-send-outbox";
import {
  isRetryingHeldSend,
  needsEngineToSend,
  presentHeldSendNotice,
} from "@/features/chat/held-send";
import { chatSendContext } from "@stella/contracts/pi-chat";
import type { ChatContext } from "@/shared/types/desktop";
import type { AttachmentRef } from "./chat-types";

type StartChatAttachment = {
  url: string;
  mimeType?: string;
  name?: string;
  previewUrl?: string;
  kind?: AttachmentRef["kind"];
  size?: number;
  path?: string;
};

const attachmentsForStartChat = (
  attachments: AttachmentRef[] | undefined,
): StartChatAttachment[] | undefined => {
  if (!attachments?.length) return undefined;
  const mapped = attachments
    .filter(
      (a): a is AttachmentRef & { url: string } =>
        typeof a.url === "string" && a.url.length > 0,
    )
    .map((a) => {
      const item: StartChatAttachment = { url: a.url };
      if (a.mimeType) item.mimeType = a.mimeType;
      if (a.name) item.name = a.name;
      if (a.previewUrl) item.previewUrl = a.previewUrl;
      if (a.kind) item.kind = a.kind;
      if (typeof a.size === "number") item.size = a.size;
      if (a.path) item.path = a.path;
      return item;
    });
  return mapped.length ? mapped : undefined;
};

export type LocalAgentStartArgs = {
  userPrompt: string;
  selectedText?: string | null;
  chatContext?: ChatContext | null;
  deviceId?: string;
  platform?: string;
  timezone?: string;
  locale?: string;
  mode?: string;
  messageMetadata?: Record<string, unknown>;
  attachments?: AttachmentRef[];
  userMessageEventId?: string;
  userMessageTimestamp?: number;
  onUserMessageAccepted?: (userMessageId: string) => void;
  onStartFailed?: () => void;
  onNeedsEngine?: () => void;
};

type LocalAgentStreamOptions = {
  activeConversationId: string | null;
  storageMode?: "cloud" | "local";
};

export function useLocalAgentStream({
  activeConversationId,
  storageMode,
}: LocalAgentStreamOptions) {
  const [pendingUserMessageId, setPendingUserMessageId] = useState<
    string | null
  >(null);
  const startAttemptRef = useRef(0);
  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setPendingUserMessageId(null);
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [activeConversationId]);
  const startStream = useCallback(
    async (args: LocalAgentStartArgs): Promise<boolean> => {
      if (!activeConversationId || !window.desktop) {
        args.onStartFailed?.();
        return false;
      }
      if (args.userMessageEventId && args.mode !== "follow_up") {
        setPendingUserMessageId(args.userMessageEventId);
      }
      const attemptId = ++startAttemptRef.current;
      const requestId = args.userMessageEventId || crypto.randomUUID();
      const startChatAttachments = attachmentsForStartChat(args.attachments);
      const startChatContext = args.chatContext
        ? chatSendContext(args.chatContext)
        : args.chatContext;
      try {
        await Promise.resolve();
        if (attemptId !== startAttemptRef.current) {
          return false;
        }
        const placed = await submitPiChat(
          activeConversationId,
          requestId,
          args.userPrompt ?? "",
          {
            ...(typeof args.selectedText !== "undefined"
              ? { selectedText: args.selectedText }
              : {}),
            ...(startChatContext ? { chatContext: startChatContext } : {}),
            ...(startChatAttachments?.length
              ? { attachments: startChatAttachments }
              : {}),
            deviceId: args.deviceId,
            platform: args.platform,
            timezone: args.timezone,
            ...(args.locale ? { locale: args.locale } : {}),
            mode: args.mode,
            ...(args.messageMetadata
              ? { messageMetadata: args.messageMetadata }
              : {}),
            ...(storageMode ? { storageMode } : {}),
          },
          args.userMessageTimestamp,
        );
        if (
          placed &&
          args.userMessageEventId &&
          placed.userMessageId !== args.userMessageEventId
        ) {
          // The message keeps showing under the id it was sent with (see `onUserMessageAccepted`).
          args.onUserMessageAccepted?.(placed.userMessageId);
        }
        return true;
      } catch (error) {
        const message = (error as Error).message;
        console.error("Failed to start local agent chat:", message);
        if (args.userMessageEventId) {
          setPendingUserMessageId((current) =>
            current === args.userMessageEventId ? null : current,
          );
        }
        const reason = message || null;
        if (!isRetryingHeldSend()) {
          recordAnonymousCount({
            type: "turn_error",
            kind: needsEngineToSend(reason)
              ? "no-engine"
              : classifyStellaProviderError(reason).kind,
            cause: turnErrorCause(reason, "start"),
          });
        }
        if (needsEngineToSend(reason)) {
          // Held for a sign-in or an engine instead: that hold sends it again, so it isn't shown as not sent too.
          desktopSendOutbox.discard(requestId);
          presentHeldSendNotice(activeConversationId);
          args.onNeedsEngine?.();
        } else if (isStellaLimitOrAuthReason(reason)) {
          showToast(resolveStellaProviderErrorToast(reason));
        } else if (!isRetryingHeldSend()) {
          const toast = resolveAgentNotReadyToast(reason);
          // Kept in the chat with Retry: the toast says the message didn't go, not that Stella didn't start.
          const keptNotSent = desktopSendOutbox.shownNotSent(requestId);
          showToast({
            title: keptNotSent && toast.title === "Stella could not start" ? "Message not sent" : toast.title,
            description: toast.description || reason || "Please try again.",
            variant: "error",
          });
        }
        args.onStartFailed?.();
        return false;
      }
    },
    [activeConversationId, storageMode],
  );
  const cancelCurrentStream = useCallback(() => {
    if (activeConversationId) abortPiChat(activeConversationId);
  }, [activeConversationId]);
  return {
    pendingUserMessageId,
    setPendingUserMessageId,
    startStream,
    cancelCurrentStream,
  };
}
