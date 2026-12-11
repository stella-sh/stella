import { steadyNow } from "@stella/contracts/server-clock";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { useChatMessages } from "@/context/use-chat-messages";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useChatScrollFlag } from "@/features/chat/chat-scroll-flags";
import { uiState } from "@/platform/ui-state";
import { messageSoundPreferences, playMessageSound } from "./message-sound";
import { fixed } from "@/theme";

const SEEN_SEQUENCE_KEY_PREFIX = "stella.chatSeenSequence:";
const MIN_SOUND_GAP_MS = 1_500;

type Reply = {
  id: string;
  sequence: number | undefined;
  afterOwn: boolean;
  fingerprint: string;
};

type ChatSummary = {
  replies: Reply[];
  newestSequence: number;
  lastOwnSequence: number;
};

type Seen = {
  conversationId: string;
  sequence: number;
  unrecorded: ReadonlySet<string>;
};

const visibleText = (message: MessageRecord): string => {
  const text = (message.payload as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text.trim() : "";
};

const summarize = (messages: readonly MessageRecord[]): ChatSummary => {
  const replies: Reply[] = [];
  let newestSequence = -1;
  let lastOwnSequence = -1;
  let lastOwnReplyIdx = 0;
  for (const message of messages) {
    if (message.type !== "assistant_message" && message.type !== "user_message") continue;
    if (isUiHiddenChatMessagePayload(message.payload ?? null)) continue;
    const text = visibleText(message);
    if (!text) continue;
    const { sequence } = message;
    if (sequence !== undefined && sequence > newestSequence) newestSequence = sequence;
    if (message.type === "user_message") {
      if (sequence !== undefined && sequence > lastOwnSequence) lastOwnSequence = sequence;
      lastOwnReplyIdx = replies.length;
    } else {
      replies.push({ id: message._id, sequence, afterOwn: false, fingerprint: text.slice(0, 240) });
    }
  }
  for (let i = lastOwnReplyIdx; i < replies.length; i++) {
    replies[i]!.afterOwn = true;
  }
  return { replies, newestSequence, lastOwnSequence };
};

const readSeenSequence = (conversationId: string): number | null => {
  const raw = uiState.getItem(`${SEEN_SEQUENCE_KEY_PREFIX}${conversationId}`);
  const value = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
};

const writeSeenSequence = (conversationId: string, sequence: number) => {
  uiState.setItem(`${SEEN_SEQUENCE_KEY_PREFIX}${conversationId}`, String(sequence));
};

const unrecordedFingerprints = (summary: ChatSummary): string[] =>
  summary.replies.flatMap((reply) =>
    reply.sequence === undefined ? [reply.fingerprint] : [],
  );

const unreadCount = (summary: ChatSummary, seen: Seen): number => {
  const alreadySeen = new Set(seen.unrecorded);
  const since = Math.max(seen.sequence, summary.lastOwnSequence);
  return summary.replies.filter((reply) => {
    const newer = reply.sequence === undefined ? reply.afterOwn : reply.sequence > since;
    return newer && !alreadySeen.delete(reply.fingerprint);
  }).length;
};

const readWindowAttention = () =>
  typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();

const subscribeWindowAttention = (listener: () => void) => {
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
    document.removeEventListener("visibilitychange", listener);
  };
};

let cachedOverlayCount = -1;
let cachedOverlayUrl: string | undefined;

