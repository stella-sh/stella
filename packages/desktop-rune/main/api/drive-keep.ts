import type { DriveKeepSnapshot, DriveNotices } from "@stella/contracts/drive-keep";
import { shell } from "../../host/platform/index.ts";
import { waitForConnectedRunner } from "./runtime-availability.js";

type DriveKeepRunner = {
  driveKeepState(paths: string[]): Promise<DriveKeepSnapshot>;
  driveSetKept(paths: string[], kept: boolean): Promise<{ ok: boolean }>;
  driveNotices(close?: number): Promise<DriveNotices>;
};

export type DriveKeepApiOptions = {
  getStellaHostRunner: () => DriveKeepRunner | null | undefined;
  onStellaHostRunnerChanged?: (listener: (runner: unknown) => void) => () => void;
};

const NOT_SYNCING: DriveKeepSnapshot = { onDemand: false, states: [] };
/** The runtime isn't up yet (starting, waking or restarting): the Files page asks again until it answers. */
const NOT_YET: DriveKeepSnapshot = { onDemand: false, states: [], pending: true };

const NO_NOTICES: DriveNotices = { waiting: false, setAside: [] };

const drivePaths = (paths: unknown): string[] =>
  Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string" && path.length > 0) : [];

/** "Keep on this computer" for Stella Drive files and folders (a folder's path ends in "/"), through the runtime's Drive sync. */
export const createDriveKeepApi = (options: DriveKeepApiOptions) => {
  const runner = async (timeoutMs: number): Promise<DriveKeepRunner> =>
    (await waitForConnectedRunner(options.getStellaHostRunner, {
      timeoutMs,
      unavailableMessage: "Stella isn't ready yet.",
      onRunnerChanged: options.onStellaHostRunnerChanged,
    })) as DriveKeepRunner;
  return {
    driveKeep: {
      state: async (paths: string[]): Promise<DriveKeepSnapshot> => {
        const given = drivePaths(paths);
        if (given.length === 0) return NOT_SYNCING;
        try {
          return await (await runner(3_000)).driveKeepState(given);
        } catch {
          return NOT_YET;
        }
      },
      /** `close`: the files set aside at that time were read about. */
      notices: async (close?: number): Promise<DriveNotices> => {
        try {
          return await (await runner(3_000)).driveNotices(typeof close === "number" ? close : undefined);
        } catch {
          return NO_NOTICES;
        }
      },
      /** The path comes from the Drive's own records, never from the window. */
      showSetAside: async (at: number): Promise<void> => {
        const kept = (await (await runner(3_000)).driveNotices()).setAside.find((one) => one.at === at);
        if (kept?.folder) await shell.openPath(kept.folder);
      },
      setKept: async (paths: string[], kept: boolean): Promise<{ ok: boolean }> => {
        const given = drivePaths(paths);
        if (given.length === 0) return { ok: false };
        return await (await runner(10_000)).driveSetKept(given, kept === true);
      },
    },
  };
};