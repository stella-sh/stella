import {
  Fragment,
  createElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { toDeviceTime } from "@stella/contracts/server-clock";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type {
  CompanionMessagePreview,
  CompanionState,
} from "@stella/contracts/desktop/companion";
import { useChatMessages } from "@/context/use-chat-messages";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { countActiveTopLevelActivityWorkUnits } from "@/features/chat/lib/event-transforms";
import { getWorkingIndicatorCharacterState } from "@/features/chat/working-indicator-state";
import { stripMarkdownForTts } from "@/features/voice/services/read-aloud/markdown-strip";
import { readAloudPrefStore } from "@/features/voice/services/read-aloud/read-aloud-pref";
import {
  isReadAloudPlaying,
  subscribeReadAloudPlaying,
} from "@/features/voice/services/read-aloud/read-aloud-player";
import { useCompanionVisible } from "./use-companion-window";

const PUBLISH_THROTTLE_MS = 80;
const USER_PREVIEW_MAX_CHARS = 400;
const ASSISTANT_PREVIEW_MAX_CHARS = 700;

type MessagePayload = {
  text?: unknown;
  originUserMessageId?: unknown;
  userMessageId?: unknown;
  metadata?: {
    ui?: { visibility?: unknown };
    runtime?: { isStreaming?: unknown };
  };
};

const lastPlainPreview = new Map<number, { raw: string; preview: string }>();

const toPlainPreview = (raw: string, maxChars: number): string => {
  const cached = lastPlainPreview.get(maxChars);
  if (cached?.raw === raw) return cached.preview;
  const plain = stripMarkdownForTts(raw).replace(/\s+/g, " ").trim();
  const preview =
    plain.length > maxChars ? `${plain.slice(0, maxChars).trimEnd()}…` : plain;
  lastPlainPreview.set(maxChars, { raw, preview });
  return preview;
};

const latestUserPreview = (
  messages: readonly MessageRecord[],
): CompanionMessagePreview | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "user_message") continue;
    const payload = (message.payload ?? {}) as MessagePayload;
    if (payload.metadata?.ui?.visibility === "hidden") continue;
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    if (!text) continue;
    const plain = toPlainPreview(text, USER_PREVIEW_MAX_CHARS);
    if (!plain) continue;
    const originId =
      typeof payload.originUserMessageId === "string"
        ? payload.originUserMessageId
        : undefined;
    return {
      id: message._id,
      text: plain,
      at: toDeviceTime(message.timestamp),
      ...(originId ? { originId } : {}),
    };
  }
  return null;
};

const latestAssistantPreview = (
  messages: readonly MessageRecord[],
): (CompanionMessagePreview & { streaming: boolean }) | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant_message") continue;
    const payload = (message.payload ?? {}) as MessagePayload;
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const streaming = payload.metadata?.runtime?.isStreaming === true;
    if (!text && !streaming) continue;
    const replyTo =
      typeof payload.userMessageId === "string"
        ? payload.userMessageId
        : undefined;
    return {
      id: message._id,
      text: text ? toPlainPreview(text, ASSISTANT_PREVIEW_MAX_CHARS) : "",
      at: toDeviceTime(message.timestamp),
      streaming,
      ...(replyTo ? { replyTo } : {}),
    };
  }
  return null;
};

const sameMessagePreview = (
  a: CompanionMessagePreview | null,
  b: CompanionMessagePreview | null,
): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.id === b.id &&
    a.text === b.text &&
    a.at === b.at &&
    a.originId === b.originId &&
    a.replyTo === b.replyTo);

const sameCompanionState = (a: CompanionState | null, b: CompanionState): boolean =>
  a !== null &&
  a.conversationId === b.conversationId &&
  a.isStreaming === b.isStreaming &&
  a.workState === b.workState &&
  a.runningAgentCount === b.runningAgentCount &&
  a.readAloudPlaying === b.readAloudPlaying &&
  sameMessagePreview(a.latestUser, b.latestUser) &&
  sameMessagePreview(a.latestAssistant, b.latestAssistant) &&
  (a.latestAssistant?.streaming ?? false) === (b.latestAssistant?.streaming ?? false);

function useCompanionSendReceiver(): void {
  const api = window.desktop?.companion;
  const { conversation } = useChatRuntime();
  const sendContextlessRef = useRef(conversation.sendContextlessMessage);
  const sendWithContextRef = useRef(conversation.sendMessageWithContext);
  sendContextlessRef.current = conversation.sendContextlessMessage;
  sendWithContextRef.current = conversation.sendMessageWithContext;

  useEffect(() => {
    if (!api) return;
    return api.onSendRequested(({ text, attachments }) => {
      const trimmed = typeof text === "string" ? text.trim() : "";
      const metadata = { trigger: { source: "companion" } } as const;
      if (attachments) {
        void sendWithContextRef.current(
          trimmed,
          { window: null, ...attachments },
          null,
          undefined,
          metadata,
        );
        return;
      }
      if (!trimmed) return;
      sendContextlessRef.current(trimmed, metadata);
    });
  }, [api]);
}

