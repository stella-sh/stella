#!/usr/bin/env node
// Keeps Stella's one Rune fork line (stella-sh/rune `stella`, pinned by the desktop engine on master and the phone
// engine on rune/mobile-p2p) caught up with upstream Rune (anomalyco/rune `dev`). Twice a day a Stella watch runs
// `watch`, which starts `follow`: one check merges everything upstream has into a candidate branch of the fork, pins it
// on two Stella branches, lets CI build every target (scripts/engine-pin-gate.mjs reads Build Rune Engine), and lands
// it only when green, following the gate itself so a candidate never waits for the next check.
// PsychoScript rides along: each merge also merges upstream PsychoScript (anomalyco/psychoscript dev) into Stella's line
// (1missthesun/psychoscript `stella`, + `stella-web` for the web build), points the fork's rune-psychoscript at it (a
// marked fork difference in the fork's Cargo.toml) and, in each pin, Stella's psychoscript-mobile too, so the desktop
// and phone engines build one PsychoScript; the vendored WebAssembly (packages/desktop-rune/web/views/vendor/psychoscript-web)
// is rebuilt by CI (psychoscript-web.yml) when the line's rust/ changed. Conflicts there exit 3 like Rune's.
//
//   node scripts/rune-catch-up.mjs status [--json]      where the fork, upstream and the pins stand
//   node scripts/rune-catch-up.mjs merge [--max N]      merge upstream dev (all of it, or at most N first-parent commits)
//                                                       into a candidate `stella-catchup`, PsychoScript first (exit 3:
//                                                       conflicts left to resolve in the Rune or PsychoScript clone;
//                                                       commit, then run `merge --resume`)
//   node scripts/rune-catch-up.mjs pin [--rev SHA]      pin the candidate on rune/catch-up-auto (from master) and
//                                                       rune/mobile-p2p-catch-up-auto (from rune/mobile-p2p), pushed
//       [--adapt <pin branch>=<commit>]                 commits with a Rune-Pin-Adaptation trailer (source Stella must
//                                                       change for the new Rune) go under the pin and stay on re-pins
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
//   node scripts/rune-catch-up.mjs health              local only (for the 15-min "Rune catch-up health" watch): JSON with
//                                                       a `finding` when a run stopped for help (exit 1/3), a follower
//                                                       went quiet 40 min, or for 90 min an unfinished merge or a pushed
//                                                       candidate sits with nothing following it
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync } from "node:fs";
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
const ADAPTATION = /^Rune-Pin-Adaptation:/m;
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
  const ps = { ...psStatus(), pinned: forkPsRev(line) };
  return { line, upstream: up, behindFirstParent: behind, ps, candidate: candidate && candidate !== line && ancestor(line, candidate) ? candidate : null, pins };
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
  if (s.ps) say(`PsychoScript ${PS_LINE} ${s.ps.line.slice(0, 9)}${s.ps.pinned ? (s.ps.pinned === s.ps.line ? " (= fork pin)" : ` (fork ${LINE} pins ${s.ps.pinned.slice(0, 9)})`) : " (fork pins upstream's)"}; upstream dev ${s.ps.upstream.slice(0, 9)}, ${s.ps.behind} commits not merged`);
  if (s.candidate) say(`candidate ${CANDIDATE} ${s.candidate.slice(0, 9)} waits to land`);
  for (const p of s.pins) say(`  ${p.branch} ${p.engine}: ${p.rev.slice(0, 9)}${p.onLine ? " (= stella)" : p.inLine ? " (behind stella)" : " (NOT on the stella line)"}`);
}

