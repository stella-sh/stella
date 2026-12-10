import { lstat, open, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { driveLinkPath, safeDriveRelativePath } from "@stella/contracts/cloud-world-paths";
import { waitForConnectedRunner } from "../api/runtime-availability.js";
import { t } from "./i18n-service.js";

type DriveLocalResult = { path: string; state: string; offline?: boolean; error?: string };
type DriveFilesRunner = { driveEnsureLocal?: (paths: string[]) => Promise<DriveLocalResult[]> };

type DriveFilesSource = {
  getRunner: () => DriveFilesRunner | null | undefined;
  onRunnerChanged?: (listener: (runner: unknown) => void) => () => void;
  stellaDataDir: () => string | null | undefined;
};

let source: DriveFilesSource | null = null;

export const configureDriveFiles = (value: DriveFilesSource): void => {
  source = value;
};

const driveFolder = (): string | null => {
  const dataDir = source?.stellaDataDir();
  return dataDir ? path.join(dataDir, "drive") : null;
};

/**
 * Whether a file in the Drive folder is a placeholder for one kept online only. macOS and Linux: no permissions (and,
 * while one is being made in place on a disk without hard links, no blocks yet). Windows keeps its mode bits and denies
 * reading by an access entry instead, so there the file is opened to see. Downloads land whole by rename, so any other
 * file is complete.
 */
const isPlaceholder = async (filePath: string, stat: Stats): Promise<boolean> => {
  if ((stat.mode & 0o777) === 0) return true;
  if (process.platform === "win32") {
    return await open(filePath, "r").then(
      async (handle) => (await handle.close().catch(() => undefined), false),
      (caught: NodeJS.ErrnoException) => caught?.code === "EPERM" || caught?.code === "EACCES",
    );
  }
  return stat.size > 4096 && stat.blocks === 0;
};

/** A stella://drive link names a file in this computer's Drive folder; anything else is already a local path. */
export const localDriveTarget = (target: string): string => {
  const drivePath = driveLinkPath(target);
  const folder = driveFolder();
  const safe = drivePath ? safeDriveRelativePath(drivePath) : null;
  return safe && folder ? path.join(folder, ...safe.split("/")) : target;
};

export type DriveLocalCopy = { path: string; state: "here" | "online-only" | "missing" };

/**
 * This computer's copy of the signed-in account's Drive file at drivePath, for Stella's own viewers: its path in the
 * Drive folder and whether every byte is here (not a placeholder). Null when there is no Drive folder or the path can't
 * be in it.
 */
export const driveLocalCopy = async (drivePath: string): Promise<DriveLocalCopy | null> => {
  const folder = driveFolder();
  const safe = typeof drivePath === "string" ? safeDriveRelativePath(drivePath.replace(/^\/+/u, "")) : null;
  if (!folder || !safe) return null;
  const local = path.join(folder, ...safe.split("/"));
  const stat = await lstat(local).catch(() => null);
  if (!stat?.isFile()) return { path: local, state: "missing" };
  return { path: local, state: (await isPlaceholder(local, stat)) ? "online-only" : "here" };
};

/**
 * Before Stella opens, reveals or reads a local file: a Stella Drive file kept online only on this computer is
 * downloaded first (the runtime wakes for it if it sleeps), so the program or viewer gets the file. Answers what to
 * tell the person when it can't be had, or null.
 */
export const readyDriveFile = async (filePath: string): Promise<string | null> => {
  const given = driveFolder();
  if (!source || !given) return null;
  const real = async (value: string) => await realpath(value).catch(() => value);
  const absolute = path.resolve(filePath);
  const folder = await real(given);
  const resolved = path.join(await real(path.dirname(absolute)), path.basename(absolute));
  if (!resolved.startsWith(folder + path.sep)) return null;
  // Only a placeholder needs the runtime; any other file is already here. A missing one may have been made on another
  // computer while this one's runtime slept, which a sync pass brings.
  const stat = await lstat(resolved).catch((caught: NodeJS.ErrnoException) => (caught?.code === "ENOENT" ? "missing" : null));
  if (stat === null || (stat !== "missing" && (!stat.isFile() || !(await isPlaceholder(resolved, stat))))) return null;
  const name = path.basename(resolved);
  const current = source.getRunner();
  const runner = (current ??
    (await waitForConnectedRunner(source.getRunner, { timeoutMs: 10_000, onRunnerChanged: source.onRunnerChanged }).catch(() => null))) as DriveFilesRunner | null;
  if (!runner?.driveEnsureLocal) return t("desktop.drive.notReadyToDownload", { name });
  const outcome = await runner.driveEnsureLocal([path.relative(folder, resolved)]).then(
    ([result]) => result,
    (caught: unknown) => ({ path: resolved, state: "failed", offline: false, error: caught instanceof Error ? caught.message : String(caught) }),
  );
  if (!outcome || outcome.state !== "failed") return null;
  return outcome.offline
    ? t("desktop.drive.onlineOnly", { name })
    : outcome.error
      ? t("desktop.drive.downloadFailedDetail", { name, error: outcome.error })
      : t("desktop.drive.downloadFailed", { name });
};