function useCompanionStatePublisher(
  conversationId: string | null,
  companionVisible: boolean,
  onFirstPublish?: () => void,
): void {
  const api = window.desktop?.companion;
  const messages = useChatMessages();
  const { conversation } = useChatRuntime();
  const { tasks, isStreaming } = conversation;
  const activeToolName = conversation.streaming.activeToolName ?? null;

  const readAloudEnabled = useSyncExternalStore(
    readAloudPrefStore.subscribe,
    readAloudPrefStore.getSnapshot,
    readAloudPrefStore.getServerSnapshot,
  );

  const readAloudPlaying =
    useSyncExternalStore(subscribeReadAloudPlaying, isReadAloudPlaying) &&
    companionVisible &&
    readAloudEnabled;

  const runningAgentCount = useMemo(
    () => countActiveTopLevelActivityWorkUnits(tasks),
    [tasks],
  );
  const latestUser = useMemo(() => latestUserPreview(messages), [messages]);
  const latestAssistant = useMemo(
    () => latestAssistantPreview(messages),
    [messages],
  );

  const snapshot = useMemo<CompanionState>(
    () => ({
      conversationId,
      latestUser,
      latestAssistant,
      isStreaming,
      workState: isStreaming
        ? getWorkingIndicatorCharacterState({
            toolName: activeToolName ?? undefined,
          })
        : null,
      runningAgentCount,
      readAloudPlaying,
    }),
    [
      conversationId,
      latestUser,
      latestAssistant,
      isStreaming,
      activeToolName,
      runningAgentCount,
      readAloudPlaying,
    ],
  );

  const latestRef = useRef(snapshot);
  latestRef.current = snapshot;
  const lastSentRef = useRef<CompanionState | null>(null);
  const wasVisibleRef = useRef(companionVisible);
  const timerRef = useRef<number | null>(null);
  const onFirstPublishRef = useRef(onFirstPublish);
  onFirstPublishRef.current = onFirstPublish;

  useEffect(() => {
    const becameVisible = !wasVisibleRef.current && companionVisible;
    wasVisibleRef.current = companionVisible;
    if (!api) return;
    if (sameCompanionState(lastSentRef.current, snapshot)) return;
    const publish = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const current = latestRef.current;
      const first = lastSentRef.current === null;
      lastSentRef.current = current;
      api.publishState(current);
      if (first) onFirstPublishRef.current?.();
    };
    if (lastSentRef.current === null || becameVisible) {
      publish();
      return;
    }
    if (!companionVisible) return;
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      publish();
    }, PUBLISH_THROTTLE_MS);
  }, [api, companionVisible, snapshot]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
}

export function useCompanionBridge(conversationId: string | null): void {
  const companionVisible = useCompanionVisible(false);
  // Register the send receiver before the state publisher so `onSendRequested` is bound
  // before the initial `publishState` marks this window ready and flushes queued sends.
  useCompanionSendReceiver();
  useCompanionStatePublisher(conversationId, companionVisible);
}

const CompanionSendReceiver = memo(function CompanionSendReceiver(): null {
  useCompanionSendReceiver();
  return null;
});

const CompanionStatePublisher = memo(function CompanionStatePublisher({
  conversationId,
  companionVisible,
  onFirstPublish,
}: {
  conversationId: string | null;
  companionVisible: boolean;
  onFirstPublish: () => void;
}): null {
  useCompanionStatePublisher(conversationId, companionVisible, onFirstPublish);
  return null;
});

/**
 * Keeps the companion send listener continuously mounted (and registered before the first
 * ready publish) so sends during show transitions or across hides never drop, while gating
 * message preview / markdown stripping / state publishing on `companionVisible` (plus one
 * initial boot publish so main marks this window ready and flushes any queued sends).
 */
export const CompanionBridge = memo(function CompanionBridge({
  conversationId,
}: {
  conversationId: string | null;
}): ReactElement {
  const companionVisible = useCompanionVisible(false);
  const [bootPublished, setBootPublished] = useState(false);
  const handleFirstPublish = useCallback(() => setBootPublished(true), []);
  return createElement(
    Fragment,
    null,
    createElement(CompanionSendReceiver, null),
    companionVisible || !bootPublished
      ? createElement(CompanionStatePublisher, {
          conversationId,
          companionVisible,
          onFirstPublish: handleFirstPublish,
        })
      : null,
  );
});
