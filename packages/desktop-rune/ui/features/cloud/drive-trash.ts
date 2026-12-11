import { createElement } from "react";
import type { DriveTrashEntry } from "@stella/contracts/backend/drive";
import { backendClient } from "@/platform/backend/backend-client";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { showInViewer } from "@/features/workspace-display/open-payload";
import { showToast } from "@/kit";
import { forgetDrivePathKinds } from "./drive-folder";

/**
 * Deleting from the account's Drive (or this computer's own, signed out): everything goes to Recently
 * deleted, where it stays restorable for 30 days and no longer counts toward storage. Each delete
 * says what went, with Undo.
 */

export const DRIVE_TRASH_TAB_ID = "drive-trash";
/** Long enough to read the toast and reach Undo. */
const UNDO_TOAST_MS = 8_000;

const listeners = new Set<() => void>();

/** Runs `listener` after this window deleted or restored Drive files (a folder listing rereads). */
export const onDriveTrashChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const changed = (): void => {
  forgetDrivePathKinds();
  for (const listener of listeners) listener();
};

const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

/** A Drive path as the store takes it; a folder keeps one trailing `/`, so it's never taken for a file of its name. */
const drivePathOf = (path: string): string => {
  const clean = path.trim().replace(/^\/+/, "");
  return clean.endsWith("/") ? `${clean.replace(/\/+$/, "")}/` : clean;
};

/** Open viewer tabs of what went (a file, or anything under a deleted folder) close: their file is gone. */
const closeTabsOf = (entries: readonly DriveTrashEntry[]): void => {
  for (const tab of displayTabs.getSnapshot().tabs) {
    const path = tab.payload?.cloudDriveOwner ? null : tab.payload?.cloudDrivePath;
    if (!path) continue;
    const gone = entries.some((entry) => path === entry.path || (entry.kind === "folder" && path.startsWith(`${entry.path}/`)));
    if (gone) displayTabs.closeTab(tab.id);
  }
};

const whatWent = (entries: readonly DriveTrashEntry[]): string =>
  entries.length === 1 ? `“${entries[0]!.name}”` : `${entries.length} items`;

/** Moves files or folders (their Drive paths) to Recently deleted, with an Undo toast. True when something went. */
export const deleteFromDrive = async (paths: readonly string[]): Promise<boolean> => {
  try {
    const { entries } = await backendClient.call("drive.moveToTrash", { paths: paths.map(drivePathOf), exact: true });
    changed();
    if (entries.length === 0) {
      showToast({ title: "Already deleted" });
      return false;
    }
    closeTabsOf(entries);
    showToast({
      title: `Deleted ${whatWent(entries)}`,
      duration: UNDO_TOAST_MS,
      action: { label: "Undo", onClick: () => void restoreToDrive(entries.map((entry) => entry.id)) },
    });
    return true;
  } catch (error) {
    showToast({ title: "Couldn't delete", description: errorText(error, "Try again in a moment."), variant: "error" });
    return false;
  }
};

/** Puts Recently deleted entries back, saying where they went. */
export const restoreToDrive = async (ids: readonly string[]): Promise<boolean> => {
  try {
    const { restored, failed } = await backendClient.call("drive.restore", { ids: [...ids] });
    changed();
    if (restored.length > 0) {
      const renamed = restored.reduce((sum, item) => sum + item.renamed, 0);
      showToast({
        title: restored.length === 1 ? `Restored to ${restored[0]!.path}` : `Restored ${restored.length} items`,
        ...(renamed > 0 ? { description: `${renamed} file${renamed === 1 ? " was" : "s were"} put back under a new name, beside the file that took its place.` } : {}),
      });
    }
    if (failed.length > 0) showToast({ title: "Couldn't restore", description: failed[0]!.reason, variant: "error" });
    return restored.length > 0;
  } catch (error) {
    showToast({ title: "Couldn't restore", description: errorText(error, "Try again in a moment."), variant: "error" });
    return false;
  }
};

/** Removes Recently deleted entries for good (all of them with `"all"`). */
export const deleteFromDriveForever = async (which: readonly string[] | "all"): Promise<boolean> => {
  try {
    await backendClient.call("drive.deleteForever", which === "all" ? { all: true } : { ids: [...which] });
    changed();
    return true;
  } catch (error) {
    showToast({ title: "Couldn't delete", description: errorText(error, "Try again in a moment."), variant: "error" });
    return false;
  }
};

/** Opens Recently deleted in the viewer. */
export const openDriveTrashTab = async (): Promise<void> => {
  const { DriveTrashTabContent } = await import("@/shell/display/DriveTrashTabContent");
  displayTabs.openTab(
    { id: DRIVE_TRASH_TAB_ID, kind: "trash", title: "Recently deleted", render: () => createElement(DriveTrashTabContent) },
    { activate: true, openPanel: displayTabs.getLayoutSnapshot().panelOpen },
  );
  showInViewer(DRIVE_TRASH_TAB_ID);
};
