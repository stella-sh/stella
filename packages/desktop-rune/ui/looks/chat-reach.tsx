import { useContext, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { ChatComposerContext, ChatRuntimeContext, type ChatRuntime } from "@/context/chat-runtime-context";
import type { MessageRecord } from "@stella/contracts/local-chat";

type Reach = { runtime: ChatRuntime; messages: MessageRecord[] | null };

let reach: Reach | null = null;
const listeners = new Set<() => void>();
const publish = (next: Reach | null) => {
  reach = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Mounted under the chat's runtime (beside the top bar), it hands that runtime to a look's docks, which the shell mounts beside the routes rather than under them. */
export function ChatReach() {
  const runtime = useContext(ChatRuntimeContext);
  const messages = useContext(ChatMessagesContext);
  useLayoutEffect(() => {
    publish(runtime ? { runtime, messages } : null);
  }, [runtime, messages]);
  useLayoutEffect(() => () => publish(null), []);
  return null;
}

/** Its children under the chat's runtime, once there is one; nothing before that (a start-up failure screen has no chat and gets no docks). */
export function WithChat({ children }: { children: ReactNode }) {
  const now = useSyncExternalStore(subscribe, () => reach);
  if (!now) return null;
  return (
    <ChatRuntimeContext.Provider value={now.runtime}>
      <ChatComposerContext.Provider value={now.runtime.composer}>
        <ChatMessagesContext.Provider value={now.messages}>{children}</ChatMessagesContext.Provider>
      </ChatComposerContext.Provider>
    </ChatRuntimeContext.Provider>
  );
}
