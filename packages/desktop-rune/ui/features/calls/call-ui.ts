// What the call UI shares between its pieces: where the stage's video slot is in the window, the
// window's size, the last call this device left (for the short "Call ended" line), and a clock.

import { useEffect, useState, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";

export type Rect = { x: number; y: number; w: number; h: number };

export type CallUi = {
  /** The stage's video slot (window points) and the conversation it belongs to; null while no stage shows video. */
  slot: (Rect & { conversationId: string }) | null;
  /** The main window's size. */
  window: { w: number; h: number } | null;
  /** The call this device just left, shown as "Call ended" for a few seconds. */
  ended: { conversationId: string; durationMs: number; at: number } | null;
};

const SPLIT_KEY = "stella.calls.split";
export const SPLIT_DEFAULT = 0.45;
export const SPLIT_MIN = 0.22;
export const SPLIT_MAX = 0.78;
const ENDED_SHOWN_MS = 5_000;

let state: CallUi = { slot: null, window: null, ended: null };
const listeners = new Set<() => void>();
let endedTimer: ReturnType<typeof setTimeout> | null = null;

const set = (patch: Partial<CallUi>) => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const sameRect = (a: Rect | null, b: Rect | null) => a === b || (!!a && !!b && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5);

export const callUi = {
  get: () => state,
  setSlot(conversationId: string, rect: Rect) {
    if (state.slot?.conversationId === conversationId && sameRect(state.slot, rect)) return;
    set({ slot: { ...rect, conversationId } });
  },
  clearSlot(conversationId: string) {
    if (state.slot?.conversationId === conversationId) set({ slot: null });
  },
  setWindow(size: { w: number; h: number }) {
    if (state.window && Math.abs(state.window.w - size.w) < 0.5 && Math.abs(state.window.h - size.h) < 0.5) return;
    set({ window: size });
  },
  ended(conversationId: string, durationMs: number) {
    if (endedTimer) clearTimeout(endedTimer);
    set({ ended: { conversationId, durationMs, at: Date.now() } });
    endedTimer = setTimeout(() => set({ ended: null }), ENDED_SHOWN_MS);
  },
  clearEnded() {
    if (endedTimer) clearTimeout(endedTimer);
    endedTimer = null;
    if (state.ended) set({ ended: null });
  },
};

export const useCallUi = (): CallUi => useSyncExternalStore(subscribe, callUi.get);

const readSplit = (): number => {
  const value = Number(uiState.getItem(SPLIT_KEY));
  return Number.isFinite(value) && value >= SPLIT_MIN && value <= SPLIT_MAX ? value : SPLIT_DEFAULT;
};

let split = readSplit();
const splitListeners = new Set<() => void>();

export const callSplit = {
  get: () => split,
  set(value: number, persist: boolean) {
    split = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, value));
    if (persist) uiState.setItem(SPLIT_KEY, split.toFixed(3));
    for (const listener of splitListeners) listener();
  },
};

export const useCallSplit = (): number =>
  useSyncExternalStore((l) => {
    splitListeners.add(l);
    return () => {
      splitListeners.delete(l);
    };
  }, callSplit.get);

/** Now, once a second while `on`. */
export function useNow(on = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

export const firstName = (name: string | undefined, fallback: string) => name?.trim().split(/\s+/u)[0] || fallback;