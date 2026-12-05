import { savedAgeMs } from "@stella/contracts/server-clock";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserWindow } from "../../../host/platform/index.ts";
import type { UpdateHold } from "../../../host/services/update-transition.ts";

export { UpdateTransition, type CoveredWindow, type RelaunchHold, type UpdateHold } from "../../../host/services/update-transition.ts";

const HOLD_MAX_AGE_MS = 60_000;
const HOLD_RECORD = "update-hold.json";
const RELAUNCH_WINDOW_RECORD = "update-relaunch-window.json";
const QUIET_RELAUNCH_RECORD = path.resolve(import.meta.dir, "../../..", ".cache", "update-relaunch-quiet.json");

export type PendingHold = { backgroundColor: string; image: string };

export const pendingHold = (holdDir: string): PendingHold | null => {
  try {
    const hold = JSON.parse(readFileSync(path.join(holdDir, HOLD_RECORD), "utf8")) as UpdateHold;
    if (savedAgeMs(hold.since) > HOLD_MAX_AGE_MS || !existsSync(hold.image)) return null;
    return { backgroundColor: hold.dark ? "#1c1c1e" : "#f2f2f3", image: hold.image };
  } catch {
    return null;
  }
};

export type RelaunchWindow = "focused" | "behind" | "minimized" | "hidden";

const RELAUNCH_WINDOWS: RelaunchWindow[] = ["focused", "behind", "minimized", "hidden"];

export const noteRelaunchWindow = (holdDir: string, win: BrowserWindow | null, focused: boolean) => {
  const shown: RelaunchWindow =
    !win || win.isDestroyed()
      ? "hidden"
      : win.isMinimized()
        ? "minimized"
        : !win.isVisible()
          ? "hidden"
          : focused
            ? "focused"
            : "behind";
  try {
    mkdirSync(holdDir, { recursive: true });
    writeFileSync(path.join(holdDir, RELAUNCH_WINDOW_RECORD), JSON.stringify({ shown, since: Date.now() }));
  } catch {
    return;
  }
  try {
    if (shown === "focused") {
      rmSync(QUIET_RELAUNCH_RECORD, { force: true });
    } else {
      mkdirSync(path.dirname(QUIET_RELAUNCH_RECORD), { recursive: true });
      writeFileSync(QUIET_RELAUNCH_RECORD, JSON.stringify({ shown, since: Date.now() }));
    }
  } catch {}
};

export const takeRelaunchWindow = (holdDir: string): RelaunchWindow | null => {
  const file = path.join(holdDir, RELAUNCH_WINDOW_RECORD);
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { shown?: RelaunchWindow; since?: number };
    rmSync(file, { force: true });
    if (typeof saved.since !== "number" || savedAgeMs(saved.since) > HOLD_MAX_AGE_MS) return null;
    return saved.shown && RELAUNCH_WINDOWS.includes(saved.shown) ? saved.shown : null;
  } catch {
    return null;
  }
};
