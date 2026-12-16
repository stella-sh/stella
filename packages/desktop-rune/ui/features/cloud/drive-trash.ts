import { createElement } from "react";
import { copyDisplayPath } from "./copy-display-path";
import { DRIVE_TRASH_MAX_ITEMS, type DriveTrashEntry } from "@stella/contracts/backend/drive";
import {
  createAccountBoundClient,
  readBackendAccountEpoch,
  readBackendAccountSubject,
} from "@/platform/backend/backend-client";
import { forgetArtifactFileEntriesByDrive } from "@/features/workspace-display/files-index";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { showInViewer } from "@/features/workspace-display/open-payload";
import { translateNow } from "@/shared/i18n";
import { showToast } from "@/kit";
import { driveFor, forgetDrivePathKinds } from "./drive-folder";

/**
 * Deleting from Drive: everything goes to Recently deleted, where it stays restorable for up to
 * 30 days (or less if Recently deleted reaches the plan's storage limit) and no longer counts
 * toward used storage. Each delete returns a receipt with its own Undo action bound to the same
 * authority (account epoch + subject) and owner space.
 */

/** Long enough to read the toast and reach Undo. */
const UNDO_TOAST_MS = 8_000;

export type DriveTrashTarget = {
  /** Paired computer conversation owner, or null/undefined for the signed-in account's own Drive. */
  owner?: string | null;
  /** Captured account epoch so async mutations and Undo never land on a different account/space. */
  epoch?: number;
  /** Captured signed-in account subject (null in local-owner mode). */
  subject?: string | null;
  /**
   * Expected `updatedAt` version stamp for a single-file atomic delete. Passed to the server as
   * `expectedUpdatedAt`; older servers reject the unknown field with `BAD_REQUEST` (fail-closed).
   */
  expectedUpdatedAt?: number;
};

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
export const drivePathOf = (path: string): string => {
  const clean = path.trim().replace(/^\/+/, "");
  return clean.endsWith("/") ? `${clean.replace(/\/+$/, "")}/` : clean;
};

/** Explicit file path (no trailing `/`), paired with `exact: true` so it never matches a folder. */
export const driveFilePath = (path: string): string => path.trim().replace(/^\/+/, "").replace(/\/+$/, "");

/** Explicit folder path (single trailing `/`), paired with `exact: true` so it never matches a file. */
export const driveFolderPath = (path: string): string => `${driveFilePath(path)}/`;

type ResolvedDrive = {
  ok: true;
  owner: string | null;
  epoch: number;
  subject: string | null;
  call: NonNullable<ReturnType<typeof driveFor>>["call"];
  dispose: () => void;
};

const resolveDriveTarget = (
  target?: DriveTrashTarget,
): ResolvedDrive | { ok: false; error: string } => {
  const epoch = target?.epoch ?? readBackendAccountEpoch();
  const subject = target?.subject !== undefined ? target.subject : readBackendAccountSubject();
  const owner = target?.owner ?? null;
  if (readBackendAccountEpoch() !== epoch || readBackendAccountSubject() !== subject) {
    return { ok: false, error: translateNow("mobile.activityHub.files.trashAccountChanged") };
  }
  if (owner) {
    const peer = driveFor(owner);
    if (!peer) {
      return { ok: false, error: translateNow("mobile.activityHub.files.trashPeerUnavailable") };
    }
    return {
      ok: true,
      owner,
      epoch,
      subject,
      call: peer.call.bind(peer),
      dispose: () => {},
    };
  }
  const bound = createAccountBoundClient(epoch, subject);
  if (!bound) {
    return { ok: false, error: translateNow("mobile.activityHub.files.trashAccountChanged") };
  }
  return {
    ok: true,
    owner: null,
    epoch,
    subject,
    call: bound.client.call.bind(bound.client),
    dispose: bound.dispose,
  };
};

const sameAuthority = (resolved: ResolvedDrive): boolean =>
  readBackendAccountEpoch() === resolved.epoch && readBackendAccountSubject() === resolved.subject;

/**
 * Open viewer tabs of what went (a file, or a folder + anything under it) close: their target is gone.
 * Preserves twin file `notes` vs folder `notes/` distinction so deleting one never closes the other.
 */
const closeTabsOf = (entries: readonly DriveTrashEntry[], owner: string | null): void => {
  for (const tab of displayTabs.getSnapshot().tabs) {
    const tabOwner = tab.payload?.cloudDriveOwner ?? null;
    if (tabOwner !== owner) continue;
    const rawPath = tab.payload?.cloudDrivePath;
    if (!rawPath) continue;
    const isFolderTab = tab.kind === "folder" || tab.payload?.kind === "folder" || rawPath.endsWith("/");
    const cleanPath = driveFilePath(rawPath);
    const gone = entries.some((entry) =>
      entry.kind === "file"
        ? !isFolderTab && cleanPath === entry.path
        : (isFolderTab && cleanPath === entry.path) || cleanPath.startsWith(`${entry.path}/`),
    );
    if (gone) displayTabs.closeTab(tab.id);
  }
};

