import { open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { getMainLogger } from "./main-logger.js";

/**
 * One-time removal of the desktop engine's measurement lines from the launcher's `electron.log`.
 *
 * Until the engine stopped writing them by default, every installed Stella logged a
 * `stella-engine metric {...}` line for each keystroke, click and hot swap (commit, hot_swap,
 * typing, typing_presented, frames) and `stella-engine: swapfx: ...` lines for each interface swap.
 * The launchers never trim that log, so these are removed once from what is already on disk.
 * Every other line stays, byte for byte and in order.
 *
 * The launcher keeps `electron.log` open while Stella runs:
 * - Linux opens it for appending (O_APPEND) and Windows with FILE_APPEND_DATA only, so their writes
 *   always land at the file's current end. The file is rewritten in place: the kept lines over its
 *   head, anything the launcher appended meanwhile moved down after them, then cut to that length.
 *   Windows can't rename a file the launcher holds, but it can rewrite and shorten it.
 * - macOS launchers up to now write at their own position (not O_APPEND), so shortening the file
 *   under them would leave a run of zero bytes up to that position. There the file is renamed
 *   (the launcher's handle follows it), the kept lines go into a new `electron.log`, and the renamed
 *   file is emptied. The rest of that session lands in the renamed file; on the next start, with
 *   the launcher writing to the new file, it is appended to `electron.log` and the renamed file is
 *   removed.
 *
 * Runs only under a launcher (STELLA_LAUNCHER_DATA_DIR). A small state file next to the log marks it
 * done, so later starts cost one small read; running it again finds nothing to remove.
 */

const STATE_FILE = ".engine-timing-lines-removed.json";
const MOVED_SUFFIX = ".timing-lines-removed";

type CleanupState = { state: "moved"; enginePid: number; at: string } | { state: "done"; at: string };

type Filtered = { kept: Buffer; removed: number; removedBytes: number };

const ENGINE = Buffer.from("stella-engine", "latin1");
const METRIC = /^ metric \{"metric":"(?:commit|hot_swap|typing|typing_presented|frames)"/;
const SWAPFX = ": swapfx: ";
const EOL = process.platform === "win32" ? "\r\n" : "\n";

const isTimingLine = (data: Buffer, start: number, end: number): boolean => {
  if (end - start < ENGINE.length + SWAPFX.length) return false;
  if (data.compare(ENGINE, 0, ENGINE.length, start, start + ENGINE.length) !== 0) return false;
  const head = data.toString("latin1", start + ENGINE.length, Math.min(end, start + ENGINE.length + 64));
  return head.startsWith(SWAPFX) || METRIC.test(head);
};

const filterTimingLines = (data: Buffer): Filtered => {
  const parts: Buffer[] = [];
  let removed = 0;
  let removedBytes = 0;
  let keptFrom = 0;
  let start = 0;
  while (start < data.length) {
    const newline = data.indexOf(10, start);
    const end = newline < 0 ? data.length : newline + 1;
    if (isTimingLine(data, start, end)) {
      if (start > keptFrom) parts.push(data.subarray(keptFrom, start));
      keptFrom = end;
      removed++;
      removedBytes += end - start;
    }
    start = end;
  }
  if (removed === 0) return { kept: data, removed, removedBytes };
  if (keptFrom < data.length) parts.push(data.subarray(keptFrom));
  return { kept: Buffer.concat(parts), removed, removedBytes };
};

const readAt = async (fh: FileHandle, position: number, length: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buffer, got, length - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buffer.subarray(0, got);
};

const writeAt = async (fh: FileHandle, data: Buffer, position: number) => {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await fh.write(data, done, data.length - done, position + done);
    done += bytesWritten;
  }
};

const notice = (filtered: Filtered) =>
  Buffer.from(
    `===== ${new Date().toISOString()}: removed ${filtered.removed} old engine timing lines (${filtered.removedBytes} bytes) =====${EOL}`,
    "utf8",
  );

/** Linux and Windows: the launcher appends at the end, so the file is rewritten and shortened in place. */
const rewriteInPlace = async (log: string): Promise<Filtered | null> => {
  const fh = await open(log, "r+");
  try {
    let size = (await fh.stat()).size;
    const filtered = filterTimingLines(await readAt(fh, 0, size));
    if (filtered.removed === 0) return filtered;
    const head = Buffer.concat([notice(filtered), filtered.kept]);
    // Over the head only: the file keeps its length, so the launcher's appends still go to its end.
    await writeAt(fh, head, 0);
    let at = head.length;
    for (;;) {
      const now = (await fh.stat()).size;
      if (now <= size) break;
      const appended = filterTimingLines(await readAt(fh, size, now - size)).kept;
      await writeAt(fh, appended, at);
      at += appended.length;
      size = now;
    }
    await fh.truncate(at);
    return filtered;
  } finally {
    await fh.close();
  }
};

/** macOS: the launcher writes at its own position, so the kept lines move to a new file instead. */
const moveAside = async (log: string, moved: string): Promise<Filtered | null> => {
  const scan = filterTimingLines(await readFile(log));
  if (scan.removed === 0) return scan;
  await rename(log, moved);
  const fh = await open(moved, "r+");
  try {
    let size = (await fh.stat()).size;
    const filtered = filterTimingLines(await readAt(fh, 0, size));
    await writeFile(log, Buffer.concat([notice(filtered), filtered.kept]), { flag: "a" });
    // What the launcher wrote meanwhile follows them.
    for (;;) {
      const now = (await fh.stat()).size;
      if (now <= size) break;
      await writeFile(log, filterTimingLines(await readAt(fh, size, now - size)).kept, { flag: "a" });
      size = now;
    }
    // The launcher's next writes land past the end of the emptied file; the gap reads as zero
    // bytes, which the next start skips when it moves them back.
    await fh.truncate(0);
    return filtered;
  } finally {
    await fh.close();
  }
};

/** The next start on macOS: what the launcher wrote to the renamed file goes back to `electron.log`. */
const moveBack = async (log: string, moved: string) => {
  const data = await readFile(moved).catch(() => Buffer.alloc(0));
  let start = 0;
  while (start < data.length && data[start] === 0) start++;
  const rest = filterTimingLines(data.subarray(start)).kept;
  if (rest.length > 0) {
    const header = Buffer.from(
      `===== ${new Date().toISOString()}: the rest of the session that removed the timing lines =====${EOL}`,
      "utf8",
    );
    await writeFile(log, Buffer.concat([header, rest]), { flag: "a" });
  }
  await rm(moved, { force: true });
  return rest.length;
};

const removeOnce = async (): Promise<void> => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return;
  const logs = path.join(root, "logs");
  const log = path.join(logs, "electron.log");
  const moved = log + MOVED_SUFFIX;
  const stateFile = path.join(logs, STATE_FILE);
  const state = await readFile(stateFile, "utf8")
    .then((text) => JSON.parse(text) as CleanupState)
    .catch(() => null);
  if (state?.state === "done") return;
  const save = (next: CleanupState) => writeFile(stateFile, JSON.stringify(next) + "\n");

  if (state?.state === "moved") {
    // Still the session that moved it (the host restarted under the same engine): the launcher
    // still writes to the renamed file.
    if (state.enginePid === process.ppid) return;
    const movedBack = await moveBack(log, moved);
    await save({ state: "done", at: new Date().toISOString() });
    getMainLogger()?.process("startup.launcher-log-cleanup.moved-back", { bytes: movedBack });
    return;
  }

  const started = performance.now();
  const darwin = process.platform === "darwin";
  const filtered = await (darwin ? moveAside(log, moved) : rewriteInPlace(log)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });
  const removed = filtered?.removed ?? 0;
  await save(
    darwin && removed > 0
      ? { state: "moved", enginePid: process.ppid, at: new Date().toISOString() }
      : { state: "done", at: new Date().toISOString() },
  );
  getMainLogger()?.process("startup.launcher-log-cleanup", {
    removedLines: removed,
    removedBytes: filtered?.removedBytes ?? 0,
    keptBytes: filtered?.kept.length ?? 0,
    movedAside: darwin && removed > 0,
    elapsedMs: Math.round(performance.now() - started),
  });
};

export const removeEngineTimingLinesOnce = (): Promise<void> =>
  removeOnce().catch((error: unknown) => {
    // Left for the next start to try again.
    getMainLogger()?.process("startup.launcher-log-cleanup.failed", {
      code: (error as NodeJS.ErrnoException)?.code ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  });
