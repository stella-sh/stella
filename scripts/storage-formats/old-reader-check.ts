#!/usr/bin/env bun
/**
 * Old-reader release check: can a previous release read what this one writes?
 *
 *   bun scripts/storage-formats/old-reader-check.ts --candidate <checkout dir | ref> --baseline <ref>[,<ref>…]
 *       [--source <git dir holding the baseline commits; default: the candidate's repo>] [--out <dir>] [--work <dir>]
 *
 * For every baseline (a published release commit, e.g. an install's `refs/remotes/stella-upstream/main~N` or
 * `refs/notes/stella-release` entries) the candidate's own code writes real stores twice, in throwaway data dirs:
 *   free       nothing to hold it back (no rollback target), what a candidate writes once known-good is itself;
 *   probation  `refs/stella/known-good` = the baseline, exactly what an install updating from it writes until the
 *              launcher calls the new version good.
 * Each set gets a conversation with a real Pi turn (scripted model, a failed first attempt so a retry is stored) and
 * the signed-out memory move, and then an Erase memory: a memory update's report, the reply to it and a sentence
 * that quotes it in a later reply go out of the stored chat, and the rest of that reply stays. Then the baseline's own
 * tree, with its own dependencies, answers a turn in that conversation and reads the standing rules; finally the candidate answers once more (forward again).
 *
 * A baseline passes when it reads the probation set. `probation: "needed"` means it can't read the free set: the
 * release is safe only because probation holds those formats back (fine; it's how one-way format changes ship).
 * Exit 0 = every baseline passes, 1 = a baseline can't read what the candidate writes on probation, 2 = couldn't run.
 * The last stdout line is the JSON verdict {ok, candidate, baselines: [{ref, commit, ok, probation, why, sets}]}.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    candidate: { type: "string" },
    baseline: { type: "string" },
    source: { type: "string" },
    out: { type: "string" },
    work: { type: "string" },
    bun: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const driverSource = path.join(import.meta.dirname, "tree-driver.ts");
const DRIVER = path.join("packages", "agent", "src", ".format-driver.ts");
const SENTINEL = "Format check sentinel: answer every question in exactly three words.";
const ERASED = "PELICAN-7731";
/** Eight words or more: a shorter run is no quote to the clean-up. */
const QUOTE = `The harbour locker on the east pier opens with the code ${ERASED}.`;
const KEPT = "Your boat is called Marigold.";
const bun = values.bun ?? process.execPath;
const work = path.resolve(values.work ?? path.join(os.homedir(), ".cache", "stella-format-check"));
const runDir = path.resolve(values.out ?? path.join(work, "runs", new Date().toISOString().replace(/[:.]/gu, "-")));

const fail = (message: string, code = 2): never => {
  console.error(message);
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(code);
};

if (!values.candidate || !values.baseline) fail("Pass --candidate <dir|ref> and --baseline <ref>[,<ref>…].");

/** A git binary, not Stella's shell shim (which needs the variables cleanEnv drops). */
const gitBin = (() => {
  for (const candidate of [process.env.STELLA_REAL_GIT_BIN, process.env.STELLA_GIT_BIN]) {
    if (candidate?.trim() && !candidate.includes("shell-shims")) return candidate.trim();
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || dir.includes("shell-shims")) continue;
    const file = path.join(dir, process.platform === "win32" ? "git.exe" : "git");
    if (existsSync(file)) return file;
  }
  return "git";
})();

const cleanEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(STELLA_|BUN_|GIT_|VITE_|CLAUDE|ANTHROPIC|OPENAI)/u.test(key)) continue;
    env[key] = value;
  }
  env.STELLA_GIT_BIN = gitBin;
  env.PATH = (env.PATH ?? "").split(path.delimiter).filter((dir) => !dir.includes("shell-shims")).join(path.delimiter);
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) env[key] = value;
  return env;
};

const run = (cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: Buffer } = {}) => {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env ?? cleanEnv(),
    timeout: options.timeoutMs ?? 600_000,
    maxBuffer: 256 * 1024 * 1024,
    input: options.input,
  });
  return { code: result.status ?? 1, stdout: result.stdout?.toString() ?? "", stderr: result.stderr?.toString() ?? "", error: result.error };
};

const git = (dir: string, args: string[]) => run(gitBin, ["-C", dir, ...args]);

const candidateIsDir = existsSync(path.join(values.candidate!, "packages", "agent"));
const sourceRepo = path.resolve(values.source ?? (candidateIsDir ? values.candidate! : repoRoot));