const deletedTitle = (entries: readonly DriveTrashEntry[]): string =>
  entries.length === 1
    ? translateNow("mobile.activityHub.files.deletedOne", { name: entries[0]!.name })
    : translateNow("mobile.activityHub.files.deletedMany", { count: entries.length });

/** Moves files or folders (their Drive paths) to Recently deleted, with a receipt-scoped Undo toast. */
export const deleteFromDrive = async (paths: readonly string[], target?: DriveTrashTarget): Promise<boolean> => {
  const normalized = paths.map(drivePathOf).filter((p) => p.length > 0 && p !== "/");
  if (normalized.length === 0) return false;
  // Every file delete requires an explicit `expectedUpdatedAt` version stamp (atomic server CAS);
  // folders intentionally use folder selectors (trailing `/`). Never fall back to an unversioned file delete.
  const hasFilePath = normalized.some((p) => !p.endsWith("/"));
  const expectedUpdatedAt =
    typeof target?.expectedUpdatedAt === "number" && Number.isFinite(target.expectedUpdatedAt)
      ? target.expectedUpdatedAt
      : undefined;
  if (hasFilePath && (normalized.length !== 1 || expectedUpdatedAt === undefined)) {
    showToast({
      title: translateNow("mobile.activityHub.files.deleteFailed"),
      description: translateNow("mobile.activityHub.files.fileChangedBeforeDelete"),
      variant: "error",
    });
    return false;
  }
  const resolved = resolveDriveTarget(target);
  if (!resolved.ok) {
    showToast({ title: translateNow("mobile.activityHub.files.deleteFailed"), description: resolved.error, variant: "error" });
    return false;
  }
  try {
    const { entries } = await resolved.call("drive.moveToTrash", {
      paths: normalized,
      exact: true,
      ...(hasFilePath ? { expectedUpdatedAt } : {}),
    });
    if (!sameAuthority(resolved)) return false;
    changed();
    if (entries.length === 0) {
      showToast({ title: translateNow("mobile.activityHub.files.alreadyDeleted") });
      return false;
    }
    forgetArtifactFileEntriesByDrive(entries, resolved.owner);
    closeTabsOf(entries, resolved.owner);
    const receiptIds = entries.map((entry) => entry.id);
    const receiptTarget: DriveTrashTarget = { owner: resolved.owner, epoch: resolved.epoch, subject: resolved.subject };
    let undone = false;
    showToast({
      key: `drive-trash-undo:${resolved.epoch}:${resolved.owner ?? "account"}:${receiptIds.join(",")}`,
      title: deletedTitle(entries),
      duration: UNDO_TOAST_MS,
      action: {
        label: translateNow("mobile.activityHub.files.undo"),
        onClick: () => {
          if (undone) return;
          undone = true;
          void restoreToDrive(receiptIds, receiptTarget);
        },
      },
    });
    return true;
  } catch (error) {
    if (!sameAuthority(resolved)) return false;
    const code = (error as { code?: string } | null)?.code;
    const reason =
      (error as { reason?: string; details?: { reason?: string } } | null)?.reason ??
      (error as { details?: { reason?: string } } | null)?.details?.reason;
    const message = error instanceof Error ? error.message : "";
    if (code === "CONFLICT" && reason === "drive_version_mismatch") {
      showToast({
        title: translateNow("mobile.activityHub.files.fileChangedBeforeDelete"),
        variant: "error",
      });
      return false;
    }
    if (code === "BAD_REQUEST" && message.includes("expectedUpdatedAt")) {
      // Older server without atomic expectedUpdatedAt support refused the delete (fail-closed).
      showToast({
        title: translateNow("mobile.activityHub.files.deleteFailed"),
        description: translateNow("mobile.activityHub.files.tryAgainSoon"),
        variant: "error",
      });
      return false;
    }
    showToast({
      title: translateNow("mobile.activityHub.files.deleteFailed"),
      description: errorText(error, translateNow("mobile.activityHub.files.tryAgainSoon")),
      variant: "error",
    });
    return false;
  } finally {
    resolved.dispose();
  }
};

