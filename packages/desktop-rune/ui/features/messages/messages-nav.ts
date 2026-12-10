import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";

export type MessagesPlacement = "A" | "B" | "C";

const PLACEMENT_KEY = "stella.messages.placement";

export type MessagesNav = {
  open: boolean;
  conversationId: string | null;
  sidebarCollapsed: boolean;
  addFriendOpen: boolean;
  replyTo: { conversationId: string; seq: number } | null;
};

let nav: MessagesNav = { open: false, conversationId: null, sidebarCollapsed: false, addFriendOpen: false, replyTo: null };
const listeners = new Set<() => void>();
const drafts = new Map<string, string>();

const set = (patch: Partial<MessagesNav>) => {
  nav = { ...nav, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const readPlacement = (): MessagesPlacement => {
  const value = uiState.getItem(PLACEMENT_KEY);
  return value === "B" || value === "C" ? value : "A";
};

const subscribePlacement = (onChange: () => void) =>
  uiState.onExternalChange((key) => {
    if (key === PLACEMENT_KEY) onChange();
  });

export const messagesNav = {
  get: () => nav,
  /** Opens Messages: a conversation when given, else the list (or, beside the list, the latest conversation). */
  open(conversationId?: string | null) {
    set({ open: true, conversationId: conversationId === undefined ? nav.conversationId : conversationId, replyTo: null });
  },
  close() {
    set({ open: false, replyTo: null });
  },
  toggle() {
    if (nav.open) messagesNav.close();
    else messagesNav.open();
  },
  select(conversationId: string | null) {
    set({ open: true, conversationId, replyTo: null });
  },
  backToList() {
    set({ conversationId: null, replyTo: null });
  },
  setSidebarCollapsed(collapsed: boolean) {
    set({ sidebarCollapsed: collapsed });
  },
  setAddFriendOpen(open: boolean) {
    set({ addFriendOpen: open });
  },
  replyTo(target: { conversationId: string; seq: number } | null) {
    set({ replyTo: target });
  },
  draft: (conversationId: string) => drafts.get(conversationId) ?? "",
  setDraft(conversationId: string, text: string) {
    if (text) drafts.set(conversationId, text);
    else drafts.delete(conversationId);
  },
};

export const useMessagesNav = (): MessagesNav => useSyncExternalStore(subscribe, messagesNav.get);

export const useMessagesPlacement = (): MessagesPlacement => useSyncExternalStore(subscribePlacement, readPlacement);