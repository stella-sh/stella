import { promises as fs } from "node:fs";
import path from "node:path";
import { durableWrite } from "./release-signature.js";

/**
 * Which finished Stella build an install starts: <installRoot>/slots.json, shared with the supervisor that
 * starts the app (it reads the same JSON with serde, so every field here is plain and stays in this shape).
 *
 *   mode "slot"    the install runs a PQ-signed prebuilt release unpacked at <installRoot>/releases/<commit>
 *                  (activePath "releases/<commit>"), or, on the first boot after the move from the
 *                  pre-#105 launchers, the checkout it already had (activePath "app").
 *   mode "custom"  the install carries its own changes: it runs the checkout <installRoot>/app at its own
 *                  head; baseRelease names the clean signed release those changes sit on, and its slot
 *                  (baseReleasePath) is where the supervisor falls back to when the custom head can't start
 *                  (recording customFallbackFrom).
 *
 * knownGood is the last version seen to start; a version that doesn't start is left for it. Paths are
 * relative to installRoot and are only ever "app" or "releases/<commit>".
 *
 * Writers: under <installRoot>/slots.json.lock (a directory made with mkdir, holding an "owner" file with the
 * writer's pid; one whose owner is gone, or older than 60 s, was left by a writer that died and is moved aside),
 * read, change, then write durably (exclusive temp file, fsync, rename, directory fsync); the temp files a writer
 * that died left are removed by the next one. Readers never lock: the rename makes every read see a whole file.
 */

export const SLOTS_FILE = "slots.json";
export const RELEASES_DIR = "releases";
export const APP_CHECKOUT_PATH = "app";

export type ReleaseSlotPath = typeof APP_CHECKOUT_PATH | `${typeof RELEASES_DIR}/${string}`;

export type ReleaseSlotsState = {
  format: 1;
  mode: "slot" | "custom";
  /** 40-char commit sha (64 for a sha256 repository). */
  active: string;
  /** Relative to installRoot: "releases/<sha>" or "app". */
  activePath: string;
  knownGood: string | null;
  knownGoodPath: string | null;
  /** The clean signed upstream release custom mode sits on. */
  baseRelease: string | null;
  baseReleasePath: string | null;
  /** Set when the supervisor fell back from a custom head that couldn't start to baseRelease. */
  customFallbackFrom?: string | null;
  /** Proof belongs to one live activation, not just a commit (Undo can return to the same path and SHA). */
  live?: { instance: string; spawnGen: number; id: number; hostId: number; commit: string; path: string };
  /** Supervised recovery target, not the visible version until its host has painted. */
  pendingHost?: ReleaseSlotsState;
  updatedAt: number;
};

export type ReleaseSlotsRead =
  | { kind: "absent" }
  | { kind: "ok"; state: ReleaseSlotsState }
  | { kind: "broken"; detail: string };

export class ReleaseSlotsError extends Error {}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const LOCK_POLL_MS = 50;
const PARTIAL_KEEP_MS = 7 * 24 * 60 * 60_000;

export const isReleaseCommit = (value: unknown): value is string => typeof value === "string" && COMMIT.test(value);

export const slotsFileOf = (installRoot: string) => path.join(installRoot, SLOTS_FILE);
export const releasesDirOf = (installRoot: string) => path.join(installRoot, RELEASES_DIR);
export const releaseSlotPath = (commit: string): ReleaseSlotPath => {
  if (!isReleaseCommit(commit)) throw new ReleaseSlotsError(`${commit} is not a commit sha`);
  return `${RELEASES_DIR}/${commit}`;
};
export const releaseSlotDir = (installRoot: string, commit: string) => path.join(installRoot, ...releaseSlotPath(commit).split("/"));
export const slotDirOf = (installRoot: string, slotPath: string) => path.join(installRoot, ...slotPath.split("/"));

