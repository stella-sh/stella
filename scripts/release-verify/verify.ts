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
//   (#105 and later, with --launcher <the Rust supervisor>; skipped otherwise)
//   aged-transition  an aged install (real .git + data copies, plus a 0-byte packed-refs.lock, a dirty tracked edit and
//              a stray) on the last C launcher and the live release takes the candidate by git, gets the candidate
//              launcher by a launcher publish (staging launcher/stable, live --trial handover, slots.json migrated),
//              goes back to the live release when the candidate fails before known-good, comes forward on a fixed
//              release, then takes two finished-bundle updates (one swapped in, one restart: no bun install, no
//              build) and its checkout heals behind them; Starter answers in the aged conversation at every step.
//   c-plain    an install still on the last C launcher takes a finished bundle on the plain path: mirrored into app/,
//              signed by C before and after the write, exit 75, and C starts it again (signed and clean) with a stray
//              left in app/ while Stella ran set aside and a repository of someone's own kept.
//   custom-fallback  a fresh #105 install (finished bundle, slot) applies a modify-stella draft that breaks the start:
//              the supervisor tries it once more, then starts the clean release it sits on (draft kept).
//   skip-five  an install five releases back takes the candidate at once, then the candidate launcher.
//
// Also: --candidate local (publish this checkout's --candidate-source, default HEAD, as --release <n> on a local copy
// of the real upstream with the release's own publish-app-source.mjs), --old-launcher build[:<ref>]|stable|<file>
// (the launcher pre-#105 installs run when --launcher is the supervisor; default: the last C source built with the
// rehearsal launcher key), --rehearsal-keys <dir>, --trial-capped (a fresh install's Starter refused by prod's per-IP
// signed-out trial cap is a BLOCKED note, not a fail), --fresh-identity / --identity <dir> (installs share one kept
// signed-out identity by default, ~/.local/state/stella-release-verify/identity, so a run starts no new trials),
// --unpinned (local bundle builds of a tree whose engine pin isn't built yet; a published bundle always keeps the pin check), --skip-back <k> (default 5).
//
// Linux only (this host, omarchy by default). Everything runs on copies in --work (default /var/tmp/stella-rv/<id>):
// installs are jailed (bwrap: /home and /run/user hidden), so the user's own Stella, ~/.stella, session and keyring
// are out of reach; the aged install is a reflink copy, deleted afterwards.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyAgedData, SCHEDULE_STATE, storesIn, swapInAgedGit } from "./lib/aged.ts";
import { buildCLauncher, buildSignedBundle, isSupervisor, channelManifestUrl, lastCSource, launcherVersion, localReleaseLine, makeUntidy, publishChannel, rehearsalEnv, rehearsalKeys, stageLauncherRelease, type Keys, type LocalRelease } from "./lib/rehearsal.ts";
import { gateIdentity, hostFreeEnv, Install, must, readGateIdentity, retireGateIdentity, sh, sleep, startDisplay, stopDisplay, type Display } from "./lib/rig.ts";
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

if (has("fresh-identity")) gateIdentity.off = true;
if (opt("identity")) gateIdentity.dir = path.resolve(opt("identity"));

const ALL_LEGS = ["fresh", "jump", "rollback", "fetch", "old-reader", "aged-transition", "c-plain", "custom-fallback", "skip-five"] as const;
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
  /** Set when a Starter reply was BLOCKED (--trial-capped): a turn that never started leaves no chat to find later. */
  trialBlocked = false;
  /** A chat-kept check: BLOCKED rather than failed when the turn it looks for was refused by the trial cap. */
  kept(cond: unknown, step: string, detail: string) {
    if (cond || !this.trialBlocked) return this.check(cond, step, detail);
    this.note(step, "BLOCKED (--trial-capped): the turn it looks for was refused by Starter's signed-out trial cap, so there is no chat to keep");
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
    const env: Record<string, string | undefined> = hostFreeEnv();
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
  // The rehearsal's own releases after the candidate (lib/rehearsal.ts) are served from the same repo.
  return makeServed(MIRROR, path.join(WORK, `${name}-upstream.git`), rune, c.signed, [...(c.git === MIRROR ? [] : [c.git]), ...(line ? [line.git] : [])]);
}

function newInstall(name: string, launcher: string, extraEnv: Record<string, string> = {}) {
  const inst = new Install({ dir: path.join(WORK, name), launcher, display: display!, ctlPort: port(), bootstrapUrl: `${standin!.url}/api/app-source/bootstrap`, env: extraEnv });
  installs.push(inst);
  return inst;
}

const START_FAIL = [/Cannot find module/, /launcher: failure:/, /recovery: /, /hydrate: failed/, /setup install failed/];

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
  // --trial-capped: a refusal the app logs after this send ends the wait (it would only wait out the timeout).
  const refusals = () => appLogLines(inst, /sign_in_required/, 100_000).length;
  const before = refusals();
  const t = await inst.turn(prompt, 150_000, () => refusals() > before);
  if (!t.ok && inst.usesGateIdentity() && refusals() > before) {
    // A seeded install is refused only when the shared trial is used up (an existing trial never meets the per-IP cap):
    // retire it, so the next install starts (and keeps) a new one.
    retireGateIdentity(`refused ${label} in ${inst.dir}`);
    run.note(`${label}: gate identity`, "the shared signed-out trial is used up; retired it, the next install captures a new one");
  }
  const shot = await inst.shot(path.join(run.dir, `${label.replace(/[^a-z0-9]+/gi, "-")}.png`));
  if (shot) run.proof.push(path.relative(OUT, shot));
  if (!t.ok && has("trial-capped")) {
    // --trial-capped: prod's signed-out trial is capped per IP per day (anon-trial.ts), so on a machine many installs
    // started from today a fresh install's Starter is refused. The runtime is up and asked the gateway; the reply
    // isn't proven, and the summary says so instead of failing the update steps behind it.
    const refused = appLogLines(inst, /sign_in_required/, 200).slice(-1);
    if (refused.length) {
      run.trialBlocked = true;
      run.note(`${label}: answers`, `BLOCKED (--trial-capped): Starter's signed-out trial refused this install (sign_in_required); the window is up and the runtime reached the gateway: ${refused[0]!.replace(/^.*?(error:|›|\] )\s*/, "").trim().slice(0, 220)}`);
      return;
    }
  }
  if (!t.ok) {
    // The app's own words for why, when it logged them (e.g. #103→#101: "Document 2 (pi.live) has newer version 4 than 3").
    const cause = [...new Set(appLogLines(inst, /has newer version|Failed to start local agent chat|Cannot find module|could not be read/, 200).map((l) => l.replace(/^.*?(error:|›|\] )\s*/, "").trim()))].slice(-2);
    run.fail(`${label}: answers`, `${t.why}${cause.length ? `; app: ${cause.join(" | ").slice(0, 300)}` : ""}; screen: ${(t.tail ?? []).join(" / ").slice(0, 400)}`);
  }
  run.pass(`${label}: answers`, `Starter replied "${t.reply}" in ${t.secs?.toFixed(1)}s${onboard === "tapped Start chatting" ? " (after onboarding)" : ""}`);
  if (inst.captureIdentity()) log(`gate identity: captured from ${inst.dir} into ${gateIdentity.dir}; later installs share its trial`);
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
  // A release since #104 holds an automatic restart on Linux while its window is open (a restarted window can't come
  // back exactly where it was: app-source.update-waiting waitingOn=window); the person's Update button still restarts
  // at once, so the rig presses it then, as they would.
  let tapped = "";
  let moved = false;
  for (const end = Date.now() + 10 * 60_000; Date.now() < end; await sleep(3000)) {
    if ((moved = inst.head() === c.commit)) break;
    if (tapped || !appLogLines(inst, /app-source\.update-waiting .*waitingOn=window/, 20).some((l) => timeOf(l) >= t0)) continue;
    const b = (await inst.els().catch(() => [])).find((x) => x.role === "button" && /^(Update|Restart to update|Update now|Restart)$/i.test(x.label ?? ""));
    if (b) { tapped = b.label!; await inst.post("/control/input", { events: [{ type: "tap", key: b.key }] }).catch(() => undefined); }
  }
  if (tapped) run.note(`${label}: held for the open window`, `the release held its automatic restart while the window was open (Linux); tapped "${tapped}" as the person would`);
  if (!moved) run.fail(`${label}: takes the candidate`, `HEAD stayed ${inst.head().slice(0, 12)} for 10 min; launcher: ${inst.logSince(from).split("\n").filter((l) => /update|release|recovery|refus/i.test(l)).slice(-4).join(" | ") || "nothing on updates"}; app: ${appLogLines(inst, /app-source\.(prepared|update-wait|auto-update|apply|refus|data-)/, 4).map((l) => l.slice(0, 200)).join(" | ") || "nothing on updates"}`);
  run.pass(`${label}: takes the candidate`, `HEAD = ${c.commit.slice(0, 12)} ${((Date.now() - t0) / 1000).toFixed(0)}s after the launch`);
  // A restart-class update moves HEAD and then asks the launcher for a relaunch (exit 75); an in-place one swaps without
  // a relaunch; a launcher that moved HEAD before starting Stella starts the candidate directly. Give a relaunch time to
  // show, then count readiness from the last relaunch (or from the launch).
  await sleep(45_000);
  return { from, readyFrom: offsetOfLast(inst, from, /relaunch requested|asked to be started again \(exit 75\)/) ?? from };
}

