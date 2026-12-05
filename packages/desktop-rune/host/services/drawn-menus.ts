// Pop-up menus drawn in the window, for platforms whose engine has no native one (Linux: Rune's
// `popup_menu` resolves at once there). `menu.popup` and the web views' own menus (context menu,
// `<select>` lists) open here; `ui/host/PopupMenus.tsx` draws the open one in its window.

import type { MenuItem } from "../bridge";

export type DrawnMenu = {
  id: number;
  window: string | null;
  items: MenuItem[];
  at: { x: number; y: number } | { anchor: string };
  minWidth?: number;
  page?: boolean;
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

const g = globalThis as { __stellaDrawnMenus?: ReturnType<typeof createStore> };
export const drawnMenus = (g.__stellaDrawnMenus ??= createStore());

export const drawsMenus = process.platform === "linux";