// ---- PsychoScript: one copy per engine (Views' psychoscript-mobile and the Rune sandbox's rune-psychoscript) ----
// The Stella PsychoScript line is 1missthesun/psychoscript `stella` (upstream anomalyco/psychoscript dev + Stella's VM
// changes); `stella-web` is that line plus the psychoscript-web crate, whose WebAssembly build is vendored in Stella.
// The fork's workspace Cargo.toml pins the line's rev for rune-psychoscript (a marked fork difference), and every pin
// commit sets Stella's psychoscript-mobile to that same rev, so an engine builds one psychoscript.
const PS_FORK = "https://github.com/1missthesun/psychoscript";
const PS_UPSTREAM = "https://github.com/anomalyco/psychoscript";
const PS_LINE = "stella";
const PS_WEB = "stella-web";
const PS_CLONE = join(DIR, "psychoscript");
const PS_WASM_DIR = "packages/desktop-rune/web/views/vendor/psychoscript-web";
const PS_DEP = /(github\.com\/1missthesun\/psychoscript(?:\.git)?["'][^\n]*?\brev\s*=\s*["'])([0-9a-f]{40})(["'])/;
const psCandidate = (line) => `${line}-catchup`;

function psClone() {
  mkdirSync(DIR, { recursive: true });
  if (!existsSync(join(PS_CLONE, ".git"))) run("git", ["clone", "--quiet", "--filter=blob:none", PS_FORK, PS_CLONE], { cwd: DIR });
  if (!gitOk(PS_CLONE, "remote", "get-url", "upstream").out) git(PS_CLONE, "remote", "add", "upstream", PS_UPSTREAM);
  git(PS_CLONE, "fetch", "--quiet", "--prune", "origin", "+refs/heads/stella*:refs/remotes/origin/stella*");
  git(PS_CLONE, "fetch", "--quiet", "upstream", "+refs/heads/dev:refs/remotes/upstream/dev");
}
const psAncestor = (a, b) => gitOk(PS_CLONE, "merge-base", "--is-ancestor", a, b).code === 0;
const psRef = (ref) => gitOk(PS_CLONE, "rev-parse", "--verify", "--quiet", ref).out;

// The PsychoScript rev a fork commit pins for rune-psychoscript when it is on the Stella line, else null.
function forkPsRev(rev) {
  return git(CLONE, "show", `${rev}:Cargo.toml`).match(/^psychoscript\s*=\s*\{[^\n]*github\.com\/1missthesun\/psychoscript[^\n]*\brev\s*=\s*"([0-9a-f]{40})"/m)?.[1] ?? null;
}

// PsychoScript merges before Rune does, so after a conflict there on a plain `merge` the Rune merge hasn't started yet:
// `--resume` would skip it.
const mergeAgain = () => (flag("--resume") ? "merge --resume" : "merge (not --resume: upstream Rune isn't merged yet)");

// Merges `from` into a local candidate of `line` (or reuses one that has it). Idempotent, so `merge --resume`
// calls it again after an agent resolved and committed a conflict there.
function psMergeInto(line, from, what) {
  const tip = git(PS_CLONE, "rev-parse", `origin/${line}`);
  if (psAncestor(from, tip)) return tip;
  const local = psRef(`refs/heads/${psCandidate(line)}`);
  if (local && psAncestor(tip, local) && psAncestor(from, local)) return local;
  git(PS_CLONE, "checkout", "--quiet", "-B", psCandidate(line), tip);
  const message = `Merge ${what} ${from.slice(0, 7)} into ${line} ${tip.slice(0, 7)}`;
  const m = gitOk(PS_CLONE, "merge", "--no-ff", "-m", message, from);
  if (m.code !== 0) {
    const files = gitOk(PS_CLONE, "diff", "--name-only", "--diff-filter=U").out;
    finish(3, `PsychoScript: ${message}: conflicts in ${files.split("\n").length} files (resolve in ${PS_CLONE} keeping Stella's VM changes (program bytes, prelude, GC) and upstream's, git add, git commit, then ${mergeAgain()}):\n  ${files.split("\n").join("\n  ")}`);
  }
  return git(PS_CLONE, "rev-parse", "HEAD");
}

// The PsychoScript line with all of upstream dev, and its web line: { line, target, web }.
function psPrepare() {
  psClone();
  const operation = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].find((marker) => existsSync(join(PS_CLONE, ".git", marker)));
  if (operation || git(PS_CLONE, "status", "--porcelain")) finish(3, `unfinished work in ${PS_CLONE} (${operation || "dirty tree"}): finish it (commit a resolved merge), then ${mergeAgain()}`);
  const line = git(PS_CLONE, "rev-parse", `origin/${PS_LINE}`);
  const target = psMergeInto(PS_LINE, git(PS_CLONE, "rev-parse", "upstream/dev"), "upstream dev");
  const web = psMergeInto(PS_WEB, target, PS_LINE);
  for (const [branch, sha] of [[PS_LINE, target], [PS_WEB, web]]) {
    if (sha === git(PS_CLONE, "rev-parse", `origin/${branch}`) || DRY) continue;
    git(PS_CLONE, "push", "--quiet", "--force", "origin", `${sha}:refs/heads/${psCandidate(branch)}`);
    say(`pushed PsychoScript ${psCandidate(branch)} ${sha.slice(0, 9)}`);
  }
  return { line, target, web };
}