/** Byte offset in the launcher log of the last line after `from` matching `re` (of its end with `after`). */
function offsetOfLast(inst: Install, from: number, re: RegExp, after = false): number | undefined {
  const text = inst.logSince(from);
  const lines = text.split("\n");
  let at: number | undefined;
  let pos = 0;
  for (const line of lines) {
    if (re.test(line)) at = from + Buffer.byteLength(text.slice(0, after ? pos + line.length + 1 : pos));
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
  // #105 on the supervisor: the finished bundle unpacks into releases/<commit> and starts there (no hydration).
  const slot = supervisor && is105(c);
  if (slot) { await rehearsalKeysOnce(); await prepareLine(c, run); channelTo(c.commit); }
  // No STELLA_APP_RELEASE_NAMESPACE (production sets none): the app finds its channel the way a real fresh install does.
  const inst = slot ? newRehearsalInstall("fresh", launcher, { STELLA_APP_RELEASE_NAMESPACE: "" }) : newInstall("fresh", launcher);
  try {
    const s = served("fresh", c.commit, c);
    routeInstall(inst.home, ARTIFACTS_PROD, s);
    if (!slot) standin!.setManifest(await candidateManifest(c, run));
    const t0 = Date.now();
    inst.start();
    await bootAndTurn(run, inst, "first boot", "Reply with exactly the word ok and nothing else. (rv-a1)", { hydrate: !slot, firstRun: true });
    if (slot) {
      const sl = inst.slots();
      const unpacked = inst.logSince(0).split("\n").find((l) => /install: release .* unpacked at releases\//.test(l));
      const ready = inst.logSince(0).split("\n").find((l) => /supervisor: ready/.test(l));
      run.check(sl?.mode === "slot" && sl.active === c.commit && sl.activePath === `releases/${c.commit}`, "first boot: version", `slots.json starts releases/${c.commit.slice(0, 12)} (${unpacked?.slice(25, 120) ?? "unpacked"}; ready ${ready ? ((timeOf(ready) - t0) / 1000).toFixed(1) : "?"}s after the launch)`, `slots.json ${JSON.stringify(sl)}`);
      const hydration = inst.logSince(0).split("\n").filter((l) => /hydrat|bun install|install-deps/.test(l));
      run.check(!hydration.length, "first boot: nothing to hydrate", "0 hydration, 0 bun install: the finished bundle runs as unpacked", hydration.slice(0, 3).join(" | "));
      // The source syncer makes app/ at the running release behind the open window, signed by the launcher, so
      // changing Stella starts from exactly what runs.
      const made = await waitFor(() => inst.head() === c.commit, 3 * 60_000);
      const upstreamMain = inst.git(["rev-parse", "--verify", "--quiet", "refs/remotes/stella-upstream/main"]).stdout.trim();
      const dirty = inst.git(["status", "--porcelain"]).stdout.trim();
      const signedNote = ["stella-signed", "stella-signed-hybrid"].find((ref) => inst.git(["notes", `--ref=${ref}`, "show", "HEAD"]).code === 0);
      const syncLog = appLogLines(inst, /app-source\.(source-sync|source-synced|sync-checkout-new|source-sync-stopped)/, 3);
      run.check(
        made && upstreamMain === c.commit && !dirty && Boolean(signedNote),
        "first boot: the checkout",
        `app/ HEAD = stella-upstream/main = ${c.commit.slice(0, 12)}, clean, signed (${signedNote})`,
        `app/ HEAD ${inst.head().slice(0, 12) || "none"}, stella-upstream/main ${upstreamMain.slice(0, 12) || "none"}, status ${dirty.slice(0, 120) || "clean"}, signed ${signedNote ?? "no"}; ${syncLog.map((l) => l.slice(25, 200)).join(" | ")}`,
      );
    } else run.check(inst.head() === c.commit, "first boot: version", `HEAD = candidate ${c.commit.slice(0, 12)}`, `HEAD = ${inst.head().slice(0, 12)}`);
    // Since #100: the first window must come from the bundle's UI boot file, not a build (a miss is a long blank window).
    const boot = appLogLines(inst, /\[ui\] boot |\[ui\] first load failed/, 3);
    run.check(boot.length && /\(boot file\)/.test(boot[0]!), "first boot: UI from the boot file", boot[0]?.slice(0, 160) ?? "", boot.length ? boot.join(" | ").slice(0, 400) : "no [ui] boot line in the app's logs");
    const missing = appLogLines(inst, /Cannot find module|Cannot find package/, 5);
    run.check(!missing.length, "first boot: modules", "no missing module before or after hydration", missing.join(" | "));
    await inst.stop();
    const from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, "cold relaunch", "Reply with exactly the word ok and nothing else. (rv-a2)", { from });
    run.kept(await inst.shows("rv-a1"), "cold relaunch: chat kept", "the first boot's chat is open with its turn");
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
  // A release three back runs on the launcher it shipped with: with the supervisor as --launcher, the last C launcher.
  if (supervisor && is105(c)) { await rehearsalKeysOnce(); await prepareLine(c, run); channelTo(c.commit); }
  const inst = supervisor && is105(c) ? newRehearsalInstall("jump", await preLauncher(run, launcher)) : newInstall("jump", await preLauncher(run, launcher));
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
    run.kept(await inst.shows("rv-b1"), "candidate after the jump: chat kept", `the chat from #${from!.n} is open with its turn`);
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
  if (supervisor && is105(c)) { await rehearsalKeysOnce(); await prepareLine(c, run); channelTo(c.commit); }
  const inst = supervisor && is105(c) ? newRehearsalInstall("rollback", await preLauncher(run, launcher)) : newInstall("rollback", await preLauncher(run, launcher));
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
    inst.seedDeviceFiles();
    const stores = storesIn(inst.data);
    run.pass("aged install: data", `${stores.length} agent store(s): ${stores.map((s2) => `${s2.name.slice(0, 14)}… ${(s2.bytes / 1e6).toFixed(0)} MB`).join(", ")}`);
    let from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, `#${kg!.n} on aged data`, "Reply with exactly the word ok and nothing else. (rv-c1)", { from });
    await inst.stop();
    // The candidate arrives; the stable window is widened only so this script's own pace never decides the outcome.
    const { readyFrom } = await takeCandidate(run, inst, s, c, "update", { STELLA_LAUNCHER_STABLE_SECONDS: "900" });
    await bootAndTurn(run, inst, "candidate on aged data", "Reply with exactly the word ok and nothing else. (rv-c2)", { from: readyFrom });
    run.kept(await inst.shows("rv-c1"), "candidate on aged data: chat kept", "the known-good release's chat is open in the candidate");
    // G1's storage probation (scripts/storage-formats): what the candidate held back for the known-good release.
    const probation = appLogLines(inst, /\[storage-formats\]|memory_layout\.(held|migrated|rules_compat_folded)|app-source\.data-step|data-newer/, 8);
    if (probation.length) run.note("candidate: storage probation", probation.map((l) => l.slice(0, 160)).join(" | "));
    // Killed before it is known-good, twice: the launcher's early-crash rule takes it back to the known-good release.
    for (let k = 1; k <= 2; k++) {
      const spawned = [...inst.logSince(readyFrom).matchAll(/spawned stella-engine (?:\S+ )?pid (\d+)/g)].pop();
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
    run.kept(await inst.shows("rv-c2"), `#${kg!.n} after the rollback: opens the candidate's chat`, "the chat the candidate answered in is open, its turns shown");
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

// ── #105 legs (Pillar 5): finished release slots, the Rust supervisor, and the way installs move onto it ──
// They run when the candidate is #105 or later (its tree has release-slots.ts) and --launcher is the Rust supervisor
// (launcher/supervisor); otherwise they are reported as skipped. Their releases after the candidate (105.1 .. 105.3)
// are made from the candidate's source on a local release line (lib/rehearsal.ts), every bundle signed with the
// rehearsal key, served by the stand-in; the launcher a pre-#105 install runs is the last C source built with the
// rehearsal launcher key, so a launcher/stable signed with it hands over to the candidate launcher exactly as a
// launcher publish does (never prod R2).

type Line = { git: string; releases: LocalRelease[]; byName: Record<string, LocalRelease> };
let line: Line | undefined;
let keys: Keys | undefined;
let supervisor = false;
let oldLauncherFile = "";

const editFile = (file: string, from: string, to: string) => (tree: string) => {
  const f = path.join(tree, file);
  const s = readFileSync(f, "utf8");
  if (!s.includes(from)) throw new Error(`${file} has no ${from}`);
  writeFileSync(f, s.replace(from, to));
};
const appendFile = (file: string, text: string) => (tree: string) => appendFileSync(path.join(tree, file), text);

function is105(c: Candidate) {
  return sh("git", ["--git-dir", c.git, "cat-file", "-e", `${c.commit}:packages/desktop-rune/main/services/app-source/release-slots.ts`]).code === 0;
}

async function rehearsalKeysOnce() {
  keys ??= await rehearsalKeys(path.resolve(opt("rehearsal-keys", path.join(BASE, "rehearsal-keys"))));
  return keys;
}

/**
 * --engine <dir>: a local stella-engine build (a CI artifact: stella-engine-linux-x64 and its .json) served by the
 * stand-in and pinned in every local release's launcher.json, so the bundles build pinned (no --unpinned).
 */
let enginePin: { version: string; edit: (launcherJson: Record<string, any>) => void } | undefined;
function enginePinOnce() {
  const dir = opt("engine");
  if (!dir || enginePin) return enginePin;
  const meta = JSON.parse(readFileSync(path.join(dir, "stella-engine-linux-x64.json"), "utf8")) as { engineVersion: string };
  const version = meta.engineVersion;
  const served = path.join(standin!.files, "runtimes", "stella-engine", version);
  const zip = path.join(served, "stella-engine-linux-x64.zip");
  if (!existsSync(zip)) {
    const stage = path.join(WORK, "engine-zip");
    mkdirSync(stage, { recursive: true });
    mkdirSync(served, { recursive: true });
    copyFileSync(path.join(dir, "stella-engine-linux-x64"), path.join(stage, "stella-engine"));
    const z = sh("zip", ["-q", "-X", "-j", zip, path.join(stage, "stella-engine")]);
    if (z.code !== 0) throw new Error(`zip of the engine failed: ${z.stderr}`);
    rmSync(stage, { recursive: true, force: true });
  }
  const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(zip)).digest("hex");
  const url = `${standin!.url}/rv/files/runtimes/stella-engine/${version}/stella-engine-linux-x64.zip`;
  log(`engine: stella-engine ${version} (${dir}) served at ${url}, pinned in the local release line`);
  enginePin = { version, edit: (j) => { j.stellaEngine = { version, assets: { "linux-x64": { url, sha256, member: "stella-engine" } } }; } };
  return enginePin;
}

/** The release line after the candidate, with every release's signed finished bundle (built once per run). */
async function prepareLine(c: Candidate, run: LegRun): Promise<Line> {
  if (line) return line;
  const k = await rehearsalKeysOnce();
  const t0 = Date.now();
  const major = c.major;
  const made = localReleaseLine({
    mirror: MIRROR,
    work: path.join(WORK, "line"),
    // With --engine the candidate's source is this checkout plus the pin commit made in its own line: start from the
    // checkout again and pin the same build (the same tree).
    sourceRef: (opt("engine") ? "" : trailer(c.git, c.commit, "Stella-Source")) || opt("candidate-source", "HEAD"),
    enginePin: enginePinOnce(),
    candidateCommit: c.commit,
    candidateGit: c.git,
    release: c.release,
    keys: k,
    log,
    next: [
      // a fixed release after one that was pulled (the aged install comes back to the line on it)
      { name: `${c.release}.1`, n: String(major + 1), edit: (tree) => {
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"default": "Do anything"`, `"default": "Do anything (rv ${c.release}.1)"`)(tree);
        // a label the window draws as text (the composer's placeholder isn't in its element tree)
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"music": "Music"`, `"music": "Music (rv ${c.release}.1)"`)(tree);
      } },
      // main and runtime: a restart (an install still starting its checkout moves onto the release's slot here)
      { name: `${c.release}.2`, n: String(major + 2), edit: (tree) => {
        appendFile("packages/desktop-rune/main/app-paths.ts", `\nexport const RV_REHEARSAL_MAIN_MARK = "${c.release}.2";\n`)(tree);
        appendFile("packages/runtime/kernel/shared/runtime-bytecode.ts", `\nexport const RV_REHEARSAL_RUNTIME_MARK = "${c.release}.2";\n`)(tree);
      } },
      // interface only: swapped into the open window, slot to slot
      { name: `${c.release}.3`, n: String(major + 3), edit: (tree) => {
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"default": "Do anything (rv ${c.release}.1)"`, `"default": "Do anything (rv ${c.release}.3)"`)(tree);
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"music": "Music (rv ${c.release}.1)"`, `"music": "Music (rv ${c.release}.3)"`)(tree);
      } },
    ],
  });
  let generation = Date.now();
  for (const r of made.releases) {
    buildSignedBundle({ commit: r.commit, git: made.git, work: path.join(WORK, "line"), files: standin!.files, filesUrl: `${standin!.url}/rv/files`, keys: k, generation: generation++, unpinned: has("unpinned"), log, logFile: path.join(run.dir, `bundle-${r.name}.log`) });
  }
  run.pass("release line", `${made.releases.map((r) => `${r.name} ${r.commit.slice(0, 12)}`).join(", ")}: finished bundles signed with the rehearsal key${has("unpinned") ? " (--unpinned: launcher.json's engine pin isn't built for this engine source; the pinned engine runs)" : enginePin ? `, pinned to the local stella-engine ${enginePin.version}` : ""} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  line = { ...made, byName: Object.fromEntries(made.releases.map((r) => [r.name, r])) };
  return line;
}

async function oldLauncher(run: LegRun) {
  if (oldLauncherFile) return oldLauncherFile;
  const want = opt("old-launcher", "build");
  if (want === "stable") {
    oldLauncherFile = path.join(WORK, "stella-launcher-stable");
    must("curl", ["-fsSL", "--retry", "3", "-o", oldLauncherFile, "https://dl.stella.sh/launcher/stable/stella-launcher-linux-x64"]);
    must("chmod", ["+x", oldLauncherFile]);
    run.note("pre-#105 launcher", `published stable ${launcherVersion(oldLauncherFile)} (pins the release launcher key: a rehearsal launcher publish can't hand it over)`);
  } else if (want.startsWith("build")) {
    const ref = want.includes(":") ? want.slice(want.indexOf(":") + 1) : lastCSource();
    oldLauncherFile = buildCLauncher(ref, path.join(WORK, "stella-launcher-c"), await rehearsalKeysOnce(), Number(opt("old-launcher-version", "302")), log);
    run.note("pre-#105 launcher", `C ${launcherVersion(oldLauncherFile)} from ${ref.slice(0, 12)} (the last launcher/linux/stella-launcher.c; the published 301 is this code minus #104's liveness fixes) with the rehearsal launcher key`);
  } else {
    oldLauncherFile = path.resolve(want);
    run.note("pre-#105 launcher", `${oldLauncherFile} (${launcherVersion(oldLauncherFile)})`);
  }
  return oldLauncherFile;
}

/** The launcher a release before #105 runs under in this run: the candidate launcher, unless that is the Rust supervisor. */
async function preLauncher(run: LegRun, launcher: string) {
  return supervisor ? oldLauncher(run) : launcher;
}

/** Moves the rehearsal channel to `commit`; the stand-in's bootstrap offers it to a #105 fresh install (an old
 *  release's fresh install sets its own manifest after this). */
function channelTo(commit: string) {
  publishChannel(standin!.files, commit);
  standin!.setManifest(channelManifestUrl(standin!.url));
}

function rvEnv(extra: Record<string, string> = {}) {
  return { ...rehearsalEnv(keys!, standin!.url), ...extra };
}

/** Only for the installs of this run that run #105: test settings that point them at the rehearsal's releases. */
function newRehearsalInstall(name: string, launcher: string, extra: Record<string, string> = {}) {
  return newInstall(name, launcher, rvEnv(extra));
}

function skipLeg(leg: LegName, why: string): Leg {
  const l: Leg = { leg, ok: true, skipped: why, secs: 0, steps: [], proof: [] };
  results.push(l);
  log(`[${leg}] skipped — ${why}`);
  return l;
}

/** Why a #105 leg can't run here, or null. */
function cant105(c: Candidate) {
  if (!is105(c)) return `the candidate ${c.commit.slice(0, 12)} is from before #105 (no release-slots.ts): nothing of #105's update path to prove`;
  if (!supervisor) return "needs --launcher <the #105 Rust supervisor build> (launcher/linux/build.sh)";
  return null;
}

/** A log line's ISO time; 0 for an undated line (Date.parse alone reads "[install-deps] lock 82126…" as a year). */
function timeOf(line: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(line)) return 0;
  const t = Date.parse(line.slice(0, 24));
  return Number.isFinite(t) ? t : 0;
}

