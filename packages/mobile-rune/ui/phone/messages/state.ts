import { useMemo, useRef } from "react";
import { useSyncExternalStore } from "react";
import { messagesNav, useMessagesNav } from "../../../../desktop-rune/ui/features/messages/messages-nav";
import { phoneNav } from "../nav";

// The phone's Messages: the chat tab shows Stella's chat, or a conversation with people in its
// place (the desktop's messages-nav, shared). The left drawer is the list of them, Stella first.

/** The people conversation the chat tab shows instead of Stella's chat, or null for Stella's. */
export function usePeopleConversationId(): string | null {
  const nav = useMessagesNav();
  return nav.open ? nav.conversationId : null;
}

export const peopleConversationId = (): string | null => {
  const nav = messagesNav.get();
  return nav.open ? nav.conversationId : null;
};

/** Dev timing (STELLA_TRACE=1): a mark in Documents/marks.json, with a `.frame` mark once it is on screen. */
export const traceMark = (name: string) => (globalThis as { __stellaTrace?: { mark(name: string): void } }).__stellaTrace?.mark(name);

/** Takes a conversation's delivered notifications off the phone (they share its iOS thread / Android tag). */
export function forgetConversationNotifications(conversationId: string) {
  try {
    __native.post(JSON.stringify({ cmd: "push.forgetThread", thread: `stella-messages:${conversationId}`.slice(0, 64) }));
  } catch {}
}

/** Shows a conversation in the chat tab and puts the drawer away. */
export function openConversation(conversationId: string) {
  traceMark(`people.open ${conversationId}`);
  messagesNav.select(conversationId);
  // Its notifications go now (the server's silent push does the same once the read lands, and on the other phones).
  forgetConversationNotifications(conversationId);
  const nav = phoneNav.get();
  if (nav.tab !== "chat") phoneNav.selectTab("chat");
  if (nav.drawer) phoneNav.closeDrawer();
}

/** Back to Stella's own chat. */
export function openStella() {
  traceMark("stella.open");
  messagesNav.close();
  const nav = phoneNav.get();
  if (nav.tab !== "chat") phoneNav.selectTab("chat");
  if (nav.drawer) phoneNav.closeDrawer();
}

// A page of the conversations drawer that something outside it asked for (the details sheet's
// "Browse channels", a team's invite link).
export type MessagesPage =
  | { name: "list" }
  | { name: "add-friend" }
  | { name: "new-group" }
  | { name: "join-team" }
  | { name: "new-team" }
  | { name: "search" }
  | { name: "browse"; communityId: string }
  | { name: "profile" }
  | { name: "invite"; code: string };

let page: MessagesPage = { name: "list" };
const listeners = new Set<() => void>();
export const messagesPage = {
  get: () => page,
  set(next: MessagesPage) {
    page = next;
    listeners.forEach((l) => l());
  },
  /** Opens the drawer on one of its pages. */
  open(next: MessagesPage) {
    messagesPage.set(next);
    if (phoneNav.get().drawer !== "conversations") phoneNav.openDrawer("conversations");
  },
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export const useMessagesPage = () => useSyncExternalStore(subscribe, messagesPage.get, messagesPage.get);

/** A fresh client id for `social.send` (the server keeps the first answer for a repeat). */
/** One id for one thing the user asked to make: kept across retries (so a repeat returns the first result), dropped once it worked. */
export function useActionId(): { id: () => string; done: () => void } {
  const ref = useRef<string | null>(null);
  return useMemo(() => ({ id: () => (ref.current ??= newClientId()), done: () => void (ref.current = null) }), []);
}

export const newClientId = () => `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** First name, for "Message Maya" and the like. */
export const firstName = (name: string | undefined) => (name ?? "").trim().split(/\s+/u)[0] ?? "";

import { handleBesideName } from "../../../../desktop-rune/ui/features/messages/person-name";
/** A person's name, with their @handle beside it when the name could pass for Stella's. */
export const shownName = (person: { name: string; handle: string } | null | undefined, fallback = ""): string => {
  if (!person) return fallback;
  const beside = handleBesideName(person);
  return beside ? `${person.name} ${beside}` : person.name;
};
