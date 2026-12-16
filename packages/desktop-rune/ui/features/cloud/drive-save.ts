import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";
import { driveFileLink, type DriveOwner } from "./CloudFileSource";

export type SaveAsResult = { ok: boolean; path?: string; canceled?: boolean; error?: string };

const nameOf = (path: string): string => path.split("/").pop() || path;

const browserDownload = () => !window.desktop && typeof document !== "undefined";
export const canSaveDriveFile = (): boolean => typeof window.desktop?.system?.saveUrlAs === "function" || browserDownload();

export const saveDriveFileAs = async (drivePath: string, owner?: DriveOwner, name?: string): Promise<SaveAsResult | undefined> => {
  const saveUrlAs = window.desktop?.system?.saveUrlAs;
  if (!saveUrlAs && (!browserDownload() || owner)) return undefined;
  const link = await driveFileLink(drivePath, owner);
  const fileName = name ?? nameOf(drivePath);
  if (saveUrlAs) return await saveUrlAs(link.url, fileName);
  // Hand the signed URL to the browser instead of buffering a live video in JS.
  const a = document.createElement("a");
  a.href = link.url;
  a.download = fileName;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.click();
  return undefined;
};

/** A context menu's "Save as…" for a Drive file: a real copy wherever the person picks, from the cloud copy, so it works for files kept online only. */
export const driveSaveMenuItem = (drivePath: string, owner?: DriveOwner) => ({
  label: translateNow("contextMenu.saveAs"),
  run: () => {
    void saveDriveFileAs(drivePath, owner).then(
      (result) => {
        if (!result || result.canceled) return;
        if (result.ok) showToast({ title: translateNow("cloudDrive.save.saved"), ...(result.path ? { description: result.path } : {}), variant: "success" });
        else showToast({ title: translateNow("cloudDrive.save.failed"), ...(result.error ? { description: result.error } : {}), variant: "error" });
      },
      (caught: unknown) => showToast({ title: translateNow("cloudDrive.save.failed"), description: caught instanceof Error ? caught.message : String(caught), variant: "error" }),
    );
  },
});