/** App log lines after `since` (ms) matching `re`. */
function appLogSince(inst: Install, since: number, re: RegExp, limit = 40) {
  return appLogLines(inst, re, 100_000).filter((l) => timeOf(l) >= since).slice(-limit);
}

/**
 * The launcher publish: a staging launcher/stable with the candidate launcher (signed by sign-launcher-release.ts) is
 * what the install's launcher checks; the next start downloads and verifies it, the one after puts it on --trial, and
 * the install runs the candidate launcher with the same Stella once it is ready.
 */
async function launcherPublish(run: LegRun, inst: Install, launcher: string, label: string, env: Record<string, string>) {
  const version = launcherVersion(launcher);
  const signed = stageLauncherRelease(path.join(standin!.files, "launcher", "stable"), launcher, version, keys!);
  run.pass(`${label}: launcher ${version} published (staging)`, `${signed}; served at ${standin!.url}/rv/files/launcher/stable`);
  const before = launcherVersion(inst.installedLauncher) || launcherVersion(inst.o.launcher);
  inst.useInstalled = true;
  let from = inst.logSize();
  inst.start(env);
  const staged = await inst.waitLog(new RegExp(`update: (verified ${version}|${version} (is )?staged|staged ${version})`), 5 * 60_000, from, [/update: .*(refus|isn't|doesn't verify|invalid)/]);
  if (!staged.ok) run.fail(`${label}: launcher ${before} takes ${version}`, staged.why ?? "");
  run.pass(`${label}: launcher ${before} downloads and verifies ${version}`, staged.line!.slice(25, 160));
  const t0 = Date.now();
  await bootAndTurn(run, inst, `${label}: Stella while ${version} is staged`, `Reply with exactly the word ok and nothing else. (rv-${label}-s)`, { from });
  // A launcher that puts what it staged on --trial in the same start (C 302 does) hands over in this start already;
  // one that stages only hands over in the next.
  const handover = new RegExp(`${version} is the installed launcher|becomes the installed launcher`);
  const sameStart = inst.logSince(from).split("\n").some((l) => handover.test(l));
  if (!sameStart) {
    await inst.stop();
    from = inst.logSize();
    inst.start(env);
  }
  const handed = await inst.waitLog(handover, 5 * 60_000, from, [/failed its trial|trial: .*refus/]);
  if (!handed.ok) run.fail(`${label}: --trial handover to ${version}`, `${handed.why}; ${inst.logSince(from).split("\n").filter((l) => /update:|trial/.test(l)).slice(-4).join(" | ")}`);
  const lines = inst.logSince(from).split("\n").filter((l) => /update: (trying|.* is on trial|Stella is ready|the launcher that started)|rust supervisor|slots: /.test(l));
  writeFileSync(path.join(run.dir, `${label}-handover.txt`), inst.logSince(from));
  run.pass(`${label}: --trial handover ${before} → ${version}`, `${sameStart ? "in the start that staged it" : "at the next start"}, ${((Date.now() - t0) / 1000).toFixed(1)}s: ${lines.map((l) => l.slice(25, 140)).join(" | ")}`);
  const trial = (() => { try { return JSON.parse(readFileSync(path.join(inst.root, "launcher-trial.json"), "utf8")) as { refused?: number }; } catch { return null; } })();
  const installed = await waitFor(() => launcherVersion(inst.installedLauncher) === version, 60_000);
  run.check(installed && (trial?.refused ?? 0) === 0, `${label}: ${version} is the installed launcher`, `bin/stella-launcher --version = ${version}, launcher-trial.json refused ${trial?.refused ?? 0}`, `bin/stella-launcher --version = ${launcherVersion(inst.installedLauncher)}, launcher-trial.json ${JSON.stringify(trial)}`);
  return { from };
}