// On the checked-out fork candidate: point the fork's PsychoScript pin at the line's target. True when it committed.
// rune-psychoscript embeds precompiled PsychoScript bytecode (src/*.psbc, upstream 0534fcaef). Upstream builds it with its own
// PsychoScript; the fork pins Stella's, whose bytecode format can differ, and then every Rune View fails to load ("Unsupported
// module bytecode format"). Rebuild it with the fork's pin after every merge or PsychoScript move (Dec 17 catch-up).
function psbcRefresh() {
  if (!existsSync(join(CLONE, "crates/rune-psychoscript/examples/regen_psbc.rs"))) return false;
  run("cargo", ["run", "-q", "-p", "rune-psychoscript", "--no-default-features", "--features", "compiler", "--example", "regen_psbc"], { cwd: CLONE, quiet: true });
  const files = ["prelude.psbc", "prelude_stripped.psbc", "no_compiler_smoke_init.psbc"].map((f) => `crates/rune-psychoscript/src/${f}`);
  if (!git(CLONE, "status", "--porcelain", "--", ...files)) return false;
  git(CLONE, "add", "--", ...files);
  git(CLONE, "commit", "--quiet", "-m", "rune-psychoscript: prelude bytecode rebuilt with Stella's PsychoScript pin");
  say("rebuilt rune-psychoscript's prelude bytecode for the fork's PsychoScript");
  return true;
}

function psBump(ps) {
  const cur = forkPsRev("HEAD");
  if (!cur || cur === ps.target) return false;
  if (!psAncestor(cur, ps.target)) finish(3, `the fork pins PsychoScript ${cur.slice(0, 9)}, which ${PS_LINE} ${ps.target.slice(0, 9)} doesn't contain: merge it into ${PS_LINE} first`);
  for (const file of ["Cargo.toml", "Cargo.lock"]) writeFileSync(join(CLONE, file), readFileSync(join(CLONE, file), "utf8").replaceAll(cur, ps.target));
  resolveLock(join(CLONE, "Cargo.toml"), CLONE);
  git(CLONE, "add", "Cargo.toml", "Cargo.lock");
  git(CLONE, "commit", "--quiet", "-m", `Stella PsychoScript ${ps.target.slice(0, 9)} for rune-psychoscript (one PsychoScript with Stella's Views; was ${cur.slice(0, 9)})`);
  say(`fork PsychoScript pin ${cur.slice(0, 9)} -> ${ps.target.slice(0, 9)}`);
  return true;
}

// The stella-web commit carrying PsychoScript `psRev`: its candidate when that has it, else the line.
function psWebFor(psRev) {
  for (const ref of [`origin/${psCandidate(PS_WEB)}`, `origin/${PS_WEB}`]) {
    const sha = psRef(ref);
    if (sha && psAncestor(psRev, sha)) return sha;
  }
  finish(3, `no ${PS_WEB} commit has PsychoScript ${psRev.slice(0, 9)}: merge it into ${PS_WEB} (merge --resume does)`);
}

