import { uiState } from "@/platform/ui-state";
import { useSyncExternalStore } from "react";
import { parseRemoteConversationId } from "@stella/contracts/p2p";
import { lastAccountScope } from "@/features/cloud/cloud-conversation-cache";
import { readAccountHint } from "@/global/auth/hooks/use-account-hint";

const KEY = "stella:chat-storage-mode";
const EVENT = "stella:chat-storage-changed";
const SIGNED_OUT_KEY = "stella:chat-storage-signed-out";
const MEMORY_KEPT_LOCAL_KEY = "stella:memory-kept-local";
// The local conversation the last selection settled on, kept with the UI state so a launch knows it before the host answers.
const ACTIVE_PRIVATE_KEY = "stella:active-private-conversation";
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
  if (mode === "cloud") {
    uiState.removeItem(MEMORY_KEPT_LOCAL_KEY);
    // Which local chat opens next depends on how saving is off then: signed out, or by choice.
    uiState.removeItem(ACTIVE_PRIVATE_KEY);
  }
  window.dispatchEvent(new Event(EVENT));
};
const isRemoteConversation = (id: string | null | undefined): boolean => parseRemoteConversationId(id) !== null;
const rememberPrivateSelection = (id: string) => {
  if (isPrivateConversationId(id) && !isRemoteConversation(id)) uiState.setItem(ACTIVE_PRIVATE_KEY, id);
  return id;
};
/** What `selectPrivateConversation(requested)` will settle on, known without asking the host (null when it can't be): the
 * first frame shows that conversation, with a composer that takes typing, instead of waiting a turn for the answer. */
export const peekPrivateConversation = (requested: string | null): string | null => {
  if (isPrivateConversationId(requested)) return requested;
  const last = uiState.getItem(ACTIVE_PRIVATE_KEY);
  return isPrivateConversationId(last) && !isRemoteConversation(last) ? last : null;
};

/** Signed out with saving on, a chat of its own opens: only that one joins the account at sign-in. Otherwise the private chat does. */
export const selectPrivateConversation = async (requested: string | null) => {
  if (requested && isRemoteConversation(requested)) return requested;
  const { id, joins } = await window.desktop!.localChat.openLocalChat({
    requested,
    signedOut: isSignedOutLocalMode(),
    signedOutAtStart,
    hadAccount: lastAccountScope() !== null || (await readAccountHint()) !== null,
  });
  openChatJoins = joins;
  window.dispatchEvent(new Event(EVENT));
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

// Read before this start signs anyone out: the chat open then may be from before private and signed-out chats were told apart.
const signedOutAtStart = isSignedOutLocalMode();

export const useSignedOutLocalMode = () =>
  useSyncExternalStore(subscribe, isSignedOutLocalMode, () => false);

let openChatJoins = false;
export const useOpenChatJoins = () =>
  useSyncExternalStore(subscribe, () => openChatJoins && isSignedOutLocalMode(), () => false);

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
  if (mode === "local" && isSignedOutLocalMode()) {
    await window.desktop!.localChat.leaveSignedOutChat({ as: "private" });
    await settleSignedOutLocalMode("local");
    clearLocalChatSync();
    return;
  }
  if (mode === "cloud" && getChatStorageMode() === "local" && signedOut) {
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
