// An aged install for the rollback leg: a real install's long-lived checkout .git and data dir, copied (btrfs/XFS
// reflinks, so a 15 GB data dir costs seconds and no space) onto a fresh install of the known-good release made by the
// same launcher. The fresh install supplies only what is bound to this launcher root (its tree-signing key and the
// notes it signed, the release state); everything else is the aged install's own: history, 100+ refs, packs, reflogs,
// update intent, kept drafts, rerere, package sets, and the data dir's stores, preferences, memory and indexes.
//
// The copy never carries credentials: files holding sign-ins, tokens, model logins and device identity are left out
// (the list below), the account session needs the Secret Service key the copy's private keyring doesn't have, and the
// install runs jailed with /home hidden. Its HEAD is the known-good release itself (the aged install's own commits stay
// in its history and refs but aren't checked out), so an update is the fast-forward every unmodified install takes.
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { must, sh } from "./rig.ts";

/** Schedules, watches and work a restart would resume: copied, they would fire (run scripts, start tasks) in the jail. */
export const SCHEDULE_STATE = ["local-scheduler.json", "local-scheduler.json.last-good", "local-scheduler-watch-checkpoints", "schedule-scripts", "watches", "restart-continuation.json"];

/** Never copied from the aged data dir: sign-ins, tokens, device identity, schedules, and bulky folders the app doesn't open at start. */
export const DATA_LEFT_OUT = [
  ...SCHEDULE_STATE,
  // credentials and identity
  "secrets", "private", "shared-logins", "claude-accounts", "llm_oauth_credentials.json", "account-pool.json", "account-pool-remote.json",
  "device-subscription-pool", "saved-values-sync.json", "saved-values-pq-keys.json", "saved-value-releases.json", "chatgpt_profiles.json",
  "chatgpt_profiles.json.lock.sqlite", "chatgpt_profiles.json.write.lock.sqlite", "connectors", "device.json", "browser-profiles", "browser",
  "local-owner/endpoint.json", "antigravity-cli", "memory-sync",
  // bulky, not state the app reads at start (Drive mirror, task scratch, outputs, caches, logs)
  "drive", "tmp", "outputs", "agents", "projects", "media", "artifacts", "tool-output-artifacts", "cache", "logs", "drafts", "deferred-delete",
  "office-previews", "chat-evidence", "background-exits", "task-processes", "memwatch", "telemetry", "models",
];

/** A copy that shares blocks where the filesystem can: cp --reflink on Linux, clonefile (cp -c) on macOS, a plain copy on Windows. */
export const reflinkCopy = (from: string, to: string) => {
  if (process.platform === "win32") return cpSync(from, to, { recursive: true, preserveTimestamps: true });
  must("cp", process.platform === "darwin" ? ["-cRp", from, to] : ["-a", "--reflink=auto", from, to], { timeoutMs: 30 * 60_000 });
};

/** Deletes every file under `dir` whose name `match`es (find -name … -delete, on every OS). */
export function deleteNamed(dir: string, match: (name: string) => boolean) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) deleteNamed(p, match);
    else if (match(e.name)) rmSync(p, { force: true });
  }
}

