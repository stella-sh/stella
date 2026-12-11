import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  APP_RELEASE_FLOORS_FILE,
  APP_RELEASE_FLOORS_HEADER,
  APP_RELEASE_NOTES_REF,
  APP_RELEASE_STATE_FILE,
  APP_RELEASE_STATE_HEADER,
  APP_RELEASE_STATE_KERNEL_LOCK_SUFFIX,
  appReleaseKeysFor,
  appSourceNoteFor,
  openAppRelease,
  parseAppReleasePublicKey,
  type AppReleaseOpened,
  type AppReleasePublicKey,
} from "@stella/contracts/app-release";
import { APP_RELEASE_PUBLIC_KEYS } from "@stella/contracts/app-release-keys";
import { gitRaw } from "@stella/node-shared/app-source/git.js";

export type ReleaseRefusal = "unsigned" | "invalid" | "mismatch" | "rollback" | "unreadable" | "unwritable" | "no-key";

export type ReleaseVerdict =
  | { ok: true; signed: false; why: "no-key" | "before-ratchet" }
  | { ok: true; signed: true; keyId: string; issuedAt: number; namespace: string; branch: string }
  | { ok: false; why: ReleaseRefusal; detail: string };

/** Every release-notes ref (a for-each-ref pattern). */
export const RELEASE_NOTES_REFS = `${APP_RELEASE_NOTES_REF}*`;
export const RELEASE_NOTES_FETCH = `+${RELEASE_NOTES_REFS}:${RELEASE_NOTES_REFS}`;

/**
 * The pinned app release keys: app-release-keys.ts, plus STELLA_APP_RELEASE_PUBLIC_KEY only when
 * envKeyAllowed (a checkout, a test copy or an unpublished launcher; never an installed product).
 */
