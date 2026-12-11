// One on-disk contract for a move of Stella's checkout that a crash may cut short, and for the packages such a move
// may leave owed. app-source-service.ts (every Apply, Update, Undo) and the Kernel's host-swap rollback
// (host-swapper.ts) both go through this module; the Linux, macOS and Windows launchers read the same two files at
// start (settle_interrupted_move / InterruptedMove.swift / the Windows copy, and their deps-repair prepare). Names,
// fields and write order below are that contract: shipped launchers parse it, so none of it may change without a
// launcher-version floor.
//
// ── The apply journal: `<git common dir>/stella-apply-journal.json` ──────────────────────────────────────────────
//   {"from": sha, "to": sha, "phase": "moving"|"moved"|"kept"|"taking-back", "dirty": [path…], "at": ms
//    [, "receipt": {…}]}
//   - from/to: full object names (40 or 64 hex). A journal whose from, to or phase don't parse is no journal (Stella
//     and the launchers both drop it); one that can't be read (anything but ENOENT) is unknown, never absent.
//   - dirty: the paths the move touches that held edits of their own before git ran. Nobody ever restores them.
//   - receipt: what Stella still has to record once the move is kept (app-source-service.ts Receipt); launchers only
//     look at whether it is an object, and leave a "kept" journal to Stella.
//   - Written whole: JSON to `<file>.<pid>.tmp`, then rename over the file. Removed with rm.
//   - The common dir (not a worktree's own): launchers find it with `git rev-parse --git-common-dir`.
//
// ── Packages owed: `<checkout's own git dir>/stella-deps-repair.json` ────────────────────────────────────────────
//   {"why": text, "from"?: sha, "to"?: sha, "at": ms}
//   - Present means node_modules may not hold what HEAD's manifests ask for; launchers install before Stella starts
//     whenever it is there, whatever their cached bunLockHash says, and Stella installs again at every launch,
//     action and safety poll. Half a record (unparseable) still owes the same install; an unreadable one is owed.
//   - Per worktree (`git rev-parse --absolute-git-dir`), like node_modules: never the common dir.
//   - Written whole the same way (`<file>.<pid>.tmp` + rename). Launchers claim it by rename after their own
//     install and put back one written meanwhile; Stella and the Kernel remove it only after an install at an
//     unchanged HEAD while the record still carries the `at` read before that install.
//   - Its own file, not a journal field: launchers settle and remove the journal at start, which would lose it.
//
// ── Write order (each step durable before the next starts) ──────────────────────────────────────────────────────
//   Move (app-source-service.ts moveHead; the launchers' own fast-forwards journal the same way):
//     sign `to` → journal "moving" (with dirty) → git merge --ff-only → "moved" → [arm packages owed → install]
//     → "kept" → (packages owed cleared once kept on them) → receipt written → journal removed.
//   Take back (takeBackMove, both callers):
//     journal "taking-back" → packages owed (when an install ran) → git puts HEAD, index and touched paths back to
//     `from` (tried again only while HEAD is still `to` or `from` and the journal still this move) → packages owed
//     on disk (written again if it failed before) → journal removed → packages reinstalled at `from` (record
//     cleared).
//   So: "taking-back" and the packages record are both on disk before git moves back; the journal goes once git is
//   back and the packages record alone holds what is left, so a finished git restore is never replayed over edits
//   made since; nothing is forgotten until packages are back too. A failure before that leaves both files for the
//   next start (launcher, then Stella); after it, the packages record. Without a packages record on disk the journal
//   stays until the packages are in.
//
// ── Who may clear what ──────────────────────────────────────────────────────────────────────────────────────────
//   Journal: Stella once a kept move's receipt is written or a take-back is complete; the Kernel after its own
//   take-back is complete; a launcher once it settled a cut-short move (never a "kept" one, never while a receipt is
//   owed). Packages owed: whoever installed at an unchanged HEAD over the same record, or Stella once a move is kept
//   on the packages its apply installed.
//
// Nothing here holds state: the Kernel loads it once (KERNEL_MODULE_REL_PATHS) and every host generation binds to
// that copy. Timers are captured at load, so a retry never runs on a disposed generation's timers.

