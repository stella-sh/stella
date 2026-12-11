import type { DesktopLocalChatApi } from "@/shared/types/desktop";

export const isLocalChatApiAvailable = () =>
  Boolean(window.desktop?.localChat);
const getLocalChatApi = (): DesktopLocalChatApi => {
  const api = window.desktop?.localChat;
  if (!api) {
    throw new Error(
      "[local-chat-store] Electron local chat API is unavailable.",
    );
  }
  return api;
};
export const getOrCreateLocalConversationId = async (): Promise<string> =>
  getLocalChatApi().getOrCreateDefaultConversationId();
