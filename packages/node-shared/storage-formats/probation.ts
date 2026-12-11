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
 * Storage probation: while the launcher's rollback target (`refs/stella/known-good` in the install checkout) is a
 * version that can't read a format this build would write, this build writes the older format (or leaves a one-way
 * move for later), so a rollback never lands on data that version can't open. It ends by itself the moment the ref
 * reaches a version that reads everything (the launcher moves it ~60 s after a start it calls good; app-source's
 * take-back moves it too).
 *
 * No ref (a dev checkout, a test copy without one, an install before its first good start) means no rollback target,
 * so nothing is held.
 */

export const KNOWN_GOOD_REF = "refs/stella/known-good";
const POLL_MS = 15_000;

export type ProbationState = {
  /** The rollback target's commit, or null when there is none. */
  knownGood: string | null;
  /** What the rollback target reads; null when there is no target. */
  reader: StorageFormatsManifest | null;
  /** How `reader` was learned: its own manifest, inferred from its Pi pin, or assumed (its tree couldn't be read). */
  source: "manifest" | "legacy" | "assumed" | null;
};

const NONE: ProbationState = { knownGood: null, reader: null, source: null };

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
const readKnownGood = async (common: string): Promise<string | null> => {
  const loose = await readFile(path.join(common, ...KNOWN_GOOD_REF.split("/")), "utf8").catch(() => null);
  if (loose !== null) {
    const value = loose.trim();
    return HEX.test(value) ? value : null;
  }
  const packed = await readFile(path.join(common, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split("\n")) {
    const [sha, ref] = line.trim().split(" ");
    if (ref === KNOWN_GOOD_REF && sha && HEX.test(sha)) return sha;
  }
  return null;
};

const readers = new Map<string, Promise<Pick<ProbationState, "reader" | "source">>>();

/** What the tree at `commit` reads: its manifest, or for a tree before manifests, inferred from its Pi pin. */
export const readerOf = (cwd: string, commit: string): Promise<Pick<ProbationState, "reader" | "source">> => {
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

/** The probation state now. Never throws: anything unreadable on the way reads as no rollback target. */
export const readProbation = async (appDir?: string): Promise<ProbationState> => {
  const dir = appDirOf(appDir);
  if (!dir) return NONE;
  try {
    const common = await commonGitDir(dir);
    if (!common) return NONE;
    const knownGood = await readKnownGood(common);
    if (!knownGood) return NONE;
    return { knownGood, ...(await readerOf(dir, knownGood)) };
  } catch {
    return NONE;
  }
};

export const describeProbation = (state: ProbationState): string => {
  if (!state.knownGood) return "no rollback target";
  const held = heldFormats(state);
  return `known-good=${state.knownGood.slice(0, 12)} reader=${state.source} ${held.length ? `held=${held.join(",")}` : "held=none"}`;
};

/**
 * Calls `onChange` whenever the rollback target moves (fs watch on its ref and packed-refs, plus a poll, since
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
      if (state.knownGood !== last) {
        const first = last === undefined;
        last = state.knownGood;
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
          if (!name || name === "known-good" || name === "packed-refs") void check();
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