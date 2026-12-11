import { useSyncExternalStore } from "react";

/**
 * Where a chat list stands, as its scroll management tracks it. These flip while the user scrolls
 * (every gesture starts and settles `isUserScrolling`), so they live in a store of their own rather
 * than in React state: the chat runtime that owns the list stays put, and only the parts that read
 * a flag (the jump button, the reply peek, the list's follow) render when it changes.
 */
export type ChatScrollFlags = {
  isAtBottom: boolean;
  isNearBottom: boolean;
  isFollowingLatest: boolean;
  isUserScrolling: boolean;
  showScrollButton: boolean;
};

export type ChatScrollFlagStore = {
  get: () => ChatScrollFlags;
  subscribe: (listener: () => void) => () => void;
};

export type WritableChatScrollFlagStore = ChatScrollFlagStore & {
  /** Merges `patch`; listeners hear only a real change. */
  set: (patch: Partial<ChatScrollFlags>) => void;
};

const INITIAL: ChatScrollFlags = {
  isAtBottom: true,
  isNearBottom: true,
  isFollowingLatest: true,
  isUserScrolling: false,
  showScrollButton: false,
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

/** One flag of a chat list; the caller renders only when that flag changes. Without a store, `fallback`. */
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
