import { uiState } from "@/platform/ui-state";
import { useSyncExternalStore } from "react";
import { parseRemoteConversationId } from "@stella/contracts/p2p";

const KEY = "stella:chat-storage-mode";
const EVENT = "stella:chat-storage-changed";
const SIGNED_OUT_KEY = "stella:chat-storage-signed-out";
const MEMORY_KEPT_LOCAL_KEY = "stella:memory-kept-local";
export const isPrivateConversationId = (id: string | null | undefined) =>
  Boolean(id?.startsWith("local_"));
export const getChatStorageMode = (): "cloud" | "local" =>
  typeof window !== "undefined" &&
  window.desktop?.localChat &&
  uiState.getItem(KEY) === "local"
    ? "local"
    : "cloud";
const subscribe = (listener: () => void) => {
  window.addEventListener(EVENT, listener);
  const stopExternal = uiState.onExternalChange(listener);
  return () => {
    window.removeEventListener(EVENT, listener);
    stopExternal();
  };
};
export const useChatStorageMode = () =>
  useSyncExternalStore(subscribe, getChatStorageMode, () => "cloud" as const);
export const setChatStorageMode = async (mode: "cloud" | "local") => {
  await window.desktop?.system.setCloudSyncEnabled({
    enabled: mode === "cloud",
  });
  uiState.setItem(KEY, mode);
  if (mode === "cloud") uiState.removeItem(MEMORY_KEPT_LOCAL_KEY);
  window.dispatchEvent(new Event(EVENT));
};
const isRemoteConversation = (id: string | null | undefined): boolean => parseRemoteConversationId(id) !== null;
// The local conversation the last selection settled on, kept with the UI state so a launch knows it before the host answers.
const ACTIVE_PRIVATE_KEY = "stella:active-private-conversation";
const rememberPrivateSelection = (id: string) => {
  if (isPrivateConversationId(id) && !isRemoteConversation(id)) uiState.setItem(ACTIVE_PRIVATE_KEY, id);
  return id;
};
export const createPrivateConversation = async () => {
  const id = `local_${crypto.randomUUID()}`;
  await window.desktop!.localChat.setActiveConversationId({
    conversationId: id,
  });
  return rememberPrivateSelection(id);
};
/** What `selectPrivateConversation(requested)` will settle on, known without asking the host (null when it can't be): the
 * first frame shows that conversation, with a composer that takes typing, instead of waiting a turn for the answer. */
export const peekPrivateConversation = (requested: string | null): string | null => {
  if (isPrivateConversationId(requested)) return requested;
  const last = uiState.getItem(ACTIVE_PRIVATE_KEY);
  return isPrivateConversationId(last) && !isRemoteConversation(last) ? last : null;
};

export const selectPrivateConversation = async (requested: string | null) => {
  const cached =
    await window.desktop!.localChat.getOrCreateDefaultConversationId();
  const id = isPrivateConversationId(requested)
    ? requested
    : isPrivateConversationId(cached) && !isRemoteConversation(cached)
      ? cached
      : null;
  if (!id) return createPrivateConversation();
  if (isRemoteConversation(id)) return id;
  await window.desktop!.localChat.setActiveConversationId({
    conversationId: id,
  });
  return rememberPrivateSelection(id);
};

const hasLocalChat = () =>
  typeof window !== "undefined" && Boolean(window.desktop?.localChat);

export const enterSignedOutLocalMode = () => {
  if (!hasLocalChat() || uiState.getItem(KEY) === "local") return;
  uiState.setItem(SIGNED_OUT_KEY, "1");
  uiState.setItem(KEY, "local");
  window.dispatchEvent(new Event(EVENT));
};

export const isSignedOutLocalMode = () =>
  getChatStorageMode() === "local" && uiState.getItem(SIGNED_OUT_KEY) === "1";

export const useSignedOutLocalMode = () =>
  useSyncExternalStore(subscribe, isSignedOutLocalMode, () => false);

export const settleSignedOutLocalMode = async (mode: "cloud" | "local") => {
  await setChatStorageMode(mode);
  if (mode === "local") uiState.setItem(MEMORY_KEPT_LOCAL_KEY, "1");
  uiState.removeItem(SIGNED_OUT_KEY);
  window.dispatchEvent(new Event(EVENT));
};

export const isMemorySyncHeld = () =>
  isSignedOutLocalMode() || uiState.getItem(MEMORY_KEPT_LOCAL_KEY) === "1";

export const useMemorySyncHeld = () =>
  useSyncExternalStore(subscribe, isMemorySyncHeld, () => false);

export const chooseChatStorage = async (mode: "cloud" | "local", signedOut: boolean) => {
  const keptFromAccount = uiState.getItem(MEMORY_KEPT_LOCAL_KEY) === "1";
  if (mode === "local" && isSignedOutLocalMode()) {
    await settleSignedOutLocalMode("local");
    clearLocalChatSync();
    return;
  }
  if (mode === "cloud" && getChatStorageMode() === "local" && (signedOut || keptFromAccount)) {
    uiState.setItem(SIGNED_OUT_KEY, "1");
    uiState.removeItem(MEMORY_KEPT_LOCAL_KEY);
    window.dispatchEvent(new Event(EVENT));
    return;
  }
  await setChatStorageMode(mode);
};

const SYNC_PENDING_KEY = "stella:chat-storage-sync-pending";
export const pendingLocalChatSync = () => uiState.getItem(SYNC_PENDING_KEY);
export const markLocalChatSync = (localConversationId: string) => {
  uiState.setItem(SYNC_PENDING_KEY, localConversationId);
  window.dispatchEvent(new Event(EVENT));
};
export const clearLocalChatSync = () => {
  uiState.removeItem(SYNC_PENDING_KEY);
  window.dispatchEvent(new Event(EVENT));
};

let signedOutMove: { from: string; to: string | null } | null = null;
export const noteSignedOutMoveFrom = (from: string) => {
  signedOutMove = { from, to: null };
};
export const noteSignedOutMoveTo = (to: string) => {
  if (signedOutMove && signedOutMove.to === null && !isPrivateConversationId(to)) signedOutMove = { ...signedOutMove, to };
};
export const signedOutMoveTarget = (from: string): string | null =>
  signedOutMove?.from === from ? signedOutMove.to : null;
const localChatSyncPending = () => pendingLocalChatSync() !== null;
export const useLocalChatSyncPending = () =>
  useSyncExternalStore(subscribe, localChatSyncPending, () => false);
