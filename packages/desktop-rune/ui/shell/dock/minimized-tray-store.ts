import { useSyncExternalStore } from "react";
import { isViewPath } from "@stella/views/paths";
import { DOCKED, fileViewer } from "@/features/workspace-display/file-viewer-store";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { sidebarSections, type SidebarSection } from "@/features/workspace-display/sidebar-sections";
import { SIDEBAR_SECTION_META } from "@/shell/sidebar-sections/section-meta";
import type { DisplayTab, DisplayTabKind } from "@/features/workspace-display/types";

export type DockCategory = "files" | "apps" | "browser" | "email" | "search";

export type TrayItem =
  | {
      kind: "viewer";
      id: string;
      category: DockCategory;
      title: string;
      tabKind: DisplayTabKind;
    }
  | {
      kind: "section";
      id: string;
      section: SidebarSection;
      category: DockCategory;
      title: string;
    };

export type MinimizedItem = TrayItem;

export type MinimizedTraySnapshot = {
  /** All open and minimized workspace items in stable OS-taskbar order. */
  items: readonly TrayItem[];
  /** Currently open/active item id in `items`, or null when all items are minimized. */
  activeId: string | null;
  /** Most recently active item, for right-click empty-canvas recall. */
  lastActive: TrayItem | null;
};

type Listener = () => void;

const MAX_TRAY_ITEMS = 4;

/** Permanent bottom-dock sections stay on the left dock icons and never duplicate as right-side tabs. */
const PERMANENT_DOCK_SECTIONS = new Set<SidebarSection>(["files", "apps", "browser", "takeover", "email"]);

export const isPermanentDockSection = (section: SidebarSection): boolean => PERMANENT_DOCK_SECTIONS.has(section);

const belongsInTray = (entry: TrayItem): boolean =>
  entry.kind === "viewer" || !isPermanentDockSection(entry.section);

const isStellaViewTab = (tab: DisplayTab): boolean =>
  tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath);

export const categoryOfDisplayTab = (tab: DisplayTab): DockCategory => {
  if (tab.kind === "app" || isStellaViewTab(tab)) return "apps";
  if (tab.kind === "url") return "browser";
  return "files";
};

export const categoryOfSection = (section: SidebarSection): DockCategory => {
  switch (section) {
    case "apps":
    case "meetings":
    case "music":
      return "apps";
    case "browser":
    case "takeover":
      return "browser";
    case "email":
      return "email";
    default:
      return "files";
  }
};

export const sectionItemId = (section: SidebarSection) => `section:${section}`;

const displayTabToItem = (tab: DisplayTab): TrayItem => ({
  kind: "viewer",
  id: tab.id,
  category: categoryOfDisplayTab(tab),
  title: tab.title,
  tabKind: tab.kind,
});

const sectionToItem = (section: SidebarSection, title?: string): TrayItem => ({
  kind: "section",
  id: sectionItemId(section),
  section,
  category: categoryOfSection(section),
  title: title ?? SIDEBAR_SECTION_META[section]?.label ?? section,
});

const findDisplayTab = (id: string): DisplayTab | null =>
  displayTabs.getTabListSnapshot().tabs.find((tab) => tab.id === id) ?? null;

const activeSectionTab = (): { section: SidebarSection; title: string } | null => {
  if (!displayTabs.getLayoutSnapshot().panelOpen) return null;
  const active = sidebarSections.getActiveTab();
  if (!active) return null;
  return { section: active.kind, title: SIDEBAR_SECTION_META[active.kind]?.label ?? active.kind };
};

/** Keeps existing order stable for transient items (max 4, evicting oldest). Permanent dock sections never enter the right tray. */
const ensureInTray = (items: readonly TrayItem[], entry: TrayItem): TrayItem[] => {
  if (!belongsInTray(entry)) return items as TrayItem[];
  const index = items.findIndex((item) => item.id === entry.id);
  if (index >= 0) {
    const existing = items[index]!;
    if (existing.title === entry.title && existing.category === entry.category) return items as TrayItem[];
    const next = [...items];
    next[index] = entry;
    return next;
  }
  const appended = [...items, entry];
  return appended.length > MAX_TRAY_ITEMS ? appended.slice(appended.length - MAX_TRAY_ITEMS) : appended;
};

let state: MinimizedTraySnapshot = {
  items: [],
  activeId: null,
  lastActive: null,
};

let suppressingAutoSync = false;
const listeners = new Set<Listener>();

const emit = (next: MinimizedTraySnapshot) => {
  state = next;
  for (const listener of listeners) listener();
};