export function copyAgedData(src: string, dest: string, log: (s: string) => void) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const skip = new Set(DATA_LEFT_OUT.filter((p) => !p.includes("/")));
  const t0 = Date.now();
  for (const name of readdirSync(src)) {
    if (skip.has(name) || name.startsWith("device-pq.") || /\.(lock|tmp)$/.test(name) || /\.\d+\.[a-z0-9]+\.tmp$/.test(name)) continue;
    reflinkCopy(path.join(src, name), path.join(dest, name));
  }
  for (const nested of DATA_LEFT_OUT.filter((p) => p.includes("/"))) rmSync(path.join(dest, nested), { recursive: true, force: true });
  // Writer locks and live-process markers belong to the user's running Stella, not to this copy.
  deleteNamed(dest, (n) => /\.(writer|writer-lock|writer-lock-journal)$/.test(n));
  log(`aged data: copied ${src} (minus ${DATA_LEFT_OUT.length} credential/bulky entries) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

export function storesIn(data: string) {
  const agent = path.join(data, "agent");
  if (!existsSync(agent)) return [];
  return readdirSync(agent).filter((n) => n.endsWith(".sqlite")).map((n) => ({ name: n, bytes: statSync(path.join(agent, n)).size }));
}

/**
 * Puts the aged .git under a fresh install's checkout (whose worktree is `known` already), keeping from the fresh one
 * only what this launcher root signed. Returns facts about the aged .git for the report.
 */
export function swapInAgedGit(app: string, agedGit: string, known: string, log: (s: string) => void) {
  const fresh = path.join(app, ".git");
  const kept = path.join(path.dirname(app), "fresh-app.git");
  rmSync(kept, { recursive: true, force: true });
  renameSync(fresh, kept);
  const t0 = Date.now();
  reflinkCopy(agedGit, fresh);
  const g = (args: string[]) => must("git", ["-C", app, ...args]);
  const gk = (args: string[]) => must("git", ["--git-dir", kept, ...args]);
  // Nothing in the copy may point at the user's own folders (draft worktrees, alternates).
  rmSync(path.join(fresh, "worktrees"), { recursive: true, force: true });
  for (const f of ["index.lock", "HEAD.lock", "packed-refs.lock", "objects/info/alternates"]) rmSync(path.join(fresh, f), { force: true });
  deleteNamed(path.join(fresh, "refs"), (n) => n.endsWith(".lock"));
  // What this launcher root signed: its tree-signing key material and its notes on the known-good release.
  for (const own of ["tree-signing-hybrid"]) {
    rmSync(path.join(fresh, own), { recursive: true, force: true });
    if (existsSync(path.join(kept, own))) cpSync(path.join(kept, own), path.join(fresh, own), { recursive: true });
  }
  g(["fetch", "-q", "--no-tags", kept, "+refs/notes/stella-signed*:refs/notes/stella-signed*"]);
  // The fresh install's view of the upstream and its launcher refs.
  for (const line of gk(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/stella-upstream/", "refs/stella/"]).split("\n").filter(Boolean)) {
    const [name, sha] = line.split(" ");
    g(["fetch", "-q", "--no-tags", kept, `+${name}:${name}`]);
    void sha;
  }
  for (const stale of ["refs/stella/returned-from", "refs/stella/incoming", "refs/stella/update-result"]) sh("git", ["-C", app, "update-ref", "-d", stale]);
  // The app's take-back target (refs/stella/runtime-started; G1's probation caps to it too) is the fresh install's on
  // the known-good release, never the aged install's later one.
  if (sh("git", ["--git-dir", kept, "rev-parse", "-q", "--verify", "refs/stella/runtime-started"]).code !== 0) sh("git", ["-C", app, "update-ref", "-d", "refs/stella/runtime-started"]);
  rewindIntent(fresh, known, (rev) => sh("git", ["-C", app, "merge-base", "--is-ancestor", rev, known]).code === 0, log);
  const branch = g(["symbolic-ref", "-q", "HEAD"]).trim() || "refs/heads/main";
  const before = sh("git", ["-C", app, "rev-parse", "HEAD"]).stdout.trim();
  g(["update-ref", branch, known]);
  g(["update-ref", "refs/stella/known-good", known]);
  g(["read-tree", known]);
  // The fresh install's excludes cover files the launcher and app put in the folder; the aged list may predate some.
  const freshExclude = readFileSync(path.join(kept, "info/exclude"), "utf8").split("\n");
  const agedExcludePath = path.join(fresh, "info/exclude");
  const agedExclude = existsSync(agedExcludePath) ? readFileSync(agedExcludePath, "utf8").split("\n") : [];
  const missing = freshExclude.filter((l) => l.trim() && !agedExclude.includes(l));
  if (missing.length) appendFileSync(agedExcludePath, `\n${missing.join("\n")}\n`);
  const dirty = sh("git", ["-C", app, "status", "--porcelain"]).stdout.trim();
  const refs = Number(g(["for-each-ref", "--format=x"]).split("\n").filter(Boolean).length);
  const commits = Number(g(["rev-list", "--all", "--count"]).trim());
  const ownSince = sh("git", ["-C", app, "rev-list", "--count", `${known}..${before}`]).stdout.trim();
  log(`aged git: ${refs} refs, ${commits} commits; aged HEAD ${before.slice(0, 12)} (${ownSince} commit(s) not in the known-good release) -> ${known.slice(0, 12)}; copied in ${((Date.now() - t0) / 1000).toFixed(1)}s${dirty ? `; NOT CLEAN: ${dirty.slice(0, 400)}` : ""}`);
  return { refs, commits, agedHead: before, ownCommits: Number(ownSince) || 0, dirty };
}
/**
 * The app's update record (stella-update-intent.json in the git dir) is history: versions it took automatically are
 * never auto-taken again. Wound back to the known-good release, it keeps only what that install had lived through, so
 * a release after it is new to the install, as it was to every user on that release.
 */
function rewindIntent(gitDir: string, known: string, reached: (rev: string) => boolean, log: (s: string) => void) {
  const file = path.join(gitDir, "stella-update-intent.json");
  if (!existsSync(file)) return;
  const intent = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const sha = (v: unknown) => (typeof v === "string" ? v.split(":")[0]! : "");
  const keep = (list: unknown) => (Array.isArray(list) ? list.filter((v) => /^[0-9a-f]{40}$/.test(sha(v)) && sha(v) !== known ? reached(sha(v)) : true) : []);
  const before = { autoDone: (intent.autoDone as unknown[] | undefined)?.length ?? 0, handled: (intent.handled as unknown[] | undefined)?.length ?? 0 };
  intent.autoDone = keep(intent.autoDone);
  intent.handled = keep(intent.handled);
  intent.wanted = [];
  intent.announces = [];
  intent.arrived = null;
  intent.autoTaking = null;
  intent.autoCutShort = null;
  writeFileSync(file, JSON.stringify(intent));
  log(`aged git: update record wound back to ${known.slice(0, 12)} (auto-taken ${before.autoDone} -> ${(intent.autoDone as unknown[]).length}, handled ${before.handled} -> ${(intent.handled as unknown[]).length})`);
}
