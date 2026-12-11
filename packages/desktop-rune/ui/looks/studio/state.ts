import { useSyncExternalStore } from "react";
import { displaySearchStore } from "@/features/workspace-display/display-search-store";
import { viewAtom } from "@/platform/view-state/view-state";

export const RAIL = { min: 232, max: 400, initial: 268, strip: 56, inset: 8 } as const;

export const NARROW_BELOW = 780;

export const railWidth = viewAtom<number>("look-studio-rail-width", RAIL.initial);
export const railCollapsed = viewAtom<boolean>("look-studio-rail-collapsed", false);
export const railFolded = viewAtom<string[]>("look-studio-rail-folded", []);

export type SectionId = "tasks" | "apps" | "files" | "schedule";

export const clampRailWidth = (w: number) => Math.round(Math.min(RAIL.max, Math.max(RAIL.min, w)));

export const toggleRail = () => railCollapsed.set((collapsed) => !collapsed);

export const toggleSection = (id: SectionId) => railFolded.set((folded) => (folded.includes(id) ? folded.filter((entry) => entry !== id) : [...folded, id]));

export type RailMenu = "search" | SectionId;

let menu: RailMenu | null = null;
const menuListeners = new Set<() => void>();

export const railMenu = {
  use: (): RailMenu | null =>
    useSyncExternalStore(
      (listener) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
      () => menu,
    ),
  set(next: RailMenu | null) {
    if (next === "search") displaySearchStore.open();
    else displaySearchStore.close();
    if (next === menu) return;
    menu = next;
    for (const listener of menuListeners) listener();
  },
  toggle: (id: RailMenu) => railMenu.set(menu === id ? null : id),
};

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

export const chord = (key: string) => (isMac ? `⌘${key}` : `Ctrl ${key}`);
