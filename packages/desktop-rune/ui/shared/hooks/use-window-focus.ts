import { useSyncExternalStore } from "react";

const readWindowFocused = () =>
  typeof document === "undefined" ? true : document.hasFocus();

const subscribe = (onStoreChange: () => void) => {
  window.addEventListener("focus", onStoreChange);
  window.addEventListener("blur", onStoreChange);
  document.addEventListener("visibilitychange", onStoreChange);
  return () => {
    window.removeEventListener("focus", onStoreChange);
    window.removeEventListener("blur", onStoreChange);
    document.removeEventListener("visibilitychange", onStoreChange);
  };
};

const SERVER_SNAPSHOT = () => true;

export function useWindowFocus(): boolean {
  return useSyncExternalStore(subscribe, readWindowFocused, SERVER_SNAPSHOT);
}
