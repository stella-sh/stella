export const STELLA_INTERNAL_DRIVE_ROOT = ".stella";

const segmentsOf = (drivePath: string): string[] =>
  drivePath
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");

export const isHiddenDrivePath = (drivePath: string): boolean =>
  segmentsOf(drivePath).some((segment) => segment.startsWith("."));

export const listingHidesInternalFiles = (prefix: string | undefined): boolean =>
  !prefix || !isHiddenDrivePath(prefix);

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

export const DOCK_LINKS_ROOT = ".dock-links";
export const DOCK_LINK_NAME = /^[a-z0-9][a-z0-9-]{0,47}\.json$/u;
export const DRIVE_TRANSFERS_ROOT = ".transfers";
export const DRIVE_TRANSFER_RETENTION_DAYS = 14;
export const DRIVE_TRANSFER_RETENTION_MS = DRIVE_TRANSFER_RETENTION_DAYS * 24 * 60 * 60_000;

export const isDriveTransferPath = (drivePath: string): boolean =>
  segmentsOf(drivePath)[0] === DRIVE_TRANSFERS_ROOT;

export const isSyncedDrivePath = (drivePath: string): boolean => {
  const segments = segmentsOf(drivePath);
  if (segments[0] === DOCK_LINKS_ROOT) return segments.length === 2 && DOCK_LINK_NAME.test(segments[1]!);
  return segments.every((segment, index) => !segment.startsWith(".") || (index === 0 && segment === DRIVE_TRANSFERS_ROOT && segments.length > 1));
};

const transferSegment = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f\\]/g, "-").replace(/^\.+$/, "-").trim() || "file";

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