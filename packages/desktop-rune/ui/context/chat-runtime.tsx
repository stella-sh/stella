import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { dispatchComposeText } from "@/shared/lib/stella-orb-chat";
import { useFullShellChat } from "@/shell/use-full-shell-chat";
import { ChatComposerContext, ChatRuntimeContext } from "@/context/chat-runtime-context";
import { ChatMessagesContext } from "@/context/chat-messages-context";

type ChatRuntimeProviderProps = {
  activeConversationId: string | null;
  cloudSelectionUnconfirmed: boolean;
  isOnChatRoute: boolean;
  children: ReactNode;
};

export function ChatRuntimeProvider({
  activeConversationId,
  cloudSelectionUnconfirmed,
  isOnChatRoute,
  children,
}: ChatRuntimeProviderProps) {
  const { runtime, messages } = useFullShellChat({
    activeConversationId,
    cloudSelectionUnconfirmed,
    isOnChatRoute,
  });

  const composer = runtime.composer;
  const askReady = Boolean(activeConversationId) && !cloudSelectionUnconfirmed;
  const askReadyRef = useRef(askReady);
  askReadyRef.current = askReady;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  const takeAsk = useCallback(() => {
    if (!askReadyRef.current) return;
    void window.desktop?.website
      ?.takeAsk?.()
      .then((text) => {
        if (!text) return;
        const draft = composerRef.current.messageStore.getSnapshot().trim();
        dispatchComposeText({
          text: !draft || draft.includes(text) ? (draft || text) : `${text}\n\n${draft}`,
        });
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (askReady) takeAsk();
  }, [askReady, takeAsk]);
  useEffect(() => window.desktop?.website?.onAsk?.(takeAsk), [takeAsk]);

  return (
    <ChatRuntimeContext.Provider value={runtime}>
      <ChatComposerContext.Provider value={runtime.composer}>
        <ChatMessagesContext.Provider value={messages}>
          {children}
        </ChatMessagesContext.Provider>
      </ChatComposerContext.Provider>
    </ChatRuntimeContext.Provider>
  );
}
