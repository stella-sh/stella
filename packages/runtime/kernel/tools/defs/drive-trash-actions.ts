// The drive tool's delete, deleted and restore actions, shared by the computer's tool (drive.ts)
// and the cloud's (workers/cloud-builder cloud-drive-tool.ts): what each asks the Drive and how
// the answer reads to the model. No Node APIs here; the cloud Worker imports it too.
import type {
  DriveRestoreResult,
  DriveTrashEntry,
  DriveTrashListing,
} from "@stella/contracts/backend/drive";
import { DRIVE_TRASH_MAX_ITEMS } from "@stella/contracts/backend/drive";

export type DriveTrashActions = {
  moveToTrash: (paths: string[]) => Promise<{ entries: DriveTrashEntry[]; missing: string[] }>;
  trash: (limit: number) => Promise<DriveTrashListing>;
  restore: (ids: string[]) => Promise<DriveRestoreResult>;
};

export type DriveTrashActionResult =
  | { ok: true; text: string; details: unknown }
  | { ok: false; error: string };

export const DRIVE_TRASH_ACTIONS = ["delete", "deleted", "restore"] as const;

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const describeEntry = (entry: DriveTrashEntry): string =>
  entry.kind === "folder"
    ? `${entry.path}/ (folder, ${entry.files} file${entry.files === 1 ? "" : "s"}, ${formatBytes(entry.sizeBytes)})`
    : `${entry.path} (${formatBytes(entry.sizeBytes)})`;

const stringList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value])
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().replace(/^\/+/, "").replace(/\/+$/, ""))
    .filter(Boolean);

export const runDriveTrashAction = async (
  action: (typeof DRIVE_TRASH_ACTIONS)[number],
  input: Record<string, unknown>,
  drive: DriveTrashActions,
): Promise<DriveTrashActionResult> => {
  if (action === "delete") {
    const paths = [...new Set([...stringList(input.path), ...stringList(input.paths)])];
    if (paths.length === 0) return { ok: false, error: "drive delete requires the path of the file or folder to delete." };
    if (paths.length > DRIVE_TRASH_MAX_ITEMS) {
      return { ok: false, error: `drive delete takes at most ${DRIVE_TRASH_MAX_ITEMS} paths at once.` };
    }
    const { entries, missing } = await drive.moveToTrash(paths);
    const lines: string[] = [];
    if (entries.length > 0) {
      lines.push(
        `Moved to Recently deleted (the user can restore it in Files until ${day(entries[0]!.purgeAt)}; links shared to it stopped working):`,
        ...entries.map((entry) => `- ${describeEntry(entry)} — id ${entry.id}`),
      );
    }
    if (missing.length > 0) lines.push(`Nothing in the user's drive at: ${missing.join(", ")}.`);
    return entries.length > 0
      ? { ok: true, text: lines.join("\n"), details: { entries, missing } }
      : { ok: false, error: lines.join("\n") };
  }
  if (action === "deleted") {
    const requested = Number(input.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 200) : 50;
    const listing = await drive.trash(limit);
    if (listing.entries.length === 0) return { ok: true, text: "Recently deleted is empty.", details: listing };
    return {
      ok: true,
      text: [
        `Recently deleted holds ${listing.files} file(s), ${formatBytes(listing.sizeBytes)}, newest first (each goes for good on the date shown):`,
        ...listing.entries.map((entry) => `- ${describeEntry(entry)}, deleted ${day(entry.deletedAt)}, kept until ${day(entry.purgeAt)} — id ${entry.id}`),
        ...(listing.more ? ["(more past these)"] : []),
        "Use drive restore with an id to put one back.",
      ].join("\n"),
      details: listing,
    };
  }
  const ids = [...new Set([...stringList(input.id), ...stringList(input.ids)])];
  if (ids.length === 0) return { ok: false, error: "drive restore requires the id of a Recently deleted entry (see drive deleted)." };
  const result = await drive.restore(ids.slice(0, DRIVE_TRASH_MAX_ITEMS));
  const lines = [
    ...result.restored.map(
      (item) =>
        `Restored to ${item.path} (${item.files} file${item.files === 1 ? "" : "s"}${item.renamed > 0 ? `; ${item.renamed} put back under a new name because another file had taken its place` : ""}).`,
    ),
    ...result.failed.map((item) => `Not restored (${item.id}): ${item.reason}`),
  ];
  return result.restored.length > 0
    ? { ok: true, text: lines.join("\n"), details: result }
    : { ok: false, error: lines.join("\n") };
};
