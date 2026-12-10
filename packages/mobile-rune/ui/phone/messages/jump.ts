import { useSyncExternalStore } from "react";

/** A message to show once its conversation opens (a search hit, a pin): `social.history` around it. */
let target: { conversationId: string; seq: number } | null = null;
const listeners = new Set<() => void>();
export function jumpTo(conversationId: string, seq: number) {
  target = { conversationId, seq };
  listeners.forEach((l) => l());
}
export function takeJump(conversationId: string): number | null {
  if (!target || target.conversationId !== conversationId) return null;
  const seq = target.seq;
  target = null;
  return seq;
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export const useJumpTarget = () => useSyncExternalStore(subscribe, () => target, () => target);
