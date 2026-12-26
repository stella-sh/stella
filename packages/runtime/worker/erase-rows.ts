/**
 * Takes erased rows out of one chat store, in a process of its own: a store can be many gigabytes, and the process that
 * serves the chats must not wait for it. It is the runtime worker's own program started with `--erase-rows`, so it runs
 * from whatever build the worker does. Reads a job ({ file, scope, copy }) and then "apply" lines from stdin; answers each
 * with one JSON line. A job with `held` messages only says how those go on (packages/agent/src/storage/erase-process.ts is the other side).
 */
import { Database } from "bun:sqlite";
import { statfsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { findErasedRows, withoutHeldQuotes, type EraseRound } from "@stella/agent/storage/erase-rows";
import { ERASE_ROUND_MS, type EraseAnswer, type EraseCommand, type EraseRequest, type HeldRequest } from "@stella/agent/storage/erase-process";
import { bunExecutable, isCompiledWorkerExecutable } from "../kernel/shared/bun-executable.js";
import { resolveRuntimeWorkerEntry } from "../kernel/shared/runtime-paths.js";

export const ERASE_ROWS_ARG = "--erase-rows";

export const eraseRowsCommand = (): EraseCommand => workerProgramCommand(ERASE_ROWS_ARG);

/** The runtime worker's own program, from whatever build this one runs, to do something else. */
export const workerProgramCommand = (arg: string): EraseCommand => {
  if (isCompiledWorkerExecutable()) return { command: process.execPath, args: [arg], env: process.env };
  const started = process.argv[1];
  const entry = started && /^entry\.[jt]s$/.test(path.basename(started)) ? started : resolveRuntimeWorkerEntry().path;
  return { command: bunExecutable(), args: [entry, arg], env: process.env };
};
/** A rewrite needs room for the whole file again, twice in WAL mode, and time with the chat closed. */
const REWRITE_MAX_BYTES = 64 * 1024 * 1024;
const REWRITE_FREE_BYTES = 2 * 1024 * 1024 * 1024;

const answer = (value: EraseAnswer) => process.stdout.write(`${JSON.stringify(value)}\n`);

const open = (file: string) => {
  const db = new Database(file, { readwrite: true, create: false });
  db.run("PRAGMA busy_timeout = 5000");
  return db;
};

const rewrite = (db: Database, file: string) => {
  const { bavail, bsize } = statfsSync(path.dirname(file));
  if (statSync(file).size > REWRITE_MAX_BYTES || bavail * bsize < REWRITE_FREE_BYTES) return;
  db.run("VACUUM");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
};

export async function runEraseRows(): Promise<void> {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const request = JSON.parse((await lines.next()).value ?? "") as EraseRequest | HeldRequest;
  if ("held" in request) {
    const db = open(request.file);
    try {
      db.run("PRAGMA query_only = ON");
      const changed: EraseAnswer = { changed: withoutHeldQuotes(db, request.conversationId, request.erased, request.held) };
      // This can be megabytes, and the process ends next.
      await new Promise((written) => process.stdout.write(`${JSON.stringify(changed)}\n`, written));
    } finally {
      db.close();
    }
    return;
  }
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It only yields to other work less.
  }
  const { file, scope, copy } = request;

  const look = () => {
    const db = open(file);
    try {
      db.run("PRAGMA query_only = ON");
      return findErasedRows(db, scope);
    } finally {
      db.close();
    }
  };

  const round = (budgetMs: number): EraseRound => {
    const db = open(file);
    try {
      const result = job.apply(db, budgetMs);
      if (result === "done") rewrite(db, file);
      return result;
    } finally {
      db.close();
    }
  };

  let job = look();
  const found = () => answer({ rows: job.rows, threads: [...job.threads], helpers: job.helpers, unsigned: job.unsigned });
  found();
  if (copy) {
    // Nothing has a saved copy open.
    if (job.rows > 0) round(Infinity);
    answer({ round: "done" });
  } else {
    for (let line = await lines.next(); !line.done; line = await lines.next()) {
      if (line.value === "look") {
        job = look();
        found();
      } else if (line.value === "apply") answer({ round: round(ERASE_ROUND_MS) });
    }
  }
}