/** "app", or "releases/<commit>" (that commit only when one is given). */
const isSlotPath = (value: unknown, commit?: string | null): value is ReleaseSlotPath => {
  if (value === APP_CHECKOUT_PATH) return true;
  if (typeof value !== "string" || !value.startsWith(`${RELEASES_DIR}/`)) return false;
  const named = value.slice(RELEASES_DIR.length + 1);
  return isReleaseCommit(named) && (commit === undefined || commit === null || named === commit);
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** The state's problem, or null when the supervisor can start from it as written. */
export const releaseSlotsProblem = (value: unknown): string | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const state = value as Record<string, unknown>;
  if (state.format !== 1) return `format ${String(state.format)}`;
  if (state.mode !== "slot" && state.mode !== "custom") return `mode ${String(state.mode)}`;
  if (!isReleaseCommit(state.active)) return "active is not a commit";
  if (!isSlotPath(state.activePath, state.mode === "slot" ? (state.active as string) : undefined)) return "activePath";
  if (state.mode === "custom" && state.activePath !== APP_CHECKOUT_PATH) return "custom mode runs app";
  if ((state.knownGood === null) !== (state.knownGoodPath === null)) return "knownGood and knownGoodPath go together";
  if (state.knownGood !== null && (!isReleaseCommit(state.knownGood) || !isSlotPath(state.knownGoodPath, state.knownGoodPath === APP_CHECKOUT_PATH ? undefined : (state.knownGood as string)))) {
    return "knownGood";
  }
  if (state.baseRelease !== null && !isReleaseCommit(state.baseRelease)) return "baseRelease";
  if (state.baseReleasePath !== null && !isSlotPath(state.baseReleasePath, (state.baseRelease as string | null) ?? "")) return "baseReleasePath";
  if (state.baseReleasePath === APP_CHECKOUT_PATH) return "baseReleasePath is a release slot, never app";
  if (state.customFallbackFrom !== undefined && state.customFallbackFrom !== null && !isReleaseCommit(state.customFallbackFrom)) return "customFallbackFrom";
  if (state.pendingHost !== undefined) {
    const next = state.pendingHost as ReleaseSlotsState;
    if (next?.pendingHost !== undefined || releaseSlotsProblem(next)) return "pendingHost";
  }
  if (typeof state.updatedAt !== "number" || !Number.isSafeInteger(state.updatedAt)) return "updatedAt";
  return null;
};

export const readReleaseSlots = async (installRoot: string): Promise<ReleaseSlotsRead> => {
  let text: string;
  try {
    text = await fs.readFile(slotsFileOf(installRoot), "utf8");
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "absent" } : { kind: "broken", detail: errorCode(error) ?? String(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "broken", detail: "not JSON" };
  }
  const problem = releaseSlotsProblem(parsed);
  return problem ? { kind: "broken", detail: problem } : { kind: "ok", state: parsed as ReleaseSlotsState };
};

/** The fields in a fixed order (serde doesn't mind; people reading the file do). */
const ordered = (state: ReleaseSlotsState): ReleaseSlotsState => ({
  format: 1,
  mode: state.mode,
  active: state.active,
  activePath: state.activePath,
  knownGood: state.knownGood,
  knownGoodPath: state.knownGoodPath,
  baseRelease: state.baseRelease,
  baseReleasePath: state.baseReleasePath,
  customFallbackFrom: state.customFallbackFrom ?? null,
  ...(state.live ? { live: state.live } : {}),
  ...(state.pendingHost ? { pendingHost: ordered(state.pendingHost) } : {}),
  updatedAt: state.updatedAt,
});