const syncFromStores = () => {
  if (suppressingAutoSync) return;
  const viewerId = fileViewer.getSnapshot().fileId;
  const sectionTab = activeSectionTab();
  let nextItems = state.items;
  let nextActiveId: string | null = null;
  let nextLast = state.lastActive;
  let changed = false;

  if (viewerId) {
    const tab = findDisplayTab(viewerId);
    if (tab) {
      const entry = displayTabToItem(tab);
      const updated = ensureInTray(nextItems, entry);
      if (updated !== nextItems) {
        nextItems = updated;
        changed = true;
      }
      nextActiveId = entry.id;
      if (nextLast?.id !== entry.id) {
        nextLast = entry;
        changed = true;
      }
    }
  } else if (sectionTab) {
    const entry = sectionToItem(sectionTab.section, sectionTab.title);
    const updated = ensureInTray(nextItems, entry);
    if (updated !== nextItems) {
      nextItems = updated;
      changed = true;
    }
    nextActiveId = entry.id;
    if (nextLast?.id !== entry.id) {
      nextLast = entry;
      changed = true;
    }
  }

  // Prune permanent dock sections and viewer entries whose underlying displayTab no longer exists.
  const pruned = nextItems.filter(
    (item) => belongsInTray(item) && (item.kind !== "viewer" || findDisplayTab(item.id) !== null),
  );
  if (pruned.length !== nextItems.length) {
    nextItems = pruned;
    changed = true;
  }

  if (nextActiveId !== state.activeId) changed = true;

  if (changed) emit({ items: nextItems, activeId: nextActiveId, lastActive: nextLast });
};

let subscribed = false;
const ensureSubscribed = () => {
  if (subscribed) return;
  subscribed = true;
  fileViewer.subscribe(syncFromStores);
  displayTabs.subscribeLayout(syncFromStores);
  displayTabs.subscribeTabList(syncFromStores);
  sidebarSections.subscribe(syncFromStores);
  syncFromStores();
};

const activateTarget = (target: TrayItem) => {
  ensureSubscribed();
  suppressingAutoSync = true;
  try {
    let nextItems = state.items;

    // Ensure whatever was open before stays in the tray (in place) as minimized.
    const openViewerId = fileViewer.getSnapshot().fileId;
    if (openViewerId && openViewerId !== target.id) {
      const openTab = findDisplayTab(openViewerId);
      if (openTab) nextItems = ensureInTray(nextItems, displayTabToItem(openTab));
    }
    const openSec = activeSectionTab();
    if (openSec && sectionItemId(openSec.section) !== target.id) {
      nextItems = ensureInTray(nextItems, sectionToItem(openSec.section, openSec.title));
    }

    nextItems = ensureInTray(nextItems, target);

    if (target.kind === "viewer") {
      if (displayTabs.getLayoutSnapshot().panelOpen) displayTabs.setPanelOpen(false);
      fileViewer.open(target.id);
    } else {
      if (fileViewer.getSnapshot().fileId) fileViewer.close();
      sidebarSections.openSectionTab(target.section);
    }

    emit({ items: nextItems, activeId: target.id, lastActive: target });
  } finally {
    suppressingAutoSync = false;
  }
};

export const minimizedTray = {
  subscribe(listener: Listener): () => void {
    ensureSubscribed();
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  getSnapshot(): MinimizedTraySnapshot {
    ensureSubscribed();
    return state;
  },

  /** Minimizes the open viewer while keeping it in the tray at its current slot. */
  minimizeViewer(fileId?: string): void {
    ensureSubscribed();
    const id = fileId ?? fileViewer.getSnapshot().fileId;
    if (!id) return;
    const tab = findDisplayTab(id);
    suppressingAutoSync = true;
    try {
      fileViewer.close();
      if (tab) {
        const entry = displayTabToItem(tab);
        emit({
          items: ensureInTray(state.items, entry),
          activeId: null,
          lastActive: entry,
        });
      } else {
        emit({ ...state, activeId: null });
      }
    } finally {
      suppressingAutoSync = false;
    }
  },

  /** The docked viewer steps from the item it shows to a sibling (its strip, arrows or keys). The sibling
   * takes that item's slot rather than leaving it behind as minimized: a Stella View stepped away from
   * lets go like a closed one, and a local App's helper stops with it. */
  stepViewer(fromId: string, toId: string): void {
    ensureSubscribed();
    const tab = findDisplayTab(toId);
    if (!tab) {
      fileViewer.show(DOCKED, toId);
      return;
    }
    const entry = displayTabToItem(tab);
    suppressingAutoSync = true;
    try {
      fileViewer.show(DOCKED, toId);
      const at = state.items.findIndex((item) => item.id === fromId);
      const items =
        at < 0
          ? ensureInTray(state.items, entry)
          : state.items.flatMap((item) => (item.id === fromId ? [entry] : item.id === toId ? [] : [item]));
      emit({ items, activeId: entry.id, lastActive: entry });
    } finally {
      suppressingAutoSync = false;
    }
  },

  /** Minimizes the open stage section while keeping it in the tray at its current slot. */
  minimizeSection(section: SidebarSection, title?: string): void {
    ensureSubscribed();
    const entry = sectionToItem(section, title);
    suppressingAutoSync = true;
    try {
      displayTabs.setPanelOpen(false);
      emit({
        items: ensureInTray(state.items, entry),
        activeId: null,
        lastActive: entry,
      });
    } finally {
      suppressingAutoSync = false;
    }
  },

  minimizeActive(): boolean {
    ensureSubscribed();
    const viewerId = fileViewer.getSnapshot().fileId;
    if (viewerId) {
      this.minimizeViewer(viewerId);
      return true;
    }
    const sec = activeSectionTab();
    if (sec) {
      this.minimizeSection(sec.section, sec.title);
      return true;
    }
    return false;
  },

  /** Opens a stage section (Files, Apps, Browser, Email, Schedule), tucking any open viewer as minimized in the tray. */
  openSection(section: SidebarSection): void {
    ensureSubscribed();
    activateTarget(sectionToItem(section));
  },

  /** Opens a viewer item by DisplayTab id, keeping it in the tray as the active item. */
  openViewer(fileId: string): void {
    ensureSubscribed();
    const tab = findDisplayTab(fileId);
    if (!tab) return;
    activateTarget(displayTabToItem(tab));
  },

  /** OS-taskbar click on a tray chip: active chip minimizes; inactive chip restores/focuses. */
  toggleItem(id: string): void {
    ensureSubscribed();
    const found = state.items.find((entry) => entry.id === id);
    if (!found) return;
    if (state.activeId === id) {
      if (found.kind === "viewer") this.minimizeViewer(found.id);
      else this.minimizeSection(found.section, found.title);
      return;
    }
    if (found.kind === "viewer" && !findDisplayTab(found.id)) {
      this.closeItem(id);
      return;
    }
    activateTarget(found);
  },

  /** Restores a tray item by id (focuses it if minimized). */
  restore(id: string): void {
    ensureSubscribed();
    const found = state.items.find((entry) => entry.id === id);
    if (!found) return;
    if (found.kind === "viewer" && !findDisplayTab(found.id)) {
      this.closeItem(id);
      return;
    }
    activateTarget(found);
  },

  /** Closes an item completely (closes its viewer/stage if open AND removes it from the tray). */
  closeItem(id: string): void {
    ensureSubscribed();
    // What is on screen decides, not `activeId`: a stage stays open under a viewer and shows again when the
    // viewer closes, while `activeId` still names the viewer or nothing.
    const openSection = activeSectionTab();
    const showingViewer = fileViewer.getSnapshot().fileId === id;
    const showingSection = openSection !== null && sectionItemId(openSection.section) === id;
    suppressingAutoSync = true;
    try {
      if (showingViewer) fileViewer.close();
      else if (showingSection) displayTabs.setPanelOpen(false);
      const nextItems = state.items.filter((entry) => entry.id !== id);
      const nextLast =
        state.lastActive?.id === id
          ? (nextItems[nextItems.length - 1] ?? null)
          : state.lastActive;
      emit({
        items: nextItems,
        activeId: state.activeId === id ? null : state.activeId,
        lastActive: nextLast,
      });
    } finally {
      suppressingAutoSync = false;
    }
    // What shows now (the stage a closed viewer sat over) is the active item.
    syncFromStores();
  },

  /** Alias for closeItem. */
  dismiss(id: string): void {
    this.closeItem(id);
  },

  /** Right-click on empty chat canvas: minimizes the active item, or restores the last active item. */
  toggleLast(): boolean {
    ensureSubscribed();
    if (this.minimizeActive()) return true;
    const candidate =
      (state.lastActive && (state.lastActive.kind === "section" || findDisplayTab(state.lastActive.id))
        ? state.lastActive
        : null) ??
      [...state.items].reverse().find((item) => item.kind === "section" || findDisplayTab(item.id)) ??
      null;
    if (!candidate) return false;
    activateTarget(candidate);
    return true;
  },

  clear(): void {
    emit({ items: [], activeId: null, lastActive: null });
  },
};

export const useMinimizedTray = (): MinimizedTraySnapshot =>
  useSyncExternalStore(minimizedTray.subscribe, minimizedTray.getSnapshot, minimizedTray.getSnapshot);
