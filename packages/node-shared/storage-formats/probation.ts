import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { nonInteractiveGitEnv } from "../app-source/git-env.js";
import { forkEvery } from "../shared/effect-timers.js";
import {
  isStorageFormatsManifest,
  legacyStorageFormats,
  readsUpTo,
  STORAGE_FORMATS_MANIFEST_PATH,
  thisBuildStorageFormats,
  type StorageFormatsManifest,
} from "./formats.js";

/**
 * Storage probation: while a version this checkout may be put back to without asking can't read a format this build
 * would write, this build writes the older format (or leaves a one-way move for later), so going back never lands on
 * data that version can't open. Two refs in the install checkout name those versions:
 * - `refs/stella/known-good`: the launcher's rollback target (it moves it ~60 s after a start it calls good;
 *   app-source's take-back moves it too).
 * - `refs/stella/runtime-started`: app-source's take-back target, the last version whose runtime was proven to start
 *   (proveRunningVersion → takeBackMove goes there when the version now checked out can't start its runtime).
 * What both read is the cap. It ends by itself the moment both refs reach versions that read everything.
 *
 * No ref (a dev checkout, a test copy without one, an install before its first good start) means no rollback target,
 * so nothing is held. A move someone asks for (Undo, an older draft) is judged when it is made: app-source steps the
 * data back to what the target reads, or refuses the move (storage-formats/step-back.ts).
 */

export const KNOWN_GOOD_REF = "refs/stella/known-good";
export const RUNTIME_STARTED_REF = "refs/stella/runtime-started";
const TARGET_REFS = [KNOWN_GOOD_REF, RUNTIME_STARTED_REF] as const;
const POLL_MS = 15_000;

export type ReaderSource = "manifest" | "legacy" | "assumed";

export type ProbationState = {
  /** The launcher's rollback target's commit, or null when there is none. */
  knownGood: string | null;
  /** Every version this checkout may go back to by itself (known-good, runtime-started), each with how its reader was learned. */
  targets: { ref: string; commit: string; source: ReaderSource }[];
  /** What all of them read (the narrowest version of each format); null when there is no target. */
  reader: StorageFormatsManifest | null;
  /** How `reader` was learned: its own manifest, inferred from its Pi pin, or assumed (its tree couldn't be read); the
   * least sure of the targets'. */
  source: ReaderSource | null;
};

const NONE: ProbationState = { knownGood: null, targets: [], reader: null, source: null };

type Group = "stores" | "documents" | "tasks";

/**
 * The version of a format this build may write now: what it wants (`thisBuild` writes), or less while the rollback
 * target reads only up to an older one. Never below `floor`, the oldest version this build can still write; when the
 * target reads less than that, `held` is false (probation can't hold it; the release gate is what stops that).
 */
export const allowedVersion = (
  state: ProbationState,
  group: Group,
  id: string,
  floor?: number,
): { version: number; wanted: number; held: boolean } | undefined => {
  const wanted = thisBuildStorageFormats[group][id]?.writes;
  if (wanted === undefined) return undefined;
  if (!state.reader) return { version: wanted, wanted, held: false };
  const reads = readsUpTo(state.reader, group, id);
  if (reads === undefined || reads >= wanted) return { version: wanted, wanted, held: false };
  if (floor !== undefined && reads < floor) return { version: Math.max(floor, Math.min(wanted, reads)), wanted, held: false };
  return { version: reads, wanted, held: true };
};

/** Formats this build writes that the rollback target can't read, as `id@wanted>reads`. Empty = not on probation. */
export const heldFormats = (state: ProbationState): string[] => {
  if (!state.reader) return [];
  const out: string[] = [];
  for (const group of ["stores", "documents", "tasks"] as const) {
    for (const [id, entry] of Object.entries(thisBuildStorageFormats[group])) {
      const reads = readsUpTo(state.reader, group, id);
      if (reads !== undefined && reads < entry.writes) out.push(`${id}@${entry.writes}>${reads}`);
    }
  }
  return out;
};

