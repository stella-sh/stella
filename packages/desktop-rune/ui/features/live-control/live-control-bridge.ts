import { useSyncExternalStore } from "react";
import type { LiveState, LiveWindow } from "@stella/contracts/desktop/live-control";
import { uiState } from "@/platform/ui-state";

export type { LiveState, LiveWindow };

export type LiveControlBridge = NonNullable<Window["desktop"]>["liveControl"];

export const liveControlBridge = (): LiveControlBridge | null => {
  const desktop = window.desktop;
  if (desktop?.platform !== "darwin") return null;
  return desktop.liveControl ?? null;
};

export const RUNNING_PHASES: ReadonlySet<LiveState["phase"]> = new Set(["watching", "acting", "confirm"]);

const DISCLOSED_KEY = "stella.liveControl.disclosed";
const listeners = new Set<() => void>();

const readDisclosed = () => uiState.getItem(DISCLOSED_KEY) === "1";

export function acceptLiveControlDisclosure(): void {
  uiState.setItem(DISCLOSED_KEY, "1");
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const stopExternal = uiState.onExternalChange((key) => {
    if (key === DISCLOSED_KEY) listener();
  });
  return () => {
    listeners.delete(listener);
    stopExternal();
  };
};

export const useLiveControlDisclosed = (): boolean => useSyncExternalStore(subscribe, readDisclosed, readDisclosed);