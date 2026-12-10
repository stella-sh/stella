import { useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { isUiHiddenChatMessagePayload } from "@stella/contracts/chat-event-visibility";
import { getLatestAssistantPreview } from "@/features/chat/lib/latest-assistant-preview";

/** What Stella's row in the Messages list shows: her chat's last line, whether she is working, and replies you haven't seen. */
export type StellaRow = { text: string; mine: boolean; working: boolean; unread: number };

let row: StellaRow = { text: "", mine: false, working: false, unread: 0 };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const stellaRow = {
  get: () => row,
  set(next: StellaRow) {
    if (next.text === row.text && next.mine === row.mine && next.working === row.working && next.unread === row.unread) return;
    row = next;
    listeners.forEach((l) => l());
  },
};

export const useStellaRow = (): StellaRow => useSyncExternalStore(subscribe, stellaRow.get);

const userText = (message: MessageRecord): string => {
  if (message.type !== "user_message" || isUiHiddenChatMessagePayload(message.payload ?? null)) return "";
  const text = (message.payload as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : "";
};

/** The last thing said in Stella's chat, and who said it. */
export function lastStellaLine(messages: MessageRecord[]): { text: string; mine: boolean; replyId: string | null } {
  const reply = getLatestAssistantPreview(messages);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (reply && m._id === reply.id) return { text: reply.text, mine: false, replyId: reply.id };
    const mine = userText(m);
    if (mine) return { text: mine, mine: true, replyId: reply?.id ?? null };
  }
  return { text: "", mine: false, replyId: null };
}
export const NO_STELLA_LINE: ReturnType<typeof lastStellaLine> = { text: "", mine: false, replyId: null };