/** Waits until the install runs `commit` (slots.json, or the checkout's HEAD before it has one). */
async function waitRunning(inst: Install, commit: string, timeoutMs: number) {
  return waitFor(() => inst.running() === commit, timeoutMs);
}

/** Kills the engine before it is known-good, twice: the supervisor's ladder (rung 1 retry, then down) takes over. */
async function killTwice(run: LegRun, inst: Install, from: number, label: string) {
  for (let k = 1; k <= 2; k++) {
    const spawned = [...inst.logSince(from).matchAll(/spawned stella-engine (?:\S+ )?pid (\d+)/g)].pop();
    let pid = Number(spawned?.[1] ?? 0);
    if (!pid || !inst.pids().includes(pid)) pid = inst.enginePid();
    if (!pid) run.fail(`${label}: kill ${k}`, "no running engine of this install to stop");
    const at = inst.logSize();
    process.kill(pid, "SIGKILL");
    run.pass(`${label}: kill ${k}`, `SIGKILL engine pid ${pid} before it is known-good (slots.json knownGood ${inst.slots()?.knownGood?.slice(0, 12) ?? "-"})`);
    if (k === 1) {
      const back = await inst.waitLog(/supervisor: ready/, 5 * 60_000, at, [/recovery: rung 6/]);
      if (!back.ok) run.fail(`${label}: kill 1: started again`, back.why ?? "");
      await sleep(5000);
    }
  }
}

/** A plain automatic update the running #105 takes by itself: waits for slots.json to name `commit`. Taps the Update
 *  button once the app holds the restart for the open window (Linux, as the person would), or if it is still waiting
 *  for its moment after 4 minutes (a headless window is never "unfocused"). */
async function waitPlain(run: LegRun, inst: Install, commit: string, label: string) {
  const t0 = Date.now();
  let tapped = "";
  const held = () => appLogLines(inst, /app-source\.update-waiting .*waitingOn=window/, 20).some((l) => timeOf(l) >= t0);
  const ok = await waitFor(() => {
    if (!tapped && (Date.now() - t0 > 4 * 60_000 || held())) {
      void inst.els().then((e) => {
        const b = e.find((x) => x.role === "button" && /^(Update|Restart to update|Update now|Restart)$/i.test(x.label ?? ""));
        if (b && !tapped) { tapped = b.label!; void inst.post("/control/input", { events: [{ type: "tap", key: b.key }] }); }
      });
    }
    return inst.slots()?.active === commit;
  }, 10 * 60_000);
  const waits = appLogSince(inst, t0, /app-source\.(plain-|update-wait|auto-update)/, 8);
  writeFileSync(path.join(run.dir, `${label.replace(/[^a-z0-9.]+/gi, "-")}-app.txt`), waits.join("\n"));
  if (!ok) run.fail(`${label}: taken`, `slots.json stayed ${inst.slots()?.active?.slice(0, 12)}; app: ${waits.map((l) => l.slice(25, 200)).join(" | ")}`);
  return { secs: (Date.now() - t0) / 1000, tapped, waits };
}

