import { useEffect, useSyncExternalStore } from "react";

// Which chats show connect buttons in a message (the guide welcome, or a reply
// that called `connect_plan`), so the composer's "Connect your plan" line
// steps aside instead of offering the same thing twice.

const shown = new Map<string, number>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const change = (conversationId: string, by: number) => {
  const prev = shown.get(conversationId) ?? 0;
  const next = prev + by;
  if (next > 0) shown.set(conversationId, next);
  else shown.delete(conversationId);
  if ((prev > 0) !== (next > 0)) {
    for (const listener of listeners) listener();
  }
};

/** Marks connect buttons as on screen in this chat while `active`. */
export function useMarkConnectChoicesShown(conversationId: string | null, active: boolean): void {
  useEffect(() => {
    if (!conversationId || !active) return;
    change(conversationId, 1);
    return () => change(conversationId, -1);
  }, [active, conversationId]);
}

/** Whether this chat shows connect buttons in a message. */
export function useConnectChoicesShown(conversationId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (conversationId ? shown.has(conversationId) : false),
    () => false,
  );
}
