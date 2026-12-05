import { createContext, useContext, useSyncExternalStore } from "react";

export type RowVisibilityStore = {
  update(first: number, last: number): void;
  subscribe(listener: () => void): () => void;
  isVisible(index: number): boolean;
};

const OVERSCAN_ROWS = 1;

export function createRowVisibilityStore(): RowVisibilityStore {
  let ready = false;
  let first = 0;
  let last = 0;
  const listeners = new Set<() => void>();
  return {
    update(nextFirst: number, nextLast: number) {
      if (ready && nextFirst === first && nextLast === last) return;
      ready = true;
      first = nextFirst;
      last = nextLast;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isVisible(index: number) {
      if (!ready) return true;
      return index >= first - OVERSCAN_ROWS && index <= last + OVERSCAN_ROWS;
    },
  };
}

export type ColumnWidthStore = {
  get(): number;
  update(width: number): void;
  subscribe(listener: () => void): () => void;
};

export function createColumnWidthStore(): ColumnWidthStore {
  let width = 0;
  const listeners = new Set<() => void>();
  return {
    get() {
      return width;
    },
    update(next: number) {
      if (next <= 0 || Math.abs(next - width) < 1) return;
      width = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const DEFAULT_COLUMN_WIDTH_STORE: ColumnWidthStore = {
  get: () => 0,
  update: () => {},
  subscribe: () => () => {},
};

export const ChatRowVisibilityContext = createContext<RowVisibilityStore | null>(null);
export const ChatRowIndexContext = createContext<number | null>(null);
export const ChatRowLastContext = createContext(false);
export const ChatColumnWidthContext = createContext<ColumnWidthStore>(DEFAULT_COLUMN_WIDTH_STORE);

const NOOP_SUBSCRIBE = () => () => {};
const ALWAYS_TRUE = () => true;

export function useChatRowVisible(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const index = useContext(ChatRowIndexContext);
  return useSyncExternalStore(
    store && index !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && index !== null ? () => store.isVisible(index) : ALWAYS_TRUE,
  );
}
