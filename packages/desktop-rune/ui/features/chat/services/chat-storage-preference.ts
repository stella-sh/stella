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
export const createPrivateConversation = async () => {
  const id = `local_${crypto.randomUUID()}`;
  await window.desktop!.localChat.setActiveConversationId({
    conversationId: id,
  });
  return id;
};
/** Another computer's chat, by its id alone: the device link may not have listed its computers yet. */
const isRemoteConversation = (id: string | null | undefined): boolean => parseRemoteConversationId(id) !== null;

export const selectPrivateConversation = async (requested: string | null) => {
  const cached =
    await window.desktop!.localChat.getOrCreateDefaultConversationId();
  const id = isPrivateConversationId(requested)
    ? requested
    : isPrivateConversationId(cached) && !isRemoteConversation(cached)
      ? cached
      : null;
  if (!id) return createPrivateConversation();
  // Another computer's chat stays its own: opening one leaves this device's chat as it is.
  if (isRemoteConversation(id)) return id;
  await window.desktop!.localChat.setActiveConversationId({
    conversationId: id,
  });
  return id;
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

/**
 * Where signing in took the signed-out chat (`SignedOutLocalSync`): its `local_` id, then the one
 * account chat it moved into once that move is done. A message held in the signed-out chat goes
 * only there (`retryHeld` in `useFullShellChat`); with no finished move it stays the draft.
 */
let signedOutMove: { from: string; to: string | null } | null = null;
export const noteSignedOutMoveFrom = (from: string) => {
  signedOutMove = { from, to: null };
};
/** The move from the signed-out chat finished into `to`: the first account chat it settles in, kept after. */
export const noteSignedOutMoveTo = (to: string) => {
  if (signedOutMove && signedOutMove.to === null && !isPrivateConversationId(to)) signedOutMove = { ...signedOutMove, to };
};
export const signedOutMoveTarget = (from: string): string | null =>
  signedOutMove?.from === from ? signedOutMove.to : null;
const localChatSyncPending = () => pendingLocalChatSync() !== null;
/** Whether the chat kept here while signed out is still being copied into the account's chat. */
export const useLocalChatSyncPending = () =>
  useSyncExternalStore(subscribe, localChatSyncPending, () => false);