import { promises as fs } from "node:fs";
import path from "node:path";

export const APPLY_JOURNAL_FILE = "stella-apply-journal.json";
export const DEPS_REPAIR_FILE = "stella-deps-repair.json";

export type JournalPhase = "moving" | "moved" | "kept" | "taking-back";

/**
 * An apply that moved (or was about to move) the checkout and hasn't been kept or put back yet, saved before git
 * runs. Until it is cleared nothing is published from this checkout, and a torn or unfinished move is put back.
 * `dirty` holds the paths the change touches that had edits of their own here before git ran: never put back.
 */
export type ApplyJournal<R = unknown> = {
  from: string;
  to: string;
  /** "kept": the move stays; only its receipt is still to be saved, and is saved again until it is. */
  phase: JournalPhase;
  dirty: string[];
  at: number;
  receipt?: R;
};

/** Packages owed (DEPS_REPAIR_FILE). */
export type DepsRepair = { at: number; why: string; from?: string; to?: string };

export type GitResult = { code: number; stdout: string; stderr: string };
/** Runs git in the checkout; never throws for a non-zero exit. */
export type CheckoutGit = (
  args: string[],
  options?: { env?: Record<string, string>; input?: string },
) => Promise<GitResult>;

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = nativeSetTimeout(resolve, ms);
    timer.unref?.();
  });

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const PHASES: readonly JournalPhase[] = ["moving", "moved", "kept", "taking-back"];
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const INLINE_STATUS_PATH_MAX_COUNT = 128;
const INLINE_STATUS_PATH_MAX_CHARS = 16_000;

const failed = (result: GitResult, fallback: string) => result.stderr.trim() || result.stdout.trim() || fallback;

/** stdout untouched: for NUL-delimited output, where a path may start or end with a space. */
async function gitRawOut(git: CheckoutGit, args: string[], options?: Parameters<CheckoutGit>[1]) {
  const result = await git(args, options);
  if (result.code !== 0) throw new Error(failed(result, `git ${args[0]} failed`));
  return result.stdout;
}

/** stdout trimmed: only for a single value (a sha, a directory), never a path list. */
async function gitOut(git: CheckoutGit, args: string[], options?: Parameters<CheckoutGit>[1]) {
  return (await gitRawOut(git, args, options)).trim();
}

/** Paths from `-z` output, read from untrimmed stdout (`gitRawOut`). */
const nulList = (text: string) => text.split("\0").filter(Boolean);

/** Short enough to pass on git's command line (else the whole tree is read and filtered here). */
export function canPassStatusPathspecs(paths: string[]): boolean {
  if (paths.length === 0 || paths.length > INLINE_STATUS_PATH_MAX_COUNT) return false;
  let total = 0;
  for (const p of paths) {
    total += p.length + 1;
    if (total > INLINE_STATUS_PATH_MAX_CHARS) return false;
  }
  return true;
}

/** Status of just these paths when they fit on the command line; never takes git's optional index lock. */
async function statusOf(git: CheckoutGit, paths: string[], untracked: "all" | "no") {
  const scoped = canPassStatusPathspecs(paths);
  const result = await git(
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      `--untracked-files=${untracked}`,
      ...(scoped ? ["--", ...paths] : []),
    ],
    scoped ? { env: LITERAL } : undefined,
  );
  if (result.code !== 0) throw new Error(failed(result, "Could not read the checkout's status."));
  const wanted = new Set(paths);
  // Untrimmed: an entry starts with its two status letters, the first a space for an unstaged edit.
  return result.stdout
    .split("\0")
    .map((entry) => entry.slice(3))
    .filter((file) => wanted.has(file));
}

