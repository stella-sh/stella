import { createContext, useContext, useSyncExternalStore } from "react";

export type RowVisibilityStore = {
  /** The list reported its rows from `first` to `last` on screen (indices into `rowIds`, the list's rows in order). */
  update(first: number, last: number, rowIds: readonly string[]): void;
  /**
   * The rows changed with no new report (Rune sends a range only when it changes, and can take a change without sending
   * it): the last range is read again against them, moved with its first row. A reply arriving at the end of a chat that
   * sits at the end lands in it, since the range also covers the rows after the messages.
   */
  rows(rowIds: readonly string[]): void;
  subscribe(listener: () => void): () => void;
  isVisible(rowId: string): boolean;
  /** Within NEAR_ROWS of the screen: what a scroll reaches next (an inline page keeps its picture ready there). */
  isNear(rowId: string): boolean;
};

const OVERSCAN_ROWS = 1;
const NEAR_ROWS = 4;

export function createRowVisibilityStore(): RowVisibilityStore {
  let visible: Set<string> | null = null;
  let near: Set<string> | null = null;
  let range: { first: number; last: number; anchor: string | undefined } | null = null;
  const listeners = new Set<() => void>();
  const show = (first: number, last: number, rowIds: readonly string[]) => {
    range = { first, last, anchor: rowIds[first] };
    const next = new Set<string>();
    const nextNear = new Set<string>();
    for (let index = Math.max(0, first - NEAR_ROWS); index <= last + NEAR_ROWS && index < rowIds.length; index += 1) nextNear.add(rowIds[index]!);
    const nearSame = near !== null && near.size === nextNear.size && [...nextNear].every((id) => near!.has(id));
    near = nextNear;
    for (let index = Math.max(0, first - OVERSCAN_ROWS); index <= last + OVERSCAN_ROWS && index < rowIds.length; index += 1) next.add(rowIds[index]!);
    if (nearSame && visible && visible.size === next.size && [...next].every((id) => visible!.has(id))) return;
    visible = next;
    for (const listener of listeners) listener();
  };
  return {
    update: show,
    rows(rowIds: readonly string[]) {
      if (!range) return;
      const at = range.anchor === undefined ? -1 : rowIds.indexOf(range.anchor);
      const shift = at >= 0 ? at - range.first : 0;
      show(range.first + shift, range.last + shift, rowIds);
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
    isNear(rowId: string) {
      return near === null || near.has(rowId);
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

/** The chat column's width, 0 outside a chat or before it is laid out. */
export function useChatColumnWidth(): number {
  const store = useContext(ChatColumnWidthContext);
  return useSyncExternalStore(store.subscribe, store.get);
}

export type RowHydrationStore = {
  reset(key: string | null | undefined, initialIds: readonly string[]): void;
  hydrateRange(first: number, last: number, rowIds: readonly string[]): void;
  hydrateId(rowId: string): void;
  isHydrated(rowId: string): boolean;
  subscribe(rowId: string, listener: () => void): () => void;
};

export function createRowHydrationStore(): RowHydrationStore {
  let currentKey: string | null | undefined = undefined;
  let hydrated = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (id: string) => {
    const set = listeners.get(id);
    if (!set) return;
    for (const listener of set) listener();
  };

  return {
    reset(key, initialIds) {
      if (key !== currentKey) {
        currentKey = key;
        hydrated = new Set(initialIds);
        return;
      }
      for (let i = 0; i < initialIds.length; i += 1) {
        const id = initialIds[i]!;
        if (!hydrated.has(id)) {
          hydrated.add(id);
          notify(id);
        }
      }
    },
    hydrateRange(first, last, rowIds) {
      const start = Math.max(0, first);
      const end = Math.min(rowIds.length - 1, last);
      for (let i = start; i <= end; i += 1) {
        const id = rowIds[i]!;
        if (!hydrated.has(id)) {
          hydrated.add(id);
          notify(id);
        }
      }
    },
    hydrateId(rowId) {
      if (hydrated.has(rowId)) return;
      hydrated.add(rowId);
      notify(rowId);
    },
    isHydrated(rowId) {
      return hydrated.has(rowId);
    },
    subscribe(rowId, listener) {
      let set = listeners.get(rowId);
      if (!set) listeners.set(rowId, (set = new Set()));
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(rowId);
      };
    },
  };
}

export const ChatRowHydrationContext = createContext<RowHydrationStore | null>(null);

const NOOP_SUBSCRIBE = () => () => {};
const ALWAYS_TRUE = () => true;

/** Within a few rows of the screen (always true outside a chat's rows). */
export function useChatRowNear(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const rowId = useContext(ChatRowIdContext);
  return useSyncExternalStore(
    store && rowId !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && rowId !== null ? () => store.isNear(rowId) : ALWAYS_TRUE,
  );
}

export function useChatRowHydrated(rowId: string, eager: boolean): boolean {
  const store = useContext(ChatRowHydrationContext);
  return useSyncExternalStore(
    !eager && store ? (cb) => store.subscribe(rowId, cb) : NOOP_SUBSCRIBE,
    eager || !store ? ALWAYS_TRUE : () => store.isHydrated(rowId),
  );
}

export function useChatRowVisible(): boolean {
  const store = useContext(ChatRowVisibilityContext);
  const rowId = useContext(ChatRowIdContext);
  return useSyncExternalStore(
    store && rowId !== null ? store.subscribe : NOOP_SUBSCRIBE,
    store && rowId !== null ? () => store.isVisible(rowId) : ALWAYS_TRUE,
  );
}