const overlayIconFor = (count: number): string | undefined => {
  if (window.desktop?.platform !== "win32" || count <= 0) return undefined;
  const clamped = count > 99 ? 100 : count;
  if (clamped === cachedOverlayCount) return cachedOverlayUrl;
  const size = 32;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return undefined;
  context.fillStyle = fixed.badge;
  context.beginPath();
  context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  context.fill();
  const label = count > 99 ? "99+" : String(count);
  context.fillStyle = fixed.white;
  context.font = `600 ${label.length > 2 ? 13 : label.length > 1 ? 17 : 20}px "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(label, size / 2, size / 2 + 1);
  cachedOverlayCount = clamped;
  cachedOverlayUrl = canvas.toDataURL("image/png");
  return cachedOverlayUrl;
};

const publishBadge = (count: number) => {
  window.desktop?.system?.setUnreadBadge?.({
    count,
    ...(count > 0 ? { overlayIconDataUrl: overlayIconFor(count) } : {}),
  });
};

type SoundSession = {
  conversationId: string;
  known: ReadonlyMap<string, string>;
  knownThrough: number;
  lastSoundAt: number;
};

const knownReplies = (summary: ChatSummary): ReadonlyMap<string, string> =>
  new Map(summary.replies.map((reply) => [reply.id, reply.fingerprint]));

const droppedKnownFingerprints = (
  session: SoundSession,
  current: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
  const dropped = new Set<string>();
  for (const [id, fingerprint] of session.known) {
    if (!current.has(id)) dropped.add(fingerprint);
  }
  return dropped;
};

export function ChatMessageAlerts({
  conversationId,
  isOnChatRoute,
}: {
  conversationId: string | null;
  isOnChatRoute: boolean;
}) {
  const messages = useChatMessages();
  const chat = useChatRuntime();
  const windowAttention = useSyncExternalStore(subscribeWindowAttention, readWindowAttention);
  const summary = useMemo(() => summarize(messages), [messages]);
  const loaded = conversationId !== null && !chat.conversation.isInitialLoading;
  const watching = windowAttention && isOnChatRoute;
  const attentive =
    useChatScrollFlag(watching ? chat.scroll.flags : null, "isNearBottom", false) &&
    watching;

  const [seen, setSeen] = useState<Seen | null>(null);

  useEffect(() => {
    if (!loaded || !conversationId) return;
    const stored = readSeenSequence(conversationId);
    const sequence =
      stored === null || attentive
        ? Math.max(stored ?? -1, summary.newestSequence)
        : stored;
    if (sequence !== stored && sequence >= 0) writeSeenSequence(conversationId, sequence);
    setSeen((previous) => {
      const current = previous?.conversationId === conversationId ? previous : null;
      const unrecorded = attentive || !current
        ? unrecordedFingerprints(summary)
        : [...current.unrecorded];
      return current &&
        current.sequence === sequence &&
        current.unrecorded.size === unrecorded.length &&
        unrecorded.every((fingerprint) => current.unrecorded.has(fingerprint))
        ? current
        : { conversationId, sequence, unrecorded: new Set(unrecorded) };
    });
  }, [attentive, conversationId, loaded, summary]);

  const unread = useMemo(
    () =>
      loaded && seen && seen.conversationId === conversationId
        ? unreadCount(summary, seen)
        : 0,
    [conversationId, loaded, seen, summary],
  );

  useEffect(() => {
    publishBadge(unread);
  }, [unread]);

  useEffect(() => () => publishBadge(0), []);

  const sessionRef = useRef<SoundSession | null>(null);
  const attentiveRef = useRef(attentive);
  attentiveRef.current = attentive;

  useEffect(() => {
    if (!loaded || !conversationId) return;
    const session = sessionRef.current;
    const current = knownReplies(summary);
    if (!session || session.conversationId !== conversationId) {
      sessionRef.current = {
        conversationId,
        known: current,
        knownThrough: summary.newestSequence,
        lastSoundAt: 0,
      };
      return;
    }
    let dropped: ReadonlySet<string> | null = null;
    const arrived = summary.replies.some((reply) => {
      if (session.known.has(reply.id)) return false;
      if (reply.sequence !== undefined && reply.sequence <= session.knownThrough) return false;
      if (!dropped) dropped = droppedKnownFingerprints(session, current);
      return !dropped.has(reply.fingerprint);
    });
    session.known = current;
    session.knownThrough = Math.max(session.knownThrough, summary.newestSequence);
    if (!arrived || attentiveRef.current) return;
    const preferences = messageSoundPreferences();
    const now = steadyNow();
    if (!preferences.enabled || now - session.lastSoundAt < MIN_SOUND_GAP_MS) return;
    session.lastSoundAt = now;
    void (async () => {
      const quiet = await window.desktop?.system?.isQuiet?.().catch(() => false);
      if (quiet || attentiveRef.current) return;
      await playMessageSound(preferences.sound);
    })();
  }, [conversationId, loaded, summary]);

  return null;
}
