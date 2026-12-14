#!/usr/bin/env node
// Keeps Stella's one Rune fork line (stella-sh/rune `stella`, pinned by the desktop engine on master and the phone
// engine on rune/mobile-p2p) caught up with upstream Rune (anomalyco/rune `dev`). Twice a day a Stella watch runs
// `watch`, which starts `follow`: one check merges everything upstream has into a candidate branch of the fork, pins it
// on two Stella branches, lets CI build every target (scripts/engine-pin-gate.mjs reads Build Rune Engine), and lands
// it only when green, following the gate itself so a candidate never waits for the next check.
//
//   node scripts/rune-catch-up.mjs status [--json]      where the fork, upstream and the pins stand
//   node scripts/rune-catch-up.mjs merge [--max N]      merge upstream dev (all of it, or at most N first-parent commits)
//                                                       into a candidate `stella-catchup` (exit 3: conflicts left to
//                                                       resolve in the clone; commit, then run `merge --resume`)
//   node scripts/rune-catch-up.mjs pin [--rev SHA]      pin the candidate on rune/catch-up-auto (from master) and
//                                                       rune/mobile-p2p-catch-up-auto (from rune/mobile-p2p), pushed
//   node scripts/rune-catch-up.mjs gate                 engine-pin-gate.mjs (with --dispatch) on the still-needed pins
//   node scripts/rune-catch-up.mjs land [--no-phone]    gate green on both: fast-forward fork `stella`, land the pins
//   node scripts/rune-catch-up.mjs tick [--no-merge]    one step: advance a waiting candidate (pin, gate, land when
//                                                       green), or else merge everything upstream has (unless
//                                                       --no-merge) and start gating it. A bigger merge means more
//                                                       conflicts (Dec 10: 25 commits gave 6 files, a day 165): accepted.
//   node scripts/rune-catch-up.mjs follow [--no-merge]  ticks until the candidate lands, is red or needs an agent:
//                                                       re-ticks every 10 min while CI is pending, waits out holds and
//                                                       a load over 12, gives up waiting after 11.5 h (the next check
//                                                       picks the candidate up). The upstream check is its first tick.
//   node scripts/rune-catch-up.mjs watch [--clear]      quick (for the 12-hourly Stella watch): starts `follow` detached
//                                                       when none runs and none waits for help; prints JSON, with
//                                                       `finding` when the last run exited 1 or 3. A check that finds
//                                                       a follower still running is queued for it (it merges again once
//                                                       its candidate lands). `--clear` (an agent, after fixing a
//                                                       finding) clears it and starts `follow --no-merge` at once.
//   node scripts/rune-catch-up.mjs hold --hours H [--until-landed b1,b2]   no tick runs (so nothing is pushed or
//                                                       dispatched) for at most H hours, ending early once every named
//                                                       stella branch is on master (a release's engine fixes that need
//                                                       CI's macOS runners first); a follower waits; `hold --clear` ends it
//
// If the fork already moved, pin/gate/land and tick finish any missing pins at its tip first.
// Exit 3 instead of replacing an independent pin: merge its revision into the target first.
// --dry-run never pushes or dispatches a build. STELLA_RUNE_LINE names another fork branch as the line (trials).
// Exit codes: 0 done / nothing to do, 1 failed (a red gate, a broken check), 2 waiting on CI, 3 needs a person or an
// agent (merge conflicts, a lock that moved registry crates, shaders that need a Metal/DXBC regen).
// The work happens in temporary checkouts ($STELLA_RUNE_CATCHUP_DIR, default ~/.cache/stella-rune-catchup), never in the
// checkout this runs from. Git runs with plain text merges (no mergiraf, no rerere): every resolution is reviewed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pinPaths, pushGatedPin } from "./lib/land-engine-pin.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORK = "https://github.com/stella-sh/rune";
const UPSTREAM = "https://github.com/anomalyco/rune";
const UPSTREAM_BRANCH = "dev";
const LINE = process.env.STELLA_RUNE_LINE ?? "stella";
const CANDIDATE = "stella-catchup";
const PINS = [
  { name: "desktop", base: "master", branch: "rune/catch-up-auto", engines: ["packages/desktop-rune/engine"] },
  { name: "phone", base: "rune/mobile-p2p", branch: "rune/mobile-p2p-catch-up-auto", engines: ["packages/mobile-rune/engine", "packages/desktop-rune/engine"] },
];
// Upstream paths whose change makes the precompiled Metal libraries / MSL packs and the Windows DXBC packs stale.
const SHADER_SOURCES = /(\.wgsl$|^vendor\/naga\/|^vendor\/wgpu-hal\/|^vendor\/wgpu-core\/|\/render\/variant\.rs$|\/render\/uber_wgsl\.rs$|\/render\/first_use\.rs$|^crates\/rune-render\/src\/(variant|uber_wgsl|first_use)\.rs$)/;
const GIT_PLAIN = ["-c", "core.attributesFile=/dev/null", "-c", "rerere.enabled=false", "-c", "merge.conflictStyle=zdiff3", "-c", "merge.default=text"];

