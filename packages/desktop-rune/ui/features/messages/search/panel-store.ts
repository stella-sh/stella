import { useSyncExternalStore } from "react";

export type SearchScope = "conversation" | "team" | "everywhere";

export type MessagesPanelState = {
  kind: "search" | "pins" | null;
  scope: SearchScope;
  query: string;
  fromPersonId: string | null;
  /** Bumped whenever the search field should take focus again (a repeated shortcut). */
  focusNonce: number;
  switcherOpen: boolean;
};

let state: MessagesPanelState = { kind: null, scope: "conversation", query: "", fromPersonId: null, focusNonce: 0, switcherOpen: false };
const listeners = new Set<() => void>();

const set = (patch: Partial<MessagesPanelState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const SIDE_PANEL_W = 360;

/** Which panel sits beside the open conversation (search or pins) and the quick switcher. */
export const messagesPanel = {
  get: () => state,
  toggle(kind: "search" | "pins") {
    if (state.kind === kind) set({ kind: null });
    else set({ kind, ...(kind === "search" ? { scope: "conversation" as const, focusNonce: state.focusNonce + 1 } : {}) });
  },
  openSearch(options: { scope: SearchScope; query?: string }) {
    set({ kind: "search", scope: options.scope, ...(options.query !== undefined ? { query: options.query, fromPersonId: null } : {}), focusNonce: state.focusNonce + 1, switcherOpen: false });
  },
  setScope(scope: SearchScope) {
    set({ scope, fromPersonId: scope === state.scope ? state.fromPersonId : null });
  },
  setQuery(query: string) {
    set({ query });
  },
  setFrom(fromPersonId: string | null) {
    set({ fromPersonId });
  },
  close() {
    set({ kind: null });
  },
  setSwitcherOpen(open: boolean) {
    set({ switcherOpen: open });
  },
};

export const useMessagesPanel = (): MessagesPanelState => useSyncExternalStore(subscribe, messagesPanel.get);