async function legAgedTransition(c: Candidate, launcher: string, list: Release[]) {
  const why = cant105(c);
  if (why) return skipLeg("aged-transition", why);
  const run = new LegRun("aged-transition");
  let inst: Install | undefined;
  try {
    const l = await prepareLine(c, run);
    const [r1, r2, r3] = [l.byName[`${c.release}.1`]!, l.byName[`${c.release}.2`]!, l.byName[`${c.release}.3`]!];
    const kg = opt("known-good") ? resolveRelease(list, opt("known-good")) : list.find((r) => r.commit !== c.commit && sh("git", ["--git-dir", c.git, "merge-base", "--is-ancestor", r.commit, c.commit]).code === 0);
    if (!kg) run.fail("live release", "none found before the candidate");
    const agedGit = path.resolve(opt("aged-git", path.join(os.homedir(), ".local/share/stella/app/.git")));
    const agedData = path.resolve(opt("aged-data", path.join(os.homedir(), ".stella")));
    if (!existsSync(agedGit) || !existsSync(agedData)) run.fail("aged install", `missing ${agedGit} or ${agedData}`);
    const old = await oldLauncher(run);
    run.note("route", `aged install on C ${launcherVersion(old)} + #${kg!.n} → #${c.release} (git, under C) → launcher publish ${launcherVersion(launcher)} (--trial) → #${c.release} fails before known-good → back to #${kg!.n} → ${r1.name} (git, under the supervisor) → ${r2.name} (finished bundle, restart into its slot) → ${r3.name} (finished bundle, swapped in) → the checkout follows`);
    inst = newRehearsalInstall("aged-transition", old);
    const hold = { STELLA_LAUNCHER_STABLE_SECONDS: "900" };
    const s = served("aged-transition", kg!.commit, c);
    await freshInstallOf(run, inst, kg!, c, `#${kg!.n} install`, s, "Reply with exactly the word ok and nothing else. (rv-t0)");
    await inst.stop();
    const aged = swapInAgedGit(inst.app, agedGit, kg!.commit, log);
    run.check(!aged.dirty, "aged install: checkout", `${aged.refs} refs, ${aged.commits} commits, ${aged.ownCommits} own commit(s) beyond #${kg!.n} kept in history`, `not clean on #${kg!.n}: ${aged.dirty.slice(0, 300)}`);
    copyAgedData(agedData, inst.data, log);
    inst.seedDeviceFiles();
    const stores = storesIn(inst.data);
    run.pass("aged install: data", `${stores.length} agent store(s), no schedules or watches copied (${SCHEDULE_STATE.join(", ")})`);
    let from = inst.logSize();
    inst.start(hold);
    await bootAndTurn(run, inst, `#${kg!.n} on aged data`, "Reply with exactly the word ok and nothing else. (rv-t1)", { from });
    await inst.stop();
    // #105.0 arrives through the release's own update path on the field launcher (git, prepare, apply).
    channelTo(c.commit);
    const t105 = await takeCandidate(run, inst, s, c, `#${c.release} arrives`, hold);
    await bootAndTurn(run, inst, `#${c.release} under C`, "Reply with exactly the word ok and nothing else. (rv-t2)", { from: t105.readyFrom });
    run.kept(await inst.shows("rv-t1"), `#${c.release} under C: chat kept`, "the aged conversation is open with its turn");
    await inst.stop();
    // What a killed git leaves: a 0-byte packed-refs.lock. Code from before #105 never clears it and git refuses every
    // ref update while it's there, so on the C launcher the install would take no update by git again; the
    // supervisor clears it when it starts. (An edit or a stray the C launcher refuses to start over until accepted,
    // which makes an install customized: those come under the supervisor, below.)
    const untidy = makeUntidy(inst.app, "lock");
    // Left by a git that died a while ago, as on an aged install: the supervisor leaves a lock under a minute old alone
    // (a git could still be holding it), and with C 302 the handover is seconds after this.
    const lockAt = new Date(Date.now() - 10 * 60_000);
    utimesSync(path.join(inst.app, untidy.lock!), lockAt, lockAt);
    run.pass("untidy: dead lock", `0-byte ${untidy.lock} from 10 minutes ago, before the launcher publish`);
    // The launcher publish: C → Rust supervisor, live, by --trial.
    const pub = await launcherPublish(run, inst, launcher, "handover", hold);
    const cleared = inst.logSince(pub.from).split("\n").find((l) => /git: removed \.git\/packed-refs\.lock/.test(l));
    run.check(cleared && !existsSync(path.join(inst.app, untidy.lock)), "handover: dead lock cleared", cleared?.slice(25, 200) ?? "", `${untidy.lock} ${existsSync(path.join(inst.app, untidy.lock)) ? "still there" : "gone, but not by the supervisor"}`);
    const sl = inst.slots();
    run.check(sl && sl.mode === "slot" && sl.activePath === "app" && sl.active === c.commit && sl.knownGood === kg!.commit, "handover: slots.json", `migrated from the checkout: ${JSON.stringify(sl)}`, `slots.json ${JSON.stringify(sl)}`);
    await bootAndTurn(run, inst, `#${c.release} under the supervisor`, "Reply with exactly the word ok and nothing else. (rv-t3)", { from: pub.from });
    // Going back: the new release fails before it is known-good; the ladder returns to #kg, the data made readable for it.
    await killTwice(run, inst, pub.from, `#${c.release}`);
    const back = await waitFor(() => inst!.slots()?.active === kg!.commit && inst!.head() === kg!.commit, 5 * 60_000);
    const ladder = inst.logSince(pub.from).split("\n").filter((l) => /recovery:/.test(l));
    writeFileSync(path.join(run.dir, "recovery-lines.txt"), ladder.join("\n"));
    if (!back) run.fail("back to the live release", `slots.json ${JSON.stringify(inst.slots())}, HEAD ${inst.head().slice(0, 12)}; ${ladder.slice(-3).join(" | ")}`);
    run.pass(`back to #${kg!.n}`, ladder.map((x) => x.slice(25, 170)).join(" | "));
    run.check(inst.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim() === c.commit, "back: returned-from", `refs/stella/returned-from = ${c.commit.slice(0, 12)}`, `refs/stella/returned-from = ${inst.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim().slice(0, 12) || "unset"}`);
    // Rung 4 logs "the checkout is back at <kg>" (HEAD moved) before "going back to the last working version" (the
    // start): wait for the start's line, or the boot check below meets it as a recovery line after its offset.
    await inst.waitLog(/recovery: rung 4: going back/, 60_000, pub.from);
    from = offsetOfLast(inst, pub.from, /recovery: rung 4: going back/, true) ?? offsetOfLast(inst, pub.from, /recovery: rung 4/, true) ?? pub.from;
    await bootAndTurn(run, inst, `#${kg!.n} after going back`, "Reply with exactly the word ok and nothing else. (rv-t4)", { from });
    run.kept(await inst.shows("rv-t3"), `#${kg!.n} after going back: opens #${c.release}'s chat`, `the conversation #${c.release} answered in is open, its turns shown`);
    const restored = appLogLines(inst, /\[storage-formats\]|step-back|format-snapshots/, 4).concat(ladder.filter((x) => /restored|store/.test(x)));
    if (restored.length) run.note("back: storage", restored.map((x) => x.slice(0, 180)).join(" | "));
    await inst.stop();
    // Forward again on a fixed release: #kg (code from before #105) takes it by git under the supervisor; slots.json
    // follows the checkout it moved.
    channelTo(r1.commit);
    const t1 = await takeCandidate(run, inst, s, { ...c, commit: r1.commit }, `${r1.name} arrives (git, under the supervisor)`);
    const followed = await waitRunning(inst, r1.commit, 3 * 60_000);
    const followLine = inst.logSince(t1.from).split("\n").find((x) => /slots\.json follows it/.test(x));
    run.check(followed, `${r1.name}: slots.json follows the checkout`, followLine?.slice(25, 200) ?? `slots.json active = ${r1.commit.slice(0, 12)}`, `slots.json ${JSON.stringify(inst.slots())} while HEAD = ${inst.head().slice(0, 12)}`);
    await bootAndTurn(run, inst, `${r1.name} running`, "Reply with exactly the word ok and nothing else. (rv-t5)", { from: t1.readyFrom });
    const kg1 = await waitFor(() => inst!.slots()?.knownGood === r1.commit, 3 * 60_000);
    run.check(kg1 && inst.knownGood() === r1.commit, `${r1.name}: known-good`, `slots.json knownGood and refs/stella/known-good = ${r1.commit.slice(0, 12)}`, `slots.json knownGood ${inst.slots()?.knownGood?.slice(0, 12)}, refs/stella/known-good ${inst.knownGood().slice(0, 12)}`);
    await inst.stop();
    // Under the supervisor the checkout picks up what nobody committed: an edit to a tracked file and a stray. The
    // supervisor starts over them; the finished bundles don't care; the source syncer sets them aside.
    makeUntidy(inst.app, "tree");
    run.pass("untidy checkout", `a dirty edit to ${untidy.edited}, an untracked ${untidy.stray}, under ${r1.name}`);
    // A plain update that needs a restart: the finished bundle unpacks into its slot, exit 75, the supervisor starts
    // the slot (the install leaves the checkout it ran from for good).
    serveRune(s, r2.commit);
    channelTo(r2.commit);
    await inst.stop();
    from = inst.logSize();
    const at2 = Date.now();
    inst.start();
    const p2 = await waitPlain(run, inst, r2.commit, r2.name);
    await inst.waitLog(/asked to be started again/, 3 * 60_000, from);
    const rl = inst.logSince(from).split("\n");
    const exit75 = rl.find((x) => /asked to be started again/.test(x));
    // The relaunched Stella is ready a few hundred ms after the exit 75: wait for it rather than read the log once.
    const afterExit = exit75 ? offsetOfLast(inst, from, /asked to be started again/, true) : undefined;
    const readyAfter = afterExit !== undefined ? (await inst.waitLog(/supervisor: ready/, 60_000, afterExit, START_FAIL)).line : undefined;
    const applied2 = appLogSince(inst, at2, /app-source\.plain-appl/, 3);
    run.check(exit75 && readyAfter && inst.slots()?.activePath === `releases/${r2.commit}`, `${r2.name}: restart into its slot`, `${p2.secs.toFixed(0)}s after the start${p2.tapped ? ` (tapped ${p2.tapped})` : ""}; exit 75 → ready in ${exit75 && readyAfter ? timeOf(readyAfter) - timeOf(exit75) : "?"} ms; slots.json releases/${r2.commit.slice(0, 12)}; ${applied2.map((x) => x.slice(25, 220)).join(" | ")}`, `exit 75: ${Boolean(exit75)}, ready after: ${Boolean(readyAfter)}, slots.json ${JSON.stringify(inst.slots())}; ${applied2.join(" | ")}`);
    const r2From = offsetOfLast(inst, from, /asked to be started again/) ?? from;
    await bootAndTurn(run, inst, `${r2.name} after the restart`, "Reply with exactly the word ok and nothing else. (rv-t6)", { from: r2From });
    run.kept(await inst.shows("rv-t5"), `${r2.name}: chat kept`, "the conversation is open with its earlier turns");
    // The aged data's own drafts are prepared as ever (lane=draft:…): only work on the release counts.
    const local2 = appLogSince(inst, at2, /bun install|install-deps|app-source\.prepare-(started|job)|buildOnScratch|scratch build/, 40).filter((l) => !/lane=draft:/.test(l)).slice(-4);
    run.check(!local2.length, `${r2.name}: nothing built here`, "0 bun install, 0 scratch builds (the finished bundle only)", local2.join(" | "));
    const kg2 = await waitFor(() => inst!.slots()?.knownGood === r2.commit, 3 * 60_000);
    run.check(kg2, `${r2.name}: known-good`, `slots.json knownGood = ${r2.commit.slice(0, 12)} (releases/)`, `knownGood ${inst.slots()?.knownGood?.slice(0, 12)}`);
    // A plain update, interface only, slot to slot: swapped into the open window, no restart. The running Stella looks
    // at the channel at its start and every 15 minutes; a start makes it look now.
    serveRune(s, r3.commit);
    channelTo(r3.commit);
    await inst.stop();
    from = inst.logSize();
    const at3 = Date.now();
    inst.start();
    const r3Ready = await inst.waitLog(/supervisor: ready/, 5 * 60_000, from, START_FAIL);
    if (!r3Ready.ok) run.fail(`${r3.name}: start`, r3Ready.why ?? "");
    const p3 = await waitPlain(run, inst, r3.commit, r3.name);
    const applied3 = appLogSince(inst, at3, /app-source\.plain-appl/, 3);
    const relaunched3 = /asked to be started again/.test(inst.logSince(from));
    run.check(/ui-swap/.test(applied3.join(" ")) && !relaunched3 && inst.slots()?.activePath === `releases/${r3.commit}`, `${r3.name}: swapped in`, `${p3.secs.toFixed(0)}s after the start${p3.tapped ? ` (tapped ${p3.tapped})` : ""}: ${applied3.map((x) => x.slice(25, 220)).join(" | ")}; no restart; slots.json releases/${r3.commit.slice(0, 12)}`, `applied: ${applied3.join(" | ") || "none"}; restart: ${relaunched3}; slots.json ${JSON.stringify(inst.slots())}`);
    await sleep(3000);
    run.check(await inst.shows(`rv ${c.release}.3`), `${r3.name}: the window shows it`, `"Music (rv ${c.release}.3)" (a catalog label) on screen without a restart`);
    await bootAndTurn(run, inst, `${r3.name} swapped in`, "Reply with exactly the word ok and nothing else. (rv-t7)", { from });
    run.kept(await inst.shows("rv-t6"), `${r3.name}: chat kept`, "the conversation is open with its earlier turns");
    // The aged data's own drafts are prepared as ever (lane=draft:…): only work on the release counts.
    const local3 = appLogSince(inst, at3, /bun install|install-deps|app-source\.prepare-(started|job)|buildOnScratch|scratch build/, 40).filter((l) => !/lane=draft:/.test(l)).slice(-4);
    run.check(!local3.length, `${r3.name}: nothing built here`, "0 bun install, 0 scratch builds", local3.join(" | "));
    // The checkout follows the running release in the background (once known-good has left it).
    const synced = await waitFor(() => inst!.head() === r3.commit, 6 * 60_000, 5000);
    const sync = appLogLines(inst, /app-source\.(source-sync|sync-set-aside|dead-locks|source-synced)/, 8);
    writeFileSync(path.join(run.dir, "source-sync.txt"), sync.join("\n"));
    const status = inst.git(["status", "--porcelain"]).stdout.trim();
    const lockGone = !existsSync(path.join(inst.app, untidy.lock));
    const strayGone = !existsSync(path.join(inst.app, untidy.stray));
    const aside = sh("bash", ["-c", `ls -R "$1/.git/stella-set-aside" 2>/dev/null | head -20`, "_", inst.app]).stdout.trim();
    run.check(synced && lockGone && !/README\.md/.test(status), "the checkout heals", `HEAD = ${r3.commit.slice(0, 12)}; the 0-byte lock ${lockGone ? "cleared" : "still there"}; stray ${strayGone ? "set aside" : "still there"}; README edit ${/README/.test(status) ? "still dirty" : "set aside"}; set aside: ${aside.split("\n").slice(0, 6).join(" ")}; ${sync.slice(-2).map((x) => x.slice(25, 160)).join(" | ")}`, `HEAD ${inst.head().slice(0, 12)}, lock gone ${lockGone}, status: ${status.slice(0, 200)}; ${sync.slice(-3).join(" | ")}`);
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

/**
 * An install still on the last C launcher (no launcher publish reached it) takes a finished bundle on the plain path:
 * the release's files are mirrored into app/ (ReleaseUpdater.apply → mirrorPrebuiltSlotToAppCheckout), the launcher
 * signs the release commit before the write and the new HEAD after it, exit 75, and C starts it again only because
 * the checkout is signed and clean. While Stella runs, a stray and a repository of someone's own appear in app/: the
 * stray is set aside (C refuses to start over one), the repository stays where it is, excluded.
 */
async function legCPlain(c: Candidate, list: Release[]) {
  const why = cant105(c);
  if (why) return skipLeg("c-plain", why);
  const run = new LegRun("c-plain");
  let inst: Install | undefined;
  try {
    const l = await prepareLine(c, run);
    const r2 = l.byName[`${c.release}.2`]!;
    const kg = opt("known-good") ? resolveRelease(list, opt("known-good")) : list.find((r) => r.commit !== c.commit && sh("git", ["--git-dir", c.git, "merge-base", "--is-ancestor", r.commit, c.commit]).code === 0);
    if (!kg) run.fail("live release", "none found before the candidate");
    const old = await oldLauncher(run);
    run.note("route", `C ${launcherVersion(old)} + #${kg!.n} → #${c.release} (git, under C) → ${r2.name} (finished bundle, mirrored into app/, signed by C, exit 75) with a stray and a repository of someone's own in app/`);
    inst = newRehearsalInstall("c-plain", old);
    const s = served("c-plain", kg!.commit, c);
    await freshInstallOf(run, inst, kg!, c, `#${kg!.n} install`, s, "Reply with exactly the word ok and nothing else. (rv-c0)");
    await inst.stop();
    channelTo(c.commit);
    const t105 = await takeCandidate(run, inst, s, c, `#${c.release} arrives`);
    await bootAndTurn(run, inst, `#${c.release} under C`, "Reply with exactly the word ok and nothing else. (rv-c1)", { from: t105.readyFrom });
    await inst.stop();
    run.check(!existsSync(path.join(inst.root, "slots.json")) || inst.slots()?.activePath === "app", `#${c.release} under C: runs app/`, `slots.json ${JSON.stringify(inst.slots())}`);
    serveRune(s, r2.commit);
    channelTo(r2.commit);
    const from = inst.logSize();
    const at = Date.now();
    inst.start();
    const ready = await inst.waitLog(/supervisor: ready/, 5 * 60_000, from, START_FAIL);
    if (!ready.ok) run.fail(`#${c.release}: starts with ${r2.name} offered`, ready.why ?? "");
    // While Stella runs (a start would refuse them under C until accepted): a stray file, and a repository of someone's
    // own with history of its own.
    const stray = "stray-notes-rv-c.txt";
    writeFileSync(path.join(inst.app, stray), "a stray file someone left here while Stella ran (release-verify)\n");
    const own = "rv-own-repo";
    mkdirSync(path.join(inst.app, own), { recursive: true });
    writeFileSync(path.join(inst.app, own, "notes.md"), "someone's own work (release-verify)\n");
    must("git", ["-C", path.join(inst.app, own), "init", "-q", "-b", "main"]);
    must("git", ["-C", path.join(inst.app, own), "-c", "user.name=rv", "-c", "user.email=rv@stella.sh", "add", "-A"]);
    must("git", ["-C", path.join(inst.app, own), "-c", "user.name=rv", "-c", "user.email=rv@stella.sh", "commit", "-qm", "own work"]);
    const ownHead = must("git", ["-C", path.join(inst.app, own), "rev-parse", "HEAD"]).trim();
    run.pass("while Stella runs: untidy app/", `untracked ${stray}; ${own}/ a repository of its own at ${ownHead.slice(0, 12)}`);
    // Linux holds an automatic restart while the window is open: the person's Update button (or nobody at the computer).
    let tapped = "";
    const moved = await waitFor(() => {
      if (!tapped && appLogSince(inst!, at, /app-source\.update-waiting .*waitingOn=window/, 5).length) {
        void inst!.els().then((e) => {
          const b = e.find((x) => x.role === "button" && /^(Update|Restart to update|Update now|Restart)$/i.test(x.label ?? ""));
          if (b && !tapped) { tapped = b.label!; void inst!.post("/control/input", { events: [{ type: "tap", key: b.key }] }); }
        }).catch(() => undefined);
      }
      return inst!.head() === r2.commit;
    }, 10 * 60_000, 3000);
    const plain = appLogSince(inst, at, /app-source\.(plain-offer|plain-prepared|plain-apply|mirror-|applied|update-waiting)/, 12);
    writeFileSync(path.join(run.dir, `${r2.name}-app.txt`), plain.join("\n"));
    if (!moved) run.fail(`${r2.name}: mirrored into app/`, `HEAD stayed ${inst.head().slice(0, 12)}; app: ${plain.slice(-4).map((x) => x.slice(25, 220)).join(" | ")}`);
    if (tapped) run.note(`${r2.name}: held for the open window`, `tapped "${tapped}" as the person would`);
    const exit75 = await inst.waitLog(/asked to be started again|relaunch requested/, 3 * 60_000, from);
    if (!exit75.ok) run.fail(`${r2.name}: exit 75`, exit75.why ?? "");
    const after = offsetOfLast(inst, from, /asked to be started again|relaunch requested/, true) ?? from;
    const verified = await inst.waitLog(/verify: HEAD signed and clean/, 2 * 60_000, after, [/changed outside Stella/, /has no signature this install accepts/]);
    const readyAgain = verified.ok ? await inst.waitLog(/supervisor: ready/, 2 * 60_000, after, START_FAIL) : verified;
    const since = inst.logSince(from);
    writeFileSync(path.join(run.dir, `${r2.name}-launcher.txt`), since);
    run.check(verified.ok && readyAgain.ok && !/changed outside Stella/.test(since), `${r2.name}: C starts it again`, `${verified.line?.slice(25, 120)}; ${readyAgain.line?.slice(25, 120)}; exit 75 → ready ${exit75.line && readyAgain.line ? timeOf(readyAgain.line) - timeOf(exit75.line) : "?"} ms; 0 "changed outside Stella"`, `${verified.why ?? readyAgain.why ?? ""}; ${since.split("\n").filter((x) => /verify:|outside|signing:/.test(x)).slice(-4).join(" | ")}`);
    const mirror = appLogSince(inst, at, /app-source\.(mirror-|plain-apply|applied)/, 8);
    run.check(mirror.some((x) => /mirror-git.*aligned=true/.test(x)) && !mirror.some((x) => /mirror-refused|mirror-not-clean/.test(x)), `${r2.name}: the mirror`, mirror.map((x) => x.slice(25, 200)).join(" | "), mirror.join(" | ") || "no mirror lines");
    const status = inst.git(["status", "--porcelain", "--untracked-files=all"]).stdout.trim();
    const asideHit = sh("bash", ["-c", `find "$1/.git/stella-set-aside" -name "$2" 2>/dev/null | head -1`, "_", inst.app, stray]).stdout.trim();
    run.check(!existsSync(path.join(inst.app, stray)) && asideHit, `${r2.name}: the stray is set aside`, path.relative(inst.app, asideHit), `${stray} ${existsSync(path.join(inst.app, stray)) ? "still in app/" : "gone, not in .git/stella-set-aside"}`);
    const ownNow = sh("git", ["-C", path.join(inst.app, own), "rev-parse", "HEAD"]).stdout.trim();
    const exclude = existsSync(path.join(inst.app, ".git/info/exclude")) ? readFileSync(path.join(inst.app, ".git/info/exclude"), "utf8") : "";
    run.check(ownNow === ownHead && existsSync(path.join(inst.app, own, "notes.md")) && exclude.split("\n").some((x) => x.replace(/^\/|\/$/g, "") === own), `${r2.name}: the repository of someone's own stays`, `${own}/ at ${ownNow.slice(0, 12)} with its notes.md, excluded in .git/info/exclude`, `HEAD ${ownNow.slice(0, 12) || "gone"}, notes.md ${existsSync(path.join(inst.app, own, "notes.md"))}, exclude: ${exclude.slice(-200)}`);
    run.check(inst.head() === r2.commit && !status, `${r2.name}: app/ is the release, clean`, `HEAD = ${r2.commit.slice(0, 12)}, git status empty`, `HEAD ${inst.head().slice(0, 12)}, status: ${status.slice(0, 200)}`);
    await bootAndTurn(run, inst, `${r2.name} under C`, "Reply with exactly the word ok and nothing else. (rv-c2)", { from: after });
    run.kept(await inst.shows("rv-c1"), `${r2.name}: chat kept`, "the conversation is open with its earlier turn");
    const local = appLogSince(inst, at, /bun install|install-deps|app-source\.prepare-(started|job)|buildOnScratch|scratch build/, 40).filter((x) => !/lane=draft:/.test(x)).slice(-4);
    run.check(!local.length, `${r2.name}: nothing built here`, "0 bun install, 0 scratch builds (the finished bundle only)", local.join(" | "));
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}
async function legCustomFallback(c: Candidate, launcher: string) {
  const why = cant105(c);
  if (why) return skipLeg("custom-fallback", why);
  const run = new LegRun("custom-fallback");
  let inst: Install | undefined;
  try {
    await prepareLine(c, run);
    channelTo(c.commit);
    inst = newRehearsalInstall("custom-fallback", launcher);
    routeInstall(inst.home, ARTIFACTS_PROD, served("custom-fallback", c.commit, c));
    inst.start();
    await bootAndTurn(run, inst, "fresh #105 install", "Reply with exactly the word ok and nothing else. (rv-d1)", { firstRun: true });
    const sl = inst.slots();
    run.check(sl?.mode === "slot" && sl.activePath === `releases/${c.commit}`, "fresh: release slot", `slots.json ${JSON.stringify(sl)}`);
    const madeCheckout = await waitFor(() => inst!.head() === c.commit, 6 * 60_000, 5000);
    run.check(madeCheckout, "fresh: the checkout", `the source syncer made app/ at ${c.commit.slice(0, 12)} behind the open window`, `app/ HEAD ${inst.head().slice(0, 12) || "none"}`);
    const kgOk = await waitFor(() => inst!.slots()?.knownGood === c.commit, 3 * 60_000);
    run.check(kgOk, "fresh: known-good", `slots.json knownGood = ${c.commit.slice(0, 12)}`);
    await inst.stop();
    // A modify-stella draft that breaks the start, applied the way Stella applies one (the checkout moves to it, the
    // install records its change and runs the checkout: mode custom on its base release).
    const id = ["-c", "user.name=Stella", "-c", "user.email=draft@stella.sh"];
    must("git", ["-C", inst.app, "checkout", "-q", "-b", "draft/rv-broken-start"]);
    const mainTsx = path.join(inst.app, "packages/desktop-rune/host/main.tsx");
    writeFileSync(mainTsx, `throw new Error("release-verify: a draft that breaks the start");\n${readFileSync(mainTsx, "utf8")}`);
    must("git", ["-C", inst.app, ...id, "commit", "-qam", "draft: a change that breaks the start (release-verify)"]);
    const draft = inst.head();
    const rec = sh("bun", ["-e", `const c = await import(${JSON.stringify(path.join(REPO, "packages/desktop-rune/main/services/app-source/customization-classifier.ts"))}); const s = await import(${JSON.stringify(path.join(REPO, "packages/desktop-rune/main/services/app-source/release-slots.ts"))});
await c.recordCustomizationApplied({ installRoot: ${JSON.stringify(inst.root)}, customHead: ${JSON.stringify(draft)}, baseRelease: ${JSON.stringify(c.commit)}, reason: "draft" });
const st = await s.enterCustomMode({ installRoot: ${JSON.stringify(inst.root)}, customHead: ${JSON.stringify(draft)}, baseRelease: ${JSON.stringify(c.commit)} });
const k = await c.classifyInstallCustomization({ installRoot: ${JSON.stringify(inst.root)}, sourceAppDir: ${JSON.stringify(inst.app)}, upstreamBranch: "rune" });
console.log(JSON.stringify({ slots: st, customized: k.customized, reason: k.reason }));`], { cwd: REPO });
    if (rec.code !== 0) run.fail("custom draft", rec.stderr.slice(-400));
    run.pass("custom draft applied", `draft/rv-broken-start ${draft.slice(0, 12)} on ${c.commit.slice(0, 12)}: ${rec.stdout.trim().slice(0, 400)}`);
    const from = inst.logSize();
    inst.start();
    const fell = await waitFor(() => inst!.slots()?.mode === "slot" && inst!.slots()?.active === c.commit, 10 * 60_000);
    const ladder = inst.logSince(from).split("\n").filter((x) => /recovery:|supervisor: .*(stopped|failed|didn't)/.test(x));
    writeFileSync(path.join(run.dir, "recovery-lines.txt"), ladder.join("\n"));
    if (!fell) run.fail("fallback to the clean release", `slots.json ${JSON.stringify(inst.slots())}; ${ladder.slice(-3).join(" | ")}`);
    const s2 = inst.slots()!;
    run.check(/rung 1/.test(ladder.join("\n")) && /rung 2/.test(ladder.join("\n")) && s2.customFallbackFrom === draft && s2.activePath === `releases/${c.commit}`, "fallback to the clean release", `${ladder.filter((x) => /rung/.test(x)).map((x) => x.slice(25, 170)).join(" | ")}; slots.json mode slot, customFallbackFrom ${s2.customFallbackFrom?.slice(0, 12)}`, `slots.json ${JSON.stringify(s2)}; ${ladder.join(" | ").slice(0, 400)}`);
    run.check(inst.git(["rev-parse", "--verify", "--quiet", "refs/heads/draft/rv-broken-start"]).stdout.trim() === draft && inst.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim() === draft, "the draft is kept", `refs/heads/draft/rv-broken-start and refs/stella/returned-from = ${draft.slice(0, 12)}`);
    // From the end of the rung 2 line: the start it announces is what should be ready, and its own "recovery:" is no failure.
    const readyFrom = offsetOfLast(inst, from, /recovery: rung 2/, true) ?? from;
    await bootAndTurn(run, inst, "clean release after the fallback", "Reply with exactly the word ok and nothing else. (rv-d2)", { from: readyFrom });
    run.kept(await inst.shows("rv-d1"), "after the fallback: chat kept", "the conversation from before the draft is open");
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

/** An install that skipped releases: N-5 (its own published bundle, under the field launcher) takes the candidate
 *  straight away, then the launcher publish puts it on the supervisor (slots.json, mode slot). */
async function legSkipFive(c: Candidate, launcher: string, list: Release[]) {
  const run = new LegRun("skip-five");
  const inst0 = { v: undefined as Install | undefined };
  try {
    const back = Number(opt("skip-back", "5"));
    const from = releaseBack(list, c.major, back);
    if (!from) run.fail(`release ${back} back`, `no published release ${c.major - back} on rune`);
    const pre = await preLauncher(run, launcher);
    run.note("route", `#${from!.n} (${from!.commit.slice(0, 12)}, ${from!.date.slice(0, 10)}) → candidate #${c.release} ${c.commit.slice(0, 12)}, ${back} releases at once${supervisor ? `, then launcher ${launcherVersion(launcher)}` : ""}`);
    if (supervisor) { await rehearsalKeysOnce(); await prepareLine(c, run); channelTo(c.commit); }
    const inst = supervisor ? newRehearsalInstall("skip-five", pre) : newInstall("skip-five", pre);
    inst0.v = inst;
    const s = served("skip-five", from!.commit, c);
    await freshInstallOf(run, inst, from!, c, `#${from!.n} install`, s, "Reply with exactly the word ok and nothing else. (rv-f1)");
    await inst.stop();
    const { readyFrom } = await takeCandidate(run, inst, s, c, `${back} releases at once`);
    await bootAndTurn(run, inst, "candidate after the skip", "Reply with exactly the word ok and nothing else. (rv-f2)", { from: readyFrom });
    run.kept(await inst.shows("rv-f1"), "candidate after the skip: chat kept", `the chat from #${from!.n} is open with its turn`);
    if (supervisor && is105(c)) {
      await inst.stop();
      const pub = await launcherPublish(run, inst, launcher, "launcher", {});
      const sl = inst.slots();
      run.check(sl?.mode === "slot" && sl.active === c.commit, "on the supervisor: slots.json", JSON.stringify(sl));
      await bootAndTurn(run, inst, "candidate on the supervisor", "Reply with exactly the word ok and nothing else. (rv-f3)", { from: pub.from });
      run.kept(await inst.shows("rv-f1"), "on the supervisor: chat kept", `the chat from #${from!.n} is still open`);
    }
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst0.v, e);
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
  { const id = readGateIdentity(); log(`gate identity: ${gateIdentity.off ? "off (--fresh-identity: every install starts a trial of its own)" : id ? `${gateIdentity.dir} (captured ${id.capturedAt}); installs share its signed-out trial` : `none yet; the first install that answers is kept in ${gateIdentity.dir}`}`); }
  mkdirSync(BASE, { recursive: true });
  await syncMirror(MIRROR, log);
  standin = await startStandIn({ port: port(), files: path.join(WORK, "files"), log: path.join(OUT, "standin.log") });
  mkdirSync(path.join(WORK, "files"), { recursive: true });
  let want = opt("candidate", "staged");
  let candGit = path.resolve(opt("candidate-git", MIRROR));
  if (want === "local") {
    // This checkout's source published as the candidate on a local copy of the real upstream (never Artifacts).
    if (!opt("release")) throw new Error("--candidate local needs --release <n>");
    const made = localReleaseLine({ mirror: MIRROR, work: path.join(WORK, "local"), sourceRef: opt("candidate-source", "HEAD"), release: opt("release"), keys: await rehearsalKeysOnce(), next: [], enginePin: enginePinOnce(), log });
    candGit = made.git;
    want = made.releases[0]!.commit;
    if (!args.includes("--unsigned")) args.push("--unsigned");
  }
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
  supervisor = isSupervisor(launcher);
  log(`launcher: ${launcher}${opt("launcher") ? "" : " (dl.stella.sh/launcher/stable)"} (${supervisor ? "the Rust supervisor" : "C"} ${launcherVersion(launcher)})`);
  if (legs.some((l) => ["fresh", "jump", "rollback", "aged-transition", "c-plain", "custom-fallback", "skip-five"].includes(l))) display = await startDisplay(WORK);
  for (const leg of legs) {
    // A launcher one leg published (aged-transition, skip-five) is not on the stand-in for the next: each leg's
    // installs start on the launcher it names and see a launcher release only when it publishes one.
    rmSync(path.join(standin.files, "launcher", "stable"), { recursive: true, force: true });
    if (leg === "fresh") await legFresh(candidate, launcher);
    if (leg === "jump") await legJump(candidate, launcher, list);
    if (leg === "rollback") await legRollback(candidate, launcher, list);
    if (leg === "fetch") await legFetch(candidate, list);
    if (leg === "old-reader") await legOldReader(candidate, list);
    if (leg === "aged-transition") await legAgedTransition(candidate, launcher, list);
    if (leg === "c-plain") await legCPlain(candidate, list);
    if (leg === "custom-fallback") await legCustomFallback(candidate, launcher);
    if (leg === "skip-five") await legSkipFive(candidate, launcher, list);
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