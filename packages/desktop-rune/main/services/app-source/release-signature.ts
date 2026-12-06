import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  APP_RELEASE_NOTES_REF,
  APP_RELEASE_STATE_FILE,
  APP_RELEASE_STATE_HEADER,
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
  | { ok: true; signed: true; keyId: string; issuedAt: number }
  | { ok: false; why: ReleaseRefusal; detail: string };

export const RELEASE_NOTES_FETCH = `+${APP_RELEASE_NOTES_REF}*:${APP_RELEASE_NOTES_REF}*`;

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

type StateLine = { namespace: string; branch: string; keyId: string; floor: number };

export type ReleaseState =
  | { kind: "absent" }
  | { kind: "ok"; lines: StateLine[] }
  | { kind: "broken"; detail: string };

const STATE_LINE = /^([A-Za-z0-9._-]{1,64}) ([a-z][a-z0-9-]*) ([A-Za-z0-9._-]{1,64}) (\d{1,16})$/;

export const readReleaseState = async (file: string): Promise<ReleaseState> => {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "absent" } : { kind: "broken", detail: `${file}: ${errorCode(error) ?? String(error)}` };
  }
  const [header, ...rest] = text.split("\n");
  if (header !== APP_RELEASE_STATE_HEADER || rest.at(-1) !== "") return { kind: "broken", detail: `${file} is malformed` };
  const lines: StateLine[] = [];
  for (const row of rest.slice(0, -1)) {
    const match = STATE_LINE.exec(row);
    if (!match) return { kind: "broken", detail: `${file} is malformed` };
    lines.push({ namespace: match[1]!, branch: match[2]!, keyId: match[3]!, floor: Number(match[4]) });
  }
  return { kind: "ok", lines };
};

export const releaseEngaged = (state: ReleaseState): boolean =>
  state.kind === "broken" || (state.kind === "ok" && state.lines.length > 0);

const floorOf = (state: ReleaseState, namespace: string, branch: string): number =>
  state.kind === "ok"
    ? Math.max(0, ...state.lines.filter((line) => line.namespace === namespace && line.branch === branch).map((line) => line.floor))
    : 0;

const durableWrite = async (file: string, text: string) => {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await fs.open(temp, "wx", 0o644);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
  if (process.platform !== "win32") {
    const dir = await fs.open(path.dirname(file), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
};

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

const withStateLock = async <T>(file: string, use: () => Promise<T>): Promise<T> => {
  const lock = `${file}.lock`;
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const held = await fs.stat(lock).catch(() => null);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        await fs.rmdir(lock).catch(() => undefined);
        continue;
      }
      if (Date.now() > until) throw new Error(`${lock} is held`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await use();
  } finally {
    await fs.rmdir(lock).catch(() => undefined);
  }
};

export class ReleaseFloorError extends Error {}

/**
 * Records that this install takes a verified release: engages the ratchet for namespace and raises
 * namespace+branch's floor to issuedAt, durably and under the shared lock, before the version is applied.
 */
export const raiseReleaseFloor = async (
  file: string,
  namespace: string,
  branch: string,
  keyId: string,
  issuedAt: number,
): Promise<{ engagedNow: boolean }> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  return await withStateLock(file, async () => {
    const state = await readReleaseState(file);
    if (state.kind === "broken") throw new Error(state.detail);
    const floor = floorOf(state, namespace, branch);
    if (issuedAt < floor) throw new ReleaseFloorError(`issued ${issuedAt}, this install already took ${floor}`);
    const kept = state.kind === "ok" ? state.lines.filter((line) => line.namespace !== namespace || line.branch !== branch) : [];
    const lines = [...kept, { namespace, branch, keyId, floor: Math.max(floor, issuedAt) }];
    const text = `${[APP_RELEASE_STATE_HEADER, ...lines.map((line) => `${line.namespace} ${line.branch} ${line.keyId} ${line.floor}`)].join("\n")}\n`;
    await durableWrite(file, text);
    return { engagedNow: !releaseEngaged(state) };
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
    return { ok: true, signed: true, keyId: opened.keyId, issuedAt: statement.issuedAt };
  }
}