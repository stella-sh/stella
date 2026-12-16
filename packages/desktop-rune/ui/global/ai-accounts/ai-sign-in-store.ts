import { useSyncExternalStore } from "react";

export type AiPlan = "claude" | "chatgpt" | "gemini";

export type AiSignInRequest = {
  plan: AiPlan;
  email?: string;
  claudeConfigId?: string;
  chatGpt?: { profileId?: string; sharedClientId?: string; accountId?: string; clientId?: string; enablePlanUsage?: boolean };
  /** Stella moves to the account once it is signed in. */
  thenUse?: boolean;
};

type Pending = AiSignInRequest & { id: number };

let pending: Pending | null = null;
let lastId = 0;
const listeners = new Set<() => void>();
const set = (next: Pending | null) => {
  pending = next;
  for (const listener of listeners) listener();
};

export const aiSignIn = {
  start: (request: AiSignInRequest) => set({ ...request, id: ++lastId }),
  end: (id: number) => {
    if (pending?.id === id) set(null);
  },
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useAiSignInRequest = () =>
  useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );