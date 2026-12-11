import { useSyncExternalStore } from "react";
import { viewAtom } from "@/platform/view-state/view-state";
import type { DisplayTab, DisplayTabSpec, OpenTabOptions } from "./types";

type DisplayTabsState = {
  tabs: DisplayTab[];
  activeTabId: string | null;
  panelOpen: boolean;
};
type TabListSnapshot = Pick<DisplayTabsState, "tabs" | "activeTabId">;
type LayoutSnapshot = Pick<DisplayTabsState, "panelOpen">;
type Listener = () => void;
const panelOpenView = viewAtom("workspace.panelOpen", false);
const EMPTY_SNAPSHOT: DisplayTabsState = {
  tabs: [],
  activeTabId: null,
  panelOpen: panelOpenView.get(),
};
let state = EMPTY_SNAPSHOT;
let tabListSnapshot: TabListSnapshot = {
  tabs: state.tabs,
  activeTabId: state.activeTabId,
};
let layoutSnapshot: LayoutSnapshot = { panelOpen: state.panelOpen };
let nextOrd = 1;
const tabListListeners = new Set<Listener>();
const layoutListeners = new Set<Listener>();
const emit = (
  next: DisplayTabsState,
  options: { tabsChanged?: boolean; layoutChanged?: boolean } = {},
) => {
  state = next;
  if (options.tabsChanged) {
    tabListSnapshot = { tabs: next.tabs, activeTabId: next.activeTabId };
    for (const listener of tabListListeners) listener();
  }
  if (options.layoutChanged) {
    panelOpenView.set(next.panelOpen);
    layoutSnapshot = { panelOpen: next.panelOpen };
    for (const listener of layoutListeners) listener();
  }
};
const findIndex = (snap: DisplayTabsState, tabId: string) =>
  snap.tabs.findIndex((tab) => tab.id === tabId);

export type ViewerViewState = {
  pdfPage?: number;
  officeZoomPercent?: number;
  officeSheet?: number | null;
  officeOutlineIndex?: number;
};

const MAX_VIEWER_VIEW_STATES = 256;
const viewerViewStateByKey = new Map<string, ViewerViewState>();

/** Lightweight per-tab view state preserved across heavy viewer body unmounts and cleared on closeTab. */
export const getViewerViewState = (key: string): ViewerViewState | undefined =>
  viewerViewStateByKey.get(key);

export const patchViewerViewState = (
  key: string,
  patch: Partial<ViewerViewState>,
): void => {
  const prev = viewerViewStateByKey.get(key);
  const next: ViewerViewState = { ...prev, ...patch };
  viewerViewStateByKey.delete(key);
  viewerViewStateByKey.set(key, next);
  if (viewerViewStateByKey.size > MAX_VIEWER_VIEW_STATES) {
    const oldest = viewerViewStateByKey.keys().next().value;
    if (oldest !== undefined) viewerViewStateByKey.delete(oldest);
  }
};

export const clearViewerViewState = (key: string): void => {
  viewerViewStateByKey.delete(key);
};
export const displayTabs = {
  subscribeTabList(listener: Listener) {
    tabListListeners.add(listener);
    return () => {
      tabListListeners.delete(listener);
    };
  },
  subscribeLayout(listener: Listener) {
    layoutListeners.add(listener);
    return () => {
      layoutListeners.delete(listener);
    };
  },
  getSnapshot(): DisplayTabsState {
    return state;
  },
  getTabListSnapshot(): TabListSnapshot {
    return tabListSnapshot;
  },
  getLayoutSnapshot(): LayoutSnapshot {
    return layoutSnapshot;
  },
  openTab(spec: DisplayTabSpec, opts: OpenTabOptions = {}) {
    const activate = opts.activate ?? true;
    const openPanel = opts.openPanel ?? (activate ? true : state.panelOpen);
    const existingIndex = findIndex(state, spec.id);
    let nextTabs: DisplayTab[];
    if (existingIndex === -1) {
      const tab = { ...spec, ord: nextOrd++ };
      nextTabs = [...state.tabs, tab];
    } else {
      const previous = state.tabs[existingIndex];
      const refreshed = { ...spec, ord: previous.ord };
      nextTabs = state.tabs.map((tab, idx) =>
        idx === existingIndex ? refreshed : tab,
      );
    }
    const nextActiveTabId = activate ? spec.id : (state.activeTabId ?? spec.id);
    emit(
      {
        ...state,
        tabs: nextTabs,
        activeTabId: nextActiveTabId,
        panelOpen: openPanel,
      },
      {
        tabsChanged: true,
        layoutChanged: openPanel !== state.panelOpen,
      },
    );
  },
  activateTab(tabId: string) {
    if (findIndex(state, tabId) === -1) return;
    if (state.activeTabId === tabId && state.panelOpen) return;
    const tabsChanged = state.activeTabId !== tabId;
    const layoutChanged = !state.panelOpen;
    emit(
      { ...state, activeTabId: tabId, panelOpen: true },
      { tabsChanged, layoutChanged },
    );
  },
  closeTab(tabId: string) {
    viewerViewStateByKey.delete(tabId);
    const idx = findIndex(state, tabId);
    if (idx === -1) return;
    const remaining = state.tabs.filter((tab) => tab.id !== tabId);
    if (remaining.length === 0) {
      emit(
        { ...state, tabs: [], activeTabId: null, panelOpen: false },
        { tabsChanged: true, layoutChanged: state.panelOpen },
      );
      return;
    }
    let nextActive = state.activeTabId;
    if (state.activeTabId === tabId) {
      const fallback = remaining[idx - 1] ?? remaining[idx] ?? remaining[0];
      nextActive = fallback?.id ?? null;
    }
    emit(
      { ...state, tabs: remaining, activeTabId: nextActive },
      { tabsChanged: true },
    );
  },
  setPanelOpen(open: boolean) {
    if (state.panelOpen === open) return;
    emit({ ...state, panelOpen: open }, { layoutChanged: true });
  },
};
export const useDisplayTabList = () =>
  useSyncExternalStore(
    displayTabs.subscribeTabList,
    displayTabs.getTabListSnapshot,
    displayTabs.getTabListSnapshot,
  );
export const useHasDisplayTabs = (): boolean =>
  useSyncExternalStore(
    displayTabs.subscribeTabList,
    () => tabListSnapshot.tabs.length > 0,
    () => false,
  );
const useLayoutSlice = <T>(pick: (snapshot: LayoutSnapshot) => T) =>
  useSyncExternalStore(
    displayTabs.subscribeLayout,
    () => pick(displayTabs.getLayoutSnapshot()),
    () => pick(displayTabs.getLayoutSnapshot()),
  );
export const useDisplayPanelOpen = () => useLayoutSlice((s) => s.panelOpen);
