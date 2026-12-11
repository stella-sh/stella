#!/usr/bin/env node
// Keeps Stella's one Rune fork line (stella-sh/rune `stella`, pinned by the desktop engine on master and the phone
// engine on rune/mobile-p2p) caught up with upstream Rune (anomalyco/rune `dev`) in small daily steps, instead of
// big catch-up waves. Each step: merge upstream into a candidate branch of the fork, pin it on two Stella branches,
// let CI build every target (scripts/engine-pin-gate.mjs reads Build Rune Engine), and land only when green.
//
//   node scripts/rune-catch-up.mjs status [--json]      where the fork, upstream and the pins stand
//   node scripts/rune-catch-up.mjs merge [--max N]      merge upstream dev (at most N first-parent commits) into a
//                                                       candidate `stella-catchup` (exit 3: conflicts left to resolve
//                                                       in the clone; commit, then run `merge --resume`)
//   node scripts/rune-catch-up.mjs pin [--rev SHA]      pin the candidate on rune/catch-up-auto (from master) and
//                                                       rune/mobile-p2p-catch-up-auto (from rune/mobile-p2p), pushed
//   node scripts/rune-catch-up.mjs gate                 engine-pin-gate.mjs (with --dispatch) on both pin branches
//   node scripts/rune-catch-up.mjs land [--no-phone]    gate green on both: fast-forward fork `stella`, land the pins
//   node scripts/rune-catch-up.mjs watch                quick (for a Stella watch): starts `tick` detached when none runs
//                                                       and none waits for help; prints JSON, with `finding` when the
//                                                       last tick exited 1 or 3 (clear: `watch --clear` once handled)
//   node scripts/rune-catch-up.mjs hold --hours H [--until-landed b1,b2]   the watch starts no tick (so nothing is
//                                                       pushed or dispatched) for at most H hours, ending early once
//                                                       every named stella branch is on master (a release's engine
//                                                       fixes that need CI's macOS runners first); `hold --clear` ends it
//   node scripts/rune-catch-up.mjs tick [--max N]       one scheduled step: whichever of the above is due (merges at
//                                                       most 25 first-parent upstream commits a step: measured on
//                                                       Dec 10, 10 gave 3 conflicted files, 25 gave 6, 50 gave 32, a
//                                                       whole day (167) gave 165). A waiting candidate is advanced on
//                                                       every tick (the watch runs every 30 min); a new candidate is
//                                                       merged at most every 2 h, so CI's hosted macOS runners (5 at a
//                                                       time, shared with releases) see at most ~12 candidates a day,
//                                                       each built by one gate run at a time (≤2 macOS jobs).
//
// --dry-run (merge, pin) does everything but push. STELLA_RUNE_LINE names another fork branch as the line (trials).
// Exit codes: 0 done / nothing to do, 1 failed (a red gate, a broken check), 2 waiting on CI, 3 needs a person or an
// agent (merge conflicts, a lock that moved registry crates, shaders that need a Metal/DXBC regen).
// The work happens in a cache clone ($STELLA_RUNE_CATCHUP_DIR, default ~/.cache/stella-rune-catchup), never in the
// checkout this runs from. Git runs with plain text merges (no mergiraf, no rerere): every resolution is reviewed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORK = "https://github.com/stella-sh/rune";
const UPSTREAM = "https://github.com/anomalyco/rune";
const UPSTREAM_BRANCH = "dev";
const LINE = process.env.STELLA_RUNE_LINE ?? "stella";
const CANDIDATE = "stella-catchup";
const STELLA = "https://github.com/stella-sh/stella";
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
const DIR = process.env.STELLA_RUNE_CATCHUP_DIR ?? join(homedir(), ".cache", "stella-rune-catchup");
const CLONE = join(DIR, "rune");
// A new candidate at most this often. The gate builds a candidate's desktop pin (darwin-arm64 + darwin-x64) and then its
// phone pin (iOS) one after the other on hosted macOS runners, ~100 runner-minutes and ~1.5 h of wall time per candidate.
const MERGE_EVERY_MS = 2 * 60 * 60 * 1000;
const MERGED_AT = join(DIR, "merged-at");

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

