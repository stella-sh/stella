// Tracks which `<list>` row indices are currently inside the chat scroll viewport (from Rune's
// `onVisibleRows`). Only rows that opt in via `useChatRowVisible()` (e.g. live animated Stella
// View cards) subscribe, so scrolling never re-renders ordinary message rows.
import { createContext, useContext, useSyncExternalStore } from "react";

export type RowVisibilityStore = {
  update(first: number, last: number): void;
  subscribe(listener: () => void): () => void;
  isVisible(index: number): boolean;
  /** Within NEAR_ROWS of the screen: what a scroll reaches next (an inline page keeps its picture ready there). */
  isNear(index: number): boolean;
};

const OVERSCAN_ROWS = 1;
const NEAR_ROWS = 4;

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
    isNear(index: number) {
      if (!ready) return true;
      return index >= first - NEAR_ROWS && index <= last + NEAR_ROWS;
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
/** Whether a row is the conversation's newest message, for a look that frames that one its own way. */
export const ChatRowLastContext = createContext(false);
/** Shared store holding the timeline's latest measured content column width (pt), reactive on resize. */
export const ChatColumnWidthContext = createContext<ColumnWidthStore>(DEFAULT_COLUMN_WIDTH_STORE);

const NOOP_SUBSCRIBE = () => () => {};
const ALWAYS_TRUE = () => true;

/** Within a few rows of the screen (always true outside a chat's rows). */
export function useChatRowNear(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const index = useContext(ChatRowIndexContext);
  return useSyncExternalStore(
    store && index !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && index !== null ? () => store.isNear(index) : ALWAYS_TRUE,
  );
}

/** Whether the enclosing chat timeline row is inside (or within 1 row of) the scroll viewport. */
export function useChatRowVisible(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const index = useContext(ChatRowIndexContext);
  return useSyncExternalStore(
    store && index !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && index !== null ? () => store.isVisible(index) : ALWAYS_TRUE,
  );
}
