import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  APP_RELEASE_ALG,
  APP_RELEASE_LAST_FILE,
  APP_RELEASE_NOTES_REF,
  APP_RELEASE_RATCHET_FILE,
  openAppRelease,
  parseAppReleaseNote,
  parseAppReleasePublicKey,
  type AppReleasePublicKey,
} from "@stella/contracts/app-release";
import { APP_RELEASE_PUBLIC_KEYS } from "@stella/contracts/app-release-keys";
import { gitRaw } from "@stella/node-shared/app-source/git.js";

export type ReleaseRefusal = "unsigned" | "invalid" | "mismatch" | "rollback" | "unreadable" | "unwritable";

export type ReleaseVerdict =
  | { ok: true; signed: false; why: "no-key" | "before-ratchet" }
  | { ok: true; signed: true; keyId: string; issuedAt: number; engaged: boolean }
  | { ok: false; why: ReleaseRefusal; detail: string };

export const RELEASE_NOTES_FETCH = `+${APP_RELEASE_NOTES_REF}*:${APP_RELEASE_NOTES_REF}*`;

const SOURCE_KIND = "stella-app-source";

export const pinnedReleaseKeys = (
  env: NodeJS.ProcessEnv = process.env,
): { keys: AppReleasePublicKey[]; problem: string | null } => {
  const keys = [...APP_RELEASE_PUBLIC_KEYS];
  const extra = env.STELLA_APP_RELEASE_PUBLIC_KEY?.trim();
  if (!extra) return { keys, problem: null };
  try {
    const key = parseAppReleasePublicKey(extra);
    if (!keys.some((known) => known.keyId === key.keyId && known.publicKey === key.publicKey)) keys.push(key);
    return { keys, problem: null };
  } catch (error) {
    return { keys, problem: error instanceof Error ? error.message : String(error) };
  }
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

const durableWrite = async (file: string, text: string) => {
  const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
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

export const ratchetEngaged = async (commonDir: string): Promise<boolean> => {
  try {
    await fs.readFile(path.join(commonDir, APP_RELEASE_RATCHET_FILE));
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
};

const engageRatchet = async (commonDir: string, keyId: string) => {
  if (await ratchetEngaged(commonDir)) return false;
  await durableWrite(path.join(commonDir, APP_RELEASE_RATCHET_FILE), `${APP_RELEASE_ALG} ${keyId}\n`);
  return true;
};

const LAST_LINE = /^(\S+) (\S+) (\d+)$/;

const readLastLines = async (commonDir: string): Promise<string[]> => {
  try {
    return (await fs.readFile(path.join(commonDir, APP_RELEASE_LAST_FILE), "utf8")).split("\n").filter(Boolean);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
};

const lastIssuedAt = (lines: string[], kind: string, branch: string): number => {
  let latest = 0;
  for (const line of lines) {
    const match = LAST_LINE.exec(line);
    if (match && match[1] === kind && match[2] === branch) latest = Math.max(latest, Number(match[3]));
  }
  return latest;
};

const raiseLast = async (commonDir: string, lines: string[], kind: string, branch: string, issuedAt: number) => {
  if (lastIssuedAt(lines, kind, branch) >= issuedAt) return;
  const kept = lines.filter((line) => {
    const match = LAST_LINE.exec(line);
    return !(match && match[1] === kind && match[2] === branch);
  });
  await durableWrite(path.join(commonDir, APP_RELEASE_LAST_FILE), `${[...kept, `${kind} ${branch} ${issuedAt}`].join("\n")}\n`);
};

const readNote = async (
  cwd: string,
  commit: string,
): Promise<{ state: "absent" } | { state: "present"; text: string } | { state: "error"; detail: string }> => {
  const ref = await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${APP_RELEASE_NOTES_REF}^{commit}`]);
  if (ref.code !== 0) return { state: "absent" };
  const shown = await gitRaw(cwd, ["notes", "--ref", APP_RELEASE_NOTES_REF, "show", commit]);
  if (shown.code === 0) return { state: "present", text: shown.stdout };
  if (/no note found/i.test(shown.stderr)) return { state: "absent" };
  return { state: "error", detail: shown.stderr.trim().slice(-300) || `git notes exited ${shown.code}` };
};

/**
 * Judges a published app-source commit against the pinned publisher keys. A tip (asTip) also passes
 * the rollback guard and, once verified, raises it; any verified hybrid signature engages the
 * one-way ratchet before the caller may adopt or apply the commit.
 */
export const judgeAppSourceRelease = async (options: {
  cwd: string;
  commonDir: string;
  commit: string;
  branch: string;
  keys: readonly AppReleasePublicKey[];
  asTip: boolean;
}): Promise<ReleaseVerdict> => {
  const { cwd, commonDir, commit, branch, keys } = options;
  if (keys.length === 0) return { ok: true, signed: false, why: "no-key" };
  const note = await readNote(cwd, commit);
  if (note.state === "error") return { ok: false, why: "unreadable", detail: note.detail };
  if (note.state === "absent") {
    return (await ratchetEngaged(commonDir))
      ? { ok: false, why: "unsigned", detail: "no release note after the release ratchet engaged" }
      : { ok: true, signed: false, why: "before-ratchet" };
  }
  const opened = openAppRelease(SOURCE_KIND, parseAppReleaseNote(note.text), keys);
  if (!opened.ok) return { ok: false, why: "invalid", detail: opened.reason };
  const statement = opened.statement;
  const tree = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])).stdout.trim();
  const wrong = [
    statement.commit !== commit ? "commit" : null,
    !tree || statement.tree !== tree ? "tree" : null,
    statement.branch !== branch ? "branch" : null,
  ].filter(Boolean);
  if (wrong.length > 0) return { ok: false, why: "mismatch", detail: `statement ${wrong.join("+")} differs` };
  let lines: string[];
  try {
    lines = await readLastLines(commonDir);
  } catch (error) {
    return { ok: false, why: "unreadable", detail: `${APP_RELEASE_LAST_FILE}: ${errorCode(error) ?? String(error)}` };
  }
  if (options.asTip) {
    const latest = lastIssuedAt(lines, SOURCE_KIND, branch);
    if (statement.issuedAt < latest) {
      return { ok: false, why: "rollback", detail: `issued ${statement.issuedAt}, already took ${latest}` };
    }
  }
  let engaged: boolean;
  try {
    engaged = await engageRatchet(commonDir, opened.keyId);
    if (options.asTip) await raiseLast(commonDir, lines, SOURCE_KIND, branch, statement.issuedAt);
  } catch (error) {
    return { ok: false, why: "unwritable", detail: errorCode(error) ?? (error instanceof Error ? error.message : String(error)) };
  }
  return { ok: true, signed: true, keyId: opened.keyId, issuedAt: statement.issuedAt, engaged };
};

/** Published commits (Stella-Source trailer) that from..to brings and that aren't in a verified upstream tip. */
export const releasesBrought = async (cwd: string, from: string, to: string, verifiedTip: string | null): Promise<string[]> => {
  const listed = await gitRaw(cwd, [
    "rev-list",
    "--no-merges",
    "--max-count=64",
    "--grep=^Stella-Source: [0-9a-f]\\{40\\}$",
    to,
    `^${from}`,
    ...(verifiedTip ? [`^${verifiedTip}`] : []),
  ]);
  if (listed.code !== 0) throw new Error(listed.stderr.trim() || "git rev-list failed");
  return listed.stdout.split("\n").filter(Boolean);
};