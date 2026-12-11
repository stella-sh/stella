// A reply's next step (a ```next block, @stella/contracts/inline-views) asks the open chat to send it.
// The chat screen listens and sends the step as the person's own message.
import { useSyncExternalStore } from "react";

type Listener = (text: string) => void;
const listeners = new Set<Listener>();

export function sendNextStep(text: string): void {
  for (const listener of listeners) listener(text);
}

export function subscribeNextStep(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Only the chat's latest reply offers its next step (a reply the person has answered since doesn't).
let latestReply: string | null = null;
const latestListeners = new Set<() => void>();

export function setLatestReply(id: string | null): void {
  if (latestReply === id) return;
  latestReply = id;
  for (const listener of latestListeners) listener();
}

const subscribeLatest = (listener: () => void) => {
  latestListeners.add(listener);
  return () => {
    latestListeners.delete(listener);
  };
};

export function useIsLatestReply(id: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeLatest,
    () => id !== undefined && latestReply === id,
  );
}