export const pinnedReleaseKeys = (
  envKeyAllowed: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { keys: AppReleasePublicKey[]; problem: string | null } => {
  const keys = [...APP_RELEASE_PUBLIC_KEYS];
  const extra = env.STELLA_APP_RELEASE_PUBLIC_KEY?.trim();
  if (!extra) return { keys, problem: null };
  if (!envKeyAllowed) return { keys, problem: "STELLA_APP_RELEASE_PUBLIC_KEY is ignored by an installed Stella" };
  try {
    const key = parseAppReleasePublicKey(extra);
    if (!keys.some((known) => known.keyId === key.keyId && known.publicKey === key.publicKey)) keys.push(key);
    return { keys, problem: null };
  } catch (error) {
    return { keys, problem: error instanceof Error ? error.message : String(error) };
  }
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** The install's release state, shared with the launcher: its root when it has one, else the git common dir. */
export const releaseStateFile = (commonDir: string, env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.STELLA_LAUNCHER_DATA_DIR?.trim() || commonDir, APP_RELEASE_STATE_FILE);

const floorsFileOf = (file: string) => path.join(path.dirname(file), APP_RELEASE_FLOORS_FILE);

type StateLine = { namespace: string; branch: string; keyId: string; floor: number };
type Lines = Map<string, StateLine>;

export type ReleaseState =
  | { kind: "absent" }
  | { kind: "ok"; lines: StateLine[] }
  | { kind: "broken"; detail: string };

// The launchers' limits (launcher/common/app_release.c), so every line either side writes reads on both.
const STATE_LINE = /^([A-Za-z0-9._-]{1,95}) ([a-z][a-z0-9-]{0,62}) ([A-Za-z0-9._-]{1,95}) (\d{1,16})$/;

const keyOf = (namespace: string, branch: string) => `${namespace} ${branch}`;

/** Merges a line in: a namespace+branch lines lack is added, a higher floor replaces a lower one. True when lines changed. */
const putLine = (lines: Lines, line: StateLine): boolean => {
  const have = lines.get(keyOf(line.namespace, line.branch));
  if (have && line.floor <= have.floor) return false;
  lines.set(keyOf(line.namespace, line.branch), line);
  return true;
};

const mergeLines = (into: Lines, from: Lines): boolean => {
  let changed = false;
  for (const line of from.values()) changed = putLine(into, line) || changed;
  return changed;
};

/** True when have holds every namespace+branch of want at its floor or higher. */
const coversLines = (have: Lines, want: Lines): boolean =>
  [...want.values()].every((line) => (have.get(keyOf(line.namespace, line.branch))?.floor ?? -1) >= line.floor);

const floorIn = (lines: Lines, namespace: string, branch: string): number => lines.get(keyOf(namespace, branch))?.floor ?? 0;

type FileRead = { ok: true; lines: Lines; exists: boolean } | { ok: false; detail: string };

const readLines = async (file: string, header: string): Promise<FileRead> => {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    return errorCode(error) === "ENOENT"
      ? { ok: true, lines: new Map(), exists: false }
      : { ok: false, detail: `${file}: ${errorCode(error) ?? String(error)}` };
  }
  const [first, ...rest] = text.split("\n");
  if (first !== header || rest.at(-1) !== "") return { ok: false, detail: `${file} is malformed` };
  const lines: Lines = new Map();
  for (const row of rest.slice(0, -1)) {
    const match = STATE_LINE.exec(row);
    if (!match || match[1] === "." || match[1] === "..") return { ok: false, detail: `${file} is malformed` };
    putLine(lines, { namespace: match[1]!, branch: match[2]!, keyId: match[3]!, floor: Number(match[4]) });
  }
  return { ok: true, lines, exists: true };
};

const linesText = (header: string, lines: Lines) =>
  `${[header, ...[...lines.values()].map((line) => `${line.namespace} ${line.branch} ${line.keyId} ${line.floor}`)].join("\n")}\n`;

// The OS calls Node's fs doesn't offer: an advisory lock the OS drops with its holder (flock; on Windows a
// file opened without sharing), the macOS cache flush (F_FULLFSYNC), and a write-through rename on Windows.
type OsCalls = {
  flock?: (fd: number, operation: number) => number;
  /** F_FULLFSYNC: 0, or the errno it failed with. */
  fullSync?: (fd: number) => number;
  createFile?: (path: Uint8Array) => number;
  closeHandle?: (handle: number) => number;
  moveWriteThrough?: (from: Uint8Array, to: Uint8Array) => number;
};

let osCalls: OsCalls | null = null;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const loadOsCalls = async (): Promise<OsCalls> => {
  if (osCalls) return osCalls;
  if (!process.versions.bun) throw new Error("the app release record needs Bun's OS calls");
  const { dlopen, FFIType, read } = await import("bun:ffi");
  if (process.platform === "win32") {
    const kernel32 = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.i64_fast,
      },
      CloseHandle: { args: [FFIType.i64_fast], returns: FFIType.i32 },
      MoveFileExW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const GENERIC_READ_WRITE = 0xc0000000;
    const OPEN_ALWAYS = 4;
    const FILE_ATTRIBUTE_NORMAL = 0x80;
    const MOVEFILE_REPLACE_EXISTING_WRITE_THROUGH = 0x1 | 0x8;
    osCalls = {
      createFile: (file) =>
        Number(kernel32.symbols.CreateFileW(file, GENERIC_READ_WRITE, 0, null, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, null)),
      closeHandle: (handle) => kernel32.symbols.CloseHandle(handle),
      moveWriteThrough: (from, to) => kernel32.symbols.MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING_WRITE_THROUGH),
    };
  } else {
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      ...(process.platform === "darwin" ? { __error: { args: [], returns: FFIType.ptr } } : {}),
    });
    const F_FULLFSYNC = 51;
    const errno = () => {
      const at = (libc.symbols as unknown as { __error: () => number | null }).__error();
      return at ? read.i32(at as never, 0) : -1;
    };
    osCalls = {
      flock: (fd, operation) => libc.symbols.flock(fd, operation),
      ...(process.platform === "darwin" ? { fullSync: (fd: number) => (libc.symbols.fcntl(fd, F_FULLFSYNC) === 0 ? 0 : errno()) } : {}),
    };
  }
  return osCalls;
};

// macOS errno values F_FULLFSYNC answers when the volume or descriptor doesn't support it.
const DARWIN_EINTR = 4;
const DARWIN_UNSUPPORTED = new Set([22 /* EINVAL */, 25 /* ENOTTY */, 45 /* ENOTSUP */, 102 /* EOPNOTSUPP */]);

/**
 * Makes an open file's (or directory's) content durable: F_FULLFSYNC on macOS (fsync alone stops at the
 * drive's cache), falling back to fsync only when it is unsupported there; any other failure fails.
 */
