/**
 * Which Drive files are the user's, and which are Stella's own.
 *
 * A path with any segment that starts with "." is hidden: Stella keeps its
 * own sync, device and cache state under dot folders (`.stella/…`, evidence
 * `.thumbnails/…`), and a dot folder an agent leaves behind (`.git/…`) is no
 * more the user's file than those. Hidden files stay readable at their exact
 * path, and a listing that names a hidden prefix (Stella's own sync reading
 * `.stella/<feature>/`) still sees everything under it; every other listing
 * (Files, Search, the agents' drive tool) leaves them out.
 *
 * New internal Drive state goes under `.stella/<feature>/` so it stays out of
 * the user's files without another rule here. Two other dot folders hold files
 * a task or computer keeps for the user's other devices rather than for the
 * user: `.transfers/` (below) and `.devices/` (device-files.ts: copies of
 * linked files a person wouldn't open, such as logs and code).
 */

export const STELLA_INTERNAL_DRIVE_ROOT = ".stella";

const segmentsOf = (drivePath: string): string[] =>
  drivePath
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");

/** True for a Drive path (or listing prefix) inside a hidden dot folder, or a dotfile itself. */
export const isHiddenDrivePath = (drivePath: string): boolean =>
  segmentsOf(drivePath).some((segment) => segment.startsWith("."));

/** True when a listing under `prefix` should leave hidden files out. */
export const listingHidesInternalFiles = (prefix: string | undefined): boolean =>
  !prefix || !isHiddenDrivePath(prefix);

/** The user's own files from a Drive listing: hidden ones are dropped unless the listing asked for them. */
export const userFacingDriveFiles = <T extends { path: string }>(
  files: readonly T[],
  prefix?: string,
): T[] =>
  listingHidesInternalFiles(prefix)
    ? files.filter((file) => !isHiddenDrivePath(file.path))
    : files.slice();

/**
 * SQL for "this row is not hidden", over a `path` column holding normalized
 * Drive paths (no leading "/" or "./"). `_` and `%` aren't escaped because the
 * patterns only use the literal "." and "/".
 */
export const NOT_HIDDEN_DRIVE_PATH_SQL = "(path NOT LIKE '.%' AND path NOT LIKE '%/.%')";

/**
 * Files a task moves between the user's computers (builds, patches, logs, bundles) rather than
 * files the user opens. `drive_upload` puts them here unless the caller says the file is for the
 * user; a cloud task writes them under `/workspace/world/drive/.transfers/`. Being a dot folder,
 * nothing here shows in Files, Search or the phone, yet `drive_download` reads it by exact path on
 * any device. The owner store deletes each one DRIVE_TRANSFER_RETENTION_DAYS after it was last
 * written. They count toward the account's storage like any other byte kept for it: the expiry
 * keeps that small, and a hidden area that didn't count could grow past the plan unseen.
 */
export const DRIVE_TRANSFERS_ROOT = ".transfers";
export const DRIVE_TRANSFER_RETENTION_DAYS = 14;
export const DRIVE_TRANSFER_RETENTION_MS = DRIVE_TRANSFER_RETENTION_DAYS * 24 * 60 * 60_000;

/** True for a Drive path inside the transfers area. */
export const isDriveTransferPath = (drivePath: string): boolean =>
  segmentsOf(drivePath)[0] === DRIVE_TRANSFERS_ROOT;

const transferSegment = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f\\]/g, "-").replace(/^\.+$/, "-").trim() || "file";

/**
 * Where a transfer goes: `.transfers/<yyyy-mm-dd>/<id>/<name>`, or `.transfers/<path>` when the
 * caller named a path (kept as given when it is already in the transfers area; the bare
 * `.transfers` names no file, so it gets the default). The id keeps two
 * tasks sending the same file name on the same day apart.
 */
export const driveTransferPath = (args: { fileName: string; drivePath?: string; now: number; id: string }): string => {
  const named = args.drivePath
    ?.split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
    .map(transferSegment);
  const inside = named?.[0] === DRIVE_TRANSFERS_ROOT ? named.slice(1) : named;
  if (inside && inside.length > 0) return [DRIVE_TRANSFERS_ROOT, ...inside].join("/");
  const date = new Date(args.now).toISOString().slice(0, 10);
  return [DRIVE_TRANSFERS_ROOT, date, transferSegment(args.id), transferSegment(args.fileName.replace(/\//g, "-"))].join("/");
};