// The vendored WebAssembly for `psRev`: null when the vendored build at `baseSha` was made from the same rust/ tree,
// else a folder with CI's build of it (psychoscript-web.yml), dispatching that build when it has none yet (exit 2).
function psWasm(psRev, baseSha) {
  const web = psWebFor(psRev);
  const tree = git(PS_CLONE, "rev-parse", `${web}:rust`);
  const source = gitOk(REPO, "show", `${baseSha}:${PS_WASM_DIR}/SOURCE`).out;
  if (source.match(/^rust-tree ([0-9a-f]{40})$/m)?.[1] === tree) return null;
  const name = `psychoscript-web-${web}`;
  const out = join(DIR, name);
  if (existsSync(join(out, "psychoscript_web_bg.wasm"))) return { web, dir: out };
  const runs = JSON.parse(run("gh", ["run", "list", "-R", "stella-sh/stella", "-w", "psychoscript-web.yml", "-L", "30", "--json", "databaseId,displayTitle,status,conclusion,url"], { quiet: true }).out)
    .filter((r) => r.displayTitle === `PsychoScript web build for ${web}`);
  const ok = runs.find((r) => r.conclusion === "success");
  if (ok) {
    rmSync(out, { recursive: true, force: true });
    run("gh", ["run", "download", String(ok.databaseId), "-R", "stella-sh/stella", "-n", name, "-D", out], { quiet: true });
    return { web, dir: out };
  }
  if (runs.some((r) => r.status !== "completed")) finish(2, `waiting on the PsychoScript web build for ${web.slice(0, 9)}`);
  if (runs[0]) finish(1, `the PsychoScript web build for ${web.slice(0, 9)} failed: ${runs[0].url}`);
  if (DRY) finish(2, `dry run: would dispatch psychoscript-web.yml for ${web.slice(0, 9)}`);
  run("gh", ["workflow", "run", "psychoscript-web.yml", "-R", "stella-sh/stella", "-f", `ps_ref=${web}`]);
  finish(2, `dispatched the PsychoScript web build for ${web.slice(0, 9)} (rust/ changed): run again when it has finished`);
}

function psWasmInto(wt, wasm) {
  const dir = join(wt, PS_WASM_DIR);
  // As vendored: wasm-bindgen's first-line types pragma gives way to the lint opt-out (psychoscript_web.d.ts is ours).
  const glue = readFileSync(join(wasm.dir, "psychoscript_web.js"), "utf8").replace(/^\/\* @ts-self-types=[^\n]*\*\/\n/, "/* eslint-disable */\n");
  const bindgen = readFileSync(join(wasm.dir, "SOURCE"), "utf8").match(/^wasm-bindgen (\S+)$/m)?.[1] ?? "";
  writeFileSync(join(dir, "psychoscript_web_bg.wasm"), readFileSync(join(wasm.dir, "psychoscript_web_bg.wasm")));
  writeFileSync(join(dir, "psychoscript_web.js"),
    `// wasm-bindgen ${bindgen} glue for psychoscript_web_bg.wasm, unchanged: built by PsychoScript's web/scripts/build-wasm.sh\n` +
    `// at 1missthesun/psychoscript ${wasm.web} (branch ${PS_WEB}) by psychoscript-web.yml. See README.md.\n` + glue);
  writeFileSync(join(dir, "SOURCE"), readFileSync(join(wasm.dir, "SOURCE")));
}