const syncHandle = async (handle: FileHandle) => {
  const calls = await loadOsCalls();
  if (calls.fullSync) {
    for (;;) {
      const failed = calls.fullSync(handle.fd);
      if (failed === 0) return;
      if (failed === DARWIN_EINTR) continue;
      if (!DARWIN_UNSUPPORTED.has(failed)) throw new Error(`F_FULLFSYNC failed (errno ${failed})`);
      break;
    }
  }
  await handle.sync();
};

const tempOf = (file: string) => `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;

/** A new, exclusively created temp file beside file holding text, durably; nothing is left behind on failure. */
const writeTemp = async (file: string, text: string): Promise<string> => {
  const temp = tempOf(file);
  const handle = await fs.open(temp, "wx", 0o644);
  try {
    await handle.writeFile(text, "utf8");
    await syncHandle(handle);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return temp;
};

/** Moves a durable temp file over file and makes the rename durable; the temp file is gone either way. */
const commitTemp = async (temp: string, file: string) => {
  try {
    if (process.platform === "win32") {
      const calls = await loadOsCalls();
      if (!calls.moveWriteThrough!(wide(temp), wide(file))) throw new Error(`could not move ${temp} over ${file}`);
      return;
    }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  const dir = await fs.open(path.dirname(file), "r");
  try {
    await syncHandle(dir);
  } finally {
    await dir.close();
  }
};

/** Writes file durably: an exclusive temp file beside it, fsynced (F_FULLFSYNC on macOS), renamed over it, the directory fsynced. */
export const durableWrite = async (file: string, text: string) => commitTemp(await writeTemp(file, text), file);

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const LOCK_POLL_MS = 50;
const LOCK_EX_NB = 2 | 4;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to LOCK_POLL_MS toward deadline (performance.now(), monotonic): true while time is left to try again. */
const waitUntil = async (deadline: number): Promise<boolean> => {
  const left = deadline - performance.now();
  if (left <= 0) return false;
  await sleep(Math.min(LOCK_POLL_MS, left));
  return performance.now() < deadline;
};

type StateLock = { release: () => Promise<void> };

/**
 * Takes the writers' lock on file (the protocol in @stella/contracts/app-release): the OS lock on
 * <file>.flock, which the OS drops with its holder so nobody ever breaks it, then, with legacy, the
 * <file>.lock directory that writers from before the OS lock honour. One monotonic deadline covers
 * every retry; null when it stays held that long.
 */
const takeStateLock = async (file: string, waitMs: number, legacy: boolean): Promise<StateLock | null> => {
  const calls = await loadOsCalls();
  const deadline = performance.now() + waitMs;
  const kernelPath = `${file}${APP_RELEASE_STATE_KERNEL_LOCK_SUFFIX}`;
  let dropKernel: () => Promise<void>;
  if (process.platform === "win32") {
    const name = wide(kernelPath);
    let handle = -1;
    for (;;) {
      handle = calls.createFile!(name);
      if (handle !== -1) break;
      if (!(await waitUntil(deadline))) return null;
    }
    dropKernel = async () => {
      calls.closeHandle!(handle);
    };
  } else {
    const held = await fs.open(kernelPath, "a+", 0o644);
    for (;;) {
      if (calls.flock!(held.fd, LOCK_EX_NB) === 0) break;
      if (!(await waitUntil(deadline))) {
        await held.close();
        return null;
      }
    }
    dropKernel = () => held.close();
  }
  if (!legacy) return { release: dropKernel };
  const dir = `${file}.lock`;
  try {
    for (;;) {
      try {
        await fs.mkdir(dir);
        break;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      // Under the OS lock only an older writer or a crashed one can hold the directory; one older than
      // 60 s is moved aside the way those writers do it themselves.
      const stat = await fs.stat(dir).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.rmdir(dir).catch(() => undefined);
      if (!(await waitUntil(deadline))) {
        await dropKernel();
        return null;
      }
    }
  } catch (error) {
    await dropKernel();
    throw error;
  }
  return {
    release: async () => {
      await fs.rmdir(dir).catch(() => undefined);
      await dropKernel();
    },
  };
};

const withStateLock = async <T>(file: string, use: () => Promise<T>): Promise<T> => {
  const lock = await takeStateLock(file, LOCK_WAIT_MS, true);
  if (!lock) throw new Error(`${file} is locked by another process`);
  try {
    return await use();
  } finally {
    await lock.release();
  }
};

/**
 * Copies record lines the high-water floors don't hold yet (ones an older writer put there), as first
 * read and as read again under the lock, into the floors when the OS lock is free right now. Best
 * effort: only a checkpointed or acknowledged floor is kept from a later overwrite by an older writer.
 */
const absorbRecord = async (file: string, seen: Lines) => {
  const lock = await takeStateLock(file, 0, false).catch(() => null);
  if (!lock) return;
  try {
    const [record, floors] = await Promise.all([readLines(file, APP_RELEASE_STATE_HEADER), readLines(floorsFileOf(file), APP_RELEASE_FLOORS_HEADER)]);
    if (!record.ok || !floors.ok) return;
    const grew = mergeLines(floors.lines, seen);
    if (mergeLines(floors.lines, record.lines) || grew) await durableWrite(floorsFileOf(file), linesText(APP_RELEASE_FLOORS_HEADER, floors.lines));
  } catch {
  } finally {
    await lock.release().catch(() => undefined);
  }
};

/**
 * What this install has taken: the shared record and the high-water floors only this protocol writes,
 * the higher floor per namespace+branch. Either unreadable or malformed is broken.
 */
export const readReleaseState = async (file: string): Promise<ReleaseState> => {
  const [record, floors] = await Promise.all([readLines(file, APP_RELEASE_STATE_HEADER), readLines(floorsFileOf(file), APP_RELEASE_FLOORS_HEADER)]);
  if (!record.ok) return { kind: "broken", detail: record.detail };
  if (!floors.ok) return { kind: "broken", detail: floors.detail };
  if (!coversLines(floors.lines, record.lines)) await absorbRecord(file, record.lines);
  if (!record.exists && !floors.exists) return { kind: "absent" };
  const lines = new Map(record.lines);
  mergeLines(lines, floors.lines);
  return { kind: "ok", lines: [...lines.values()] };
};

export const releaseEngaged = (state: ReleaseState): boolean =>
  state.kind === "broken" || (state.kind === "ok" && state.lines.length > 0);

const floorOf = (state: ReleaseState, namespace: string, branch: string): number =>
  state.kind === "ok"
    ? Math.max(0, ...state.lines.filter((line) => line.namespace === namespace && line.branch === branch).map((line) => line.floor))
    : 0;

export class ReleaseFloorError extends Error {}

const WRITE_ROUNDS = 4;

/**
 * Records that this install takes a verified release, durably and under the writers' lock, before the
 * version is applied: engages the ratchet and raises namespace+branch's floor to issuedAt, first in the
 * high-water floors, then in the shared record. The record is read again just before its rename and
 * right after it: another writer's new or higher line is merged in and written again, and a floor above
 * issuedAt for namespace+branch refuses (ReleaseFloorError) before anything is acknowledged.
 */
export const raiseReleaseFloor = async (
  file: string,
  namespace: string,
  branch: string,
  keyId: string,
  issuedAt: number,
): Promise<{ engagedNow: boolean }> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const floorsFile = floorsFileOf(file);
  const passed = (lines: Lines) => {
    const floor = floorIn(lines, namespace, branch);
    if (floor > issuedAt) throw new ReleaseFloorError(`issued ${issuedAt}, this install already took ${floor}`);
  };
  const read = async (target: string, header: string) => {
    const got = await readLines(target, header);
    if (!got.ok) throw new Error(got.detail);
    return got.lines;
  };
  return await withStateLock(file, async () => {
    const want = await read(file, APP_RELEASE_STATE_HEADER);
    mergeLines(want, await read(floorsFile, APP_RELEASE_FLOORS_HEADER));
    const engagedBefore = want.size > 0;
    passed(want);
    want.set(keyOf(namespace, branch), { namespace, branch, keyId, floor: issuedAt });

    const floors = await read(floorsFile, APP_RELEASE_FLOORS_HEADER);
    passed(floors);
    mergeLines(floors, want);
    await durableWrite(floorsFile, linesText(APP_RELEASE_FLOORS_HEADER, floors));

    for (let round = 0; round < WRITE_ROUNDS; round++) {
      const temp = await writeTemp(file, linesText(APP_RELEASE_STATE_HEADER, want));
      let current: Lines;
      try {
        current = await read(file, APP_RELEASE_STATE_HEADER);
        passed(current);
      } catch (error) {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      if (mergeLines(want, current)) {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        continue;
      }
      await commitTemp(temp, file);
      current = await read(file, APP_RELEASE_STATE_HEADER);
      passed(current);
      if (coversLines(current, want)) return { engagedNow: !engagedBefore };
      mergeLines(want, current);
    }
    throw new Error(`${file} kept changing under another writer`);
  });
};
const readNote = async (
  cwd: string,
  commit: string,
): Promise<{ state: "absent" } | { state: "present"; oid: string; text: string } | { state: "error"; detail: string }> => {
  const ref = await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${APP_RELEASE_NOTES_REF}^{commit}`]);
  if (ref.code !== 0) return { state: "absent" };
  const listed = await gitRaw(cwd, ["notes", "--ref", APP_RELEASE_NOTES_REF, "list"]);
  if (listed.code !== 0) return { state: "error", detail: listed.stderr.trim().slice(-300) || `git notes exited ${listed.code}` };
  let oid: string | null = null;
  for (const row of listed.stdout.split("\n")) {
    const [note = "", annotated = ""] = row.trim().split(" ");
    if (annotated === commit) oid = note;
  }
  if (oid === null) return { state: "absent" };
  if (!/^[0-9a-f]{40,64}$/.test(oid)) return { state: "error", detail: `unexpected note id ${oid.slice(0, 80)}` };
  const shown = await gitRaw(cwd, ["cat-file", "blob", oid]);
  if (shown.code !== 0) return { state: "error", detail: shown.stderr.trim().slice(-300) || `git cat-file exited ${shown.code}` };
  return { state: "present", oid, text: shown.stdout };
};

