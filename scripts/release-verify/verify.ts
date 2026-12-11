#!/usr/bin/env bun
// Release verification: the paths users really take, on real installs, before a release is promoted.
//
//   bun scripts/release-verify/verify.ts [--candidate staged|<commit>] [--candidate-git <bare repo>] [--unsigned]
//       [--known-good <release n|commit>] [--jump-back 3] [--legs fresh,jump,rollback,fetch,old-reader]
//       [--aged-git <.git>] [--aged-data <dir>] [--launcher <file>] [--out <proof dir>] [--work <dir>] [--keep]
//
// Contract (other tooling builds on it; keep it stable, extend it additively):
// - Exit 0 = every leg run passed; 1 = some leg failed (the release must not be promoted); 2 = the verifier couldn't run.
// - <out>/summary.json: { verdict: "pass"|"fail"|"error", candidate: {commit, release, source, signed}, startedAt,
//   finishedAt, host, legs: [{ leg, ok, skipped?, why?, secs, steps: [{ step, ok, detail, at }], proof: string[] }] }.
//   <out>/summary.md says the same for people; each leg's logs and screenshots are in <out>/<leg>/.
// - The last stdout line is `RELEASE-VERIFY <PASS|FAIL|ERROR> <out>/summary.json`.
//
// Legs (README.md beside this file says what each guarantees and its limits):
//   fresh      a first install from the candidate's app bundle, nothing pre-installed (the bundle-first launcher path,
//              hydration after start), boots to a Starter AI reply, then again after a cold relaunch.
//   jump       an install of the release three back (its own published, signed bundle) takes the candidate through
//              the real update path (launch sync, prepare, apply, restart), keeps its chat and answers in it.
//   rollback   on an AGED install (a real long-lived checkout .git + data dir, copied), the known-good release takes the
//              candidate, the candidate answers in a chat and is then killed twice before it is known-good, the launcher
//              rolls back, and the known-good release must open that chat and answer in it (now and after a relaunch).
//   fetch      fetches the candidate from REAL Cloudflare Artifacts (the staged ref, read-only) into copies of a real
//              install's .git, exactly as installs on the previous code and on the candidate's code do.
//   old-reader G1's storage check (scripts/storage-formats/old-reader-check.ts in the candidate's source): releases the
//              launcher may roll back to must read every store the candidate writes.
//
// Linux only (this host, omarchy by default). Everything runs on copies in --work (default /var/tmp/stella-rv/<id>):
// installs are jailed (bwrap: /home and /run/user hidden), so the user's own Stella, ~/.stella, session and keyring
// are out of reach; the aged install is a reflink copy, deleted afterwards.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyAgedData, storesIn, swapInAgedGit } from "./lib/aged.ts";
import { Install, must, sh, sleep, startDisplay, stopDisplay, type Display } from "./lib/rig.ts";
import { startStandIn, type StandIn } from "./lib/standin.ts";
import { authEnv, bootstrap, makeServed, NOTES, refOf, releaseBack, releases, resolveRelease, routeInstall, serveRune, syncMirror, type Release, type Served } from "./lib/upstream.ts";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "../..");
const args = process.argv.slice(2);
const opt = (name: string, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : fallback;
};
const has = (name: string) => args.includes(`--${name}`);
if (has("help")) {
  console.log(readFileSync(new URL(import.meta.url).pathname, "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
  process.exit(0);
}
if (process.platform !== "linux") {
  console.log("RELEASE-VERIFY ERROR (Linux only: run it on omarchy)");
  process.exit(2);
}

const ALL_LEGS = ["fresh", "jump", "rollback", "fetch", "old-reader"] as const;
type LegName = (typeof ALL_LEGS)[number];
const legs = (opt("legs", ALL_LEGS.join(",")).split(",").map((s) => s.trim()).filter(Boolean)) as LegName[];
for (const l of legs) if (!ALL_LEGS.includes(l)) { console.log(`unknown leg ${l}`); process.exit(2); }
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.resolve(opt("out", path.join(os.homedir(), ".stella/outputs/release-verify", stamp)));
const BASE = "/var/tmp/stella-rv";
const WORK = path.resolve(opt("work", path.join(BASE, `run-${stamp}-${process.pid}`)));
const MIRROR = path.join(BASE, "mirror.git");
const ARTIFACTS_PROD = "https://f34b91c9c7dc22f0aef0ba855a9f026f.artifacts.cloudflare.net/git/stella-app-prod/upstream.git";
const DL = "https://dl.stella.sh/app-bundles/stella-app-prod";
mkdirSync(OUT, { recursive: true });
mkdirSync(WORK, { recursive: true });
const LOG = path.join(OUT, "verify.log");
const log = (s: string) => {
  const line = `${new Date().toISOString()} ${s}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
};

type Step = { step: string; ok: boolean; detail: string; at: string };
type Leg = { leg: LegName; ok: boolean; skipped?: string; why?: string; secs: number; steps: Step[]; proof: string[] };
const results: Leg[] = [];

class LegRun {
  steps: Step[] = [];
  proof: string[] = [];
  t0 = Date.now();
  dir: string;
  constructor(readonly leg: LegName) {
    this.dir = path.join(OUT, leg);
    mkdirSync(this.dir, { recursive: true });
  }
  pass(step: string, detail = "") {
    this.steps.push({ step, ok: true, detail, at: new Date().toISOString() });
    log(`[${this.leg}] ok   ${step}${detail ? ` — ${detail}` : ""}`);
  }
  note(step: string, detail: string) {
    this.steps.push({ step, ok: true, detail, at: new Date().toISOString() });
    log(`[${this.leg}] note ${step} — ${detail}`);
  }
  fail(step: string, detail: string): never {
    this.steps.push({ step, ok: false, detail, at: new Date().toISOString() });
    log(`[${this.leg}] FAIL ${step} — ${detail}`);
    throw new LegFailed(`${step}: ${detail}`);
  }
  check(cond: unknown, step: string, detail: string, failDetail?: string) {
    if (cond) this.pass(step, detail);
    else this.fail(step, failDetail ?? detail);
  }
}
class LegFailed extends Error {}

// ── shared setup ──
let display: Display | undefined;
let standin: StandIn | undefined;
const installs: Install[] = [];
let nextPort = 47800 + (process.pid % 100) * 10;
const port = () => nextPort++;

async function launcherBinary() {
  const given = opt("launcher");
  if (given) return path.resolve(given);
  const file = path.join(WORK, "stella-launcher");
  must("curl", ["-fsSL", "--retry", "3", "-o", file, "https://dl.stella.sh/launcher/stable/stella-launcher-linux-x64"]);
  must("chmod", ["+x", file]);
  return file;
}

let liveTip = "";
type Candidate = { commit: string; release: string; major: number; source: string; git: string; signed: boolean; staged: boolean };

function trailer(git: string, commit: string, key: string) {
  return sh("git", ["--git-dir", git, "log", "-1", `--format=%(trailers:key=${key},valueonly,separator=)`, commit]).stdout.trim();
}

/** Where an install of `commit` gets its first app bundle: the release's own published (signed) manifest, or for an
 *  unsigned run the same manifest without its release signature, served locally. */
async function manifestFor(commit: string, signed: boolean, name: string): Promise<string> {
  const real = `${DL}/${commit}/app-bundle.json`;
  const r = await fetch(`${real}?nc=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
  if (r.status !== 200) throw new Error(`no published app bundle manifest for ${commit.slice(0, 12)} (${r.status})`);
  if (signed) return real;
  const m = (await r.json()) as Record<string, unknown>;
  delete m.release;
  writeFileSync(path.join(standin!.files, `${name}.json`), JSON.stringify(m, null, 2));
  return `${standin!.url}/rv/files/${name}.json`;
}

/** The candidate's own linux-x64 bundle: its published staged catalog when there is one, else built here from the
 *  candidate commit with the release's own builder (publish-app-bundle.mjs build --out), served locally. */
async function candidateManifest(c: Candidate, run: LegRun): Promise<string> {
  if (c.signed && !has("build-bundle")) {
    const real = `${DL}/${c.commit}/app-bundle.json`;
    const r = await fetch(`${real}?nc=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
    if (r.status === 200) {
      const m = (await r.json()) as { platforms?: Record<string, unknown> };
      if (m.platforms?.["linux-x64"]) {
        run.note("candidate bundle", `published catalog ${real}`);
        return real;
      }
    }
    run.note("candidate bundle", `no published linux-x64 bundle for ${c.commit.slice(0, 12)} yet; building it here`);
  }
  const out = path.join(WORK, "bundles");
  const entryFile = path.join(out, c.commit, "app-linux-x64.json");
  if (!existsSync(entryFile)) {
    const t0 = Date.now();
    const env = { ...process.env };
    for (const k of ["CLOUDFLARE_API_TOKEN", "NODE_ENV", "STELLA_APP_RELEASE_SIGNING_KEY"]) delete env[k];
    const r = sh("node", ["scripts/publish-app-bundle.mjs", "build", "--namespace", "stella-app-rvtest", "--branch", "rune", "--commit", c.commit, "--source", `file://${c.git}`, "--backend", "https://stella-v2-cloud-builder-prod.fromyou.workers.dev", "--out", out], { cwd: REPO, env, timeoutMs: 30 * 60_000 });
    writeFileSync(path.join(run.dir, "bundle-build.log"), r.stdout + r.stderr);
    if (r.code !== 0 || !existsSync(entryFile)) run.fail("candidate bundle", `publish-app-bundle.mjs build failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
    run.pass("candidate bundle", `built linux-x64 bundle in ${((Date.now() - t0) / 1000).toFixed(0)}s (${/a fresh install boots from it[^\n]*/.exec(r.stdout + r.stderr)?.[0] ?? "built"})`);
  }
  const entry = JSON.parse(readFileSync(entryFile, "utf8")) as Record<string, unknown>;
  const file = String(entry.file);
  mkdirSync(path.join(standin!.files, c.commit), { recursive: true });
  const served = path.join(standin!.files, c.commit, file);
  if (!existsSync(served)) copyFileSync(path.join(out, c.commit, file), served);
  const manifest = { format: 1, commit: c.commit, platforms: { "linux-x64": { ...entry, url: `${standin!.url}/rv/files/${c.commit}/${file}` } } };
  writeFileSync(path.join(standin!.files, `candidate-${c.commit.slice(0, 12)}.json`), JSON.stringify(manifest, null, 2));
  return `${standin!.url}/rv/files/candidate-${c.commit.slice(0, 12)}.json`;
}

function served(name: string, rune: string, c: Candidate): Served {
  return makeServed(MIRROR, path.join(WORK, `${name}-upstream.git`), rune, c.signed, c.git === MIRROR ? [] : [c.git]);
}

function newInstall(name: string, launcher: string, extraEnv: Record<string, string> = {}) {
  const inst = new Install({ dir: path.join(WORK, name), launcher, display: display!, ctlPort: port(), bootstrapUrl: `${standin!.url}/api/app-source/bootstrap`, env: extraEnv });
  installs.push(inst);
  return inst;
}

const START_FAIL = [/Cannot find module/, /launcher: failure:/, /recovery: /, /hydrate: failed/];

async function bootAndTurn(run: LegRun, inst: Install, label: string, prompt: string, opts: { from?: number; hydrate?: boolean; firstRun?: boolean } = {}) {
  const from = opts.from ?? 0;
  const ready = await inst.waitLog(/supervisor: ready/, 8 * 60_000, from, START_FAIL);
  if (!ready.ok) {
    const cause = appLogLines(inst, /Cannot find (module|package)|^error:|Error: |panicked/, 3);
    run.fail(`${label}: starts`, `${ready.why ?? "no ready"}${cause.length ? ` — ${cause.join(" | ")}` : ""}`);
  }
  run.pass(`${label}: starts`, ready.line!.slice(0, 120));
  if (opts.hydrate) {
    const h = await inst.waitLog(/hydrate: done/, 8 * 60_000, from, [/hydrate: failed/, /Cannot find module/]);
    if (!h.ok) run.fail(`${label}: hydrates`, h.why ?? "");
    run.pass(`${label}: hydrates`, h.line!.slice(25, 120));
  }
  if (!(await inst.waitCtl(120_000))) run.fail(`${label}: window`, "the control port never answered (no window)");
  const onboard = await inst.onboard();
  const t = await inst.turn(prompt);
  const shot = await inst.shot(path.join(run.dir, `${label.replace(/[^a-z0-9]+/gi, "-")}.png`));
  if (shot) run.proof.push(path.relative(OUT, shot));
  if (!t.ok) {
    // The app's own words for why, when it logged them (e.g. #103→#101: "Document 2 (pi.live) has newer version 4 than 3").
    const cause = [...new Set(appLogLines(inst, /has newer version|Failed to start local agent chat|Cannot find module|could not be read/, 200).map((l) => l.replace(/^.*?(error:|›|\] )\s*/, "").trim()))].slice(-2);
    run.fail(`${label}: answers`, `${t.why}${cause.length ? `; app: ${cause.join(" | ").slice(0, 300)}` : ""}; screen: ${(t.tail ?? []).join(" / ").slice(0, 400)}`);
  }
  run.pass(`${label}: answers`, `Starter replied "${t.reply}" in ${t.secs?.toFixed(1)}s${onboard === "tapped Start chatting" ? " (after onboarding)" : ""}`);
}

async function waitFor(cond: () => boolean, timeoutMs: number, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(everyMs);
  }
  return cond();
}

async function waitKnownGood(run: LegRun, inst: Install, commit: string, label: string, timeoutMs = 4 * 60_000) {
  const ok = await waitFor(() => inst.knownGood() === commit, timeoutMs);
  run.check(ok, `${label}: known-good`, `refs/stella/known-good = ${commit.slice(0, 12)}`, `known-good stayed ${inst.knownGood().slice(0, 12) || "unset"} (want ${commit.slice(0, 12)})`);
}

/** Moves an install to the candidate the way a person meets a release: it's published, they open Stella. */
async function takeCandidate(run: LegRun, inst: Install, s: Served, c: Candidate, label: string, env: Record<string, string> = {}) {
  serveRune(s, c.commit);
  // Installs fetch when prod's release channel names a version they don't track (onPublished/syncFork in
  // app-source-service.ts). Until the promote, the channel still names the live release, so an install that tracks
  // exactly that would never look: drop its tracked upstream ref, as the promote's notice would make it look.
  const tracked = inst.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/stella-upstream/"]).stdout.trim().split("\n").filter(Boolean);
  if (liveTip && tracked.some((l) => l.endsWith(` ${liveTip}`))) {
    for (const l of tracked) inst.git(["update-ref", "-d", l.split(" ")[0]!]);
    run.note(`${label}: release notice`, `the install tracks the live release ${liveTip.slice(0, 12)}, which prod's channel still announces before the promote; its tracked upstream ref is dropped so the launch sync fetches, as after the promote`);
  }
  const from = inst.logSize();
  inst.start(env);
  const t0 = Date.now();
  const moved = await waitFor(() => inst.head() === c.commit, 10 * 60_000);
  if (!moved) run.fail(`${label}: takes the candidate`, `HEAD stayed ${inst.head().slice(0, 12)} for 10 min; launcher: ${inst.logSince(from).split("\n").filter((l) => /update|release|recovery|refus/i.test(l)).slice(-4).join(" | ") || "nothing on updates"}; app: ${appLogLines(inst, /app-source\.(prepared|update-wait|auto-update|apply|refus|data-)/, 4).map((l) => l.slice(0, 200)).join(" | ") || "nothing on updates"}`);
  run.pass(`${label}: takes the candidate`, `HEAD = ${c.commit.slice(0, 12)} ${((Date.now() - t0) / 1000).toFixed(0)}s after the launch`);
  // A restart-class update moves HEAD and then asks the launcher for a relaunch (exit 75); an in-place one swaps without
  // a relaunch; a launcher that moved HEAD before starting Stella starts the candidate directly. Give a relaunch time to
  // show, then count readiness from the last relaunch (or from the launch).
  await sleep(45_000);
  return { from, readyFrom: offsetOfLast(inst, from, /relaunch requested/) ?? from };
}

/** Byte offset in the launcher log of the last line after `from` matching `re`. */
function offsetOfLast(inst: Install, from: number, re: RegExp): number | undefined {
  const text = inst.logSince(from);
  const lines = text.split("\n");
  let at: number | undefined;
  let pos = 0;
  for (const line of lines) {
    if (re.test(line)) at = from + Buffer.byteLength(text.slice(0, pos));
    pos += line.length + 1;
  }
  return at;
}

function appLogLines(inst: Install, re: RegExp, limit = 40) {
  const hits: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d)) {
      const p = path.join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(log|txt)$/.test(n) && st.size < 64 * 1024 * 1024) for (const l of readFileSync(p, "utf8").split("\n")) if (re.test(l)) hits.push(l.slice(0, 300));
    }
  };
  walk(path.dirname(inst.launcherLog));
  walk(path.join(inst.data, "logs"));
  return hits.filter((l) => !/launcher\.log/.test(l)).slice(-limit);
}