// The fork rev a branch's engine pins, from stella-sh/stella without a checkout.
function pinnedRev(branch, engine) {
  const r = run("git", ["show", `origin/${branch}:${engine}/Cargo.toml`], { ok: true, quiet: true });
  if (r.code !== 0) return null;
  return r.out.match(/stella-sh\/rune", rev = "([0-9a-f]{40})"/)?.[1] ?? null;
}

function status() {
  clone();
  run("git", ["fetch", "--quiet", "origin", ...PINS.map((p) => `+refs/heads/${p.base}:refs/remotes/origin/${p.base}`)], { ok: true });
  const line = git(CLONE, "rev-parse", `origin/${LINE}`);
  const up = git(CLONE, "rev-parse", `upstream/${UPSTREAM_BRANCH}`);
  const behind = Number(git(CLONE, "rev-list", "--count", "--first-parent", `origin/${LINE}..upstream/${UPSTREAM_BRANCH}`));
  const candidate = gitOk(CLONE, "rev-parse", "--verify", "--quiet", `origin/${CANDIDATE}`).out || null;
  const candidatePending = candidate && candidate !== line && gitOk(CLONE, "merge-base", "--is-ancestor", line, candidate).code === 0;
  const pins = [];
  for (const p of PINS) for (const e of p.engines) {
    const rev = pinnedRev(p.base, e);
    if (rev) pins.push({ branch: p.base, engine: e, rev, onLine: rev === line, inLine: gitOk(CLONE, "merge-base", "--is-ancestor", rev, line).code === 0 });
  }
  return { line, upstream: up, behindFirstParent: behind, candidate: candidatePending ? candidate : null, pins };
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
  if (resume) {
    if (gitOk(CLONE, "diff", "--name-only", "--diff-filter=U").out) finish(3, "conflicts are still unresolved in " + CLONE);
    if (existsSync(join(CLONE, ".git", "MERGE_HEAD"))) finish(3, `the merge isn't committed yet: git -C ${CLONE} commit`);
  } else {
    if (existsSync(join(CLONE, ".git", "MERGE_HEAD"))) finish(3, `a merge is in progress in ${CLONE}: resolve and commit it, then run merge --resume (or git merge --abort)`);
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

function pin() {
  clone();
  const rev = opt("--rev") ?? git(CLONE, "rev-parse", `origin/${CANDIDATE}`);
  if (!/^[0-9a-f]{40}$/.test(rev)) finish(1, `bad rev ${rev}`);
  const drift = [];
  for (const p of PINS) {
    if (flag("--no-phone") && p.name === "phone") continue;
    const wt = join(DIR, `stella-${p.name}`);
    if (!existsSync(join(wt, ".git"))) {
      // Blobless and without --reference: borrowing from a checkout that is itself a partial
      // clone (the watch's stella-master) fails with "pack has unresolved deltas".
      rmSync(wt, { recursive: true, force: true });
      run("git", ["clone", "--quiet", "--filter=blob:none", STELLA, wt], { cwd: DIR });
    }
    git(wt, "fetch", "--quiet", "origin", `+refs/heads/${p.base}:refs/remotes/origin/${p.base}`);
    git(wt, "checkout", "--quiet", "-B", p.branch, `origin/${p.base}`);
    for (const engine of p.engines) {
      const toml = join(wt, engine, "Cargo.toml");
      const lock = join(wt, engine, "Cargo.lock");
      if (!existsSync(toml)) continue;
      const old = readFileSync(toml, "utf8").match(/stella-sh\/rune", rev = "([0-9a-f]{40})"/)?.[1];
      if (!old) continue;
      writeFileSync(toml, readFileSync(toml, "utf8").replaceAll(old, rev));
      const before = readFileSync(lock, "utf8");
      writeFileSync(lock, before.replaceAll(old, rev));
      run("cargo", ["metadata", "--format-version", "1", "--manifest-path", toml], { cwd: join(wt, engine) });
      const a = lockPackages(before), b = lockPackages(readFileSync(lock, "utf8"));
      const removed = [...a.keys()].filter((k) => !b.has(k)), added = [...b.keys()].filter((k) => !a.has(k));
      if (removed.length) drift.push(`${p.branch} ${engine}: lock dropped ${removed.join(", ")}${added.length ? `; added ${added.join(", ")}` : ""}`);
      else if (added.length) say(`${p.branch} ${engine}: lock adds ${added.join(", ")}`);
    }
    git(wt, "add", "-A", ...p.engines.filter((e) => existsSync(join(wt, e))));
    if (!gitOk(wt, "diff", "--cached", "--quiet").code) { say(`${p.branch}: already pins ${rev.slice(0, 9)}`); continue; }
    git(wt, "commit", "--quiet", "-m", `Rune: pin ${rev.slice(0, 9)} (daily upstream catch-up, fork ${CANDIDATE})`);
    if (DRY) { say(`dry run: ${p.branch} ${git(wt, "rev-parse", "--short=10", "HEAD")} pinning ${rev.slice(0, 9)} not pushed`); continue; }
    git(wt, "push", "--quiet", "--force", "origin", `${p.branch}:refs/heads/${p.branch}`);
    say(`pushed ${p.branch} ${git(wt, "rev-parse", "--short=10", "HEAD")} pinning ${rev.slice(0, 9)}`);
  }
  if (drift.length && !flag("--allow-lock-drift")) finish(3, `the pin moved registry crates (check them; e.g. gpu-allocator's windows must stay 0.62), then re-run with --allow-lock-drift:\n  ${drift.join("\n  ")}`);
}

// engine-pin-gate.mjs exit codes: 0 green, 1 red, 2 pending.
function gate({ dispatch = true, land = false } = {}) {
  const gateScript = join(REPO, "scripts", "engine-pin-gate.mjs");
  if (!existsSync(gateScript)) finish(1, "scripts/engine-pin-gate.mjs is missing (the engine-pin gate isn't on this checkout)");
  let worst = 0;
  for (const p of PINS) {
    if (flag("--no-phone") && p.name === "phone") continue;
    const r = run("node", [gateScript, "--ref", p.branch, ...(dispatch ? ["--dispatch"] : []), ...(land && p.base === "master" ? ["--land"] : [])], { ok: true });
    say(`${p.branch}: gate ${r.code === 0 ? "green" : r.code === 1 ? "RED" : "pending"}${r.out ? `\n  ${r.out.split("\n").join("\n  ")}` : ""}`);
    worst = r.code === 1 || worst === 1 ? 1 : Math.max(worst, r.code);
  }
  return worst;
}

// Whether every pin branch (fetched fresh) pins `rev` in each of its engines.
function pinsAt(rev) {
  const stale = [];
  for (const p of PINS) {
    if (flag("--no-phone") && p.name === "phone") continue;
    run("git", ["fetch", "--quiet", "origin", `+refs/heads/${p.branch}:refs/remotes/origin/${p.branch}`], { ok: true, quiet: true });
    for (const e of p.engines) {
      const at = pinnedRev(p.branch, e);
      if (at !== null && at !== rev) stale.push(`${p.branch} ${e} pins ${at.slice(0, 9)}`);
      if (at === null && e === p.engines[0]) stale.push(`${p.branch} has no ${e} pin`);
    }
  }
  return stale;
}

function land() {
  clone();
  const candidate = git(CLONE, "rev-parse", `origin/${CANDIDATE}`);
  const stale = pinsAt(candidate);
  if (stale.length) finish(3, `not landing: the pin branches don't pin the candidate ${candidate.slice(0, 9)}: ${stale.join("; ")} (run pin)`);
  const g = gate({ dispatch: false });
  if (g !== 0) finish(g, "not landing: the gate isn't green on every pin branch");
  // The fork line only fast-forwards: a candidate that isn't on top of `stella` any more is merged again first.
  if (gitOk(CLONE, "merge-base", "--is-ancestor", `origin/${LINE}`, candidate).code !== 0) finish(3, `${LINE} moved since the candidate was made: run merge again`);
  git(CLONE, "push", "--quiet", "origin", `${candidate}:refs/heads/${LINE}`);
  say(`fork ${LINE} -> ${candidate.slice(0, 9)}`);
  gate({ dispatch: false, land: true });
  for (const p of PINS) {
    if (p.base === "master" || flag("--no-phone")) continue;
    const wt = join(DIR, `stella-${p.name}`);
    const push = existsSync(join(homedir(), ".local", "bin", "swarm-push"))
      ? run("swarm-push", ["--remote", "origin", "--branch", p.base, "--repo", wt], { cwd: wt, ok: true })
      : run("git", ["push", "origin", `HEAD:refs/heads/${p.base}`], { cwd: wt, ok: true });
    say(`${p.base}: ${push.code === 0 ? "pin landed" : `push failed: ${push.err || push.out}`}`);
  }
}

function tick() {
  const s = status();
  printStatus(s);
  if (s.candidate) {
    if (pinsAt(s.candidate).length) pin();
    const g = gate({ dispatch: true });
    if (g === 0) return land();
    finish(g, g === 2 ? "waiting on CI" : "the candidate's gate is red: fix it on the candidate (fork) or the pin branches");
  }
  if (!s.behindFirstParent) finish(0, "nothing to merge");
  const mergedAt = existsSync(MERGED_AT) ? Number(readFileSync(MERGED_AT, "utf8").trim()) || 0 : 0;
  if (Date.now() - mergedAt < MERGE_EVERY_MS) {
    finish(0, `next merge after ${new Date(mergedAt + MERGE_EVERY_MS).toISOString().slice(11, 16)}Z (one candidate per 2 h keeps CI's macOS runners free for releases)`);
  }
  if (!opt("--max")) args.push("--max", "25");
  mkdirSync(DIR, { recursive: true });
  writeFileSync(MERGED_AT, String(Date.now()));
  merge();
  pin();
  finish(gate({ dispatch: true }) === 1 ? 1 : 2, "candidate pinned; CI is building it");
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

// The watch's state: DIR/tick.json { pid, startedAt, code?, endedAt? } and the last tick's output in DIR/tick.log.
function watchStep() {
  mkdirSync(DIR, { recursive: true });
  const file = join(DIR, "tick.json");
  const log = join(DIR, "tick.log");
  if (flag("--clear")) { rmSync(file, { force: true }); return say(JSON.stringify({ status: "cleared" })); }
  const st = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const codeFile = join(DIR, "tick.code");
  if (st && st.code === undefined && existsSync(codeFile)) {
    st.code = Number(readFileSync(codeFile, "utf8").trim());
    st.endedAt = Date.now();
    rmSync(codeFile, { force: true });
    writeFileSync(file, JSON.stringify(st));
  }
  if (st && st.code === undefined) {
    let alive = false;
    try { process.kill(st.pid, 0); alive = true; } catch {}
    if (alive) return say(JSON.stringify({ status: "running", since: st.startedAt }));
    st.code = 1;
    writeFileSync(file, JSON.stringify(st));
  }
  const h = holdState();
  if (h?.held) return say(JSON.stringify({ status: "held", until: new Date(h.held.until).toISOString(), waiting: h.waiting ?? [], why: h.held.why }));
  if (h?.done) rmSync(HOLD, { force: true });
  const tail = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-40).join("\n") : "");
  if (st && (st.code === 1 || st.code === 3)) {
    return say(JSON.stringify({ status: "needs-help", code: st.code, finding: `Rune catch-up tick exited ${st.code} (${st.code === 3 ? "needs an agent: conflicts, lock drift or a shader regen" : "failed or red"}):\n${tail()}` }));
  }
  const load = loadavg()[0];
  if (load > 12) return say(JSON.stringify({ status: "skipped", load }));
  const child = spawn("sh", ["-c", `node "${join(REPO, "scripts", "rune-catch-up.mjs")}" tick > "${log}" 2>&1; echo $? > "${codeFile}"`], { cwd: REPO, detached: true, stdio: "ignore" });
  child.unref();
  writeFileSync(file, JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  say(JSON.stringify({ status: "started", pid: child.pid, last: st ? { code: st.code } : null }));
}

try {
  switch (cmd) {
    case "watch": watchStep(); break;
    case "status": { const s = status(); if (flag("--json")) say(JSON.stringify(s, null, 2)); else printStatus(s); break; }
    case "merge": merge(); break;
    case "pin": pin(); break;
    case "gate": process.exit(gate({ dispatch: !flag("--no-dispatch") })); break;
    case "land": land(); break;
    case "tick": tick(); break;
    case "hold": hold(); break;
    default: finish(1, `unknown command ${cmd} (status | merge | pin | gate | land | tick | watch | hold)`);
  }
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}