const MAX_OPENED = 64;

/**
 * Judges published app-source commits against the pinned keys and the install's release state. It
 * never writes: the caller raises the floor (raiseReleaseFloor) when it applies a verified version.
 * Only signature checks are remembered, by note object and branch.
 */
export class ReleaseJudge {
  private readonly opened = new Map<string, AppReleaseOpened<"stella-app-source">>();

  constructor(readonly keys: readonly AppReleasePublicKey[]) {}

  async judge(options: {
    cwd: string;
    stateFile: string;
    namespace: string | null;
    commit: string;
    branch: string;
  }): Promise<ReleaseVerdict> {
    const { cwd, stateFile, namespace, commit, branch } = options;
    const state = await readReleaseState(stateFile);
    const engaged = releaseEngaged(state);
    if (this.keys.length === 0) {
      return engaged
        ? { ok: false, why: "no-key", detail: "the release ratchet is engaged and no app release key is pinned" }
        : { ok: true, signed: false, why: "no-key" };
    }
    if (state.kind === "broken") return { ok: false, why: "unreadable", detail: state.detail };
    const note = await readNote(cwd, commit);
    if (note.state === "error") return { ok: false, why: "unreadable", detail: note.detail };
    const unsigned = (detail: string): ReleaseVerdict =>
      engaged ? { ok: false, why: "unsigned", detail } : { ok: true, signed: false, why: "before-ratchet" };
    if (note.state === "absent") return unsigned("no release note after the release ratchet engaged");
    const cacheKey = `${note.oid}:${branch}:${namespace ?? ""}`;
    let opened = this.opened.get(cacheKey);
    if (!opened) {
      const choice = appSourceNoteFor(note.text, branch);
      if (choice.state === "invalid") return { ok: false, why: "invalid", detail: choice.reason };
      if (choice.state === "none") return unsigned(`the release note signs no ${branch} version`);
      opened = openAppRelease("stella-app-source", choice.envelope, namespace ? appReleaseKeysFor(this.keys, namespace) : this.keys);
      if (this.opened.size >= MAX_OPENED) this.opened.clear();
      this.opened.set(cacheKey, opened);
    }
    if (!opened.ok) return { ok: false, why: "invalid", detail: opened.reason };
    const statement = opened.statement;
    const tree = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])).stdout.trim();
    const wrong = [
      statement.commit !== commit ? "commit" : null,
      !tree || statement.tree !== tree ? "tree" : null,
      statement.branch !== branch ? "branch" : null,
      namespace === null || statement.namespace !== namespace ? "namespace" : null,
    ].filter(Boolean);
    if (wrong.length > 0) return { ok: false, why: "mismatch", detail: `statement ${wrong.join("+")} differs` };
    const floor = floorOf(state, namespace!, branch);
    if (statement.issuedAt < floor) {
      return { ok: false, why: "rollback", detail: `issued ${statement.issuedAt}, this install already took ${floor}` };
    }
    return { ok: true, signed: true, keyId: opened.keyId, issuedAt: statement.issuedAt, namespace: statement.namespace, branch: statement.branch };
  }
}