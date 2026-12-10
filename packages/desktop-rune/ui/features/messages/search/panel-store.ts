import { useSyncExternalStore } from "react";
import { onMessagesAccountChange } from "../outbox";

export type SearchScope = "conversation" | "team" | "everywhere";

export type MessagesPanelState = {
  kind: "search" | "pins" | null;
  scope: SearchScope;
  query: string;
  fromPersonId: string | null;
  fromName: string | null;
  /** Bumped whenever the search field should take focus again (a repeated shortcut). */
  focusNonce: number;
  switcherOpen: boolean;
};

const INITIAL: MessagesPanelState = { kind: null, scope: "conversation", query: "", fromPersonId: null, fromName: null, focusNonce: 0, switcherOpen: false };
let state: MessagesPanelState = INITIAL;
const listeners = new Set<() => void>();

const set = (patch: Partial<MessagesPanelState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

onMessagesAccountChange(() => set(INITIAL));

export const SIDE_PANEL_W = 360;

/** Which panel sits beside the open conversation (search or pins) and the quick switcher. */
export const messagesPanel = {
  get: () => state,
  toggle(kind: "search" | "pins") {
    if (state.kind === kind) set({ kind: null });
    else set({ kind, ...(kind === "search" ? { scope: "conversation" as const, focusNonce: state.focusNonce + 1 } : {}) });
  },
  openSearch(options: { scope: SearchScope; query?: string }) {
    set({ kind: "search", scope: options.scope, ...(options.query !== undefined ? { query: options.query, fromPersonId: null, fromName: null } : {}), focusNonce: state.focusNonce + 1, switcherOpen: false });
  },
  setScope(scope: SearchScope) {
    set(scope === state.scope ? { scope } : { scope, fromPersonId: null, fromName: null });
  },
  setQuery(query: string) {
    set({ query });
  },
  setFrom(person: { id: string; name: string } | null) {
    set({ fromPersonId: person?.id ?? null, fromName: person?.name ?? null });
  },
  close() {
    set({ kind: null });
  },
  setSwitcherOpen(open: boolean) {
    set({ switcherOpen: open });
  },
};

export const useMessagesPanel = (): MessagesPanelState => useSyncExternalStore(subscribe, messagesPanel.get);
/** Which side panel is open, without re-rendering on every keystroke in it. */
export const useMessagesPanelKind = (): MessagesPanelState["kind"] => useSyncExternalStore(subscribe, () => state.kind);
/** The quick switcher's own chord: Ctrl/⌘+K stays Stella's Search. */
export const SWITCHER_CHORD = "mod+j";
export const SWITCHER_SHORTCUT_LABEL = process.platform === "darwin" ? "⌘J" : "Ctrl+J";