const args = process.argv.slice(2);
const cmd = args[0] ?? "status";
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const DRY = flag("--dry-run") || process.env.STELLA_RUNE_CATCHUP_DRY === "1";
const DIR = resolve(process.env.STELLA_RUNE_CATCHUP_DIR ?? join(homedir(), ".cache", "stella-rune-catchup"));
const CLONE = join(DIR, "rune");

function run(file, argv, { cwd = REPO, ok = false, quiet = false, env } = {}) {
  const r = spawnSync(file, argv, { cwd, encoding: "utf8", env: env ? { ...process.env, ...env } : process.env, maxBuffer: 1 << 28 });
  if (r.status !== 0 && !ok) {
    throw new Error(`${file} ${argv.join(" ")} (in ${cwd}) exited ${r.status}\n${r.stderr || r.stdout}`);
  }
  if (!quiet && r.stderr && r.status !== 0) process.stderr.write(r.stderr);
  return { out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status };
}
const git = (cwd, ...argv) => run("git", [...GIT_PLAIN, ...argv], { cwd }).out;
const gitOk = (cwd, ...argv) => run("git", [...GIT_PLAIN, ...argv], { cwd, ok: true, quiet: true });
const say = (s) => console.log(s);
function finish(code, message) { if (message) say(message); process.exit(code); }

