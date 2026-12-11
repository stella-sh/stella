// Pop-up menus drawn in the window, for platforms whose engine has no native one (Linux: Rune's
// `popup_menu` resolves at once there). `menu.popup` and the web views' own menus (context menu,
// `<select>` lists) open here; `ui/host/PopupMenus.tsx` draws the open one in its window.

import type { MenuItem } from "../bridge";

export type DrawnMenu = {
  id: number;
  /** The engine window it opens in; null for the main one. */
  window: string | null;
  items: MenuItem[];
  /** A window point, or an element (`anchor` = its id) it drops down from. */
  at: { x: number; y: number } | { anchor: string };
  /** At least this wide (a `<select>` list as wide as its box). */
  minWidth?: number;
  /** A web page's own menu, opened over it: the page stays live under it. */
  page?: boolean;
  /** A text field's own menu: closing gives focus back to the field, so typing goes on there. */
  returnFocus?: boolean;
};

type Open = DrawnMenu & { resolve: (picked: string | null) => void };

function createStore() {
  let open: Open[] = [];
  let snapshot: DrawnMenu[] = [];
  let next = 1;
  const listeners = new Set<() => void>();
  const changed = () => {
    snapshot = open.map(({ resolve: _, ...menu }) => menu);
    for (const fn of listeners) fn();
  };
  return {
    /** Opens a menu, replacing any open in the same window (as a new native menu does); resolves with the picked id or null. */
    open(menu: Omit<DrawnMenu, "id">): Promise<string | null> {
      return new Promise<string | null>((resolve) => {
        for (const m of open.filter((m) => m.window === menu.window)) m.resolve(null);
        open = [...open.filter((m) => m.window !== menu.window), { ...menu, id: next++, resolve }];
        changed();
      });
    },
    answer(id: number, picked: string | null) {
      const m = open.find((m) => m.id === id);
      if (!m) return;
      open = open.filter((x) => x !== m);
      changed();
      m.resolve(picked);
    },
    /** Dismisses the menu open in `window` (it lost focus, or a click went to a web view in it). */
    dismiss(window: string | null) {
      for (const m of open.filter((m) => m.window === window)) this.answer(m.id, null);
    },
    pending: (): DrawnMenu[] => snapshot,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** One store per process: the UI bundle, rebuilt and swapped on its own, reaches the host's. */
const g = globalThis as { __stellaDrawnMenus?: ReturnType<typeof createStore> };
export const drawnMenus = (g.__stellaDrawnMenus ??= createStore());

/** Whether menus are drawn here rather than by the system. */
export const drawsMenus = process.platform === "linux";