const writeSlots = async (installRoot: string, state: ReleaseSlotsState) => {
  const problem = releaseSlotsProblem(state);
  if (problem) throw new ReleaseSlotsError(`refusing to write slots.json: ${problem}`);
  await durableWrite(slotsFileOf(installRoot), `${JSON.stringify(ordered(state), null, 2)}\n`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pidAlive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
};


/** The file in the lock directory that names its writer ("<pid>\n"), so a writer that died is seen at once. */
const LOCK_OWNER = "owner";

/** The pid that holds the lock at dir, or null when it names none (a writer from before owners, or one cut short). */
const lockOwnerOf = async (dir: string): Promise<number | null> => {
  const text = await fs.readFile(path.join(dir, LOCK_OWNER), "utf8").catch(() => null);
  const pid = text === null ? Number.NaN : Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

/**
 * Temp files of slots.json writes that a writer which died left beside it (this file's "slots.json.<pid>.<hex>.tmp"
 * and the supervisor's ".slots.json.tmp-<pid>-<ms>"). Called under the lock, so no live writer is between its write
 * and its rename; a temp of a pid that is still alive is left anyway.
 */
const sweepDeadTemps = async (installRoot: string) => {
  const names = await fs.readdir(installRoot).catch(() => [] as string[]);
  for (const name of names) {
    const found = /^slots\.json\.(\d+)\.[0-9a-f]+\.tmp$/.exec(name) ?? /^\.slots\.json\.tmp-(\d+)-\d+$/.exec(name);
    if (found && Number(found[1]) !== process.pid && !pidAlive(Number(found[1]))) await fs.rm(path.join(installRoot, name), { force: true }).catch(() => undefined);
  }
};

const takeSlotsLock = async (installRoot: string): Promise<() => Promise<void>> => {
  const dir = `${slotsFileOf(installRoot)}.lock`;
  const owner = path.join(dir, LOCK_OWNER);
  const deadline = performance.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.mkdir(dir);
      await fs.writeFile(owner, `${process.pid}\n`).catch(() => undefined);
      await sweepDeadTemps(installRoot);
      return async () => {
        await fs.rm(owner, { force: true }).catch(() => undefined);
        await fs.rmdir(dir).catch(() => undefined);
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    const stat = await fs.stat(dir).catch(() => null);
    const holder = stat ? await lockOwnerOf(dir) : null;
    // A writer that died holds it no longer: its lock goes at once when it named itself, else after 60 s.
    const dead = holder !== null && holder !== process.pid && !pidAlive(holder);
    if (stat && (dead || Date.now() - stat.mtimeMs > LOCK_STALE_MS)) {
      // Moved aside before removing, so two waiters can't both break it and then both take it.
      const aside = `${dir}.stale-${process.pid}-${Date.now()}`;
      if (await fs.rename(dir, aside).then(() => true, () => false)) {
        // Between the look and the move another waiter may have broken it and taken it anew: that lock goes back.
        const moved = await lockOwnerOf(aside);
        if (dead && moved !== holder && moved !== null && pidAlive(moved) && (await fs.rename(aside, dir).then(() => true, () => false))) continue;
        await fs.rm(aside, { recursive: true, force: true }).catch(() => undefined);
      }
      continue;
    }
    if (performance.now() >= deadline) throw new ReleaseSlotsError(`${dir} is held by another writer`);
    await sleep(LOCK_POLL_MS);
  }
};
// One writer at a time inside this process too (mkdir alone would make a second caller here wait on itself).
let chain: Promise<unknown> = Promise.resolve();

/**
 * Reads slots.json under the writers' lock, hands it to change (null when absent), and writes what change
 * returns; change returning the state it got (or null) writes nothing. A broken file throws: nobody
 * guesses which build an install starts.
 */
export const updateReleaseSlots = async (
  installRoot: string,
  change: (current: ReleaseSlotsState | null) => ReleaseSlotsState | null | Promise<ReleaseSlotsState | null>,
  stageHost = false,
): Promise<ReleaseSlotsState | null> => {
  const run = chain.then(async () => {
    await fs.mkdir(installRoot, { recursive: true });
    const release = await takeSlotsLock(installRoot);
    try {
      const read = await readReleaseSlots(installRoot);
      if (read.kind === "broken") throw new ReleaseSlotsError(`slots.json is unreadable: ${read.detail}`);
      const current = read.kind === "ok" ? read.state : null;
      const next = await change(current);
      if (!next || next === current) return current;
      if (stageHost && (!current || current.pendingHost)) throw new ReleaseSlotsError("Another host already owns this change.");
      const selection = stageHost && current ? { ...current, pendingHost: next } : next;
      await writeSlots(installRoot, { ...selection, updatedAt: Date.now() });
      const again = await readReleaseSlots(installRoot);
      if (again.kind !== "ok") throw new ReleaseSlotsError(`slots.json didn't read back: ${again.kind === "broken" ? again.detail : "absent"}`);
      return stageHost ? again.state.pendingHost ?? null : again.state;
    } finally {
      await release();
    }
  });
  chain = run.catch(() => undefined);
  return run;
};

const requireSlotDir = async (installRoot: string, commit: string) => {
  const dir = releaseSlotDir(installRoot, commit);
  const host = path.join(dir, "packages", "desktop-rune", "host", "main.tsx");
  if (!(await fs.stat(host).then((stat) => stat.isFile(), () => false))) {
    throw new ReleaseSlotsError(`${releaseSlotPath(commit)} holds no unpacked release`);
  }
};

const requireState = (state: ReleaseSlotsState | null): ReleaseSlotsState => {
  if (!state) throw new ReleaseSlotsError("slots.json doesn't exist yet (initializeSlotsFromExistingInstall first)");
  return state;
};

/**
 * The first slots.json of an install that so far started from its checkout (a pre-#105 install, or one the
 * supervisor just took over): it keeps starting <installRoot>/app at currentHead, and its last-known-good version
 * is the checkout's too (options.knownGood, refs/stella/known-good, as the supervisor reads it; currentHead without
 * one), so going back from the first release slot needs no copy of app. An existing slots.json is returned as it is.
 */
export const initializeSlotsFromExistingInstall = async (
  installRoot: string,
  currentHead: string,
  customized: boolean,
  options: { baseRelease?: string | null; knownGood?: string | null } = {},
): Promise<ReleaseSlotsState> => {
  if (!isReleaseCommit(currentHead)) throw new ReleaseSlotsError(`${currentHead} is not a commit sha`);
  const knownGood = isReleaseCommit(options.knownGood) ? options.knownGood : currentHead;
  const base = options.baseRelease ?? null;
  const baseReleasePath = base && customized && (await fs.stat(releaseSlotDir(installRoot, base)).then(() => true, () => false))
    ? releaseSlotPath(base)
    : null;
  const state = await updateReleaseSlots(installRoot, (current) =>
    current ?? {
      format: 1,
      mode: customized ? "custom" : "slot",
      active: currentHead,
      activePath: APP_CHECKOUT_PATH,
      knownGood,
      knownGoodPath: APP_CHECKOUT_PATH,
      baseRelease: customized ? base : null,
      baseReleasePath,
      customFallbackFrom: null,
      updatedAt: Date.now(),
    },
  );
  return requireState(state);
};

/**
 * Switches a plain install to the unpacked release <commit> for its next start. The last-known-good version
 * stays as it is until this one is seen to start (promoteKnownGoodSlot). Custom installs leave custom mode
 * only through exitCustomModeToSlot.
 */
export const activateReleaseSlot = async (options: { installRoot: string; commit: string; expected?: string; stageHost?: boolean }): Promise<ReleaseSlotsState> => {
  const { installRoot, commit } = options;
  await requireSlotDir(installRoot, commit);
  return requireState(
    await updateReleaseSlots(installRoot, (current) => {
      const state = requireState(current);
      if (options.expected && options.expected !== state.active) throw new ReleaseSlotsError("The active release changed before the switch");
      if (state.mode === "custom") throw new ReleaseSlotsError("this install runs its own changes; exitCustomModeToSlot switches it to a release");
      if (state.active === commit && state.activePath === releaseSlotPath(commit)) return state;
      return { ...state, mode: "slot", active: commit, activePath: releaseSlotPath(commit), customFallbackFrom: null };
    }, options.stageHost),
  );
};

/** Records that the active version started: it becomes the version a failed start goes back to. */
export const promoteKnownGoodSlot = async (options: { installRoot: string; commit: string }): Promise<ReleaseSlotsState> => {
  const { installRoot, commit } = options;
  return requireState(
    await updateReleaseSlots(installRoot, (current) => {
      const state = requireState(current);
      if (state.active !== commit) throw new ReleaseSlotsError(`${commit.slice(0, 12)} isn't the active version (${state.active.slice(0, 12)})`);
      if (state.knownGood === commit && state.knownGoodPath === state.activePath) return state;
      return { ...state, knownGood: state.active, knownGoodPath: state.activePath };
    }),
  );
};

/** The install now runs its own changes from app at customHead, on the clean release baseRelease. */
export const enterCustomMode = async (options: {
  installRoot: string;
  customHead: string;
  baseRelease: string | null;
  stageHost?: boolean;
}): Promise<ReleaseSlotsState> => {
  const { installRoot, customHead, baseRelease } = options;
  if (!isReleaseCommit(customHead)) throw new ReleaseSlotsError(`${customHead} is not a commit sha`);
  if (baseRelease !== null && !isReleaseCommit(baseRelease)) throw new ReleaseSlotsError(`${baseRelease} is not a commit sha`);
  const baseReleasePath = baseRelease && (await fs.stat(releaseSlotDir(installRoot, baseRelease)).then(() => true, () => false))
    ? releaseSlotPath(baseRelease)
    : null;
  return requireState(
    await updateReleaseSlots(installRoot, (current) => {
      const state = requireState(current);
      return {
        ...state,
        mode: "custom",
        active: customHead,
        activePath: APP_CHECKOUT_PATH,
        baseRelease,
        baseReleasePath,
        customFallbackFrom: null,
      };
    }, options.stageHost),
  );
};

/** The install's own changes are gone (Undo back to 0 commits ahead): it runs the release <commit> again. */
export const exitCustomModeToSlot = async (options: { installRoot: string; commit: string; stageHost?: boolean }): Promise<ReleaseSlotsState> => {
  const { installRoot, commit } = options;
  await requireSlotDir(installRoot, commit);
  return requireState(
    await updateReleaseSlots(installRoot, (current) => ({
      ...requireState(current),
      mode: "slot",
      active: commit,
      activePath: releaseSlotPath(commit),
      baseRelease: null,
      baseReleasePath: null,
      customFallbackFrom: null,
    }), options.stageHost),
  );
};

const realOrResolved = async (file: string) => fs.realpath(file).catch(() => path.resolve(file));

/** failed: what could not be removed (still on disk: a file in it is held or protected); the next prune tries again. */
export type PruneResult = { removed: string[]; kept: string[]; failed: Array<{ name: string; error: string }>; skipped?: string };

/**
 * Removes release slots nothing can start any more: every releases/<commit> other than the active, last-known-good
 * and base slots and the folder this process runs from (runningAppDir), plus staging folders left by a process
 * that ended. "app" is never touched. Without a readable slots.json nothing is removed (nobody knows what's in use).
 * A slot is renamed out of the way before it's deleted, so a half-deleted one is never taken for a release.
 */
export const pruneUnusedReleaseSlots = async (options: {
  installRoot: string;
  runningAppDir: string | null;
  keep?: readonly string[];
}): Promise<PruneResult> => {
  const { installRoot, runningAppDir } = options;
  const read = await readReleaseSlots(installRoot);
  if (read.kind !== "ok") return { removed: [], kept: [], failed: [], skipped: read.kind === "absent" ? "no slots.json" : `slots.json: ${read.detail}` };
  const state = read.state;
  const releases = releasesDirOf(installRoot);
  const protectedPaths = new Set<string>(
    [state.activePath, state.knownGoodPath, state.baseReleasePath, state.pendingHost?.activePath, state.pendingHost?.baseReleasePath, APP_CHECKOUT_PATH, ...(options.keep ?? []).map((commit) => `${RELEASES_DIR}/${commit}`)]
      .filter((entry): entry is string => typeof entry === "string"),
  );
  const running = runningAppDir ? await realOrResolved(runningAppDir) : null;
  const names = await fs.readdir(releases).catch(() => [] as string[]);
  const removed: string[] = [];
  const kept: string[] = [];
  const failed: PruneResult["failed"] = [];
  const remove = (name: string, full: string) =>
    fs.rm(full, { recursive: true, force: true }).then(
      () => {
        removed.push(name);
      },
      (error: unknown) => {
        failed.push({ name, error: errorCode(error) ?? (error instanceof Error ? error.message : String(error)) });
      },
    );
  for (const name of names) {
    const full = path.join(releases, name);
    // A download kept to be resumed (release-bundle-fetcher.ts): gone once nothing has added to it for a week.
    if (/^\.partial-[0-9a-f]{64}\.tar\.gz$/.test(name)) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > PARTIAL_KEEP_MS) await remove(name, full);
      else kept.push(name);
      continue;
    }
    const staging = /^\.(?:staging|trash|download)-.*?-(\d+)(?:\..*)?$/.exec(name);
    if (staging) {
      if (!pidAlive(Number(staging[1])) || Number(staging[1]) === process.pid && name.startsWith(".trash-")) {
        await remove(name, full);
      } else {
        kept.push(name);
      }
      continue;
    }
    if (!isReleaseCommit(name)) {
      kept.push(name);
      continue;
    }
    const relative = `${RELEASES_DIR}/${name}`;
    const real = await realOrResolved(full);
    if (protectedPaths.has(relative) || (running !== null && (real === running || running.startsWith(`${real}${path.sep}`)))) {
      kept.push(name);
      continue;
    }
    const trash = path.join(releases, `.trash-${name}-${process.pid}`);
    try {
      await fs.rename(full, trash);
    } catch {
      kept.push(name);
      continue;
    }
    // A slot that can't be removed whole stays aside as .trash-<commit>-<pid>, never taken for a release again.
    await remove(name, trash);
  }
  return { removed, kept, failed };
};