/** Puts Recently deleted entries back, preserving existing files on collision. */
export const restoreToDrive = async (ids: readonly string[], target?: DriveTrashTarget): Promise<boolean> => {
  if (ids.length === 0) return false;
  const resolved = resolveDriveTarget(target);
  if (!resolved.ok) {
    showToast({ title: translateNow("mobile.activityHub.files.restoreFailed"), description: resolved.error, variant: "error" });
    return false;
  }
  try {
    const { restored, failed } = await resolved.call("drive.restore", { ids: [...ids] });
    if (!sameAuthority(resolved)) return false;
    changed();
    if (restored.length > 0) {
      const renamed = restored.reduce((sum, item) => sum + item.renamed, 0);
      const description =
        renamed === 1
          ? translateNow("mobile.activityHub.files.restoreRenamedOne")
          : renamed > 1
            ? translateNow("mobile.activityHub.files.restoreRenamedMany", { count: renamed })
            : undefined;
      // When a collision caused an auto-rename, the store's `path` can still be the original path;
      // use truthful general copy instead of asserting the old path.
      const title =
        restored.length === 1
          ? renamed > 0
            ? translateNow("mobile.activityHub.files.restoredRenamed")
            : translateNow("mobile.activityHub.files.restoredOne", { path: copyDisplayPath(restored[0]!.path) })
          : translateNow("mobile.activityHub.files.restoredMany", { count: restored.length });
      showToast({
        key: `drive-trash-restored:${resolved.epoch}:${restored.map((item) => item.id).join(",")}`,
        title,
        ...(description ? { description } : {}),
      });
    }
    if (failed.length > 0) {
      showToast({ title: translateNow("mobile.activityHub.files.restoreFailed"), description: failed[0]!.reason, variant: "error" });
    }
    return restored.length > 0;
  } catch (error) {
    if (!sameAuthority(resolved)) return false;
    showToast({
      title: translateNow("mobile.activityHub.files.restoreFailed"),
      description: errorText(error, translateNow("mobile.activityHub.files.tryAgainSoon")),
      variant: "error",
    });
    return false;
  } finally {
    resolved.dispose();
  }
};

/**
 * Removes specific confirmed Recently deleted entries for good, chunked within `DRIVE_TRASH_MAX_ITEMS`.
 * Never uses `{ all: true }` so entries deleted after confirmation are never silently erased.
 */
export const deleteFromDriveForever = async (ids: readonly string[], target?: DriveTrashTarget): Promise<boolean> => {
  if (ids.length === 0) return false;
  const resolved = resolveDriveTarget(target);
  if (!resolved.ok) {
    showToast({ title: translateNow("mobile.activityHub.files.deleteFailed"), description: resolved.error, variant: "error" });
    return false;
  }
  try {
    for (let offset = 0; offset < ids.length; offset += DRIVE_TRASH_MAX_ITEMS) {
      if (!sameAuthority(resolved)) return false;
      const chunk = ids.slice(offset, offset + DRIVE_TRASH_MAX_ITEMS);
      await resolved.call("drive.deleteForever", { ids: chunk });
    }
    if (!sameAuthority(resolved)) return false;
    changed();
    return true;
  } catch (error) {
    if (!sameAuthority(resolved)) return false;
    const code = (error as { code?: string } | null)?.code;
    const reason =
      (error as { reason?: string; details?: { reason?: string } } | null)?.reason ??
      (error as { details?: { reason?: string } } | null)?.details?.reason;
    const message = error instanceof Error ? error.message : "";
    if (code === "CONFLICT" && reason === "drive_version_mismatch") {
      showToast({
        title: translateNow("mobile.activityHub.files.fileChangedBeforeDelete"),
        variant: "error",
      });
      return false;
    }
    if (code === "BAD_REQUEST" && message.includes("expectedUpdatedAt")) {
      // Older server without atomic expectedUpdatedAt support refused the delete (fail-closed).
      showToast({
        title: translateNow("mobile.activityHub.files.deleteFailed"),
        description: translateNow("mobile.activityHub.files.tryAgainSoon"),
        variant: "error",
      });
      return false;
    }
    showToast({
      title: translateNow("mobile.activityHub.files.deleteFailed"),
      description: errorText(error, translateNow("mobile.activityHub.files.tryAgainSoon")),
      variant: "error",
    });
    return false;
  } finally {
    resolved.dispose();
  }
};

export const DRIVE_TRASH_TAB_ID = "drive-trash";

/** Opens Recently deleted in the viewer (desktop Files sidebar). */
export const openDriveTrashTab = async (): Promise<void> => {
  const { DriveTrashTabContent } = await import("@/shell/display/DriveTrashTabContent");
  displayTabs.openTab(
    { id: DRIVE_TRASH_TAB_ID, kind: "trash", title: translateNow("cloudDrive.trash.title"), render: () => createElement(DriveTrashTabContent) },
    { activate: true, openPanel: displayTabs.getLayoutSnapshot().panelOpen },
  );
  showInViewer(DRIVE_TRASH_TAB_ID);
};
