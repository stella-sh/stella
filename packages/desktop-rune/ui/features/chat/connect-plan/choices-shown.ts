import { useEffect, useSyncExternalStore } from "react";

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

export function useMarkConnectChoicesShown(conversationId: string | null, active: boolean): void {
  useEffect(() => {
    if (!conversationId || !active) return;
    change(conversationId, 1);
    return () => change(conversationId, -1);
  }, [active, conversationId]);
}

export function useConnectChoicesShown(conversationId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (conversationId ? shown.has(conversationId) : false),
    () => false,
  );
}
