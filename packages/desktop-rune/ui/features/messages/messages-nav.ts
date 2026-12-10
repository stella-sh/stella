import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";

export type MessagesPlacement = "A" | "B" | "C";

const PLACEMENT_KEY = "stella.messages.placement";

export type MessagesNav = {
  open: boolean;
  conversationId: string | null;
  sidebarCollapsed: boolean;
  addFriendOpen: boolean;
  replyTo: { conversationId: string; seq: number; authorName?: string; text?: string } | null;
  editing: { conversationId: string; seq: number } | null;
  /** A message to bring into view and highlight; `nonce` repeats a jump to the same message. */
  jump: { conversationId: string; seq: number; nonce: number } | null;
};

let nav: MessagesNav = { open: false, conversationId: null, sidebarCollapsed: false, addFriendOpen: false, replyTo: null, editing: null, jump: null };
let jumpNonce = 0;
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
    const next = conversationId === undefined ? nav.conversationId : conversationId;
    set({ open: true, conversationId: next, ...(next !== nav.conversationId ? { replyTo: null, editing: null } : {}) });
  },
  close() {
    set({ open: false, replyTo: null });
  },
  toggle() {
    if (nav.open) messagesNav.close();
    else messagesNav.open();
  },
  select(conversationId: string | null) {
    if (conversationId === nav.conversationId && nav.open) return;
    set({ open: true, conversationId, replyTo: null, editing: null, jump: null });
  },
  /** Opens a conversation at one message, loading the history around it when needed. */
  jumpTo(conversationId: string, seq: number) {
    jumpNonce += 1;
    set({ open: true, conversationId, replyTo: nav.conversationId === conversationId ? nav.replyTo : null, editing: null, jump: { conversationId, seq, nonce: jumpNonce } });
  },
  clearJump() {
    if (nav.jump) set({ jump: null });
  },
  backToList() {
    set({ conversationId: null, replyTo: null, editing: null, jump: null });
  },
  setSidebarCollapsed(collapsed: boolean) {
    set({ sidebarCollapsed: collapsed });
  },
  setAddFriendOpen(open: boolean) {
    set({ addFriendOpen: open });
  },
  replyTo(target: MessagesNav["replyTo"]) {
    set({ replyTo: target, editing: null });
  },
  edit(target: { conversationId: string; seq: number } | null) {
    set({ editing: target, replyTo: null });
  },
  draft: (conversationId: string) => drafts.get(conversationId) ?? "",
  setDraft(conversationId: string, text: string) {
    if (text) drafts.set(conversationId, text);
    else drafts.delete(conversationId);
  },
};

export const useMessagesNav = (): MessagesNav => useSyncExternalStore(subscribe, messagesNav.get);

export const useMessagesPlacement = (): MessagesPlacement => useSyncExternalStore(subscribePlacement, readPlacement);