import fs from "node:fs";
import { sleep } from "../shared/effect-timers.js";

/**
 * A first install opens Stella from a prebuilt app bundle, without git or
 * packages, and the launcher then sets up the rest of the app's folder behind
 * it: the git checkout, its signature and the packages. While it does, it
 * keeps its progress in the file STELLA_APP_HYDRATION names:
 *
 *   { "status": "pending" | "running" | "done" | "failed", "pid": n,
 *     "step": "...", "waitingForConnection": true, "error": "..." }
 *
 * Anything that needs git or the packages (changing Stella, updating it,
 * building from source) waits on it with `waitForAppHydration` instead of
 * failing or doing the same work beside it.
 */

export const APP_HYDRATION_ENV = "STELLA_APP_HYDRATION";

export type AppHydrationState = {
  status: "pending" | "running" | "done" | "failed";
  pid?: number;
  step?: string;
  waitingForConnection?: boolean;
  error?: string;
};

const POLL_MS = 500;
const UNREADABLE_POLLS = 6;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const hydrationFile = (): string | null =>
  process.env[APP_HYDRATION_ENV]?.trim() || null;

export const readAppHydration = (): AppHydrationState | null => {
  const file = hydrationFile();
  if (!file) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as AppHydrationState;
    return typeof state?.status === "string" ? state : null;
  } catch {
    return null;
  }
};

const isHydrating = (state: AppHydrationState): boolean => {
  if (state.status !== "pending" && state.status !== "running") return false;
  // A launcher that quit part way leaves "running"; the next launch resumes.
  return typeof state.pid !== "number" || alive(state.pid);
};

/** True while the launcher is still setting up the app's folder. */
export const appHydrationInProgress = (): boolean => {
  const state = readAppHydration();
  // A brief read failure while the launcher changes the file isn't completion.
  return state ? isHydrating(state) : hydrationFile() !== null;
};

export class AppHydrationError extends Error {}

/**
 * Resolves once the app's folder is set up. Throws when the launcher could not
 * finish it (or quit part way), so the caller reports that instead of acting
 * on a folder without git or packages.
 */
export const waitForAppHydration = async (
  options: {
    signal?: AbortSignal;
    onWait?: (state: AppHydrationState) => void;
    onConnectionWait?: (waiting: boolean) => void;
  } = {},
): Promise<{ waited: boolean }> => {
  if (!hydrationFile()) return { waited: false };
  let waited = false;
  let notified = false;
  let unreadable = 0;
  let waitingForConnection = false;
  while (!options.signal?.aborted) {
    const state = readAppHydration();
    if (state?.status === "done") return { waited };
    if (state) {
      unreadable = 0;
      if (!isHydrating(state)) {
        throw new AppHydrationError(
          state.status === "failed"
            ? `Stella could not finish installing${state.error ? `: ${state.error}` : "."} Restart Stella to try again.`
            : "Stella has not finished installing. Restart Stella to finish.",
        );
      }
      if (!notified) {
        notified = true;
        options.onWait?.(state);
      }
      const waiting = state.waitingForConnection === true;
      if (waiting !== waitingForConnection) {
        waitingForConnection = waiting;
        options.onConnectionWait?.(waiting);
      }
    } else if (++unreadable > UNREADABLE_POLLS) {
      throw new AppHydrationError("Stella couldn't read its setup status. Restart Stella to finish installing.");
    }
    waited = true;
    await sleep(POLL_MS);
  }
  throw new AppHydrationError("Stopped waiting for Stella to finish installing.");
};
