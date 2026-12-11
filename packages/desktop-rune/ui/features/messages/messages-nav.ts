import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { useViewport } from "../../kit/viewport";
import { useSocialInboxValue } from "./social-source";
import { messagesOutbox, onMessagesAccountChange } from "./outbox";

const COLLAPSED_KEY = "stella.messages.sidebarCollapsed";
/** Below this window width the sidebar starts collapsed until the person chooses. */
const NARROW_W = 1100;

export type MessagesNav = {
  /** A people conversation (or the way into Messages) is shown in place of Stella's chat. */
  open: boolean;
  conversationId: string | null;
  addFriendOpen: boolean;
  replyTo: { conversationId: string; seq: number; authorName?: string; text?: string; attachments?: { count: number; image: boolean; name: string } } | null;
  editing: { conversationId: string; seq: number } | null;
  /** A message to bring into view and highlight; `nonce` repeats a jump to the same message. */
  jump: { conversationId: string; seq: number; nonce: number } | null;
};

const INITIAL: MessagesNav = { open: false, conversationId: null, addFriendOpen: false, replyTo: null, editing: null, jump: null };
let nav: MessagesNav = INITIAL;
let jumpNonce = 0;
const listeners = new Set<() => void>();

const set = (patch: Partial<MessagesNav>) => {
  nav = { ...nav, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const collapsedListeners = new Set<() => void>();
const readCollapsed = (): boolean | null => {
  const value = uiState.getItem(COLLAPSED_KEY);
  return value === "1" ? true : value === "0" ? false : null;
};
const subscribeCollapsed = (listener: () => void) => {
  collapsedListeners.add(listener);
  const off = uiState.onExternalChange((key) => {
    if (key === COLLAPSED_KEY) listener();
  });
  return () => {
    collapsedListeners.delete(listener);
    off();
  };
};

export const messagesNav = {
  get: () => nav,
  /** Shows a people conversation in place of Stella's chat; with no conversation, the way into Messages. */
  open(conversationId?: string | null) {
    const next = conversationId === undefined ? nav.conversationId : conversationId;
    set({ open: true, conversationId: next, ...(next !== nav.conversationId ? { replyTo: next ? messagesOutbox.replyTarget(next) : null, editing: null } : {}) });
  },
  /** Back to Stella's chat. */
  close() {
    set({ open: false });
  },
  select(conversationId: string | null) {
    if (conversationId === nav.conversationId && nav.open) return;
    set({ open: true, conversationId, replyTo: conversationId ? messagesOutbox.replyTarget(conversationId) : null, editing: null, jump: null });
  },
  /** Opens a conversation at one message, loading the history around it when needed. */
  jumpTo(conversationId: string, seq: number) {
    jumpNonce += 1;
    set({ open: true, conversationId, replyTo: messagesOutbox.replyTarget(conversationId), editing: null, jump: { conversationId, seq, nonce: jumpNonce } });
  },
  clearJump() {
    if (nav.jump) set({ jump: null });
  },
  /** The open conversation went away (left, removed, deleted): back to Stella's chat. */
  leaveConversation() {
    set({ open: false, conversationId: null, replyTo: null, editing: null, jump: null });
  },
  /** Remembered on this computer. */
  setSidebarCollapsed(collapsed: boolean) {
    uiState.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
    collapsedListeners.forEach((l) => l());
  },
  setAddFriendOpen(open: boolean) {
    set({ addFriendOpen: open });
  },
  /** Each conversation keeps its own reply target (with its draft), restored when it's shown again. */
  replyTo(target: MessagesNav["replyTo"]) {
    const conversationId = target?.conversationId ?? nav.replyTo?.conversationId ?? nav.conversationId;
    if (conversationId) messagesOutbox.setReplyTarget(conversationId, target);
    set({ replyTo: target, editing: null });
  },
  edit(target: { conversationId: string; seq: number } | null) {
    set({ editing: target, replyTo: target || !nav.conversationId ? null : messagesOutbox.replyTarget(nav.conversationId) });
  },
  draft: (conversationId: string) => messagesOutbox.draft(conversationId),
  setDraft: (conversationId: string, text: string) => messagesOutbox.setDraft(conversationId, text),
};

onMessagesAccountChange(() => {
  jumpNonce = 0;
  set(INITIAL);
});

export const useMessagesNav = (): MessagesNav => useSyncExternalStore(subscribe, messagesNav.get);
/** One field of the navigation, so a component re-renders only when that field changes. `pick` must return a value that stays the same while unchanged. */
export const useMessagesNavValue = <T>(pick: (nav: MessagesNav) => T): T => useSyncExternalStore(subscribe, () => pick(nav));

/** Whether the sidebar is folded to pictures: the person's choice on this computer, else folded on narrow windows. */
export function useSidebarCollapsed(): boolean {
  const chosen = useSyncExternalStore(subscribeCollapsed, readCollapsed);
  const narrow = useViewport((w) => w < NARROW_W);
  const noProfile = useSocialInboxValue((inbox) => inbox !== undefined && inbox.me === null);
  return chosen ?? (narrow || noProfile);
}