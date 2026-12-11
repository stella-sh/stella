import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";

export type ReduceMotionPreference = "system" | "on" | "off";

const REDUCE_MOTION_KEY = "stella-reduce-motion";
const INTERFACE_PREFERENCES_CHANGED_EVENT =
  "stella:interface-preferences-changed";
const REDUCE_MOTION_ATTRIBUTE = "data-reduce-motion";

const isReduceMotionPreference = (
  value: string | null,
): value is ReduceMotionPreference =>
  value === "system" || value === "on" || value === "off";

const readReduceMotionPreference = (): ReduceMotionPreference => {
  if (typeof window === "undefined") return "system";
  const raw = uiState.getItem(REDUCE_MOTION_KEY);
  return isReduceMotionPreference(raw) ? raw : "system";
};

const systemPrefersReducedMotion = (): boolean => {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
};

const resolveReduceMotion = (preference: ReduceMotionPreference): boolean => {
  if (preference === "on") return true;
  if (preference === "off") return false;
  return systemPrefersReducedMotion();
};

const applyToDocument = (reduceMotionPreference: ReduceMotionPreference) => {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute(
    REDUCE_MOTION_ATTRIBUTE,
    resolveReduceMotion(reduceMotionPreference) ? "reduce" : "no-preference",
  );
};

const prefListeners = new Set<() => void>();
const resolvedListeners = new Set<() => void>();
let externalSubscribed = false;

const notifyAll = () => {
  for (const l of prefListeners) l();
  for (const l of resolvedListeners) l();
};

const ensureExternalSubscribed = () => {
  if (externalSubscribed || typeof window === "undefined") return;
  externalSubscribed = true;
  uiState.onExternalChange((key) => {
    if (key !== REDUCE_MOTION_KEY) return;
    applyToDocument(readReduceMotionPreference());
    notifyAll();
  });
  window.addEventListener(INTERFACE_PREFERENCES_CHANGED_EVENT, notifyAll);
};

const dispatchChanged = () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(INTERFACE_PREFERENCES_CHANGED_EVENT));
};

if (typeof window !== "undefined") {
  applyToDocument(readReduceMotionPreference());

  const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  media?.addEventListener?.("change", () => {
    if (readReduceMotionPreference() === "system") {
      applyToDocument("system");
      dispatchChanged();
    } else {
      for (const l of resolvedListeners) l();
    }
  });
}

export const getReduceMotionPreference = (): ReduceMotionPreference =>
  readReduceMotionPreference();

export const setReduceMotionPreference = (
  preference: ReduceMotionPreference,
) => {
  if (typeof window === "undefined") return;
  uiState.setItem(REDUCE_MOTION_KEY, preference);
  applyToDocument(preference);
  dispatchChanged();
};

const subscribePref = (onStoreChange: () => void) => {
  ensureExternalSubscribed();
  prefListeners.add(onStoreChange);
  return () => {
    prefListeners.delete(onStoreChange);
  };
};

const subscribeResolved = (onStoreChange: () => void) => {
  ensureExternalSubscribed();
  resolvedListeners.add(onStoreChange);
  return () => {
    resolvedListeners.delete(onStoreChange);
  };
};

const SERVER_PREF = (): ReduceMotionPreference => "system";
const SERVER_RESOLVED = () => false;

export const useInterfacePreferences = () => {
  const reduceMotion = useSyncExternalStore<ReduceMotionPreference>(
    subscribePref,
    getReduceMotionPreference,
    SERVER_PREF,
  );

  return { reduceMotion };
};

/** `useReducedMotion` outside React. */
export const getResolvedReduceMotion = (): boolean =>
  resolveReduceMotion(readReduceMotionPreference());

/** Whether decorative motion should pause: Reduce motion is On, or System while the OS asks for it. */
export const useReducedMotion = (): boolean =>
  useSyncExternalStore<boolean>(
    subscribeResolved,
    getResolvedReduceMotion,
    SERVER_RESOLVED,
  );
