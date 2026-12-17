import type { DisplayFolderListing } from "@stella/contracts/desktop/desktop-types";
import { DRIVE_MOVE_MAX_FILES, type DriveMoveRequest } from "@stella/contracts/backend/drive";
import { backendClient } from "@/platform/backend/backend-client";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";
import { DRIVE_LIST_MAX } from "./drive-folder";
import { driveChanged } from "./drive-trash";

type Entry = Pick<DisplayFolderListing["entries"][number], "path" | "kind" | "name">;

const UNDO_TOAST_MS = 8_000;

const nameOf = (path: string): string => path.split("/").pop() || path;
const parentOf = (path: string): string => path.split("/").slice(0, -1).join("/");
const inFolder = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);

/** Every file `entry` stands for, at the new path it gets. */
const movesFor = async (entry: Entry, to: string): Promise<DriveMoveRequest[]> => {
  if (entry.kind !== "directory") return [{ from: entry.path, to }];
  const prefix = `${entry.path}/`;
  const moves: DriveMoveRequest[] = [];
  let after: string | undefined;
  for (;;) {
    const { files, more } = await backendClient.call("drive.list", { prefix, limit: DRIVE_LIST_MAX, order: "path", ...(after ? { after } : {}) });
    for (const file of files) moves.push({ from: file.path, to: `${to}/${file.path.slice(prefix.length)}`, expectedUpdatedAt: file.updatedAt });
    after = files[files.length - 1]?.path;
    if (!more || !after) return moves;
  }
};

/** What moved, and why the rest didn't: a name already taken says so. */
const run = async (moves: DriveMoveRequest[]): Promise<{ moved: DriveMoveRequest[]; taken: string | null; failed: number }> => {
  const moved: DriveMoveRequest[] = [];
  let taken: string | null = null;
  let failed = 0;
  for (let at = 0; at < moves.length; at += DRIVE_MOVE_MAX_FILES) {
    const result = await backendClient.call("drive.move", { moves: moves.slice(at, at + DRIVE_MOVE_MAX_FILES) });
    moved.push(...result.moved.map((file) => ({ from: file.from, to: file.path })));
    failed += result.failed.length;
    taken ??= result.failed.find((failure) => failure.reason === "taken")?.to ?? null;
  }
  return { moved, taken, failed };
};

const move = async (entry: Entry, to: string, failedKey: "cloudDrive.move.failed" | "cloudDrive.move.renameFailed"): Promise<DriveMoveRequest[]> => {
  const fail = (description?: string) => showToast({ title: translateNow(failedKey, { name: entry.name }), ...(description ? { description } : {}), variant: "error" });
  try {
    const { moved, taken, failed } = await run(await movesFor(entry, to));
    if (failed > 0 || moved.length === 0) fail(taken ? translateNow("cloudDrive.move.taken", { name: nameOf(taken) }) : undefined);
    if (moved.length > 0) driveChanged();
    return failed > 0 ? [] : moved;
  } catch (error) {
    driveChanged();
    fail(error instanceof Error && error.message ? error.message : translateNow("cloudDrive.tryAgainSoon"));
    return [];
  }
};

const undo = async (moved: readonly DriveMoveRequest[]): Promise<void> => {
  try {
    const { moved: back, taken, failed } = await run(moved.map(({ from, to }) => ({ from: to, to: from })));
    if (failed > 0 || back.length === 0) throw new Error(taken ? translateNow("cloudDrive.move.taken", { name: nameOf(taken) }) : "");
  } catch (error) {
    const name = nameOf(moved[0]?.to ?? "");
    showToast({ title: translateNow("cloudDrive.move.failed", { name }), description: (error instanceof Error && error.message) || translateNow("cloudDrive.tryAgainSoon"), variant: "error" });
  } finally {
    driveChanged();
  }
};

/** Puts a Drive file or folder in another folder ("" is the Drive itself). */
export const moveInDrive = async (entry: Entry, folder: string): Promise<void> => {
  const to = inFolder(folder, nameOf(entry.path));
  if (to === entry.path || `${to}/`.startsWith(`${entry.path}/`)) return;
  const moved = await move(entry, to, "cloudDrive.move.failed");
  if (moved.length === 0) return;
  showToast({
    title: translateNow("cloudDrive.move.movedTo", { folder: folder ? nameOf(folder) : "Stella Drive" }),
    duration: UNDO_TOAST_MS,
    action: { label: translateNow("cloudDrive.trash.undo"), onClick: () => void undo(moved) },
  });
};

export const renameInDrive = async (entry: Entry, name: string): Promise<void> => {
  const next = name.trim();
  if (!next || next === nameOf(entry.path)) return;
  if (/[\\/]/.test(next) || next.startsWith(".")) {
    showToast({ title: translateNow("cloudDrive.move.renameFailed", { name: entry.name }), variant: "error" });
    return;
  }
  await move(entry, inFolder(parentOf(entry.path), next), "cloudDrive.move.renameFailed");
};