function clone() {
  mkdirSync(DIR, { recursive: true });
  if (!existsSync(join(CLONE, ".git"))) run("git", ["clone", "--quiet", FORK, CLONE], { cwd: DIR });
  if (!gitOk(CLONE, "remote", "get-url", "upstream").out) git(CLONE, "remote", "add", "upstream", UPSTREAM);
  git(CLONE, "fetch", "--quiet", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*");
  git(CLONE, "fetch", "--quiet", "upstream", `+refs/heads/${UPSTREAM_BRANCH}:refs/remotes/upstream/${UPSTREAM_BRANCH}`);
  return CLONE;
}

const selectedPins = () => PINS.filter((p) => p.name !== "phone" || !flag("--no-phone"));
const ancestor = (a, b) => gitOk(CLONE, "merge-base", "--is-ancestor", a, b).code === 0;

// Never infer a safe pin from just the first dependency, or ignore an unreadable manifest.
function pinnedRev(commit, engine) {
  const text = git(REPO, "show", `${commit}:${engine}/Cargo.toml`);
  const deps = text.split("\n").filter((line) => !/^\s*#/.test(line) && /github\.com\/stella-sh\/rune(?:\.git)?["']/.test(line));
  const revs = new Set(deps.map((line) => line.match(/\brev\s*=\s*["']([0-9a-f]{40})["']/)?.[1]));
  if (revs.size !== 1 || revs.has(undefined)) finish(3, `${commit.slice(0, 10)} ${engine}: missing or inconsistent Rune pins; check Cargo.toml`);
  return [...revs][0];
}

function status() {
  clone();
  // Fetch both bases and the (possibly missing) staging refs together. A network failure is
  // never permission to act on stale tracking refs. Use immutable commits after this point.
  git(REPO, "fetch", "--quiet", "--prune", "--atomic", "origin",
    ...selectedPins().map((p) => `+refs/heads/${p.base}:refs/remotes/origin/${p.base}`),
    "+refs/heads/rune/*catch-up-auto:refs/remotes/origin/rune/*catch-up-auto");
  const line = git(CLONE, "rev-parse", `origin/${LINE}`);
  const up = git(CLONE, "rev-parse", `upstream/${UPSTREAM_BRANCH}`);
  const behind = Number(git(CLONE, "rev-list", "--count", "--first-parent", `${line}..${up}`));
  const candidate = gitOk(CLONE, "rev-parse", "--verify", "--quiet", `origin/${CANDIDATE}`).out;
  const pins = [];
  for (const p of selectedPins()) {
    const base = git(REPO, "rev-parse", `origin/${p.base}`);
    const staged = gitOk(REPO, "rev-parse", "--verify", "--quiet", `origin/${p.branch}`).out;
    for (const engine of p.engines) {
      const rev = pinnedRev(base, engine);
      pins.push({ branch: p.base, engine, rev, base, staged, onLine: rev === line, inLine: ancestor(rev, line) });
    }
  }
  return { line, upstream: up, behindFirstParent: behind, candidate: candidate && candidate !== line && ancestor(line, candidate) ? candidate : null, pins };
}

// If the fork push succeeded and a Stella push didn't, finish that same target first.
// An independently advanced phone pin is not lag: its commits must be folded into the
// target before either branch is re-pinned. This also applies to explicit pin --rev.
function plan(s, rev = s.candidate ?? s.line) {
  if (!/^[0-9a-f]{40}$/.test(rev) || !ancestor(s.line, rev)) finish(3, `target ${rev} is not on top of ${LINE} ${s.line.slice(0, 9)}`);
  const divergent = s.pins.filter((pin) => !ancestor(pin.rev, rev));
  if (divergent.length) finish(3, `not replacing independent Rune work: ${divergent.map((p) => `${p.branch} ${p.engine} pins ${p.rev.slice(0, 9)}`).join("; ")}. Merge it into ${rev.slice(0, 9)} before pinning.`);
  const pending = [];
  for (const p of selectedPins()) {
    const pins = s.pins.filter((pin) => pin.branch === p.base);
    if (pins.every((pin) => pin.rev === rev)) continue;
    const { base, staged } = pins[0];
    // A green gate on old engine/app inputs cannot cover a rebase onto new ones.
    const fork = staged && git(REPO, "merge-base", base, staged);
    const ready = staged && p.engines.every((engine) => pinnedRev(staged, engine) === rev)
      && !git(REPO, "diff", "--name-only", fork, base, "--", ...pinPaths);
    pending.push({ ...p, baseSha: base, sha: staged, fork, ready });
  }
  return { rev, pending };
}

function printStatus(s) {
  say(`fork ${LINE} ${s.line.slice(0, 9)}; upstream ${UPSTREAM_BRANCH} ${s.upstream.slice(0, 9)}, ${s.behindFirstParent} first-parent commits not merged`);
  if (s.candidate) say(`candidate ${CANDIDATE} ${s.candidate.slice(0, 9)} waits to land`);
  for (const p of s.pins) say(`  ${p.branch} ${p.engine}: ${p.rev.slice(0, 9)}${p.onLine ? " (= stella)" : p.inLine ? " (behind stella)" : " (NOT on the stella line)"}`);
}

// Each vendor/<crate>.patch applied to the pristine crates.io crate must give vendor/<crate> exactly.
function vendorCheck(cwd) {
  const bad = [];
  const scratch = join(DIR, "vendor-check");
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  for (const name of readdirSync(join(cwd, "vendor"))) {
    if (!name.endsWith(".patch")) continue;
    const crate = name.slice(0, -6);
    const manifest = join(cwd, "vendor", crate, "Cargo.toml");
    if (!existsSync(manifest)) continue;
    const toml = readFileSync(manifest, "utf8");
    const pkgName = toml.match(/^\[package\][^[]*?^name = "([^"]+)"/ms)?.[1] ?? crate;
    const version = toml.match(/^\[package\][^[]*?^version = "([^"]+)"/ms)?.[1];
    if (!version) { bad.push(`${crate}: no version`); continue; }
    // The patch may rename the package (vendor/tiny-skia-path is "rune-tiny-skia-path"): the
    // pristine crate is then published under the folder's name.
    const crateFile = join(scratch, `${crate}.crate`);
    const published = [...new Set([pkgName, crate])].find((n) =>
      run("curl", ["-sfL", "--retry", "3", "-o", crateFile, `https://static.crates.io/crates/${n}/${n}-${version}.crate`], { ok: true, quiet: true }).code === 0);
    if (!published) { bad.push(`${crate}: no crates.io crate ${pkgName} or ${crate} ${version}`); continue; }
    const dir = join(scratch, `${published}-${version}`);
    run("tar", ["xzf", crateFile, "-C", scratch]);
    run("git", ["init", "-q"], { cwd: dir });
    const applied = run("git", ["apply", "--whitespace=nowarn", join(cwd, "vendor", name)], { cwd: dir, ok: true, quiet: true });
    if (applied.code !== 0) { bad.push(`${crate}: vendor/${name} doesn't apply to ${published} ${version}: ${applied.err.split("\n")[0]}`); continue; }
    // What the crate's vendor script leaves out of the published crate (accesskit_macos: tests/).
    const script = join(cwd, "scripts", `vendor-${crate.replaceAll("_", "-")}.sh`);
    if (existsSync(script)) {
      for (const m of readFileSync(script, "utf8").matchAll(/^rm -rf vendor\/([\w-]+)\/([\w./-]+)$/gm)) {
        if (m[1] === crate && !m[2].includes("..")) rmSync(join(dir, m[2]), { recursive: true, force: true });
      }
    }
    const diff = run("diff", ["-rq", "-x", ".git", "-x", ".cargo_vcs_info.json", "-x", "Cargo.toml.orig", "-x", "Cargo.lock", dir, join(cwd, "vendor", crate)], { ok: true, quiet: true });
    if (diff.code !== 0) bad.push(`${crate}: pristine + patch != vendor/${crate}:\n    ${diff.out.split("\n").slice(0, 8).join("\n    ")}`);
  }
  rmSync(scratch, { recursive: true, force: true });
  return bad;
}

function upstreamTarget(max) {
  const base = git(CLONE, "merge-base", `origin/${LINE}`, `upstream/${UPSTREAM_BRANCH}`);
  const firstParents = git(CLONE, "rev-list", "--first-parent", "--reverse", `${base}..upstream/${UPSTREAM_BRANCH}`).split("\n").filter(Boolean);
  if (!firstParents.length) return null;
  return { base, target: firstParents[Math.min(max ?? firstParents.length, firstParents.length) - 1], count: Math.min(max ?? firstParents.length, firstParents.length), of: firstParents.length };
}

function checksAfterMerge(base, target) {
  const problems = vendorCheck(CLONE);
  const changed = git(CLONE, "diff", "--name-only", `${base}..${target}`).split("\n").filter((f) => SHADER_SOURCES.test(f));
  const notes = [];
  if (changed.length) {
    notes.push(
      `upstream changed shader sources (${changed.slice(0, 6).join(", ")}${changed.length > 6 ? ", …" : ""}): regenerate before landing:\n` +
      `  Metal (on the Mac, in the fork clone): scripts/precompile-metal-shaders.sh and scripts/precompile-wgpu-msl.sh\n` +
      `  DXBC (hosted Windows): gh workflow run rune-shader-packs.yml -R stella-sh/stella -f rune_ref=${CANDIDATE}, then git apply --binary the artifact's rune-dxbc.patch`,
    );
  }
  return { problems, notes, shaderChange: changed.length > 0 };
}

function merge() {
  clone();
  const resume = flag("--resume");
  const operation = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]
    .find((marker) => existsSync(join(CLONE, ".git", marker)));
  if (operation || git(CLONE, "status", "--porcelain")) {
    finish(3, `unfinished work in ${CLONE} (${operation || "dirty tree"}): preserve and finish it before continuing; for a resolved merge, commit then run merge --resume`);
  }
  if (resume) {
    if (git(CLONE, "branch", "--show-current") !== CANDIDATE) finish(3, `merge --resume requires ${CANDIDATE} checked out in ${CLONE}`);
  } else {
    const pick = upstreamTarget(opt("--max") ? Number(opt("--max")) : undefined);
    if (!pick) finish(0, `fork ${LINE} already has upstream ${UPSTREAM_BRANCH}`);
    git(CLONE, "checkout", "--quiet", "-B", CANDIDATE, `origin/${LINE}`);
    const n = git(CLONE, "rev-list", "--count", `${pick.base}..${pick.target}`);
    const message = `Merge upstream ${UPSTREAM_BRANCH} ${pick.target.slice(0, 9)} (${n} commits, ${pick.count} of ${pick.of} first-parent steps) into ${LINE} ${git(CLONE, "rev-parse", "--short=9", `origin/${LINE}`)}`;
    writeFileSync(join(DIR, "merge-target"), `${pick.base} ${pick.target}\n`);
    const m = gitOk(CLONE, "merge", "--no-ff", "-m", message, pick.target);
    if (m.code !== 0) {
      const files = gitOk(CLONE, "diff", "--name-only", "--diff-filter=U").out;
      finish(3, `${message}\nconflicts in ${files.split("\n").length} files (resolve in ${CLONE}, git add, git commit, then merge --resume):\n  ${files.split("\n").join("\n  ")}`);
    }
    say(message);
  }
  const [base, target] = readFileSync(join(DIR, "merge-target"), "utf8").trim().split(" ");
  const { problems, notes, shaderChange } = checksAfterMerge(base, target);
  for (const n of notes) say(n);
  if (problems.length) finish(1, `vendor check failed:\n  ${problems.join("\n  ")}`);
  if (DRY) say(`dry run: fork ${CANDIDATE} ${git(CLONE, "rev-parse", "--short=9", CANDIDATE)} not pushed`);
  else {
    git(CLONE, "push", "--quiet", "--force-with-lease", "origin", `${CANDIDATE}:refs/heads/${CANDIDATE}`);
    say(`pushed fork ${CANDIDATE} ${git(CLONE, "rev-parse", "--short=9", CANDIDATE)}`);
  }
  if (shaderChange && !flag("--shaders-done")) finish(3, "regenerate the shader packs (above), commit them on the candidate, push it, then pin");
}

// Registry packages in a Cargo.lock: name@version -> source.
function lockPackages(text) {
  const out = new Map();
  for (const block of text.split("\n[[package]]\n").slice(1)) {
    const name = block.match(/^name = "([^"]+)"/m)?.[1];
    const version = block.match(/^version = "([^"]+)"/m)?.[1];
    const source = block.match(/^source = "([^"]+)"/m)?.[1] ?? "path";
    if (name && !source.startsWith("git+https://github.com/stella-sh/rune")) out.set(`${name}@${version}`, source);
  }
  return out;
}

// Always start from the exact base or gated SHA, even after a restart. In particular the
// watch's checkout is master, and a stale or conflicted stella-phone HEAD is not a pin.
function inCheckout(sha, action) {
  const wt = mkdtempSync(join(DIR, "pin-"));
  git(REPO, "worktree", "add", "--quiet", "--detach", wt, sha);
  try {
    return action(wt);
  } finally {
    git(REPO, "worktree", "remove", "--force", wt);
  }
}

function pin({ rev, pending }) {
  const stale = pending.filter((p) => !p.ready);
  if (!stale.length) return say(`no pins to prepare for ${rev.slice(0, 9)}`);
  const drift = [];
  const prepared = [];
  for (const p of stale) {
    // The auto branch is replaceable only when it is just our generated pin. Don't
    // discard an agent's subsequent build fixes when refreshing a stale branch.
    const files = p.engines.flatMap((e) => [`${e}/Cargo.toml`, `${e}/Cargo.lock`]);
    if (p.sha && p.sha !== p.fork) {
      const commits = git(REPO, "log", "--format=%s", `${p.fork}..${p.sha}`).split("\n");
      const changed = git(REPO, "diff", "--name-only", p.fork, p.sha).split("\n");
      if (commits.length !== 1 || !/^Rune: pin [a-f0-9]+ \(daily upstream catch-up,/.test(commits[0]) || changed.some((f) => !files.includes(f))) {
        finish(3, `${p.branch} contains manual changes: rebase it on ${p.base} and pin ${rev.slice(0, 9)} without dropping those changes`);
      }
    }
    const sha = inCheckout(p.baseSha, (wt) => {
      for (const engine of p.engines) {
        const old = pinnedRev(p.baseSha, engine);
        if (old === rev) continue;
        const toml = join(wt, engine, "Cargo.toml");
        const lock = join(wt, engine, "Cargo.lock");
        const before = readFileSync(lock, "utf8");
        writeFileSync(toml, readFileSync(toml, "utf8").replaceAll(old, rev));
        writeFileSync(lock, before.replaceAll(old, rev));
        run("cargo", ["metadata", "--format-version", "1", "--manifest-path", toml], { cwd: join(wt, engine) });
        const a = lockPackages(before), b = lockPackages(readFileSync(lock, "utf8"));
        const removed = [...a.keys()].filter((k) => !b.has(k)), added = [...b.keys()].filter((k) => !a.has(k));
        if (removed.length) drift.push(`${p.branch} ${engine}: lock dropped ${removed.join(", ")}${added.length ? `; added ${added.join(", ")}` : ""}`);
        else if (added.length) say(`${p.branch} ${engine}: lock adds ${added.join(", ")}`);
      }
      git(wt, "add", "--", ...files);
      git(wt, "commit", "--quiet", "-m", `Rune: pin ${rev.slice(0, 9)} (daily upstream catch-up, fork ${CANDIDATE})`);
      return git(wt, "rev-parse", "HEAD");
    });
    prepared.push({ p, sha });
  }
  if (drift.length && !flag("--allow-lock-drift")) finish(3, `the pin moved registry crates (check them; e.g. gpu-allocator's windows must stay 0.62), then re-run with --allow-lock-drift:\n  ${drift.join("\n  ")}`);
  for (const { p, sha } of prepared) {
    const ref = `refs/heads/${p.branch}`;
    if (!DRY) git(REPO, "push", "--quiet", `--force-with-lease=${ref}:${p.sha}`, "origin", `${sha}:${ref}`);
    say(`${DRY ? "dry run: not pushing" : "pushed"} ${p.branch} ${sha.slice(0, 10)} pinning ${rev.slice(0, 9)}`);
  }
}

function gate({ pending }, dispatch) {
  const stale = pending.filter((p) => !p.ready);
  if (stale.length) finish(3, `run pin first: missing or stale ${stale.map((p) => p.branch).join(", ")}`);
  let worst = 0;
  for (const p of pending) {
    const r = run("node", [join(REPO, "scripts", "engine-pin-gate.mjs"), "--ref", p.sha, "--line", p.branch,
      "--base", `origin/${p.base}`, "--force", ...(dispatch && !DRY ? ["--dispatch"] : [])], { ok: true });
    say(`${p.branch}: ${r.out}`);
    if (![0, 1, 2].includes(r.code)) finish(1, `${p.branch}: gate failed to run (exit ${r.code})`);
    if (r.code === 1) worst = 1;
    else if (r.code === 2 && !worst) worst = 2;
  }
  if (worst) finish(worst, worst === 2 ? "waiting on CI" : "the candidate's gate is red: fix it on the candidate (fork) or the pin branches");
}

function land(gated) {
  // Re-read *both* bases after the (possibly slow) gate. A changed pin, changed
  // engine/app or replacement staging commit must never ride the old green result.
  const s = status();
  const { rev, pending } = plan(s);
  if (rev !== gated.rev || pending.some((p) => !p.ready || !gated.pending.some((g) => g.branch === p.branch && g.sha === p.sha))) {
    finish(2, "target, pin branches or engine inputs moved while gating; refresh on the next tick");
  }
  if (rev !== s.line) {
    if (!DRY) git(CLONE, "push", "--quiet", "origin", `${rev}:refs/heads/${LINE}`);
    say(`${DRY ? "dry run: " : ""}fork ${LINE} -> ${rev.slice(0, 9)}`);
  }
  for (const p of pending) {
    inCheckout(p.sha, (cwd) => pushGatedPin({ cwd, branch: p.base, base: p.baseSha, sha: p.sha, dryRun: DRY }));
    say(`${p.base}: ${DRY ? "dry run: not pushing" : "pushed"} pin ${rev.slice(0, 9)}`);
  }
  if (!DRY) {
    const after = status();
    if (after.line !== rev || after.pins.some((p) => p.rev !== rev)) finish(3, `landing incomplete: check the fork and pins at ${rev.slice(0, 9)}`);
    say(`verified fork and pins at ${rev.slice(0, 9)}`);
  }
}

function advance(s) {
  let target = plan(s);
  if (target.pending.some((p) => !p.ready)) {
    pin(target);
    if (DRY) return;
    target = plan(status());
  }
  gate(target, true);
  land(target);
}

function tick() {
  const s = status();
  printStatus(s);
  if (s.candidate || s.pins.some((p) => !p.onLine)) return advance(s);
  if (flag("--no-merge")) finish(0, "no candidate in flight; the next upstream check merges");
  if (!s.behindFirstParent) finish(0, "nothing to merge");
  merge();
  if (!DRY) advance(status());
}

// `follow`: tick, then keep ticking every FOLLOW_EVERY_MS while the gate is pending (exit 2), so a merged candidate
// lands soon after CI goes green instead of at the next 12-hourly check. Ticks run as child processes (they exit via
// finish()); each one's output goes to stdout (tick.log when the watch started it).
const FOLLOW_EVERY_MS = 10 * 60 * 1000;
const FOLLOW_FOR_MS = 11.5 * 60 * 60 * 1000;
const CHECK_DUE = join(DIR, "check-due");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function follow() {
  let merging = !flag("--no-merge");
  let deadline = Date.now() + FOLLOW_FOR_MS;
  let code = 2;
  for (;;) {
    if (Date.now() > deadline) finish(2, "still pending after 11.5 h: the next check picks the candidate up");
    const h = holdState();
    if (h?.done) rmSync(HOLD, { force: true });
    if (h?.held || loadavg()[0] > 12) {
      say(`${new Date().toISOString()} waiting: ${h?.held ? `hold${h.held.why ? ` (${h.held.why})` : ""}` : `load ${loadavg()[0].toFixed(1)}`}`);
      await sleep(FOLLOW_EVERY_MS);
      continue;
    }
    say(`--- ${new Date().toISOString()} tick${merging ? "" : " --no-merge"}`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "tick", ...(merging ? [] : ["--no-merge"])], { cwd: REPO, stdio: "inherit" });
    code = r.status ?? 1;
    merging = false;
    if (code === 0 && existsSync(CHECK_DUE)) {
      // A 12-hourly check came while this ran: it merges now that the candidate is through.
      rmSync(CHECK_DUE, { force: true });
      merging = true;
      deadline = Date.now() + FOLLOW_FOR_MS;
      continue;
    }
    if (code !== 2) finish(code);
    await sleep(FOLLOW_EVERY_MS);
  }
}
// A hold (DIR/hold.json { until, landed: [branch], why }): the watch starts no tick until `until` or until every
// branch in `landed` is on master (its tip's subject is among master's recent commits, since landing rebases; or the
// branch is gone from origin). It ends by itself, so a forgotten hold can't stop the catch-up for long.
const HOLD = join(DIR, "hold.json");
function holdState() {
  if (!existsSync(HOLD)) return null;
  const h = JSON.parse(readFileSync(HOLD, "utf8"));
  if (Date.now() >= h.until) return { done: "expired" };
  const branches = h.landed ?? [];
  if (!branches.length) return { held: h };
  run("git", ["fetch", "--quiet", "origin", "+refs/heads/master:refs/remotes/origin/master"], { ok: true, quiet: true });
  const subjects = new Set(run("git", ["log", "-500", "--format=%s", "origin/master"], { ok: true, quiet: true }).out.split("\n"));
  const waiting = branches.filter((b) => {
    const tip = run("git", ["ls-remote", "origin", `refs/heads/${b}`], { ok: true, quiet: true }).out.split(/\s/)[0];
    if (!tip) return false;
    run("git", ["fetch", "--quiet", "origin", tip], { ok: true, quiet: true });
    const subject = run("git", ["log", "-1", "--format=%s", tip], { ok: true, quiet: true }).out;
    return !subject || !subjects.has(subject);
  });
  return waiting.length ? { held: h, waiting } : { done: "landed" };
}

function hold() {
  mkdirSync(DIR, { recursive: true });
  if (flag("--clear")) { rmSync(HOLD, { force: true }); return say(JSON.stringify({ status: "hold cleared" })); }
  const hours = Number(opt("--hours"));
  if (!(hours > 0 && hours <= 24)) finish(1, "hold needs --hours H (0 < H <= 24)");
  const landed = (opt("--until-landed") ?? "").split(",").map((b) => b.trim()).filter(Boolean);
  writeFileSync(HOLD, JSON.stringify({ until: Date.now() + hours * 3600_000, landed, why: opt("--why") ?? "", at: Date.now() }));
  say(JSON.stringify({ status: "held", until: new Date(Date.now() + hours * 3600_000).toISOString(), landed }));
}

// The watch's state: DIR/tick.json { pid, startedAt, code?, endedAt? } and the last run's output in DIR/tick.log.
function watchStep() {
  mkdirSync(DIR, { recursive: true });
  const file = join(DIR, "tick.json");
  const log = join(DIR, "tick.log");
  const codeFile = join(DIR, "tick.code");
  const clear = flag("--clear");
  let st = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  if (st && st.code === undefined && existsSync(codeFile)) {
    st.code = Number(readFileSync(codeFile, "utf8").trim());
    st.endedAt = Date.now();
    rmSync(codeFile, { force: true });
    writeFileSync(file, JSON.stringify(st));
  }
  if (st && st.code === undefined) {
    let alive = false;
    try { process.kill(st.pid, 0); alive = true; } catch {}
    if (alive) {
      // A check while a follower carries a candidate: the follower merges once that candidate is through.
      if (!clear) writeFileSync(CHECK_DUE, String(Date.now()));
      return say(JSON.stringify({ status: "running", since: st.startedAt, ...(clear ? {} : { queued: "check" }) }));
    }
    // Gone without an exit code (the Mac restarted, or it was killed): not a finding; start again below.
    st = null;
  }
  if (clear) { rmSync(file, { force: true }); st = null; }
  else if (st && (st.code === 1 || st.code === 3)) {
    const tail = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-40).join("\n") : "";
    return say(JSON.stringify({ status: "needs-help", code: st.code, finding: `Rune catch-up tick exited ${st.code} (${st.code === 3 ? "needs an agent: conflicts, lock drift or a shader regen" : "failed or red"}):\n${tail}` }));
  }
  const h = holdState();
  if (h?.done) rmSync(HOLD, { force: true });
  const mode = clear ? " --no-merge" : "";
  const child = spawn("sh", ["-c", `node "${join(REPO, "scripts", "rune-catch-up.mjs")}" follow${mode} > "${log}" 2>&1; echo $? > "${codeFile}"`], { cwd: REPO, detached: true, stdio: "ignore" });
  child.unref();
  writeFileSync(file, JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  say(JSON.stringify({ status: clear ? "cleared, following" : "started", pid: child.pid, last: st ? { code: st.code } : null, ...(h?.held ? { held: new Date(h.held.until).toISOString() } : {}) }));
}
try {
  switch (cmd) {
    case "watch": if (DRY) finish(0, "dry run: not starting a tick"); watchStep(); break;
    case "status": { const s = status(); if (flag("--json")) say(JSON.stringify(s, null, 2)); else printStatus(s); break; }
    case "merge": merge(); break;
    case "pin": pin(plan(status(), opt("--rev"))); break;
    case "gate": gate(plan(status()), !flag("--no-dispatch")); break;
    case "land": { const target = plan(status()); gate(target, false); land(target); break; }
    case "tick": tick(); break;
    case "follow": if (DRY) finish(0, "dry run: use tick --dry-run"); await follow(); break;
    case "hold": hold(); break;
    default: finish(1, `unknown command ${cmd} (status | merge | pin | gate | land | tick | follow | watch | hold)`);
  }
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}