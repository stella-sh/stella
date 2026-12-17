import { useSyncExternalStore } from "react";

export type ChatScrollFlags = {
  isAtBottom: boolean;
  isNearBottom: boolean;
  isFollowingLatest: boolean;
  isUserScrolling: boolean;
  showScrollButton: boolean;
  /** Chat content rests or scrolls behind the dock row under the composer: the chat's end is below the composer's lower edge, and the view isn't at the end or on its way there. */
  isUnderDock: boolean;
};

export type ChatScrollFlagStore = {
  get: () => ChatScrollFlags;
  subscribe: (listener: () => void) => () => void;
};

export type WritableChatScrollFlagStore = ChatScrollFlagStore & {
  set: (patch: Partial<ChatScrollFlags>) => void;
};

const INITIAL: ChatScrollFlags = {
  isAtBottom: true,
  isNearBottom: true,
  isFollowingLatest: true,
  isUserScrolling: false,
  showScrollButton: false,
  isUnderDock: false,
};

export function createChatScrollFlags(): WritableChatScrollFlagStore {
  let flags = INITIAL;
  const listeners = new Set<() => void>();
  return {
    get: () => flags,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(patch) {
      let next: ChatScrollFlags | null = null;
      for (const key of Object.keys(patch) as (keyof ChatScrollFlags)[]) {
        const value = patch[key];
        if (value === undefined || flags[key] === value) continue;
        next ??= { ...flags };
        next[key] = value;
      }
      if (!next) return;
      flags = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

export function useChatScrollFlag<K extends keyof ChatScrollFlags>(
  store: ChatScrollFlagStore | null | undefined,
  key: K,
  fallback: ChatScrollFlags[K] = INITIAL[key],
): ChatScrollFlags[K] {
  return useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => (store ? store.get()[key] : fallback),
    () => (store ? store.get()[key] : fallback),
  );
}

const noSubscribe = () => () => {};
