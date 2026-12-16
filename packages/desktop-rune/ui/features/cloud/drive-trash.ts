import { createElement } from "react";
import { copyDisplayPath } from "./copy-display-path";
import type { DriveTrashEntry } from "@stella/contracts/backend/drive";
import { backendClient } from "@/platform/backend/backend-client";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { showInViewer } from "@/features/workspace-display/open-payload";
import { showToast } from "@/kit";
import { translateNow, translatePluralNow } from "@/shared/i18n";
import { forgetDrivePathKinds } from "./drive-folder";

export const DRIVE_TRASH_TAB_ID = "drive-trash";
const UNDO_TOAST_MS = 8_000;

const listeners = new Set<() => void>();

export const onDriveTrashChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Files moved, went to Recently deleted or came back: open folders read again. */
export const driveChanged = (): void => {
  forgetDrivePathKinds();
  for (const listener of listeners) listener();
};

const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const drivePathOf = (path: string): string => {
  const clean = path.trim().replace(/^\/+/, "");
  return clean.endsWith("/") ? `${clean.replace(/\/+$/, "")}/` : clean;
};

const closeTabsOf = (entries: readonly DriveTrashEntry[]): void => {
  for (const tab of displayTabs.getSnapshot().tabs) {
    const path = tab.payload?.cloudDriveOwner ? null : tab.payload?.cloudDrivePath;
    if (!path) continue;
    const gone = entries.some((entry) => path === entry.path || (entry.kind === "folder" && path.startsWith(`${entry.path}/`)));
    if (gone) displayTabs.closeTab(tab.id);
  }
};

export const deleteFromDrive = async (paths: readonly string[]): Promise<boolean> => {
  try {
    const { entries } = await backendClient.call("drive.moveToTrash", { paths: paths.map(drivePathOf), exact: true });
    driveChanged();
    if (entries.length === 0) {
      showToast({ title: translateNow("cloudDrive.trash.alreadyDeleted") });
      return false;
    }
    closeTabsOf(entries);
    showToast({
      title:
        entries.length === 1
          ? translateNow("cloudDrive.trash.deletedOne", { name: entries[0]!.name })
          : translatePluralNow("cloudDrive.trash.deletedMany", entries.length),
      duration: UNDO_TOAST_MS,
      action: { label: translateNow("cloudDrive.trash.undo"), onClick: () => void restoreToDrive(entries.map((entry) => entry.id)) },
    });
    return true;
  } catch (error) {
    showToast({ title: translateNow("cloudDrive.trash.deleteFailed"), description: errorText(error, translateNow("cloudDrive.tryAgainSoon")), variant: "error" });
    return false;
  }
};

export const restoreToDrive = async (ids: readonly string[]): Promise<boolean> => {
  try {
    const { restored, failed } = await backendClient.call("drive.restore", { ids: [...ids] });
    driveChanged();
    if (restored.length > 0) {
      const renamed = restored.reduce((sum, item) => sum + item.renamed, 0);
      showToast({
        title:
          restored.length === 1
            ? translateNow("cloudDrive.trash.restoredTo", { path: copyDisplayPath(restored[0]!.path) })
            : translatePluralNow("cloudDrive.trash.restoredMany", restored.length),
        ...(renamed > 0 ? { description: translatePluralNow("cloudDrive.trash.renamed", renamed) } : {}),
      });
    }
    if (failed.length > 0) showToast({ title: translateNow("cloudDrive.trash.restoreFailed"), description: failed[0]!.reason, variant: "error" });
    return restored.length > 0;
  } catch (error) {
    showToast({ title: translateNow("cloudDrive.trash.restoreFailed"), description: errorText(error, translateNow("cloudDrive.tryAgainSoon")), variant: "error" });
    return false;
  }
};

export const deleteFromDriveForever = async (which: readonly string[] | "all"): Promise<boolean> => {
  try {
    await backendClient.call("drive.deleteForever", which === "all" ? { all: true } : { ids: [...which] });
    driveChanged();
    return true;
  } catch (error) {
    showToast({ title: translateNow("cloudDrive.trash.deleteFailed"), description: errorText(error, translateNow("cloudDrive.tryAgainSoon")), variant: "error" });
    return false;
  }
};

export const openDriveTrashTab = async (): Promise<void> => {
  const { DriveTrashTabContent } = await import("@/shell/display/DriveTrashTabContent");
  displayTabs.openTab(
    { id: DRIVE_TRASH_TAB_ID, kind: "trash", title: translateNow("cloudDrive.trash.title"), render: () => createElement(DriveTrashTabContent) },
    { activate: true, openPanel: displayTabs.getLayoutSnapshot().panelOpen },
  );
  showInViewer(DRIVE_TRASH_TAB_ID);
};
