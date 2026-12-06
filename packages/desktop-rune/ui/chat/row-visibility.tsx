import { createContext, useContext, useSyncExternalStore } from "react";

export type RowVisibilityStore = {
  update(first: number, last: number, rowIds: readonly string[]): void;
  subscribe(listener: () => void): () => void;
  isVisible(rowId: string): boolean;
};

const OVERSCAN_ROWS = 1;

export function createRowVisibilityStore(): RowVisibilityStore {
  let visible: Set<string> | null = null;
  const listeners = new Set<() => void>();
  return {
    update(first: number, last: number, rowIds: readonly string[]) {
      const next = new Set<string>();
      for (let index = Math.max(0, first - OVERSCAN_ROWS); index <= last + OVERSCAN_ROWS && index < rowIds.length; index += 1) next.add(rowIds[index]!);
      if (visible && visible.size === next.size && [...next].every((id) => visible!.has(id))) return;
      visible = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isVisible(rowId: string) {
      return visible === null || visible.has(rowId);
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
export const ChatRowIdContext = createContext<string | null>(null);
export const ChatRowLastContext = createContext(false);
export const ChatColumnWidthContext = createContext<ColumnWidthStore>(DEFAULT_COLUMN_WIDTH_STORE);

const NOOP_SUBSCRIBE = () => () => {};
const ALWAYS_TRUE = () => true;

export function useChatRowVisible(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const rowId = useContext(ChatRowIdContext);
  return useSyncExternalStore(
    store && rowId !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && rowId !== null ? () => store.isVisible(rowId) : ALWAYS_TRUE,
  );
}
