import { useSyncExternalStore } from "react";
import { displaySearchStore } from "@/features/workspace-display/display-search-store";
import { viewAtom } from "@/platform/view-state/view-state";

/** The rail's sizes: the panel floats `inset` points in from the window's edges, and `strip` is the collapsed column of icons. */
export const RAIL = { min: 232, max: 400, initial: 268, strip: 56, inset: 8 } as const;

/** Below this window width the rail keeps to its strip, whatever the user chose, so the chat keeps its room. */
export const NARROW_BELOW = 780;

export const railWidth = viewAtom<number>("look-studio-rail-width", RAIL.initial);
export const railCollapsed = viewAtom<boolean>("look-studio-rail-collapsed", false);
/** Ids of the sections the user folded shut. */
export const railFolded = viewAtom<string[]>("look-studio-rail-folded", []);

export type SectionId = "tasks" | "apps" | "files" | "schedule";

export const clampRailWidth = (w: number) => Math.round(Math.min(RAIL.max, Math.max(RAIL.min, w)));

export const toggleRail = () => railCollapsed.set((collapsed) => !collapsed);

export const toggleSection = (id: SectionId) => railFolded.set((folded) => (folded.includes(id) ? folded.filter((entry) => entry !== id) : [...folded, id]));

/** Which of the rail's lists is open as a panel: Search, or a section of the collapsed rail. */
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

/** A shortcut as this platform writes it: "⌘K", "Ctrl K". */
export const chord = (key: string) => (isMac ? `⌘${key}` : `Ctrl ${key}`);