export async function commonGitDir(git: CheckoutGit) {
  return gitOut(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

export async function ownGitDir(git: CheckoutGit) {
  return gitOut(git, ["rev-parse", "--absolute-git-dir"]);
}

async function writeWhole(file: string, value: unknown) {
  const staging = `${file}.${process.pid}.tmp`;
  await fs.writeFile(staging, JSON.stringify(value));
  await fs.rename(staging, file);
}

/** Text of a record, null when there is none; any other read error throws (unknown is not absent). */
async function readRecord(file: string) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// ------------------------------------------------------------------------------------------------ apply journal

/**
 * The journal, or null when there is none or it doesn't parse (`unusable` hears why: written whole by rename, so it
 * isn't a write in progress). Throws when it can't be read.
 */
export async function readApplyJournal<R>(
  commonDir: string,
  receipt: (value: unknown) => R | null = () => null,
  unusable?: (error: unknown) => void,
): Promise<ApplyJournal<R> | null> {
  const raw = await readRecord(path.join(commonDir, APPLY_JOURNAL_FILE));
  if (raw === null) return null;
  let saved: Partial<ApplyJournal> | null = null;
  try {
    saved = JSON.parse(raw) as Partial<ApplyJournal>;
  } catch (error) {
    unusable?.(error);
    return null;
  }
  if (
    !saved ||
    typeof saved.from !== "string" ||
    !SHA.test(saved.from) ||
    typeof saved.to !== "string" ||
    !SHA.test(saved.to) ||
    !PHASES.includes(saved.phase as JournalPhase)
  ) {
    return null;
  }
  const kept = receipt(saved.receipt);
  return {
    from: saved.from,
    to: saved.to,
    phase: saved.phase as JournalPhase,
    dirty: Array.isArray(saved.dirty) ? saved.dirty.filter((file): file is string => typeof file === "string") : [],
    at: typeof saved.at === "number" ? saved.at : 0,
    ...(kept ? { receipt: kept } : {}),
  };
}

/** Saved whole (field order as the launchers write it), or removed for null. */
export async function writeApplyJournal<R>(commonDir: string, journal: ApplyJournal<R> | null) {
  const file = path.join(commonDir, APPLY_JOURNAL_FILE);
  if (!journal) {
    await fs.rm(file, { force: true });
    return;
  }
  const { from, to, phase, dirty, at, receipt } = journal;
  await writeWhole(file, { from, to, phase, dirty, at, ...(receipt ? { receipt } : {}) });
}

/** Moves the journal on disk to `phase`, keeping every field it has; nothing when there is none. */
export async function setJournalPhase(commonDir: string, phase: JournalPhase) {
  const file = path.join(commonDir, APPLY_JOURNAL_FILE);
  const raw = await readRecord(file);
  if (raw === null) return;
  const parsed = JSON.parse(raw) as Record<string, unknown> | null;
  if (parsed && typeof parsed === "object" && parsed.phase !== phase) await writeWhole(file, { ...parsed, phase });
}

// ------------------------------------------------------------------------------------------------ packages owed

/** What is owed, null when nothing is; throws when the record is there but can't be read (callers take it as owed). */
export async function readDepsRepair(gitDir: string): Promise<DepsRepair | null> {
  const raw = await readRecord(path.join(gitDir, DEPS_REPAIR_FILE));
  if (raw === null) return null;
  let saved: Partial<DepsRepair> | null = null;
  try {
    saved = JSON.parse(raw) as Partial<DepsRepair>;
  } catch {
    // Half a record is still a record: what it owes is the same install.
  }
  return {
    at: typeof saved?.at === "number" ? saved.at : 0,
    why: typeof saved?.why === "string" ? saved.why : "unknown",
    ...(typeof saved?.from === "string" ? { from: saved.from } : {}),
    ...(typeof saved?.to === "string" ? { to: saved.to } : {}),
  };
}

/** Durable before packages or git change; throws if it can't be saved. */
export async function oweDeps(gitDir: string, repair: Omit<DepsRepair, "at">) {
  // Field order as it always was: why, from, to, at.
  const record: DepsRepair = {
    why: repair.why.slice(0, 400),
    ...(repair.from ? { from: repair.from } : {}),
    ...(repair.to ? { to: repair.to } : {}),
    at: Date.now(),
  };
  await writeWhole(path.join(gitDir, DEPS_REPAIR_FILE), record);
  return record;
}

export async function clearDeps(gitDir: string) {
  await fs.rm(path.join(gitDir, DEPS_REPAIR_FILE), { force: true });
}

export type DepsRepairResult =
  | { ok: true; installed: boolean; head?: string; owed?: DepsRepair; recordLeft?: string }
  | { ok: false; reason: string; head?: string; owed?: DepsRepair };

/**
 * Installs HEAD's packages if they are owed (or always, with `force`); ok once none are owed. The record goes only
 * after an install that succeeded with HEAD unchanged, and only if nothing recorded a newer one meanwhile.
 */
export async function repairDeps(
  git: CheckoutGit,
  gitDir: string,
  install: () => Promise<void>,
  force = false,
): Promise<DepsRepairResult> {
  let owed: DepsRepair | null;
  try {
    owed = await readDepsRepair(gitDir);
  } catch (error) {
    if (!force) return { ok: false, reason: `unreadable record: ${error instanceof Error ? error.message : String(error)}` };
    owed = { at: -1, why: "unreadable record" };
  }
  if (!owed && !force) return { ok: true, installed: false };
  owed ??= { at: -1, why: "nothing recorded" };
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  let head: string;
  try {
    head = await gitOut(git, ["rev-parse", "HEAD"]);
  } catch (error) {
    return { ok: false, reason: reason(error), owed };
  }
  try {
    await install();
  } catch (error) {
    return { ok: false, reason: reason(error), head, owed };
  }
  const after = await gitOut(git, ["rev-parse", "HEAD"]).catch(() => null);
  if (after !== head) return { ok: false, reason: "HEAD moved during the install", head, owed };
  const now = await readDepsRepair(gitDir).catch(() => owed);
  if (now && owed.at !== -1 && now.at !== owed.at) {
    return { ok: false, reason: "packages were owed again during the install", head, owed };
  }
  // The packages are in. A record that can't be removed this time only costs one more install later: it stays.
  const left = await clearDeps(gitDir).then(
    () => undefined,
    (error: unknown) => reason(error),
  );
  return { ok: true, installed: true, head, owed, ...(left ? { recordLeft: left } : {}) };
}

// ------------------------------------------------------------------------------------------------ restore

/** The paths `from`→`to` touches that already differ from `from` here (staged, unstaged or untracked). */
export async function dirtyPaths(git: CheckoutGit, from: string, to: string, changed?: string[]) {
  const list = changed ?? nulList(await gitRawOut(git, ["diff", "--name-only", "-z", "--no-renames", from, to]));
  if (list.length === 0) return new Set<string>();
  return new Set(await statusOf(git, list, "all"));
}

/**
 * Puts HEAD, the index and every path that differs between `from` and `to` back to `from`, whatever a later step
 * left in them (a bun install rewriting a tracked file, a half-checked-out tree). Paths the change didn't touch keep
 * what they have. Null once the checkout matches `from` again, or what is still off.
 */
export async function restoreCheckout(git: CheckoutGit, from: string, to: string): Promise<string | null> {
  const changed = nulList(await gitRawOut(git, ["diff", "--name-only", "-z", "--no-renames", from, to]));
  const reset = await git(["reset", "--quiet", "--soft", from]);
  if (reset.code !== 0) return reset.stderr.trim() || "Could not move HEAD back.";
  if (changed.length > 0) {
    const restored = await git(
      ["restore", `--source=${from}`, "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"],
      { env: LITERAL, input: `${changed.join("\0")}\0` },
    );
    if (restored.code !== 0) return restored.stderr.trim() || "Could not restore the changed files.";
  }
  const head = await gitOut(git, ["rev-parse", "HEAD"]);
  if (head !== from) return `HEAD is ${head.slice(0, 12)}, not ${from.slice(0, 12)}.`;
  if (changed.length === 0) return null;
  const off = await statusOf(git, changed, "no");
  return off.length > 0 ? `Still changed: ${off.slice(0, 5).join(", ")}` : null;
}

/**
 * Puts a move that git didn't finish back to `from`: HEAD, the index and the files of every path the change touches,
 * except paths that had edits of their own before (`dirty`, never touched) and files whose content is neither
 * `from`'s nor `to`'s (someone else's edit: kept, only its index entry goes back; listed in `kept`). A file only `to`
 * adds that holds exactly `to`'s content was git's doing and goes.
 */
export async function restoreTornMove(
  git: CheckoutGit,
  cwd: string,
  from: string,
  to: string,
  dirty: Set<string>,
): Promise<{ left: string | null; kept: string[] }> {
  // `:<mode> <mode> <from blob> <to blob> <status>\0<path>\0` per touched path.
  const raw = (await gitRawOut(git, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", from, to])).split("\0");
  const entries: { path: string; fromBlob: string | null; toBlob: string | null }[] = [];
  const blob = (sha: string) => (/^0+$/.test(sha) ? null : sha);
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [, , fromBlob = "", toBlob = ""] = raw[index]!.slice(1).split(" ");
    const file = raw[index + 1]!;
    if (dirty.has(file)) continue;
    entries.push({ path: file, fromBlob: blob(fromBlob), toBlob: blob(toBlob) });
  }
  const inFrom = new Set(entries.filter((entry) => entry.fromBlob !== null).map((entry) => entry.path));
  const touched = new Set(entries.map((entry) => entry.path));
  if ((await gitOut(git, ["rev-parse", "HEAD"])) !== from) {
    const reset = await git(["reset", "--quiet", "--soft", from]);
    if (reset.code !== 0) return { left: reset.stderr.trim() || "Could not move HEAD back.", kept: [] };
  }
  if (entries.length === 0) return { left: null, kept: [] };
  const indexed = new Set(nulList(await gitRawOut(git, ["ls-files", "-z", "--cached"])));
  // What each touched file holds now: `from`'s or `to`'s content is git's own doing; anything else isn't.
  // A symlink is hashed as git stores it (its target), never followed.
  const present: string[] = [];
  const hashes = new Map<string, string>();
  for (const entry of entries) {
    const full = path.join(cwd, entry.path);
    const stat = await fs.lstat(full).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(full);
      hashes.set(entry.path, await gitOut(git, ["hash-object", "-t", "blob", "--stdin"], { input: target }));
    } else if (stat.isFile()) present.push(entry.path);
  }
  if (present.length > 0) {
    const out = await gitOut(git, ["hash-object", "--stdin-paths"], { input: `${present.join("\n")}\n` });
    out.split("\n").forEach((sha, index) => hashes.set(present[index]!, sha.trim()));
  }
  const ours: string[] = [];
  const theirs: string[] = [];
  const written: string[] = [];
  for (const entry of entries) {
    if (entry.fromBlob === null && !indexed.has(entry.path) && !hashes.has(entry.path)) continue;
    const now = hashes.get(entry.path) ?? null;
    const owned = now === entry.fromBlob || now === entry.toBlob;
    if (entry.fromBlob === null && !indexed.has(entry.path)) {
      // Only a file `to` adds, never indexed. Holding exactly `to`'s content, git wrote it and was stopped before it
      // wrote the index: it goes (its content stays in `to`). Anything else there isn't git's doing.
      if (now !== null) (now === entry.toBlob ? written : theirs).push(entry.path);
      continue;
    }
    (owned ? ours : theirs).push(entry.path);
  }
  const restore = async (files: string[], worktree: boolean) => {
    const restorable = files.filter((file) => indexed.has(file) || inFrom.has(file));
    if (restorable.length === 0) return null;
    const result = await git(
      [
        "restore",
        `--source=${from}`,
        "--staged",
        ...(worktree ? ["--worktree"] : []),
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env: LITERAL, input: `${restorable.join("\0")}\0` },
    );
    return result.code === 0 ? null : result.stderr.trim() || "Could not restore the changed files.";
  };
  const stuck = (await restore(ours, true)) ?? (await restore(theirs, false));
  if (stuck) return { left: stuck, kept: theirs };
  for (const file of written) await fs.rm(path.join(cwd, file), { force: true });
  // Every touched path's index entry is `from`'s again, and every file git wrote is too.
  const mine = new Set(ours);
  const staged = nulList(await gitRawOut(git, ["diff", "--cached", "--name-only", "-z", "--no-renames", from])).filter(
    (file) => touched.has(file),
  );
  const unstaged = nulList(await gitRawOut(git, ["diff", "--name-only", "-z", "--no-renames"])).filter((file) =>
    mine.has(file),
  );
  const off = [...new Set([...staged, ...unstaged])];
  return { left: off.length > 0 ? `Still changed: ${off.slice(0, 5).join(", ")}` : null, kept: theirs };
}

// ------------------------------------------------------------------------------------------------ take back

export type TakeBack = {
  git: CheckoutGit;
  from: string;
  to: string;
  why: string;
  /** Present when the apply installed (or may have installed) packages: they are owed, then reinstalled at `from`. */
  install?: () => Promise<void>;
  /** Git restore tries (a ref lock held for a moment): 3 unless said. */
  tries?: number;
  /** Called before every write and git step; throws to stop (a generation that is no longer live). */
  live?: (what: string) => void;
  log: (event: string, fields: Record<string, unknown>) => void;
};

export type TakeBackResult =
  | { ok: true; reinstalled?: DepsRepairResult }
  | { ok: false; stage: "git" | "packages"; reason: string; reinstalled?: DepsRepairResult };

/**
 * Puts a move that was refused back to `from`, in the contract's order: "taking-back" (a cut-short put-back goes on
 * to `from`, never keeps the refused `to`), packages owed, git, packages, and the journal last. Writes that fail
 * before git are logged and the put-back goes on: `from` is still better than `to`. On failure the journal (and the
 * packages record) stay for the next start, Stella's settle or a launcher.
 */
export async function takeBackMove(take: TakeBack): Promise<TakeBackResult> {
  const { git, from, to, why, install, log } = take;
  const live = take.live ?? (() => undefined);
  const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
  live(`take ${to.slice(0, 12)} back to ${from.slice(0, 12)}`);
  const commonDir = await commonGitDir(git).catch((error: unknown) => {
    log("checkout-move.git-dir-failed", { which: "common", message: describe(error) });
    return null;
  });
  // Whether this move had a journal to begin with: a retry goes on only while that is still so (`stillOurs`).
  const journaled = commonDir
    ? await readApplyJournal(commonDir).then(
        (journal) => journal !== null && journal.from === from && journal.to === to,
        () => null,
      )
    : null;
  if (commonDir) {
    await setJournalPhase(commonDir, "taking-back").catch((error: unknown) =>
      log("checkout-move.journal-failed", { phase: "taking-back", message: describe(error) }),
    );
  }
  const gitDir = install
    ? await ownGitDir(git).catch((error: unknown) => {
        log("checkout-move.git-dir-failed", { which: "own", message: describe(error) });
        return null;
      })
    : null;
  if (gitDir) {
    live("record the packages a take-back owes");
    await oweDeps(gitDir, { why, from, to }).catch((error: unknown) =>
      log("checkout-move.deps-record-failed", { message: describe(error) }),
    );
  }
  let left: string | null = null;
  const tries = take.tries ?? 3;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) {
      await pause(250 * attempt);
      // Tried again only on what this put-back owns: another git writer may have moved HEAD meanwhile (to a third
      // commit, or settled this move itself), and that checkout is never reset to `from` from here.
      const foreign = await stillOurs(git, journaled === null ? null : commonDir, journaled === true, from, to).catch(
        describe,
      );
      if (foreign) {
        log("checkout-move.restore-stopped", { to: to.slice(0, 12), attempt: attempt + 1, message: foreign });
        return { ok: false, stage: "git", reason: `${left} (not tried again: ${foreign})` };
      }
    }
    live(`put the checkout back to ${from.slice(0, 12)} (${why})`);
    left = await restoreCheckout(git, from, to).catch(describe);
    if (!left) break;
    log("checkout-move.restore-retry", { to: to.slice(0, 12), attempt: attempt + 1, tries, message: left });
  }
  if (left) return { ok: false, stage: "git", reason: left };
  // Git is back. With packages still to put back, the packages record alone carries what is left: it must be on disk
  // before the journal goes (written again if it couldn't be before git), so a finished git restore is never replayed
  // over edits made since, and the packages are still owed until they are in.
  const owedOnDisk =
    !install ||
    (gitDir !== null &&
      (await readDepsRepair(gitDir)
        .then((owed) => owed ?? oweDeps(gitDir, { why, from, to }))
        .then(
          () => true,
          (error: unknown) => {
            log("checkout-move.deps-record-failed", { message: describe(error) });
            return false;
          },
        )));
  if (commonDir && owedOnDisk) {
    live("clear the apply journal");
    await writeApplyJournal(commonDir, null).catch((error: unknown) =>
      log("checkout-move.journal-failed", { phase: "cleared", message: describe(error) }),
    );
  }
  let reinstalled: DepsRepairResult | undefined;
  if (install) {
    live(`install ${from.slice(0, 12)}'s packages again`);
    // Installed whether or not a record could be written or read: the take-back owes them either way.
    reinstalled = gitDir
      ? await repairDeps(git, gitDir, install, true)
      : await install().then(
          (): DepsRepairResult => ({ ok: true, installed: true }),
          (error: unknown): DepsRepairResult => ({ ok: false, reason: describe(error) }),
        );
    if (reinstalled.ok && reinstalled.recordLeft) {
      log("checkout-move.deps-record-left", { message: reinstalled.recordLeft });
    }
    if (!reinstalled.ok) return { ok: false, stage: "packages", reason: reinstalled.reason, reinstalled };
    if (commonDir && !owedOnDisk) {
      live("clear the apply journal");
      await writeApplyJournal(commonDir, null).catch((error: unknown) =>
        log("checkout-move.journal-failed", { phase: "cleared", message: describe(error) }),
      );
    }
  }
  return { ok: true, ...(reinstalled ? { reinstalled } : {}) };
}

/**
 * Null while a put-back of `from`→`to` may go on: HEAD still `to` (or already `from`, a partial restore), and the
 * journal (when it could be read at the start) still this move's, or still none when there was none. Otherwise what
 * changed.
 */
async function stillOurs(git: CheckoutGit, commonDir: string | null, journaled: boolean, from: string, to: string) {
  const head = await gitOut(git, ["rev-parse", "HEAD"]);
  if (head !== to && head !== from) return `HEAD is now ${head.slice(0, 12)}`;
  if (!commonDir) return null;
  const journal = await readApplyJournal(commonDir);
  if (!journal) return journaled ? "the apply journal is gone" : null;
  if (journal.from !== from || journal.to !== to) return `the apply journal is now ${journal.to.slice(0, 12)}'s`;
  return null;
}