function psStatus() {
  psClone();
  const line = git(PS_CLONE, "rev-parse", `origin/${PS_LINE}`);
  const up = git(PS_CLONE, "rev-parse", "upstream/dev");
  return { line, upstream: up, behind: Number(git(PS_CLONE, "rev-list", "--count", `${line}..${up}`)) };
}
// Each vendor/<crate>.patch applied to the pristine crates.io crate must give vendor/<crate> exactly.
function vendorCheck(cwd) {
  const bad = [];
  const scratch = join(DIR, "vendor-check");
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const vendor = join(cwd, "vendor");
  // Rune dropped its last vendored crate on Dec 16 2026.
  for (const name of existsSync(vendor) ? readdirSync(vendor) : []) {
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
      `  Metal (on the Mac, in the fork clone): scripts/precompile-metal-shaders.sh (only while vm.loadavg < ~12)\n` +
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
  const ps = psPrepare();
  if (resume) {
    if (git(CLONE, "branch", "--show-current") !== CANDIDATE) finish(3, `merge --resume requires ${CANDIDATE} checked out in ${CLONE}`);
  } else {
    const pick = upstreamTarget(opt("--max") ? Number(opt("--max")) : undefined);
    const psPinned = forkPsRev(`origin/${LINE}`);
    if (!pick && (!psPinned || psPinned === ps.target)) finish(0, `fork ${LINE} already has upstream ${UPSTREAM_BRANCH} and PsychoScript ${ps.target.slice(0, 9)}`);
    git(CLONE, "checkout", "--quiet", "-B", CANDIDATE, `origin/${LINE}`);
    dropCheckFiles();
    if (!pick) {
      const line = git(CLONE, "rev-parse", "HEAD");
      writeFileSync(join(DIR, "merge-target"), `${line} ${line}\n`);
      say(`no new upstream Rune; PsychoScript ${psPinned.slice(0, 9)} -> ${ps.target.slice(0, 9)}`);
    } else {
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
  }
  psBump(ps);
  psbcRefresh();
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

// Re-resolve a manifest whose Rune rev moved. A new Rune can need a newer patch release of a crate the engine's lock
// pins (Dec 14: accesskit_android 0.10 wants accesskit_consumer ^0.39.3, the lock had 0.39.2): update just the crates
// cargo names, a few at most; the lock-drift check below still reports anything that moved.
function resolveLock(toml, cwd) {
  for (let i = 0; i < 6; i++) {
    const r = run("cargo", ["metadata", "--format-version", "1", "--manifest-path", toml], { cwd, ok: true, quiet: true });
    if (r.code === 0) return;
    // The second form: a git crate whose new rev carries another version than the lock names (PsychoScript 0.9 -> 0.10).
    const crate = r.err.match(/failed to select a version for `([^`]+)`/)?.[1] ?? r.err.match(/failed to select a version for the requirement `([^\s`]+)/)?.[1];
    if (!crate || i === 5) finish(1, `cargo metadata failed for ${toml}:\n${r.err.split("\n").slice(-25).join("\n")}`);
    say(`${toml}: cargo update -p ${crate} (the new Rune needs a newer ${crate})`);
    run("cargo", ["update", "--manifest-path", toml, "-p", crate], { cwd, quiet: true });
  }
}

// Registry packages in a Cargo.lock: name@version -> source.
function lockPackages(text) {
  const out = new Map();
  for (const block of text.split("\n[[package]]\n").slice(1)) {
    const name = block.match(/^name = "([^"]+)"/m)?.[1];
    const version = block.match(/^version = "([^"]+)"/m)?.[1];
    const source = block.match(/^source = "([^"]+)"/m)?.[1] ?? "path";
    // Rune's own crates and PsychoScript move with the pin on purpose (one PsychoScript: Views' and the sandbox's).
    if (name && !/^git\+https:\/\/github\.com\/(stella-sh\/rune|1missthesun\/psychoscript|anomalyco\/psychoscript)[?#.]/.test(source)) out.set(`${name}@${version}`, source);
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
  // An --adapt for a branch remakes its pin, even one already at this rev.
  const adapted = (p) => args.some((a, i) => args[i - 1] === "--adapt" && a.startsWith(`${p.branch}=`));
  const stale = pending.filter((p) => !p.ready || adapted(p));
  if (!stale.length) return say(`no pins to prepare for ${rev.slice(0, 9)}`);
  const psRev = forkPsRev(rev);
  if (psRev) psClone();
  const wasmFiles = ["psychoscript_web_bg.wasm", "psychoscript_web.js", "SOURCE"].map((f) => `${PS_WASM_DIR}/${f}`);
  const drift = [];
  const prepared = [];
  for (const p of stale) {
    // The auto branch is replaceable only when it is just our generated pin. Don't
    // discard an agent's subsequent build fixes when refreshing a stale branch.
    const files = p.engines.flatMap((e) => [`${e}/Cargo.toml`, `${e}/Cargo.lock`]);
    const crates = new Set(); // the engines' own path crates that pin Rune too (engine/webgl)
    // Source changes the new Rune needs in Stella (a renamed API, a dropped dependency) ride in front of the pin as
    // commits with an "Rune-Pin-Adaptation:" trailer: named with --adapt <pin branch>=<commit>, and kept on every re-pin.
    const adaptations = [];
    if (p.sha && p.sha !== p.fork) {
      const commits = git(REPO, "rev-list", "--reverse", `${p.fork}..${p.sha}`).split("\n");
      const manual = commits.filter((c) => {
        const body = git(REPO, "log", "-1", "--format=%B", c);
        if (ADAPTATION.test(body)) return !adaptations.push(c);
        const changed = git(REPO, "diff", "--name-only", `${c}^`, c).split("\n");
        return !/^Rune: pin [a-f0-9]+ \(daily upstream catch-up,/.test(body) || changed.some((f) => !files.includes(f) && !wasmFiles.includes(f) && !p.engines.some((e) => f.startsWith(`${e}/`) && f.endsWith("/Cargo.toml")));
      });
      if (manual.length) {
        finish(3, `${p.branch} contains manual changes (${manual.map((c) => c.slice(0, 9)).join(", ")}): rebase it on ${p.base} and pin ${rev.slice(0, 9)} without dropping those changes`);
      }
    }
    const given = args.flatMap((a, i) => (args[i - 1] === "--adapt" && a.startsWith(`${p.branch}=`) ? [a.slice(p.branch.length + 1)] : []));
    if (given.length) adaptations.splice(0, adaptations.length, ...given.map((c) => git(REPO, "rev-parse", "--verify", `${c}^{commit}`)));
    for (const c of adaptations) if (!ADAPTATION.test(git(REPO, "log", "-1", "--format=%B", c))) finish(3, `${c.slice(0, 9)} has no Rune-Pin-Adaptation trailer`);
    // Views' WebAssembly build of the same PsychoScript (CI builds it when rust/ changed; may exit 2 while it runs).
    const wasm = psRev && gitOk(REPO, "cat-file", "-e", `${p.baseSha}:${PS_WASM_DIR}/psychoscript_web_bg.wasm`).code === 0 ? psWasm(psRev, p.baseSha) : null;
    const sha = inCheckout(p.baseSha, (wt) => {
      for (const c of adaptations) {
        if (gitOk(wt, "cherry-pick", "--allow-empty", c).code !== 0) {
          finish(3, `${p.branch}: adaptation ${c.slice(0, 9)} no longer applies on ${p.base} ${p.baseSha.slice(0, 9)}: rebase it and pass --adapt ${p.branch}=<commit>`);
        }
        say(`${p.branch}: carries ${git(REPO, "log", "-1", "--format=%h %s", c)}`);
      }
      for (const engine of p.engines) {
        const old = pinnedRev(p.baseSha, engine);
        const toml = join(wt, engine, "Cargo.toml");
        const lock = join(wt, engine, "Cargo.lock");
        const tomlText = readFileSync(toml, "utf8");
        const before = readFileSync(lock, "utf8");
        const psOld = tomlText.match(PS_DEP)?.[2];
        const movePs = psRev && psOld && psOld !== psRev;
        if (old === rev && !movePs) continue;
        if (movePs && !psAncestor(psOld, psRev)) finish(3, `${p.base} ${engine} pins PsychoScript ${psOld.slice(0, 9)}, which ${PS_LINE} ${psRev.slice(0, 9)} doesn't contain: merge it into ${PS_LINE} first`);
        const swap = (text) => (movePs ? text.replaceAll(old, rev).replaceAll(psOld, psRev) : text.replaceAll(old, rev));
        writeFileSync(toml, swap(tomlText));
        for (const f of gitOk(wt, "grep", "-l", "-e", old, ...(movePs ? ["-e", psOld] : []), "--", `${engine}/**/Cargo.toml`).out.split("\n").filter(Boolean)) {
          if (f === `${engine}/Cargo.toml`) continue;
          writeFileSync(join(wt, f), swap(readFileSync(join(wt, f), "utf8")));
          crates.add(f);
        }
        writeFileSync(lock, swap(before));
        resolveLock(toml, join(wt, engine));
        const a = lockPackages(before), b = lockPackages(readFileSync(lock, "utf8"));
        const removed = [...a.keys()].filter((k) => !b.has(k)), added = [...b.keys()].filter((k) => !a.has(k));
        if (removed.length) drift.push(`${p.branch} ${engine}: lock dropped ${removed.join(", ")}${added.length ? `; added ${added.join(", ")}` : ""}`);
        else if (added.length) say(`${p.branch} ${engine}: lock adds ${added.join(", ")}`);
        if (movePs) say(`${p.branch} ${engine}: PsychoScript ${psOld.slice(0, 9)} -> ${psRev.slice(0, 9)}`);
      }
      if (wasm) psWasmInto(wt, wasm);
      git(wt, "add", "--", ...files, ...crates, ...(wasm ? wasmFiles : []));
      git(wt, "commit", "--quiet", "-m", `Rune: pin ${rev.slice(0, 9)} (daily upstream catch-up, fork ${CANDIDATE})${psRev ? `, PsychoScript ${psRev.slice(0, 9)}` : ""}`);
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

// The type-checks' build files (6 GB after two nights): starting without them costs nothing measurable (cold 26-32 s
// each, warm 43-46 s), so none are kept once a round has landed, nor when one that never landed is followed by another.
function dropCheckFiles() {
  if (DRY) return;
  for (const name of ["linux-check", "windows-check", "android-check"]) rmSync(join(DIR, name, "target"), { recursive: true, force: true });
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
  // The PsychoScript lines move with the fork line that pins them (fast-forward only).
  const psRev = forkPsRev(rev);
  if (psRev) {
    psClone();
    for (const [branch, sha] of [[PS_LINE, psRev], [PS_WEB, psWebFor(psRev)]]) {
      const tip = git(PS_CLONE, "rev-parse", `origin/${branch}`);
      if (tip === sha || psAncestor(sha, tip)) continue;
      if (!psAncestor(tip, sha)) finish(3, `PsychoScript ${branch} ${tip.slice(0, 9)} moved off ${sha.slice(0, 9)}: merge it in before landing`);
      if (!DRY) git(PS_CLONE, "push", "--quiet", "origin", `${sha}:refs/heads/${branch}`);
      say(`${DRY ? "dry run: " : ""}PsychoScript ${branch} -> ${sha.slice(0, 9)}`);
    }
  }
  for (const p of pending) {
    inCheckout(p.sha, (cwd) => pushGatedPin({ cwd, branch: p.base, base: p.baseSha, sha: p.sha, dryRun: DRY }));
    say(`${p.base}: ${DRY ? "dry run: not pushing" : "pushed"} pin ${rev.slice(0, 9)}`);
  }
  if (!DRY) {
    const after = status();
    if (after.line !== rev || after.pins.some((p) => p.rev !== rev)) finish(3, `landing incomplete: check the fork and pins at ${rev.slice(0, 9)}`);
    say(`verified fork and pins at ${rev.slice(0, 9)}`);
    dropCheckFiles();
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
  const psDue = s.ps.pinned && (s.ps.behind > 0 || s.ps.pinned !== s.ps.line);
  if (!s.behindFirstParent && !psDue) finish(0, "nothing to merge");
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

// `health`: local files only (no network, no git fetch), for the frequent "Rune catch-up health" watch. A run that
// stopped for help, a follower that went quiet, an unfinished merge nobody touches, or a pushed candidate with no
// follower: each is a finding until someone handles it (the watch raises it again every 2 h while it stays).
const STALL_MS = 90 * 60 * 1000;
function health() {
  const file = join(DIR, "tick.json");
  const log = join(DIR, "tick.log");
  const codeFile = join(DIR, "tick.code");
  const mtime = (p) => (existsSync(p) ? statSync(p).mtimeMs : 0);
  const now = Date.now();
  const mins = (ms) => Math.round(ms / 60000);
  const tail = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-40).join("\n") : "");
  const out = (status, finding) => say(JSON.stringify({ status, ...(finding ? { finding } : {}) }));
  if (existsSync(HOLD)) {
    const h = JSON.parse(readFileSync(HOLD, "utf8"));
    if (now < h.until) return out("held");
  }
  const st = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const code = existsSync(codeFile) ? Number(readFileSync(codeFile, "utf8").trim()) : st?.code;
  if (st && code === undefined) {
    let alive = false;
    try { process.kill(st.pid, 0); alive = true; } catch {}
    if (alive) {
      const quiet = now - mtime(log);
      return quiet > 40 * 60 * 1000 ? out("stuck", `Rune catch-up follower (pid ${st.pid}) has written nothing to ${log} for ${mins(quiet)} min (it ticks every 10 min): find what it waits on.\n${tail()}`) : out("running");
    }
  }
  if (code === 1 || code === 3) {
    return out("needs-help", `Rune catch-up run exited ${code} (${code === 3 ? "needs an agent: conflicts, lock drift or a shader regen" : "failed or red"}):\n${tail()}`);
  }
  // Nothing running: work left with nobody on it.
  const touched = Math.max(mtime(join(CLONE, ".git", "index")), mtime(log), mtime(file), mtime(join(DIR, "merge-target")));
  const idle = now - touched;
  if (idle < STALL_MS) return out("ok");
  const merging = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].find((m) => existsSync(join(CLONE, ".git", m)));
  if (merging) return out("stalled", `An unfinished ${merging === "MERGE_HEAD" ? "merge" : "cherry-pick"} sits in ${CLONE}, untouched for ${mins(idle)} min, and no catch-up run is going: resolve it and \`merge --resume\`, as the notes say.\n${tail()}`);
  const ref = (r) => gitOk(CLONE, "rev-parse", "--verify", "--quiet", r).out;
  const cand = ref(`refs/remotes/origin/${CANDIDATE}`), line = ref(`refs/remotes/origin/${LINE}`);
  if (cand && line && cand !== line && ancestor(line, cand)) {
    return out("stalled", `Candidate ${CANDIDATE} ${cand.slice(0, 9)} is pushed but hasn't landed, and nothing has followed it for ${mins(idle)} min (last run exit ${code ?? "none"}): run \`watch --clear\` to follow it to landing, or fix what stops it.\n${tail()}`);
  }
  out("ok");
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
    case "health": health(); break;
    case "status": { const s = status(); if (flag("--json")) say(JSON.stringify(s, null, 2)); else printStatus(s); break; }
    case "merge": merge(); break;
    case "pin": pin(plan(status(), opt("--rev"))); break;
    case "gate": gate(plan(status()), !flag("--no-dispatch")); break;
    case "land": { const target = plan(status()); gate(target, false); land(target); break; }
    case "tick": tick(); break;
    case "follow": if (DRY) finish(0, "dry run: use tick --dry-run"); await follow(); break;
    case "hold": hold(); break;
    default: finish(1, `unknown command ${cmd} (status | merge | pin | gate | land | tick | follow | watch | health | hold)`);
  }
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}