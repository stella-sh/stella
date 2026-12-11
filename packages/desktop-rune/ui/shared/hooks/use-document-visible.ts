import { useSyncExternalStore } from "react";

const readDocumentVisible = () =>
  typeof document === "undefined" ? true : document.visibilityState !== "hidden";

const subscribe = (onStoreChange: () => void) => {
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
};

const SERVER_SNAPSHOT = () => true;

/** Whether the window is showing (not minimized or hidden), focused or not. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, readDocumentVisible, SERVER_SNAPSHOT);
}
