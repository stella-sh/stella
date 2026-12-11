import { useRef, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type { ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";

/**
 * The messages to paint: while the user scrolls, what arrives waits until the gesture settles, so
 * rows don't shift under the pointer. A gesture over a chat where nothing new arrived renders
 * nothing; only a settle with messages waiting does.
 */
export function useDeferredChatMessages(
  messages: MessageRecord[],
  flags: ChatScrollFlagStore,
  scopeKey?: string | null,
): MessageRecord[] {
  const paintedRef = useRef(messages);
  const liveRef = useRef(messages);
  liveRef.current = messages;
  const scopeKeyRef = useRef(scopeKey);
  const holding = useSyncExternalStore(
    flags.subscribe,
    () => flags.get().isUserScrolling && liveRef.current !== paintedRef.current,
  );
  if (scopeKeyRef.current !== scopeKey) {
    scopeKeyRef.current = scopeKey;
    paintedRef.current = messages;
  } else if (!holding) {
    paintedRef.current = messages;
  }
  return paintedRef.current;
}
