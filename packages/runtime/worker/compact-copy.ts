/**
 * Writes the app database's compact copy, or brings it up to date (node-shared/storage/compact-copy.ts), in a process of
 * its own: the copy takes as long as the data is large, and the runtime must not wait for it. It is the runtime worker's
 * own program started with `--compact-copy`, so it runs from whatever build the worker does.
 */
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { readsCompactCopy } from "@stella/node-shared/storage-formats/formats.js";
import { nextVersion, readProbation } from "@stella/node-shared/storage-formats/probation.js";
import { catchUpCompactCopy, giveUpCompactCopy, makeCompactCopy } from "@stella/node-shared/storage/compact-copy.js";
import { openSqliteConnection } from "../kernel/storage/database.js";
import type { CompactCopyRun, CompactCopyWork } from "../kernel/storage/maintenance.js";
import { workerProgramCommand } from "./erase-rows.js";

export const COMPACT_COPY_ARG = "--compact-copy";

/** Not while an older version may come back by itself, or was just chosen: it wouldn't know to throw the copy away. Not known = no. */
const everyVersionKnows = async (): Promise<boolean> => {
  if (!readsCompactCopy((await readProbation()).reader)) return false;
  const next = await nextVersion();
  if (!next) return true;
  const reader = await next.reader();
  return reader !== null && readsCompactCopy(reader);
};

export const compactCopyIn = (file: string) => (work: CompactCopyWork): CompactCopyRun => {
  let child: ChildProcess | undefined;
  let stopped = false;
  const run = async () => {
    if (work === "make" && !(await everyVersionKnows())) return false;
    if (stopped) return false;
    return await runProgram(work, file, (started) => (child = started));
  };
  return {
    done: run(),
    stop() {
      stopped = true;
      child?.kill("SIGKILL");
    },
  };
};

const runProgram = (work: CompactCopyWork, file: string, started: (child: ChildProcess) => void): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const { command, args, env } = workerProgramCommand(COMPACT_COPY_ARG);
    const child = spawn(command, [...args, work, file], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    started(child);
    let said = "";
    let failed = "";
    child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (failed = `${failed}${chunk.toString()}`.slice(-2_000)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(said.trim() === "good") : reject(new Error(failed.trim() || `exited ${code}`))));
  });

export const runCompactCopy = async (): Promise<void> => {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It only yields to other work less.
  }
  const [work, file] = process.argv.slice(process.argv.indexOf(COMPACT_COPY_ARG) + 1) as [CompactCopyWork, string];
  let good = (work === "make" ? makeCompactCopy : catchUpCompactCopy)(file, openSqliteConnection);
  // An older version may have been chosen while it was written.
  if (good && work === "make" && !(await everyVersionKnows())) {
    giveUpCompactCopy(openSqliteConnection, file);
    good = false;
  }
  process.stdout.write(good ? "good\n" : "dropped\n");
};
