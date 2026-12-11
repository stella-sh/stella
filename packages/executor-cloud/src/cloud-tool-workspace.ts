import { existsSync } from "node:fs";
import { constants as fsConstants, mkdir, open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  assertCloudMountedDirectoryBoundary,
  assertToolOwnedDirectory,
  CLOUD_TOOL_PROCESS_IDENTITY,
  proveStrictCloudProcessIsolation,
} from "./cloud-process-isolation.js";
import { CLOUD_DRIVE_VIEW_MISSING_ERROR } from "@stella/contracts/cloud-tool-home";
import { snapshotDriveTree } from "./drive-writeback.js";
import {
  attachDriveView,
  DRIVE_VIEW_FILES,
  DRIVE_VIEW_ROOT,
  driveViewMounted,
  type DriveViewLink,
} from "./drive-view.js";
import { driveViewNotice } from "./general-agent-prompt.js";
import { markTurnStep } from "./turn-timing.js";

export const prepareCloudToolFilesystem = async (args: {
  workspaceRoot: string;
  workspaceStateDir?: string;
  toolHome: string;
}): Promise<void> => {
  await assertCloudMountedDirectoryBoundary({
    workspaceRoot: args.workspaceRoot,
  });
  const ensureToolDirectory = async (target: string): Promise<void> => {
    let created = false;
    try {
      await mkdir(target, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const handle = await open(
      target,
      fsConstants.O_RDONLY |
        (fsConstants.O_DIRECTORY ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0),
    );
    try {
      const details = await handle.stat();
      if (!details.isDirectory()) {
        throw new Error("Cloud tool state must be a real directory.");
      }
      if (created) {
        await handle.chown(
          CLOUD_TOOL_PROCESS_IDENTITY.uid,
          CLOUD_TOOL_PROCESS_IDENTITY.gid,
        );
        await handle.chmod(0o700);
      } else if (
        details.uid === CLOUD_TOOL_PROCESS_IDENTITY.uid &&
        details.gid === CLOUD_TOOL_PROCESS_IDENTITY.gid
      ) {
        await handle.chmod(0o700);
      }
    } finally {
      await handle.close();
    }
    await assertToolOwnedDirectory(target, 0o700);
  };
  await ensureToolDirectory(args.toolHome);
  if (args.workspaceStateDir && args.workspaceStateDir !== args.toolHome) {
    await ensureToolDirectory(args.workspaceStateDir);
  }
  await proveStrictCloudProcessIsolation();
};

export const resolveOfficeBinPath = (): string | undefined => {
  const candidate =
    process.env.STELLA_OFFICE_BIN?.trim() ||
    fileURLToPath(
      new URL("../../stella-office/bin/stella-office.js", import.meta.url),
    );
  return existsSync(candidate) ? candidate : undefined;
};

export type TurnDrive = {
  /** The turn's note on the drive folder. */
  notice: string;
  view: { link: DriveViewLink; root: string };
};

/**
 * Readies the user's drive for a task's turn: attaches to the whole-Drive view (drive-view.ts) the container mounted at
 * boot, downloading nothing. Only a confirmed absent view answers CLOUD_DRIVE_VIEW_MISSING_ERROR (an empty drive folder
 * would pass for an empty Drive; the backend moves the thread to a fresh sandbox on it); a daemon that does not answer
 * fails the turn with a retryable error.
 */
export const prepareTurnDrive = async (options: {
  turnId: string;
  workspaceRoot: string;
  workspaceStateDir: string;
  toolHome: string;
  post: (route: string, body: unknown) => Promise<Response>;
}): Promise<TurnDrive> => {
  if (!(await driveViewMounted())) throw new Error(CLOUD_DRIVE_VIEW_MISSING_ERROR);
  await prepareCloudToolFilesystem({
    workspaceRoot: options.workspaceRoot,
    workspaceStateDir: options.workspaceStateDir,
    toolHome: options.toolHome,
  });
  markTurnStep("toolFilesystemPrepared");
  const link = await attachDriveView(options.post, options.turnId);
  // The view is mounted but its daemon did not answer: a retry may reach it, and the thread stays on this sandbox.
  if (!link) throw new Error("The Drive in this task's cloud sandbox did not answer, so the task did not run. Try again.");
  try {
    const [journal, pending] = await Promise.all([
      link.journal(),
      snapshotDriveTree(DRIVE_VIEW_FILES).catch(() => new Map()),
    ]);
    markTurnStep("driveHydrated");
    return {
      notice: driveViewNotice([...pending.keys()], Object.keys(journal.deletions).length, options.workspaceRoot),
      view: { link, root: DRIVE_VIEW_ROOT },
    };
  } catch (error) {
    link.close();
    throw error;
  }
};