const git = (cwd: string, args: string[], timeoutMs = 10_000): Promise<{ code: number; stdout: string }> =>
  new Promise((resolve) => {
    execFile(
      process.env.STELLA_GIT_BIN?.trim() || "git",
      args,
      { cwd, env: gitEnv(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout ?? "") });
      },
    );
  });

const gitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...nonInteractiveGitEnv(process.env) };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[key];
  return env;
};

const commonDirs = new Map<string, Promise<string | null>>();

/** The install checkout's common git dir (where the launcher keeps refs/stella/known-good), or null. */
const commonGitDir = (appDir: string): Promise<string | null> => {
  let found = commonDirs.get(appDir);
  if (!found) {
    found = git(appDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((result) =>
      result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null,
    );
    commonDirs.set(appDir, found);
  }
  return found;
};

const HEX = /^[0-9a-f]{40,64}$/u;

/** The ref's commit, read from the loose ref file or packed-refs (no git process: this runs on every poll). */
const readRef = async (common: string, name: string): Promise<string | null> => {
  const loose = await readFile(path.join(common, ...name.split("/")), "utf8").catch(() => null);
  if (loose !== null) {
    const value = loose.trim();
    return HEX.test(value) ? value : null;
  }
  const packed = await readFile(path.join(common, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const [sha, ref] = line.trim().split(" ");
    if (ref === name && sha && HEX.test(sha)) return sha;
  }
  return null;
};

const SURENESS: ReaderSource[] = ["manifest", "legacy", "assumed"];

/** What every one of `readers` reads: for each format, the lowest version any of them reads up to. */
export const narrowestReader = (readers: StorageFormatsManifest[]): StorageFormatsManifest | null => {
  if (readers.length === 0) return null;
  const out: StorageFormatsManifest = { format: 1, stores: {}, documents: {}, tasks: {} };
  for (const reader of readers) {
    for (const group of ["stores", "documents", "tasks"] as const) {
      for (const [id, entry] of Object.entries(reader[group])) {
        const current = out[group][id];
        if (!current) {
          (out[group] as Record<string, unknown>)[id] = entry;
          continue;
        }
        if ((readsUpTo(reader, group, id) ?? Infinity) < (readsUpTo(out, group, id) ?? Infinity)) {
          (out[group] as Record<string, unknown>)[id] = entry;
        }
      }
    }
  }
  return out;
};

/** What a tree reads, and how that was learned. */
export type TreeReader = { reader: StorageFormatsManifest; source: ReaderSource };

const readers = new Map<string, Promise<TreeReader>>();

/** What the tree at `commit` reads: its manifest, or for a tree before manifests, inferred from its Pi pin. */
export const readerOf = (cwd: string, commit: string): Promise<TreeReader> => {
  let found = readers.get(commit);
  if (!found) {
    found = (async () => {
      const show = (file: string) => git(cwd, ["show", `${commit}:${file}`]);
      const manifest = await show(STORAGE_FORMATS_MANIFEST_PATH);
      if (manifest.code === 0) {
        try {
          const parsed = JSON.parse(manifest.stdout) as unknown;
          if (isStorageFormatsManifest(parsed)) return { reader: parsed, source: "manifest" as const };
        } catch {}
      }
      const exists = await git(cwd, ["cat-file", "-e", `${commit}^{tree}`]);
      const agentPackage = await show("packages/agent/package.json");
      if (exists.code !== 0 || agentPackage.code !== 0) {
        return { reader: legacyStorageFormats({ piDurable: undefined, liveWayBack: false, schemaWayBack: false }), source: "assumed" as const };
      }
      let piDurable: string | undefined;
      try {
        piDurable = (JSON.parse(agentPackage.stdout) as { dependencies?: Record<string, string> }).dependencies?.[
          "@earendil-works/pi-durable"
        ];
      } catch {}
      const wayBack = await show("packages/agent/src/storage/pi-way-back.ts");
      const text = wayBack.code === 0 ? wayBack.stdout : "";
      return {
        reader: legacyStorageFormats({
          piDurable,
          liveWayBack: /\bpiLiveWayBack\b/u.test(text),
          schemaWayBack: /\bpiWayBackStatements\b/u.test(text),
        }),
        source: "legacy" as const,
      };
    })();
    readers.set(commit, found);
    found.catch(() => readers.delete(commit));
  }
  return found;
};

const appDirOf = (appDir?: string): string | undefined => appDir?.trim() || process.env.STELLA_APP_DIR?.trim() || undefined;

/** The checkout's HEAD commit, or null outside a git checkout. */
export const checkoutHead = async (appDir?: string): Promise<string | null> => {
  const dir = appDirOf(appDir);
  if (!dir) return null;
  const result = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const head = result.stdout.trim();
  return result.code === 0 && HEX.test(head) ? head : null;
};

/** The probation state now. Never throws: anything unreadable on the way reads as no rollback target. */
export const readProbation = async (appDir?: string): Promise<ProbationState> => {
  const dir = appDirOf(appDir);
  if (!dir) return NONE;
  try {
    const common = await commonGitDir(dir);
    if (!common) return NONE;
    const targets: ProbationState["targets"] = [];
    const readers: StorageFormatsManifest[] = [];
    for (const ref of TARGET_REFS) {
      const commit = await readRef(common, ref);
      if (!commit) continue;
      const found = await readerOf(dir, commit);
      targets.push({ ref, commit, source: found.source });
      readers.push(found.reader);
    }
    if (targets.length === 0) return NONE;
    const source = SURENESS[Math.max(...targets.map((target) => SURENESS.indexOf(target.source)))]!;
    return { knownGood: targets.find((target) => target.ref === KNOWN_GOOD_REF)?.commit ?? null, targets, reader: narrowestReader(readers), source };
  } catch {
    return NONE;
  }
};

export const describeProbation = (state: ProbationState): string => {
  if (state.targets.length === 0) return "no rollback target";
  const held = heldFormats(state);
  const targets = state.targets
    .filter((target, index) => index === 0 || target.commit !== state.targets[0]!.commit)
    .map((target) => `${target.ref.slice("refs/stella/".length)}=${target.commit.slice(0, 12)}`)
    .join(" ");
  return `${targets} reader=${state.source} ${held.length ? `held=${held.join(",")}` : "held=none"}`;
};

/** The targets as one key: it changes whenever any of them moves. */
const targetsKey = (state: ProbationState) => state.targets.map((target) => `${target.ref}=${target.commit}`).join(" ");

/**
 * Calls `onChange` whenever a rollback target moves (fs watch on its ref and packed-refs, plus a poll, since
 * watches miss renames on some file systems). Returns a stop function.
 */
export const watchProbation = (
  onChange: (state: ProbationState) => void,
  options: { appDir?: string; pollMs?: number } = {},
): (() => void) => {
  const dir = appDirOf(options.appDir);
  if (!dir) return () => {};
  let stopped = false;
  let last: string | null | undefined;
  let watchers: FSWatcher[] = [];
  let checking = false;
  const check = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const state = await readProbation(dir);
      if (stopped) return;
      const key = targetsKey(state);
      if (key !== last) {
        const first = last === undefined;
        last = key;
        if (!first) onChange(state);
      }
    } finally {
      checking = false;
    }
  };
  void (async () => {
    await check();
    const common = await commonGitDir(dir);
    if (stopped || !common) return;
    for (const target of [path.join(common, "refs", "stella"), common]) {
      try {
        if (!(await stat(target)).isDirectory()) continue;
        const watcher = watch(target, { persistent: false }, (_event, name) => {
          if (!name || name === "known-good" || name === "runtime-started" || name === "packed-refs") void check();
        });
        watcher.on("error", () => {});
        watchers.push(watcher);
      } catch {}
    }
  })();
  const stopPolling = forkEvery(options.pollMs ?? POLL_MS, () => void check());
  return () => {
    stopped = true;
    stopPolling();
    for (const watcher of watchers) watcher.close();
    watchers = [];
  };
};