const resolveCommit = (ref: string): string => {
  const result = git(sourceRepo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (result.code !== 0) fail(`${ref} is not a commit in ${sourceRepo}`);
  return result.stdout.trim();
};

/** A tree of `commit` with its own dependencies, cached by commit. */
const materialize = (commit: string): string => {
  const dir = path.join(work, "trees", commit.slice(0, 16));
  const ready = path.join(dir, ".format-check-ready");
  if (existsSync(ready)) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tarball = path.join(work, `${commit.slice(0, 16)}.tar`);
  const archive = run(gitBin, ["-C", sourceRepo, "archive", "--format=tar", "-o", tarball, commit]);
  if (archive.code !== 0) fail(`git archive ${commit}: ${archive.stderr}`);
  const untar = run("tar", ["-xf", tarball, "-C", dir]);
  rmSync(tarball, { force: true });
  if (untar.code !== 0) fail(`could not unpack ${commit}: ${untar.stderr}`);
  const toml = path.join(work, "install-dev.toml");
  writeFileSync(toml, "[install]\ndev = true\n");
  const install = run(bun, ["install", "--frozen-lockfile", "--ignore-scripts", `--config=${toml}`], {
    cwd: dir,
    env: cleanEnv({ BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR }),
    timeoutMs: 900_000,
  });
  if (install.code !== 0) fail(`bun install in ${commit.slice(0, 12)} failed: ${install.stderr.slice(-2000)}`);
  writeFileSync(ready, `${commit}\n`);
  return dir;
};

/** A scratch checkout whose refs/stella/known-good is `commit` (with its objects), as the launcher leaves an install. */
const knownGoodRepo = (commit: string): string => {
  const dir = path.join(work, "known-good", commit.slice(0, 16));
  if (git(dir, ["rev-parse", "--verify", "--quiet", "refs/stella/known-good"]).stdout.trim() === commit) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (git(dir, ["init", "-q"]).code !== 0) fail(`git init ${dir} failed`);
  const fetch = run(gitBin, [
    "-C",
    dir,
    "fetch",
    "-q",
    "--no-tags",
    "--depth=1",
    `--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack`,
    sourceRepo,
    commit,
  ]);
  if (fetch.code !== 0) fail(`fetching ${commit.slice(0, 12)} into ${dir}: ${fetch.stderr}`);
  if (git(dir, ["update-ref", "refs/stella/known-good", commit]).code !== 0) fail("update-ref known-good failed");
  return dir;
};

type DriverResult = { ok: boolean; error?: string; [key: string]: unknown };

const drive = (tree: string, args: string[], env: Record<string, string | undefined>, logFile: string): DriverResult => {
  const driver = path.join(tree, DRIVER);
  cpSync(driverSource, driver);
  try {
    const home = path.join(runDir, "home");
    mkdirSync(home, { recursive: true });
    const result = run(bun, [driver, ...args], { cwd: path.dirname(driver), env: cleanEnv({ HOME: home, ...env }), timeoutMs: 180_000 });
    writeFileSync(logFile, `$ ${args.join(" ")}\n--- stdout\n${result.stdout}\n--- stderr\n${result.stderr}\n`);
    const last = result.stdout.trim().split("\n").filter(Boolean).at(-1);
    try {
      return JSON.parse(last ?? "") as DriverResult;
    } catch {
      return { ok: false, error: (result.stderr.trim().split("\n").slice(-3).join(" | ") || `exit ${result.code}`).slice(0, 600) };
    }
  } finally {
    rmSync(driver, { force: true });
  }
};

const seedMemory = (dataDir: string) => {
  const memories = path.join(dataDir, "memories");
  mkdirSync(path.join(memories, "areas"), { recursive: true });
  writeFileSync(
    path.join(memories, "main.md"),
    "# Memory\n\n## How the user wants things done\n- Short answers.\n\n## Areas\n- areas/projects.md: what they are building\n",
  );
  writeFileSync(path.join(memories, "rules.md"), `- ${SENTINEL}\n- Never send email without asking.\n`);
  writeFileSync(path.join(memories, "areas", "projects.md"), "# Projects\n- A garden planner.\n");
};

const candidateTree = candidateIsDir ? path.resolve(values.candidate!) : materialize(resolveCommit(values.candidate!));
const candidateCommit = git(candidateTree, ["rev-parse", "HEAD"]).stdout.trim() || values.candidate!;
mkdirSync(runDir, { recursive: true });

/** The candidate's writes into a fresh data dir, free or on probation against `knownGood`. */
const write = (name: string, knownGood: string | undefined) => {
  const dataDir = path.join(runDir, name, "data");
  rmSync(path.dirname(dataDir), { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  seedMemory(dataDir);
  const env = { STELLA_APP_DIR: knownGood ? knownGoodRepo(knownGood) : undefined };
  const turn = drive(candidateTree, ["turn", "--data-dir", dataDir, "--conversation", "c1", "--prompt", "first question", "--answer", "candidate answer", "--fail-first"], env, path.join(runDir, name, "1-candidate-turn.log"));
  const memory = drive(candidateTree, ["memory-write", "--data-dir", dataDir], env, path.join(runDir, name, "2-candidate-memory.log"));
  // A candidate from before Erase memory cleaned stored chats has nothing to rewrite.
  const erases = existsSync(path.join(candidateTree, "packages/agent/src/storage/erase-process.ts"));
  const said = (log: string, prompt: string, answer: string) => drive(candidateTree, ["turn", "--data-dir", dataDir, "--conversation", "c1", "--prompt", prompt, "--answer", answer], env, path.join(runDir, name, log));
  const erase = !erases
    ? undefined
    : [
        () => said("2-candidate-report.log", `[Agent finished]\nthread_id: memory-merge-check\nMerged. ${QUOTE}`, "candidate took the report"),
        () => said("2-candidate-after.log", "a question of my own", `${QUOTE} ${KEPT}`),
        () => drive(candidateTree, ["erase", "--data-dir", dataDir, "--conversation", "c1", "--expect", ERASED], env, path.join(runDir, name, "2-candidate-erase.log")),
      ].reduce<DriverResult>((last, step) => (last.ok ? step() : last), { ok: true });
  if (erase && !erase.ok) fail(`the candidate couldn't erase in its own chat: ${erase.error ?? JSON.stringify(erase)}`);
  return { dataDir, turn, memory, env, erase };
};

const read = (name: string, written: ReturnType<typeof write>, baselineTree: string) => {
  const dataDir = path.join(runDir, name, "data");
  if (dataDir !== written.dataDir) {
    rmSync(path.dirname(dataDir), { recursive: true, force: true });
    cpSync(path.dirname(written.dataDir), path.dirname(dataDir), { recursive: true });
  }
  const oldTurn = drive(baselineTree, ["turn", "--data-dir", dataDir, "--conversation", "c1", "--prompt", "second question", "--answer", "baseline answer", ...(written.erase ? ["--holds", "a question of my own", "--holds", KEPT] : [])], {}, path.join(runDir, name, "3-baseline-turn.log"));
  const oldRules = drive(baselineTree, ["memory-read", "--data-dir", dataDir, "--expect", SENTINEL], {}, path.join(runDir, name, "4-baseline-rules.log"));
  const forward = drive(candidateTree, ["turn", "--data-dir", dataDir, "--conversation", "c1", "--prompt", "third question", "--answer", "candidate again"], written.env, path.join(runDir, name, "5-candidate-forward.log"));
  const refused = [
    ...(oldTurn.ok ? [] : [{ store: "conversation", error: oldTurn.error ?? JSON.stringify(oldTurn) }]),
    ...(oldRules.ok ? [] : [{ store: "memory", error: oldRules.error ?? JSON.stringify(oldRules) }]),
  ];
  return { ok: refused.length === 0, refused, forward: forward.ok ? "ok" : (forward.error ?? "failed"), oldTurn, oldRules };
};

const free = write("free", undefined);
if (!free.turn.ok) fail(`the candidate couldn't write its own conversation: ${free.turn.error ?? JSON.stringify(free.turn)}`);

const baselines = values.baseline!.split(",").map((ref) => ref.trim()).filter(Boolean);
const verdicts = [];
for (const ref of baselines) {
  const commit = resolveCommit(ref);
  const tree = materialize(commit);
  const tag = commit.slice(0, 12);
  const probation = write(`${tag}-probation-written`, commit);
  const probationRead = read(`${tag}-probation`, probation, tree);
  const freeRead = read(`${tag}-free`, free, tree);
  const ok = probation.turn.ok && probationRead.ok;
  const why = !probation.turn.ok
    ? `candidate on probation couldn't answer: ${probation.turn.error}`
    : ok
      ? freeRead.ok
        ? "reads everything the candidate writes"
        : `reads what the candidate writes on probation; without it: ${freeRead.refused.map((item) => `${item.store}: ${item.error}`).join("; ")}`
      : probationRead.refused.map((item) => `${item.store}: ${item.error}`).join("; ");
  verdicts.push({
    ref,
    commit,
    ok,
    probation: freeRead.ok ? "not-needed" : "needed",
    why,
    refused: probationRead.refused,
    forward: { probation: probationRead.forward, free: freeRead.forward },
    erase: probation.erase,
    memoryMove: { probation: (probation.memory as { outcome?: { status?: string } }).outcome?.status, free: (free.memory as { outcome?: { status?: string } }).outcome?.status },
  });
  console.error(`${ref} (${tag}): ${ok ? "ok" : "REFUSES"}${freeRead.ok ? "" : " [probation needed]"} — ${why}`);
}

const verdict = { ok: verdicts.every((entry) => entry.ok), candidate: candidateCommit, run: runDir, baselines: verdicts };
writeFileSync(path.join(runDir, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`);
if (!values.keep) {
  for (const entry of verdicts) {
    for (const name of [`${entry.commit.slice(0, 12)}-probation`, `${entry.commit.slice(0, 12)}-free`, `${entry.commit.slice(0, 12)}-probation-written`]) {
      rmSync(path.join(runDir, name, "data"), { recursive: true, force: true });
    }
  }
  rmSync(path.join(runDir, "free", "data"), { recursive: true, force: true });
  rmSync(path.join(runDir, "home"), { recursive: true, force: true });
}
console.log(JSON.stringify(verdict));
process.exit(verdict.ok ? 0 : 1);