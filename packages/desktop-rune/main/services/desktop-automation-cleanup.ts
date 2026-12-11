import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";

import { resolveStatePath } from "@stella/node-shared/cli/shared";
import { resolveAutomationSocketPath } from "@stella/node-shared/computer-use/automation-socket-paths";
import { resolveNativeHelperPath } from "../native-helper-path.js";
import { pidRunsExecutable, terminateOwnedProcess } from "./process-identity.js";

const stellaComputerStateRoot = () =>
  path.join(resolveStatePath(), "stella-computer");

const sessionsDir = (root: string) => path.join(root, "sessions");

const readPidFile = async (filePath: string): Promise<number | null> => {
  try {
    const raw = (await fsp.readFile(filePath, "utf8")).trim();
    if (!raw) return null;
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

const TERM_GRACE_MS = 150;

const parsePsRows = (
  output: string,
): Array<{
  pid: number;
  ppid: number;
  command: string;
}> =>
  output
    .split(/\r?\n/)
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) return null;
      return {
        pid: Number.parseInt(match[1]!, 10),
        ppid: Number.parseInt(match[2]!, 10),
        command: match[3]!,
      };
    })
    .filter((row): row is { pid: number; ppid: number; command: string } =>
      Boolean(row && Number.isFinite(row.pid) && Number.isFinite(row.ppid)),
    );

const findOrphanedDesktopAutomationPids = async (): Promise<number[]> => {
  if (process.platform === "win32") return [];
  const helperPath = resolveNativeHelperPath("desktop_automation");
  if (!helperPath) return [];

  const output = await new Promise<string | null>((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,command="],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
  if (!output) return [];
  return parsePsRows(output)
    .filter(
      (row) =>
        row.pid !== process.pid &&
        row.ppid === 1 &&
        row.command.includes(helperPath) &&
        /\bdaemon\b/.test(row.command),
    )
    .map((row) => row.pid);
};

/**
 * Stops every stella-computer daemon on quit so the next launch spawns a fresh
 * one from the on-disk binary: macOS keeps the old code mapped under a running
 * process.
 */
export const stopAllDesktopAutomationDaemons = async (): Promise<void> => {
  const root = stellaComputerStateRoot();
  const sessions = sessionsDir(root);
  const macHelperPath =
    process.platform === "win32"
      ? null
      : resolveNativeHelperPath("desktop_automation");
  const windowsHelperPath =
    process.platform === "win32"
      ? resolveNativeHelperPath("stella-computer-helper")
      : null;

  const targets = new Map<number, () => boolean>();
  const [orphans, entries] = await Promise.all([
    macHelperPath ? findOrphanedDesktopAutomationPids() : Promise.resolve([]),
    fsp.readdir(sessions, { withFileTypes: true }).catch(() => []),
  ]);
  if (macHelperPath) {
    for (const pid of orphans) {
      targets.set(pid, () => pidRunsExecutable(pid, macHelperPath, ["daemon"]));
    }
  }
  const pidFiles: string[] = [];
  const sessionNames: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const sessionPath = path.join(sessions, name);
    sessionNames.push(name);

    const macPidFile = path.join(sessionPath, "automation.pid");
    const windowsPidFile = path.join(sessionPath, "windows-daemon", "helper.pid");
    const [macPid, windowsPid] = await Promise.all([
      readPidFile(macPidFile),
      readPidFile(windowsPidFile),
    ]);
    if (macPid !== null && macHelperPath) {
      targets.set(macPid, () =>
        pidRunsExecutable(macPid, macHelperPath, ["--pid-file", macPidFile]),
      );
    }
    if (windowsPid !== null && windowsHelperPath) {
      targets.set(windowsPid, () =>
        pidRunsExecutable(windowsPid, windowsHelperPath),
      );
    }
    if (macPid !== null) pidFiles.push(macPidFile);
    else if (await fsp.access(macPidFile).then(() => true, () => false)) pidFiles.push(macPidFile);
    if (windowsPid !== null) pidFiles.push(windowsPidFile);
    else if (await fsp.access(windowsPidFile).then(() => true, () => false)) pidFiles.push(windowsPidFile);
  }

  await Promise.all(
    Array.from(targets, ([pid, stillOwned]) =>
      terminateOwnedProcess(
        pid,
        stillOwned,
        TERM_GRACE_MS,
        "startup cleanup of an orphaned desktop automation helper",
      ),
    ),
  );

  await Promise.all([
    ...pidFiles.map(async (pidFile) => {
      await fsp.rm(pidFile, { force: true }).catch(() => undefined);
      if (path.basename(path.dirname(pidFile)) === "windows-daemon") {
        await fsp.rm(path.dirname(pidFile), { recursive: true, force: true }).catch(() => undefined);
      }
    }),
    ...sessionNames.map((name) =>
      fsp.rm(resolveAutomationSocketPath(root, name), { force: true }).catch(() => undefined),
    ),
  ]);
};