function keepLogs(run: LegRun, inst: Install, tag: string) {
  const dest = path.join(run.dir, tag);
  mkdirSync(dest, { recursive: true });
  const rootLogs = path.dirname(inst.launcherLog);
  if (existsSync(rootLogs)) try { cpSync(rootLogs, path.join(dest, "root-logs"), { recursive: true, filter: (src) => { try { return statSync(src).isDirectory() || statSync(src).size < 32 * 1024 * 1024; } catch { return false; } } }); } catch {}
  if (existsSync(inst.launcherLog)) copyFileSync(inst.launcherLog, path.join(dest, "launcher.log"));
  if (existsSync(inst.run)) for (const f of readdirSync(inst.run).filter((n) => n.startsWith("out-"))) copyFileSync(path.join(inst.run, f), path.join(dest, f));
  const logs = path.join(inst.data, "logs");
  if (existsSync(logs)) {
    try { cpSync(logs, path.join(dest, "app-logs"), { recursive: true, filter: (src) => { try { return statSync(src).isDirectory() || statSync(src).size < 32 * 1024 * 1024; } catch { return false; } } }); } catch {}
  }
  run.proof.push(path.relative(OUT, dest));
}

// ── legs ──

async function legFresh(c: Candidate, launcher: string) {
  const run = new LegRun("fresh");
  const inst = newInstall("fresh", launcher);
  try {
    const s = served("fresh", c.commit, c);
    routeInstall(inst.home, ARTIFACTS_PROD, s);
    standin!.setManifest(await candidateManifest(c, run));
    inst.start();
    await bootAndTurn(run, inst, "first boot", "Reply with exactly the word ok and nothing else. (rv-a1)", { hydrate: true, firstRun: true });
    run.check(inst.head() === c.commit, "first boot: version", `HEAD = candidate ${c.commit.slice(0, 12)}`, `HEAD = ${inst.head().slice(0, 12)}`);
    // Since #100: the first window must come from the bundle's UI boot file, not a build (a miss is a long blank window).
    const boot = appLogLines(inst, /\[ui\] boot |\[ui\] first load failed/, 3);
    run.check(boot.length && /\(boot file\)/.test(boot[0]!), "first boot: UI from the boot file", boot[0]?.slice(0, 160) ?? "", boot.length ? boot.join(" | ").slice(0, 400) : "no [ui] boot line in the app's logs");
    const missing = appLogLines(inst, /Cannot find module|Cannot find package/, 5);
    run.check(!missing.length, "first boot: modules", "no missing module before or after hydration", missing.join(" | "));
    await inst.stop();
    const from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, "cold relaunch", "Reply with exactly the word ok and nothing else. (rv-a2)", { from });
    run.check(await inst.shows("rv-a1"), "cold relaunch: chat kept", "the first boot's chat is open with its turn");
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

async function freshInstallOf(run: LegRun, inst: Install, rel: Release, c: Candidate, label: string, s: Served, prompt: string) {
  routeInstall(inst.home, ARTIFACTS_PROD, s);
  standin!.setManifest(await manifestFor(rel.commit, c.signed, `release-${rel.n}`));
  inst.start();
  await bootAndTurn(run, inst, label, prompt, { hydrate: true, firstRun: true });
  run.check(inst.head() === rel.commit, `${label}: version`, `HEAD = #${rel.n} ${rel.commit.slice(0, 12)}`, `HEAD = ${inst.head().slice(0, 12)}, not #${rel.n}`);
  await waitKnownGood(run, inst, rel.commit, label);
}

async function legJump(c: Candidate, launcher: string, list: Release[]) {
  const run = new LegRun("jump");
  const inst = newInstall("jump", launcher);
  try {
    const back = Number(opt("jump-back", "3"));
    const from = opt("jump-from") ? resolveRelease(list, opt("jump-from")) : releaseBack(list, c.major, back);
    if (!from) run.fail("release three back", `no published release ${c.major - back} on rune`);
    run.note("route", `#${from!.n} (${from!.commit.slice(0, 12)}, ${from!.date.slice(0, 10)}) → candidate #${c.release} ${c.commit.slice(0, 12)}`);
    const s = served("jump", from!.commit, c);
    await freshInstallOf(run, inst, from!, c, `#${from!.n} install`, s, "Reply with exactly the word ok and nothing else. (rv-b1)");
    await inst.stop();
    const { readyFrom } = await takeCandidate(run, inst, s, c, "update");
    await bootAndTurn(run, inst, "candidate after the jump", "Reply with exactly the word ok and nothing else. (rv-b2)", { from: readyFrom });
    run.check(await inst.shows("rv-b1"), "candidate after the jump: chat kept", `the chat from #${from!.n} is open with its turn`);
    const applied = appLogLines(inst, /app-source\.(applied|apply-build-failed|prepare-failed|runtime-taken-back)|update-outcome/, 6);
    if (applied.length) run.note("update path", applied.map((l) => l.slice(0, 140)).join(" | "));
    await waitKnownGood(run, inst, c.commit, "candidate after the jump");
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

async function legRollback(c: Candidate, launcher: string, list: Release[]) {
  const run = new LegRun("rollback");
  const inst = newInstall("rollback", launcher);
  try {
    const kg = opt("known-good") ? resolveRelease(list, opt("known-good")) : list.find((r) => r.commit !== c.commit && sh("git", ["--git-dir", c.git, "merge-base", "--is-ancestor", r.commit, c.commit]).code === 0);
    if (!kg) run.fail("known-good release", "none found before the candidate");
    const agedGit = path.resolve(opt("aged-git", path.join(os.homedir(), ".local/share/stella/app/.git")));
    const agedData = path.resolve(opt("aged-data", path.join(os.homedir(), ".stella")));
    if (!existsSync(agedGit) || !existsSync(agedData)) run.fail("aged install", `missing ${agedGit} or ${agedData}`);
    run.note("route", `aged install (${agedGit}, ${agedData}) on #${kg!.n} ${kg!.commit.slice(0, 12)} → candidate #${c.release} ${c.commit.slice(0, 12)} → killed before known-good → back to #${kg!.n}`);
    const s = served("rollback", kg!.commit, c);
    await freshInstallOf(run, inst, kg!, c, `#${kg!.n} install`, s, "Reply with exactly the word ok and nothing else. (rv-c0)");
    await inst.stop();
    // Make it an aged install: the real install's .git and data dir (copies) under this launcher root.
    const aged = swapInAgedGit(inst.app, agedGit, kg!.commit, log);
    run.check(!aged.dirty, "aged install: checkout", `${aged.refs} refs, ${aged.commits} commits, own commits kept in history (${aged.ownCommits} beyond #${kg!.n})`, `the aged checkout isn't clean on #${kg!.n}: ${aged.dirty.slice(0, 300)}`);
    copyAgedData(agedData, inst.data, log);
    const stores = storesIn(inst.data);
    run.pass("aged install: data", `${stores.length} agent store(s): ${stores.map((s2) => `${s2.name.slice(0, 14)}… ${(s2.bytes / 1e6).toFixed(0)} MB`).join(", ")}`);
    let from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, `#${kg!.n} on aged data`, "Reply with exactly the word ok and nothing else. (rv-c1)", { from });
    await inst.stop();
    // The candidate arrives; the stable window is widened only so this script's own pace never decides the outcome.
    const { readyFrom } = await takeCandidate(run, inst, s, c, "update", { STELLA_LAUNCHER_STABLE_SECONDS: "900" });
    await bootAndTurn(run, inst, "candidate on aged data", "Reply with exactly the word ok and nothing else. (rv-c2)", { from: readyFrom });
    run.check(await inst.shows("rv-c1"), "candidate on aged data: chat kept", "the known-good release's chat is open in the candidate");
    // G1's storage probation (scripts/storage-formats): what the candidate held back for the known-good release.
    const probation = appLogLines(inst, /\[storage-formats\]|memory_layout\.(held|migrated|rules_compat_folded)|app-source\.data-step|data-newer/, 8);
    if (probation.length) run.note("candidate: storage probation", probation.map((l) => l.slice(0, 160)).join(" | "));
    // Killed before it is known-good, twice: the launcher's early-crash rule takes it back to the known-good release.
    for (let k = 1; k <= 2; k++) {
      const spawned = [...inst.logSince(readyFrom).matchAll(/spawned stella-engine pid (\d+)/g)].pop();
      const pid = Number(spawned?.[1] ?? inst.enginePid());
      if (!pid || !inst.pids().includes(pid)) run.fail(`kill ${k}`, "no running engine of this install to stop");
      const at = inst.logSize();
      process.kill(pid, "SIGKILL");
      run.pass(`kill ${k}`, `SIGKILL engine pid ${pid} before known-good (known-good still ${inst.knownGood().slice(0, 12)})`);
      if (k === 1) {
        const back = await inst.waitLog(/supervisor: ready/, 5 * 60_000, at, [/launcher: failure/]);
        if (!back.ok) run.fail("kill 1: relaunched", back.why ?? "");
        await sleep(5000);
      }
    }
    const rolled = await waitFor(() => inst.head() === kg!.commit, 5 * 60_000);
    const recovery = inst.logSince(readyFrom).split("\n").filter((l) => /recovery:|early crashes/.test(l));
    writeFileSync(path.join(run.dir, "recovery-lines.txt"), recovery.join("\n"));
    if (!rolled) run.fail("rollback", `HEAD stayed ${inst.head().slice(0, 12)}; ${recovery.slice(-3).join(" | ")}`);
    run.pass("rollback", recovery.filter((l) => /going back|returned/.test(l)).map((l) => l.slice(25, 200)).join(" | ") || `HEAD back on #${kg!.n}`);
    from = offsetOfLast(inst, readyFrom, /recovery: .*(going back|returned)/) ?? readyFrom;
    await bootAndTurn(run, inst, `#${kg!.n} after the rollback`, "Reply with exactly the word ok and nothing else. (rv-c3)", { from });
    run.check(await inst.shows("rv-c2"), `#${kg!.n} after the rollback: opens the candidate's chat`, "the chat the candidate answered in is open, its turns shown");
    const restored = appLogLines(inst, /\[storage-formats\].*(restored snapshot|took back)/, 4);
    if (restored.length) run.note(`#${kg!.n} after the rollback: storage`, restored.join(" | "));
    await inst.stop();
    from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, `#${kg!.n} cold relaunch`, "Reply with exactly the word ok and nothing else. (rv-c4)", { from });
    const head = inst.head();
    if (head === c.commit) run.note("after the rollback", "the known-good release took the candidate again on its own (it doesn't honour returned-from)");
    else run.pass("after the rollback", `stays on #${kg!.n}; the candidate is not taken again (refs/stella/returned-from = ${inst.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim().slice(0, 12) || "unset"})`);
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

async function legFetch(c: Candidate, list: Release[]) {
  const run = new LegRun("fetch");
  try {
    const agedGit = path.resolve(opt("aged-git", path.join(os.homedir(), ".local/share/stella/app/.git")));
    const access = await bootstrap();
    const ls = sh("git", ["ls-remote", access.remote, "refs/heads/rune", "refs/stella/staged/rune"], { env: authEnv(access.token, "2"), timeoutMs: 120_000 });
    if (ls.code !== 0) run.fail("real Artifacts", `ls-remote failed: ${ls.stderr.slice(-300)}`);
    const remoteRefs = Object.fromEntries(ls.stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t").reverse()));
    const staged = remoteRefs["refs/stella/staged/rune"];
    const target = c.staged ? c.commit : staged ?? remoteRefs["refs/heads/rune"];
    const ref = c.staged || staged ? "refs/stella/staged/rune" : "refs/heads/rune";
    if (c.staged && staged !== c.commit) run.fail("staged on real Artifacts", `refs/stella/staged/rune is ${staged?.slice(0, 12) ?? "missing"}, not the candidate ${c.commit.slice(0, 12)}`);
    run.note("target", `${ref} = ${target!.slice(0, 12)} on real Artifacts (stella-app-prod)${c.staged ? " (the candidate)" : " (the candidate isn't on Artifacts: the fetch is proven with what is staged/live there)"}`);
    const behind = releaseBack(list, c.major, Number(opt("jump-back", "3")));
    for (const variant of ["previous-code", "candidate-code"] as const) {
      const g = path.join(WORK, `fetch-${variant}.git`);
      rmSync(g, { recursive: true, force: true });
      must("cp", ["-a", "--reflink=auto", agedGit, g], { timeoutMs: 20 * 60_000 });
      rmSync(path.join(g, "worktrees"), { recursive: true, force: true });
      sh("find", [path.join(g, "refs"), "-name", "*.lock", "-delete"]);
      // An install that last synced three releases back.
      if (behind) for (const r of sh("git", ["--git-dir", g, "for-each-ref", "--format=%(refname)", "refs/remotes/stella-upstream/"]).stdout.trim().split("\n").filter(Boolean)) must("git", ["--git-dir", g, "update-ref", r, behind.commit]);
      const refspecs = [`+${ref}:refs/stella/incoming`, `+${NOTES}*:${NOTES}*`];
      // An install that already holds the target downloads nothing: the run then proves negotiation only, not the transfer.
      const had = sh("git", ["--git-dir", g, "cat-file", "-e", `${target}^{commit}`]).code === 0;
      if (had) run.note(`${variant}: already held`, `the copied .git already has ${target!.slice(0, 12)}, so this fetch moves no objects (at release time the staged candidate is new to every install)`);
      const before = Number(sh("du", ["-sb", path.join(g, "objects")]).stdout.split("\t")[0]);
      const t0 = Date.now();
      let r;
      let protocol = "v2";
      if (variant === "previous-code") {
        // How installs on #103 and older fetch (app-source-service fetchUpstream): every local ref a negotiation tip, v2.
        r = sh("git", ["--git-dir", g, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", access.remote, ...refspecs], { env: authEnv(access.token, "2"), timeoutMs: 6 * 60_000 });
      } else {
        // How the candidate's code fetches (fetchArtifacts): only upstream history as tips, v2, once more on v1 when Artifacts fails.
        const tips = sh("git", ["--git-dir", g, "for-each-ref", "--format=%(refname)", "refs/remotes/stella-upstream/", "refs/stella/release-refused/", `${NOTES}*`]).stdout.trim().split("\n").filter(Boolean);
        const fetchArgs = (t: string[]) => ["--git-dir", g, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", ...t.map((x) => `--negotiation-tip=${x}`), access.remote, ...refspecs];
        r = sh("git", fetchArgs(tips), { env: authEnv(access.token, "2"), timeoutMs: 6 * 60_000 });
        if (r.code !== 0 && /\b5\d\d\b|RPC failed|expected '|hung up|early EOF/i.test(r.stderr)) {
          run.note(`${variant}: v2 failed`, r.stderr.trim().slice(-200));
          protocol = "v1 after v2 failed";
          r = sh("git", fetchArgs([]), { env: authEnv(access.token, "1"), timeoutMs: 6 * 60_000 });
        }
      }
      const secs = (Date.now() - t0) / 1000;
      const after = Number(sh("du", ["-sb", path.join(g, "objects")]).stdout.split("\t")[0]);
      const got = refOf(g, "refs/stella/incoming");
      writeFileSync(path.join(run.dir, `${variant}.txt`), `${r.code}\n${r.stderr}`);
      const detail = `${protocol}, ${secs.toFixed(1)}s, +${((after - before) / 1e6).toFixed(1)} MB, incoming ${got.slice(0, 12) || "none"} (from #${behind?.n ?? "?"} refs, ${sh("git", ["--git-dir", g, "for-each-ref", "--format=x"]).stdout.split("\n").filter(Boolean).length} refs)`;
      if (r.code !== 0 || got !== target) run.fail(`${variant} fetch`, `${detail}; ${r.stderr.trim().slice(-300)}`);
      run.pass(`${variant} fetch`, detail);
      if (secs > 90) run.note(`${variant} fetch: slow`, `${secs.toFixed(0)}s (an install's fetch gives up at 300s)`);
      rmSync(g, { recursive: true, force: true });
    }
    return finish(run);
  } catch (e) {
    return finish(run, undefined, e);
  }
}

async function legOldReader(c: Candidate, list: Release[]) {
  const run = new LegRun("old-reader");
  try {
    const script = path.join(REPO, "scripts/storage-formats/old-reader-check.ts");
    if (!existsSync(script)) run.fail("old-reader check", `${path.relative(REPO, script)} is not in this checkout (it ships with the storage probation change); run release-verify from the candidate's source`);
    const back = Number(opt("old-reader-back", "3"));
    const baselines = list.filter((r) => r.major < c.major && r.major >= c.major - back && r.commit !== c.commit);
    const seen = new Set<number>();
    const picked = baselines.filter((r) => (seen.has(r.major) ? false : (seen.add(r.major), true)));
    // The candidate's source is the checkout this verifier runs from (the release line), unless named.
    const r = sh("bun", [script, "--candidate", opt("candidate-source", REPO), "--baseline", picked.map((p) => p.commit).join(","), "--source", c.git === MIRROR ? MIRROR : c.git, "--out", path.join(run.dir, "out"), "--work", path.join(BASE, "old-reader-cache")], { cwd: REPO, timeoutMs: 60 * 60_000 });
    writeFileSync(path.join(run.dir, "old-reader.log"), r.stdout + r.stderr);
    const last = r.stdout.trim().split("\n").pop() ?? "";
    let verdict: { ok?: boolean; baselines?: { ref: string; ok: boolean; why?: string; probation?: string }[] } = {};
    try { verdict = JSON.parse(last); } catch {}
    const named = (ref: string) => list.find((x) => x.commit.startsWith(ref) || ref.startsWith(x.commit.slice(0, 12)))?.n ?? ref.slice(0, 12);
    const lines = (verdict.baselines ?? []).map((b) => `#${named(b.ref)} ${b.ok ? "reads" : "REFUSES"}${b.probation ? ` (probation ${b.probation})` : ""}${b.why ? `: ${b.why}` : ""}`);
    if (r.code === 2 || !verdict.baselines) run.fail("old-reader check", `couldn't run (exit ${r.code}): ${(r.stderr || last).trim().slice(-300)}`);
    run.check(r.code === 0 && verdict.ok, "older releases read the candidate's stores", lines.join("; "), lines.join("; "));
    return finish(run);
  } catch (e) {
    return finish(run, undefined, e);
  }
}

async function finish(run: LegRun, inst?: Install, error?: unknown): Promise<Leg> {
  if (inst) {
    try { await inst.stop(); } catch {}
    keepLogs(run, inst, "install");
  }
  const ok = !error && run.steps.every((s) => s.ok);
  const why = error ? (error instanceof LegFailed ? error.message : `error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) : undefined;
  if (error && !(error instanceof LegFailed)) run.steps.push({ step: "verifier", ok: false, detail: why!, at: new Date().toISOString() });
  const leg: Leg = { leg: run.leg, ok, ...(why ? { why } : {}), secs: Math.round((Date.now() - run.t0) / 1000), steps: run.steps, proof: run.proof };
  results.push(leg);
  log(`[${run.leg}] ${ok ? "PASS" : "FAIL"} in ${leg.secs}s${why ? ` — ${why.split("\n")[0]}` : ""}`);
  return leg;
}

// ── main ──
const startedAt = new Date().toISOString();
let candidate: Candidate | undefined;
let exitCode = 2;
const cleanup = async () => {
  for (const i of installs) try { await i.stop(5000); } catch {}
  stopDisplay(display);
  standin?.stop();
  if (!has("keep")) rmSync(WORK, { recursive: true, force: true });
};
process.on("SIGINT", () => { void cleanup().then(() => process.exit(2)); });
process.on("SIGTERM", () => { void cleanup().then(() => process.exit(2)); });

try {
  log(`release-verify: out ${OUT}, work ${WORK}, legs ${legs.join(",")}`);
  mkdirSync(BASE, { recursive: true });
  await syncMirror(MIRROR, log);
  const want = opt("candidate", "staged");
  const candGit = path.resolve(opt("candidate-git", MIRROR));
  const staged = want === "staged";
  const commit = staged ? refOf(MIRROR, "refs/stella/staged/rune") : refOf(candGit, want) || refOf(MIRROR, want);
  if (!commit) throw new Error(staged ? "nothing is staged on real Artifacts (refs/stella/staged/rune)" : `candidate ${want} not found in ${candGit}`);
  const git = refOf(candGit, commit) ? candGit : MIRROR;
  const release = opt("release", trailer(git, commit, "Stella-Release"));
  if (!release) throw new Error(`the candidate ${commit.slice(0, 12)} has no Stella-Release trailer; pass --release <n>`);
  const signed = !has("unsigned");
  if (signed && !sh("git", ["--git-dir", git, "notes", "--ref", NOTES, "show", commit]).stdout.trim()) throw new Error(`the candidate ${commit.slice(0, 12)} carries no release note; pass --unsigned for an unsigned candidate (a test namespace or a local stage)`);
  candidate = { commit, release, major: Number.parseInt(release, 10), source: git === MIRROR ? (staged ? "real Artifacts, staged" : "real Artifacts") : git, git, signed, staged: staged || refOf(MIRROR, "refs/stella/staged/rune") === commit };
  const list = releases(MIRROR, "refs/heads/rune").filter((r) => r.commit !== commit);
  liveTip = refOf(MIRROR, "refs/heads/rune");
  log(`candidate #${release} ${commit} (${candidate.source}, ${signed ? "signed" : "unsigned"}); live rune = #${list[0]?.n} ${list[0]?.commit.slice(0, 12)}`);
  const launcher = await launcherBinary();
  log(`launcher: ${launcher}${opt("launcher") ? "" : " (dl.stella.sh/launcher/stable)"}`);
  standin = await startStandIn({ port: port(), files: path.join(WORK, "files"), log: path.join(OUT, "standin.log") });
  mkdirSync(path.join(WORK, "files"), { recursive: true });
  if (legs.some((l) => ["fresh", "jump", "rollback"].includes(l))) display = await startDisplay(WORK);
  for (const leg of legs) {
    if (leg === "fresh") await legFresh(candidate, launcher);
    if (leg === "jump") await legJump(candidate, launcher, list);
    if (leg === "rollback") await legRollback(candidate, launcher, list);
    if (leg === "fetch") await legFetch(candidate, list);
    if (leg === "old-reader") await legOldReader(candidate, list);
  }
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  log(`release-verify could not run: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  exitCode = 2;
} finally {
  await cleanup();
}

const verdict = exitCode === 0 ? "pass" : exitCode === 1 ? "fail" : "error";
const summary = { verdict, candidate, startedAt, finishedAt: new Date().toISOString(), host: os.hostname(), legs: results };
writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
const md = [
  `# Release verify: ${verdict.toUpperCase()}`,
  "",
  candidate ? `Candidate #${candidate.release} \`${candidate.commit.slice(0, 12)}\` (${candidate.source}, ${candidate.signed ? "signed" : "unsigned"}) on ${os.hostname()}, ${startedAt}.` : "No candidate.",
  "",
  ...results.flatMap((r) => [`## ${r.ok ? "PASS" : "FAIL"} · ${r.leg} (${r.secs}s)`, ...(r.why ? ["", `**${r.why.split("\n")[0]}**`] : []), "", ...r.steps.map((s) => `- ${s.ok ? "✓" : "✗"} ${s.step}${s.detail ? ` — ${s.detail}` : ""}`), ...(r.proof.length ? ["", `Proof: ${r.proof.map((p) => `[${p}](${p})`).join(", ")}`] : []), ""]),
].join("\n");
writeFileSync(path.join(OUT, "summary.md"), md);
console.log(`RELEASE-VERIFY ${verdict.toUpperCase()} ${path.join(OUT, "summary.json")}`);
process.exit(exitCode);