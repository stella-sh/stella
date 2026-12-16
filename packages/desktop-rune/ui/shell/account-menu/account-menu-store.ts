import { useSyncExternalStore } from "react";

export type AccountMenuPage = "main" | "devices";

const CLOSED = { open: false, page: "main" as AccountMenuPage };
let state = CLOSED;
const listeners = new Set<() => void>();

const set = (next: typeof state) => {
  if (state.open === next.open && state.page === next.page) return;
  state = next;
  for (const listener of listeners) listener();
};

export const accountMenu = {
  open: () => set({ open: true, page: "main" }),
  show: (page: AccountMenuPage) => set({ ...state, page }),
  close: () => set(CLOSED),
  toggle: () => set(state.open ? CLOSED : { open: true, page: "main" }),
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useAccountMenu = () =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => CLOSED,
  );