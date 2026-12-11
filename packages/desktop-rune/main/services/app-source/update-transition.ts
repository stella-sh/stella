import { savedAgeMs } from "@stella/contracts/server-clock";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserWindow } from "../../../host/platform/index.ts";

export {
  claimRelaunchHold,
  UpdateTransition,
  type CoveredWindow,
  type HoldClaim,
  type HoldVerdict,
  type RelaunchHold,
  type UpdateHold,
} from "../../../host/services/update-transition.ts";

const HOLD_MAX_AGE_MS = 60_000;
const RELAUNCH_WINDOW_RECORD = "update-relaunch-window.json";
const QUIET_RELAUNCH_RECORD = path.resolve(import.meta.dir, "../../..", ".cache", "update-relaunch-quiet.json");

export type RelaunchWindow = "focused" | "behind" | "minimized" | "hidden";

export type RelaunchIntent = {
  shown: RelaunchWindow | null;
  verdict: "none" | "recent" | "same-launcher" | "expired" | "other-launcher" | "unreadable";
  ageMs?: number;
};

const RELAUNCH_WINDOWS: RelaunchWindow[] = ["focused", "behind", "minimized", "hidden"];
const SAME_LAUNCHER_MAX_AGE_MS = 30 * 60_000;

export const launcherInstance = (): string | null => {
  const instance = process.env.STELLA_LAUNCHER_INSTANCE?.trim();
  if (instance) return instance;
  const pipe = process.platform === "win32" ? /stella-launcher-(\d+)-/.exec(process.env.STELLA_LAUNCHER_PIPE ?? "") : null;
  return pipe ? `pipe-${pipe[1]}` : null;
};

/**
 * The launcher's run folder: the same in every version (unlike <desktop-rune>/.cache, which a release slot keeps to itself),
 * so the next engine finds the record whichever app folder it starts from.
 */
const launcherQuietRecord = () => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  return root ? path.join(root, "run", "update-relaunch-quiet.json") : null;
};

/**
 * Records how Stella's window should come back from a restart: as it is now, or, when it hasn't been put on screen yet (a
 * restart right after a quiet one, e.g. a take-back at launch), as the restart before it asked (`carried`). `above` is the
 * window of another app right above Stella's (see WindowStacking), so a window that was behind returns under that same window.
 * Returns what it recorded; anything but "focused" is a quiet restart the launcher and engine keep in the background.
 */
export const noteRelaunchWindow = (
  holdDir: string,
  win: BrowserWindow | null,
  focused: boolean,
  options: { carried?: RelaunchWindow | null; above?: string | null } = {},
): RelaunchWindow => {
  const shown: RelaunchWindow = options.carried
    ? options.carried
    : !win || win.isDestroyed()
      ? "hidden"
      : win.isMinimized()
        ? "minimized"
        : !win.isVisible()
          ? "hidden"
          : focused
            ? "focused"
            : "behind";
  const record = JSON.stringify({
    shown,
    since: Date.now(),
    launcher: launcherInstance(),
    ...(shown === "behind" && options.above ? { above: options.above } : {}),
  });
  try {
    mkdirSync(holdDir, { recursive: true });
    writeFileSync(path.join(holdDir, RELAUNCH_WINDOW_RECORD), record);
  } catch {
    return shown;
  }
  for (const file of [QUIET_RELAUNCH_RECORD, launcherQuietRecord()]) {
    if (!file) continue;
    try {
      if (shown === "focused") {
        rmSync(file, { force: true });
      } else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, record);
      }
    } catch {}
  }
  return shown;
};

export const takeRelaunchWindow = (holdDir: string): RelaunchIntent => {
  const file = path.join(holdDir, RELAUNCH_WINDOW_RECORD);
  let saved: { shown?: RelaunchWindow; since?: number; launcher?: string | null } | null = null;
  let missing = false;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    missing = (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    rmSync(file, { force: true });
  } catch {}
  if (missing) return { shown: null, verdict: "none" };
  if (!saved) return { shown: null, verdict: "unreadable" };
  const shown = saved?.shown && RELAUNCH_WINDOWS.includes(saved.shown) ? saved.shown : null;
  if (!shown || typeof saved.since !== "number") return { shown: null, verdict: "unreadable" };
  const ageMs = savedAgeMs(saved.since);
  if (ageMs <= HOLD_MAX_AGE_MS) return { shown, verdict: "recent", ageMs };
  const launcher = launcherInstance();
  if (!launcher || !saved.launcher) return { shown: null, verdict: "expired", ageMs };
  if (saved.launcher !== launcher) return { shown: null, verdict: "other-launcher", ageMs };
  return ageMs <= SAME_LAUNCHER_MAX_AGE_MS ? { shown, verdict: "same-launcher", ageMs } : { shown: null, verdict: "expired", ageMs };
};
