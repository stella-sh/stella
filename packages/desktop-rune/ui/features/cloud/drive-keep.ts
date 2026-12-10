import { useEffect, useSyncExternalStore } from "react";
import type { DriveKeepState } from "@stella/contracts/drive-keep";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";

// "Keep on this computer" for the account's own Stella Drive: which files and folders (a folder's path ends in "/")
// stay downloaded here, from the runtime's Drive sync. Only meaningful while the sync keeps files in the cloud until
// they are needed (onDemand); otherwise every file is already here and the choice isn't offered.

const POLL_MS = 1_500;
// Asking again while the runtime starts: soon at first, then less often.
const NOT_READY_RETRY_MS = [1_000, 2_000, 3_000, 5_000];
const SETTLE_AFTER_KEEP_MS = 15_000;
const SETTLE_AFTER_RELEASE_MS = 30_000;

const states = new Map<string, DriveKeepState>();
let onDemand = false;
let version = 0;
let settleUntil = 0;
const listeners = new Set<() => void>();

const emit = () => {
  version += 1;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const keepApi = () => (typeof window === "undefined" ? null : (window.desktop?.driveKeep ?? null));

export const folderKeepPath = (folder: string): string => `${folder.replace(/\/+$/, "")}/`;

/** Reads the keep state of these paths; false while the runtime can't answer yet (starting, waking, restarting). */
const refresh = async (paths: readonly string[]): Promise<boolean> => {
  const api = keepApi();
  if (!api || paths.length === 0) return true;
  const snapshot = await api.state([...paths]).catch(() => null);
  if (!snapshot || snapshot.pending) return false;
  let changed = snapshot.onDemand !== onDemand;
  onDemand = snapshot.onDemand;
  for (const state of snapshot.states) {
    const before = states.get(state.path);
    if (before && before.kept === state.kept && before.keptBy === state.keptBy && before.local === state.local) continue;
    states.set(state.path, state);
    changed = true;
  }
  if (changed) emit();
  return true;
};

/** Files on their way down or back to the cloud: worth asking again soon. */
const settling = (paths: readonly string[]): boolean =>
  Date.now() < settleUntil || paths.some((path) => {
    const state = states.get(path);
    return Boolean(state?.kept && state.local === false);
  });

export type DriveKeepView = { onDemand: boolean; get: (path: string) => DriveKeepState | undefined };

const read = (): DriveKeepView => ({ onDemand, get: (path) => states.get(path) });

/** The keep state as last read, for rows whose list keeps it current with useDriveKeep. */
export const useDriveKeepView = (): DriveKeepView => {
  useSyncExternalStore(subscribe, () => version);
  return read();
};

/** Keeps these Drive paths' keep state current while they are on screen. */
export const useDriveKeep = (paths: readonly string[], enabled = true): DriveKeepView => {
  useSyncExternalStore(subscribe, () => version);
  const joined = enabled ? paths.join("\n") : "";
  useEffect(() => {
    if (!joined) return;
    const list = joined.split("\n");
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let notReady = 0;
    const tick = async () => {
      timer = null;
      const answered = await refresh(list);
      if (!live || timer) return;
      if (!answered) {
        timer = setTimeout(() => void tick(), NOT_READY_RETRY_MS[Math.min(notReady, NOT_READY_RETRY_MS.length - 1)]);
        notReady += 1;
        return;
      }
      notReady = 0;
      if (settling(list)) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    const unsubscribe = subscribe(() => {
      if (live && !timer && settling(list)) timer = setTimeout(() => void tick(), POLL_MS);
    });
    return () => {
      live = false;
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [joined]);
  return read();
};

/** Keeps Drive files or folders on this computer, or lets them go back to the cloud when not needed. */
export const setDriveKept = async (paths: readonly string[], kept: boolean): Promise<void> => {
  const api = keepApi();
  if (!api || paths.length === 0) return;
  // Shown at once; the sync's own answer follows.
  for (const path of paths) {
    const before = states.get(path);
    states.set(path, { path, kept, keptBy: null, local: before?.local ?? null });
    if (!path.endsWith("/")) continue;
    // Letting a folder go lets go of everything in it; keeping it keeps everything not already kept.
    for (const [inner, state] of states) {
      if (inner === path || !inner.startsWith(path)) continue;
      if (!kept) states.set(inner, { ...state, kept: false, keptBy: null });
      else if (!state.kept) states.set(inner, { ...state, kept: true, keptBy: path });
    }
  }
  settleUntil = Date.now() + (kept ? SETTLE_AFTER_KEEP_MS : SETTLE_AFTER_RELEASE_MS);
  emit();
  try {
    await api.setKept([...paths], kept);
  } catch (error) {
    showToast({ title: kept ? translateNow("cloudDrive.keep.keepFailed") : translateNow("cloudDrive.keep.changeFailed"), description: error instanceof Error && error.message ? error.message : translateNow("cloudDrive.tryAgainSoon"), variant: "error" });
  }
  await refresh(paths);
};
/** "Keep on this computer" for a Drive file, and for the folder it is in (none while every file stays here anyway). */
export const keepMenuItems = (keep: DriveKeepView, filePath: string, folder: string): Array<{ label: string; checked: boolean; enabled: boolean; run: () => void }> => {
  if (!keep.onDemand) return [];
  const file = keep.get(filePath);
  // A file kept by its folder stays checked; the folder's own item lets it go.
  const items = [{ label: translateNow("cloudDrive.keep.keepHere"), checked: Boolean(file?.kept), enabled: !file?.keptBy, run: () => void setDriveKept([filePath], !file?.kept) }];
  if (folder) {
    const folderPath = folderKeepPath(folder);
    const state = keep.get(folderPath);
    const name = folder.split("/").pop() ?? folder;
    items.push({ label: translateNow("cloudDrive.keep.keepFolderHere", { name }), checked: Boolean(state?.kept), enabled: !state?.keptBy, run: () => void setDriveKept([folderPath], !state?.kept) });
  }
  return items;
};

/** The "Keep on this computer" item for one Drive path (a folder's ends in "/"), or null while every file stays here. */
export const keepMenuItem = (keep: DriveKeepView, path: string): { label: string; checked: boolean; enabled: boolean; run: () => void } | null => {
  if (!keep.onDemand) return null;
  const state = keep.get(path);
  return { label: translateNow("cloudDrive.keep.keepHere"), checked: Boolean(state?.kept), enabled: !state?.keptBy, run: () => void setDriveKept([path], !state?.kept) };
};
