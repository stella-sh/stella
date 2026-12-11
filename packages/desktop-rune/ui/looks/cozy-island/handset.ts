import { useSyncExternalStore } from "react";
import { getPlatform } from "@/platform/desktop/platform";
import { useViewport } from "../../kit/viewport";

/** The pocket phone's measures: its case, the screen inset in it, and the grid of app tiles on the screen. */
export const PHONE = {
  id: "island-phone",
  x: 20,
  w: 240,
  bezel: 8,
  brow: 20,
  pad: 22,
  tile: 56,
  gap: 14,
  row: 84,
  head: 122,
  columns: 3,
  /** The width the phone keeps for itself beside the conversation. */
  room: 252,
};

/** The phone folded into a bar along the top, for a window too small to stand it up in. */
export const BAR = { x: 12, y: 6, h: 44, pad: 6, tile: 32, gap: 7 };

export type PhoneMode = "phone" | "bar";

const modeOf = (w: number, h: number): PhoneMode => (w >= 900 && h >= 620 ? "phone" : "bar");
export const phoneMode = (): PhoneMode => modeOf(window.innerWidth, window.innerHeight);
export const usePhoneMode = (): PhoneMode => useViewport(modeOf);

/** macOS keeps its window buttons at the top-left, so the phone stands under them there. */
export const phoneTop = () => (getPlatform() === "darwin" ? 46 : 20);

/** Where the app in a slot sits, from the phone's own corner. */
export const cell = (slot: number) => ({
  left: PHONE.pad + (slot % PHONE.columns) * (PHONE.tile + PHONE.gap),
  top: PHONE.head + Math.floor(slot / PHONE.columns) * PHONE.row,
});

/** The folded bar's start edge: clear of macOS's window buttons there. */
export const barLeft = () => (getPlatform() === "darwin" ? 84 : BAR.x);

/** Where the app in a slot sits along the folded bar, from the bar's own corner. */
export const barCell = (slot: number) => BAR.pad + slot * (BAR.tile + BAR.gap);

export const rowsFor = (apps: number) => Math.ceil(apps / PHONE.columns);

/** Each app's own tile colour, by the id of its button. */
export const TILE_OF: Record<string, number> = {
  "left-rail-btn-files": 0,
  "left-rail-btn-apps": 2,
  "left-rail-btn-stella": 4,
  "left-rail-btn-search": 3,
  "left-rail-btn-browser": 5,
  "left-rail-btn-email": 1,
  "notification-bell": 1,
  "topbar-schedule-button": 5,
  "work-models-button": 2,
  "shell-settings-menu-trigger": 0,
  "shell-topbar-account-signin": 0,
  "shell-topbar-account-settings-trigger": 3,
};

let places = 4;
const watchers = new Set<() => void>();
const watch = (onChange: () => void) => {
  watchers.add(onChange);
  return () => void watchers.delete(onChange);
};

/** How many places lead the grid: the top bar's own apps take the slots after them. */
export function setPlaceCount(count: number) {
  if (count === places) return;
  places = count;
  for (const each of watchers) each();
}
export const usePlaceCount = () => useSyncExternalStore(watch, () => places);
