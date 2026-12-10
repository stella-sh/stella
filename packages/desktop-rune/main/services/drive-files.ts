import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { driveLinkPath, safeDriveRelativePath } from "@stella/contracts/cloud-world-paths";
import { waitForConnectedRunner } from "../api/runtime-availability.js";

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

/** A stella://drive link names a file in this computer's Drive folder; anything else is already a local path. */
export const localDriveTarget = (target: string): string => {
  const drivePath = driveLinkPath(target);
  const folder = driveFolder();
  const safe = drivePath ? safeDriveRelativePath(drivePath) : null;
  return safe && folder ? path.join(folder, ...safe.split("/")) : target;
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
  // Placeholders have no permissions at all; any other file is already here and needs no runtime. A missing one may
  // have been made on another computer while this one's runtime slept, which a sync pass brings.
  const stat = await lstat(resolved).catch((caught: NodeJS.ErrnoException) => (caught?.code === "ENOENT" ? "missing" : null));
  if (stat === null || (stat !== "missing" && (!stat.isFile() || (stat.mode & 0o777) !== 0))) return null;
  const name = path.basename(resolved);
  const current = source.getRunner();
  const runner = (current ??
    (await waitForConnectedRunner(source.getRunner, { timeoutMs: 10_000, onRunnerChanged: source.onRunnerChanged }).catch(() => null))) as DriveFilesRunner | null;
  if (!runner?.driveEnsureLocal) return `${name} is kept in Stella Drive online only, and Stella isn't ready to download it yet. Try again in a moment.`;
  const outcome = await runner.driveEnsureLocal([path.relative(folder, resolved)]).then(
    ([result]) => result,
    (caught: unknown) => ({ path: resolved, state: "failed", offline: false, error: caught instanceof Error ? caught.message : String(caught) }),
  );
  if (!outcome || outcome.state !== "failed") return null;
  return outcome.offline
    ? `${name} is kept in Stella Drive online only, and this computer can't reach Stella Drive right now. It opens once you're back online.`
    : `Stella Drive couldn't download ${name}${outcome.error ? ` (${outcome.error})` : ""}.`;
};
