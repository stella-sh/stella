import { useSyncExternalStore } from "react";

export type AppState = {
  dark: boolean;
  sidebarOpen: boolean;
  draft: string;
  activeChat: string;
  error: string | null;
  swaps: number;
  lastSwapMs: number | null;
  preview: string | null;
  launched?: boolean;
};

type Listener = () => void;

export function createStore(initial: AppState) {
  let state = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => state,
    set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
      const p = typeof patch === "function" ? patch(state) : patch;
      let changed = false;
      for (const k in p) {
        if (!Object.is((state as Record<string, unknown>)[k], (p as Record<string, unknown>)[k])) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...p };
      for (const l of listeners) l();
    },
    subscribe(l: Listener) { listeners.add(l); return () => listeners.delete(l); },
  };
}

export type Store = ReturnType<typeof createStore>;

export function makeUseStore(store: Store) {
  return function useStore<T>(sel: (s: AppState) => T): T {
    return useSyncExternalStore(store.subscribe, () => sel(store.get()));
  };
}
