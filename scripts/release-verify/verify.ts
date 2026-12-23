#!/usr/bin/env bun
// Release verification: the paths users really take, on real installs, before a release is promoted.
//
//   bun scripts/release-verify/verify.ts [--candidate staged|<commit>] [--candidate-git <bare repo>] [--unsigned]
//       [--known-good <release n|commit>] [--jump-back 3] [--legs startup|fresh,jump,rollback,fetch,old-reader] [--idle-chat]
//       [--aged-git <.git>] [--aged-data <dir>] [--launcher <file>] [--out <proof dir>] [--work <dir>] [--keep]
//
// Contract (other tooling builds on it; keep it stable, extend it additively):
// - Exit 0 = every leg run passed; 1 = some leg failed (the release must not be promoted); 2 = the verifier couldn't run.
// - <out>/summary.json: { verdict: "pass"|"fail"|"error", candidate: {commit, release, source, signed}, platform, liveTip,
//   launcher: {custom, version}, startedAt,
//   finishedAt, host, legs: [{ leg, ok, skipped?, why?, secs, steps: [{ step, ok, detail, at }], proof: string[] }] }.
//   <out>/summary.md says the same for people; each leg's logs and screenshots are in <out>/<leg>/.
// - The last stdout line is `RELEASE-VERIFY <PASS|FAIL|ERROR> <out>/summary.json`.
//
// Legs (README.md beside this file says what each guarantees and its limits):
//   startup    (opt-in) signed native first launch and previous install taking the candidate, each stable 40s.
//              --idle-chat with startup or fresh: leave the real composer idle for 65s on first boot.
//   fresh      a first install from the candidate's app bundle, nothing pre-installed (the bundle-first launcher path,
//              hydration after start), boots to a Starter AI reply, exercises UI + retained-host drafts on capable
//              candidates (no engine restart), then answers again after a cold relaunch.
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
//   own-fallback  (opt-in) a personal change that breaks once the next release is merged into it: the launcher goes back to
//              the last version that worked with it, else to the newest clean release; with --old-launcher <a supervisor
//              from before that> an install left on its first release goes forward again.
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
// Runs on Linux (omarchy), macOS and Windows. Everything runs on copies in --work (default <base>/run-<id>; base
// /var/tmp/stella-rv on Linux, /private/tmp/stella-rv on macOS, C:\stella-scratch\stella-rv or %TEMP%\stella-rv on
// Windows). Linux installs are jailed (bwrap: /home and /run/user hidden), so the user's own Stella, ~/.stella, session
// and keyring are out of reach; on macOS and Windows each install has its own HOME, launcher key file and (macOS)
// scratch keychain, and only its own processes are ever stopped (lib/rig.ts). Legs that need the Linux C launcher
// (aged-transition, c-plain, and the pre-#105 installs of jump, rollback and skip-five on the supervisor) are skipped
// elsewhere, as are legs that need an aged install's .git when there is none (--aged-git).
//
// fresh is zero-injection: the published (or --launcher) launcher with nothing set for it (no namespace, no test key,
// no rehearsal setting) installs the candidate as a new user's computer would, a modify-stella draft lands on it, it
// survives a cold relaunch, and the next published update arrives and keeps the draft (see legFresh).
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processTable, same } from "../../packages/desktop-rune/scripts/process-table.ts";
import { copyAgedData, deleteNamed, reflinkCopy, SCHEDULE_STATE, storesIn, swapInAgedGit } from "./lib/aged.ts";
import { buildCLauncher, buildSignedBundle, isSupervisor, channelManifestUrl, lastCSource, launcherVersion, localReleaseLine, makeUntidy, platformKey, publishChannel, rehearsalEnv, rehearsalKeys, stageLauncherRelease, type Keys, type LocalRelease } from "./lib/rehearsal.ts";
import { gateIdentity, hostFreeEnv, Install, LINUX, MAC, must, readGateIdentity, retireGateIdentity, sh, sleep, startDisplay, stopDisplay, WIN, type Display } from "./lib/rig.ts";
import { startStandIn, type StandIn } from "./lib/standin.ts";
import { ARTIFACTS_PROD, authEnv, bootstrap, fileUrl, makeServed, NOTES, PROD_BACKEND, refOf, releaseBack, releases, resolveRelease, routeInstall, serveRune, syncMirror, type Release, type Served } from "./lib/upstream.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const args = process.argv.slice(2);
const opt = (name: string, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : fallback;
};
const has = (name: string) => args.includes(`--${name}`);
if (has("help")) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
  process.exit(0);
}

if (has("fresh-identity")) gateIdentity.off = true;
if (opt("identity")) gateIdentity.dir = path.resolve(opt("identity"));

const DEFAULT_LEGS = ["fresh", "jump", "rollback", "fetch", "old-reader", "aged-transition", "c-plain", "custom-fallback", "skip-five"] as const;
const ALL_LEGS = [...DEFAULT_LEGS, "startup", "moments", "back", "own-fallback"] as const;
type LegName = (typeof ALL_LEGS)[number];
const legs = (opt("legs", DEFAULT_LEGS.join(",")).split(",").map((s) => s.trim()).filter(Boolean)) as LegName[];
for (const l of legs) if (!ALL_LEGS.includes(l)) { console.log(`unknown leg ${l}`); process.exit(2); }
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.resolve(opt("out", path.join(os.homedir(), ".stella/outputs/release-verify", stamp)));
/** This computer's app bundle platform (linux-x64, darwin-arm64, win-x64, …). */
const PLATFORM = platformKey();
const BASE = LINUX ? "/var/tmp/stella-rv" : MAC ? path.join(realpathSync("/tmp"), "stella-rv") : existsSync("C:\\stella-scratch") ? "C:\\stella-scratch\\stella-rv" : path.join(os.tmpdir(), "stella-rv");
const WORK = path.resolve(opt("work", path.join(BASE, `run-${stamp}-${process.pid}`)));
// Pinned historical proof from an existing upstream snapshot: no fetch, not the live staged ref.
const snapshot = legs.length === 1 && legs[0] === "startup" && /^[a-f0-9]{40}$/.test(opt("candidate")) && opt("candidate-git");
const MIRROR = snapshot ? path.resolve(snapshot) : path.join(BASE, "mirror.git");
const DL = "https://dl.stella.sh/app-bundles/stella-app-prod";
if (legs.includes("startup") && existsSync(WORK) && readdirSync(WORK).length) {
  console.error(`startup requires an empty private --work directory; refusing to use or remove ${WORK}`);
  process.exit(2);
}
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

const STABLE = "https://dl.stella.sh/launcher/stable";
const download = (url: string, file: string) => must(WIN ? "curl.exe" : "curl", ["-fsSL", "--retry", "3", "-o", file, url], { timeoutMs: 10 * 60_000 });

/** The launcher every install of the run starts: --launcher, else this OS's published stable launcher. Linux: the
 *  binary. macOS: the executable inside the .app (--launcher a .app, a .zip of one, or the published Stella-macos.zip,
 *  unpacked with ditto). Windows: Stella.exe. */
async function launcherBinary() {
  const given = opt("launcher") ? path.resolve(opt("launcher")) : "";
  if (MAC) {
    let app = given;
    if (!given || given.endsWith(".zip")) {
      const zip = given || path.join(WORK, "Stella-macos.zip");
      if (!given) download(`${STABLE}/Stella-macos.zip`, zip);
      const dest = path.join(WORK, "launcher-app");
      rmSync(dest, { recursive: true, force: true });
      mkdirSync(dest, { recursive: true });
      must("ditto", ["-x", "-k", zip, dest]);
      app = readdirSync(dest).filter((n) => n.endsWith(".app")).map((n) => path.join(dest, n)).sort((a, b) => Number(!a.endsWith("Stella.app")) - Number(!b.endsWith("Stella.app")))[0] ?? path.join(dest, "Stella.app");
    }
    if (!app.endsWith(".app")) return app;
    const named = path.join(app, "Contents", "MacOS", "StellaLauncher");
    if (existsSync(named)) return named;
    const exe = sh("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", path.join(app, "Contents", "Info.plist")]).stdout.trim();
    if (!exe || !existsSync(path.join(app, "Contents", "MacOS", exe))) throw new Error(`${app} has no launcher executable (Contents/MacOS/StellaLauncher or its CFBundleExecutable)`);
    return path.join(app, "Contents", "MacOS", exe);
  }
  if (given) return given;
  if (WIN) {
    const file = path.join(WORK, "Stella.exe");
    download(`${STABLE}/Stella.exe`, file);
    return file;
  }
  const file = path.join(WORK, "stella-launcher");
  download(`${STABLE}/stella-launcher-linux-${process.arch === "arm64" ? "arm64" : "x64"}`, file);
  chmodSync(file, 0o755);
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

type SignedBundle = { url: string; commit: string; engine: string; generation: number };

/** Fail before opening a window. The launcher and updater independently verify the signatures and archive bytes. */
async function signedBundle(commit: string): Promise<SignedBundle> {
  const url = `${DL}/${commit}/app-bundle.json`;
  const r = await fetch(`${url}?nc=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}; assemble the signed catalog before verification`);
  const m = await r.json() as { commit?: string; release?: unknown; complete?: boolean; platforms?: Record<string, { sha256?: string; complete?: boolean }> };
  const { appReleaseKeysFor, openAppRelease } = await import("../../packages/contracts/app-release.ts");
  const { APP_RELEASE_PUBLIC_KEYS } = await import("../../packages/contracts/app-release-keys.ts");
  const opened = openAppRelease("stella-app-bundle", m.release, appReleaseKeysFor(APP_RELEASE_PUBLIC_KEYS, "stella-app-prod"));
  if (!opened.ok) throw new Error(`${url}: no valid signed catalog (${opened.reason})`);
  const s = opened.statement;
  const platform = s.platforms[PLATFORM];
  const entry = m.platforms?.[PLATFORM];
  if (s.namespace !== "stella-app-prod" || s.branch !== "rune" || s.commit !== commit || m.commit !== commit) throw new Error(`${url}: signed catalog does not name stella-app-prod/rune ${commit}`);
  if (!platform || !entry || entry.sha256 !== platform.sha256) throw new Error(`${url}: missing or mismatched signed ${PLATFORM} archive; assemble the catalog with this platform`);
  if (!platform.engine || !(entry.complete || m.complete)) throw new Error(`${url}: ${PLATFORM} is not a finished, engine-pinned bundle`);
  return { url, commit, engine: platform.engine.version, generation: s.source.issuedAt };
}

/** A signed candidate must use its own published catalog. Only explicit unsigned local rehearsals may build. */
async function candidateManifest(c: Candidate, run: LegRun): Promise<string> {
  if (c.signed) {
    const { url } = await signedBundle(c.commit);
    run.note("candidate bundle", `signed ${PLATFORM} catalog ${url}`);
    return url;
  }
  const out = path.join(WORK, "bundles");
  const entryFile = path.join(out, c.commit, `app-${PLATFORM}.json`);
  if (!existsSync(entryFile)) {
    const t0 = Date.now();
    const env: Record<string, string | undefined> = hostFreeEnv();
    for (const k of ["CLOUDFLARE_API_TOKEN", "NODE_ENV", "STELLA_APP_RELEASE_SIGNING_KEY"]) delete env[k];
    const r = sh("node", ["scripts/publish-app-bundle.mjs", "build", "--namespace", "stella-app-rvtest", "--branch", "rune", "--commit", c.commit, "--source", fileUrl(c.git), "--backend", process.env.RV_BACKEND || PROD_BACKEND, "--out", out], { cwd: REPO, env, timeoutMs: 30 * 60_000 });
    writeFileSync(path.join(run.dir, "bundle-build.log"), r.stdout + r.stderr);
    if (r.code !== 0 || !existsSync(entryFile)) run.fail("candidate bundle", `publish-app-bundle.mjs build failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
    run.pass("candidate bundle", `built ${PLATFORM} bundle in ${((Date.now() - t0) / 1000).toFixed(0)}s (${/a fresh install boots from it[^\n]*/.exec(r.stdout + r.stderr)?.[0] ?? "built"})`);
  }
  const entry = JSON.parse(readFileSync(entryFile, "utf8")) as Record<string, unknown>;
  const file = String(entry.file);
  mkdirSync(path.join(standin!.files, c.commit), { recursive: true });
  const served = path.join(standin!.files, c.commit, file);
  if (!existsSync(served)) copyFileSync(path.join(out, c.commit, file), served);
  const manifest = { format: 1, commit: c.commit, platforms: { [PLATFORM]: { ...entry, url: `${standin!.url}/rv/files/${c.commit}/${file}` } } };
  writeFileSync(path.join(standin!.files, `candidate-${c.commit.slice(0, 12)}.json`), JSON.stringify(manifest, null, 2));
  return `${standin!.url}/rv/files/candidate-${c.commit.slice(0, 12)}.json`;
}

function served(name: string, rune: string, c: Candidate): Served {
  // The rehearsal's own releases after the candidate (lib/rehearsal.ts) are served from the same repo.
  // A rehearsal line's releases carry its notes (signed with the rehearsal key): served from the line first, as the
  // real upstream serves a published release's notes.
  if (line) return makeServed(MIRROR, path.join(WORK, `${name}-upstream.git`), rune, true, [line.git, ...(c.git === MIRROR || c.git === line.git ? [] : [c.git])]);
  return makeServed(MIRROR, path.join(WORK, `${name}-upstream.git`), rune, c.signed, [...(c.git === MIRROR ? [] : [c.git])]);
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

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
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
    if (tapped || !appLogLines(inst, /app-source\.update-waiting .*waitingOn=(window|in-use)/, 20).some((l) => timeOf(l) >= t0)) continue;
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

/**
 * fresh: zero-injection. The launcher under test (the published one, or --launcher) installs with NOTHING set for it:
 * no namespace, no test key, no rehearsal setting; its only differences from a new user's computer are where the
 * bootstrap's bundle offer and the upstream's git objects come from (the stand-in's bootstrap names the release's own
 * signed manifest; the install's ~/.gitconfig routes the real Artifacts URL to a local copy of the real upstream). So a
 * release that can't find its namespace, its history or its checkout on a fresh install fails here, as #105.0 would have.
 * On one install (runZeroInjectionFreshLifecycle): a fresh install of a release, a modify-stella draft made exactly as
 * the skill says lands on it, it survives a cold relaunch, and the next published release arrives and keeps it.
 *  - a newer published release after the candidate (an older --candidate): one install, candidate → that release;
 *  - the candidate is the newest (the gate before promote): the candidate's own install (fresh → draft → relaunch), and
 *    a second install of the release before it (fresh → draft → relaunch → the candidate arrives and keeps the draft);
 *  - an unsigned candidate (--candidate local / --unsigned): its rehearsal line (rvtest key and files, still no
 *    namespace setting), the candidate → its next local release.
 */
/** Every published commit on `ref` (a Stella-Release trailer and a release note), newest first. */
function releasesAll(gitDir: string, ref: string): Release[] {
  const out = must("git", ["--git-dir", gitDir, "log", "--first-parent", "--format=%H%x09%cI%x09%(trailers:key=Stella-Release,valueonly,separator=)", ref]);
  const notes = new Set(sh("git", ["--git-dir", gitDir, "notes", "--ref", NOTES, "list"]).stdout.split("\n").map((l) => l.split(" ")[1]).filter(Boolean));
  return out.split("\n").map((l) => l.split("\t")).filter(([commit, , n]) => commit && n?.trim() && notes.has(commit)).map(([commit, date, n]) => ({ n: n!.trim(), major: Number.parseInt(n!, 10), commit: commit!, date: date ?? "" }));
}

/** A first good frame isn't a pass: e.g. the Windows #107 engine panicked in spans.rs after 20–30 idle seconds.
 *  Check the entire generation, not just lines since ready. A supervisor recovery must never rescue this verdict. */
const BOOT_FAULT = /supervisor: (?:stella-engine (?:is exiting|exited)|Stella (?:asked to be started again|reported failure)|relaunching|no ready|ready after)|relaunch requested|install: installing packages|hydrate:|bun install/i;
const APP_FAULT = /panicked at|fatal runtime error|panic in a function|thread .* panicked|Cannot find (?:module|package)|\[ui\] first load failed|app-source\.release-signature-refused/i;

async function watchBoot(run: LegRun, inst: Install, target: SignedBundle, label: string, from: number, idle = false, duration = 40_000) {
  const short = target.commit.slice(0, 12);
  const state = () => {
    const log = inst.logSince(from);
    const bad = log.split("\n").find((l) => BOOT_FAULT.test(l) || START_FAIL.some((f) => f.test(l)));
    const fault = appLogLines(inst, APP_FAULT, 1)[0];
    if (bad || fault) run.fail(label, [bad, fault].filter(Boolean).join(" | "));
    const spawns = log.split("\n").filter((l) => l.includes("supervisor: spawned "));
    const m = /supervisor: spawned stella-engine (\S+) pid (\d+) for (\w+) \(releases[/\\]([a-f0-9]+)\), gen 1\b/.exec(spawns[0] ?? "");
    const sl = inst.slots();
    if (spawns.length !== 1 || !m || m[1] !== target.engine || m[3] !== short || m[4] !== target.commit ||
        sl?.mode !== "slot" || sl.active !== target.commit || sl.activePath !== `releases/${target.commit}`) {
      run.fail(label, `expected one first spawn of ${short} engine ${target.engine}; ${spawns.join(" | ") || "no spawn"}; slots ${JSON.stringify(sl)}`);
    }
    return Number(m![2]);
  };
  const ready = await inst.waitLog(/supervisor: ready \(/, 4 * 60_000, from, [...START_FAIL, BOOT_FAULT]);
  if (!ready.ok) run.fail(label, `${ready.why}; ${appLogLines(inst, APP_FAULT, 2).join(" | ")}`);
  const pid = state();
  const table = processTable();
  const engine = table.get(pid);
  const parent = table.get(inst.launcherPid());
  if (!engine || !parent || engine.ppid !== parent.pid) return run.fail(label, `no live engine ${pid} under launcher ${inst.launcherPid()}`);
  const alive = () => {
    const now = processTable();
    if (state() !== pid || !same(now, engine) || !same(now, parent)) run.fail(label, `launcher ${parent.pid} or engine ${pid} exited or changed`);
  };
  if (!(await inst.waitCtl(45_000))) run.fail(label, "the native window did not answer");
  if (idle) await inst.onboard();
  const visible = async () => {
    const els = await inst.els();
    if (!els.length || (idle && !els.some((e) => e.role === "textbox" && e.key.startsWith("composer-input")))) {
      run.fail(label, idle ? "the real chat composer is not visible" : "the window stopped answering");
    }
  };
  // Onboarding can still be animating after the button is tapped. Start the clock only in the open chat.
  if (idle) {
    for (let i = 0; i < 20; i++) {
      if ((await inst.els()).some((e) => e.role === "textbox" && e.key.startsWith("composer-input"))) break;
      await sleep(500);
    }
  }
  await visible();
  alive();
  const rec = releaseState(inst);
  run.check(rec.text && rec.rows.some((r) => r.ns === "stella-app-prod" && r.branch === "rune" && Number(r.floor) === target.generation),
    `${label}: ready`, `${short} engine ${target.engine} pid ${pid}, signed slot generation ${target.generation}; ${ready.line}`, `unexpected app-release-state ${rec.text || "missing"}`);
  if (!duration) return;
  const ms = idle ? 65_000 : duration;
  const begin = performance.now();
  do {
    await sleep(Math.min(3000, Math.max(1, ms - (performance.now() - begin))));
    alive();
    await visible();
  } while (performance.now() - begin < ms);
  const shot = await inst.shot(path.join(run.dir, `${idle ? "idle-chat" : label}.png`));
  if (shot) run.proof.push(path.relative(OUT, shot));
  alive();
  run.pass(idle ? "idle chat" : `${label}: stable`, `${Math.floor((performance.now() - begin) / 1000)} seconds on ${short}, ${idle ? "real composer open, " : ""}same live launcher and engine ${pid}, responsive window, no relaunch, exit or panic`);
}

/** Plain installs read the PUBLIC moving tip directly, not the launcher's bootstrap. Before promote that tip
 *  cannot advertise the candidate. Run the previous slot's actual check/prepare/apply while closed, with only
 *  its channel read routed to the immutable signed catalog. No changes to either slot or the launcher process.
 *  The previous release supplies the signing keys, policy, data check, download, engine stage and slot switch. */
function updateClosedInstall(run: LegRun, inst: Install, previous: SignedBundle, candidate: SignedBundle) {
  if (inst.pids().length || inst.running() !== previous.commit) run.fail("update", "the previous install is not stopped on its original slot");
  const slot = path.join(inst.root, "releases", previous.commit);
  const pin = JSON.parse(readFileSync(path.join(slot, "packages/desktop/launcher.json"), "utf8"));
  const bun = path.join(inst.root, "runtimes", `bun-${pin.bun.version}`, WIN ? "bun.exe" : "bun");
  // The finished standalone host bundles these dependencies. Running its source directly needs them on the
  // resolver's path, outside the immutable slot, just for this invocation (no package install in the app).
  const modules = path.join(inst.dir, "node_modules");
  mkdirSync(modules);
  try {
    for (const [workspace, name] of [["contracts", "@noble"], ["node-shared", "effect"]] as const) {
      symlinkSync(path.join(REPO, "packages", workspace, "node_modules", name), path.join(modules, name), WIN ? "junction" : "dir");
    }
    const script = `
      import { resolveInstallLayout, ReleaseUpdater } from "./packages/desktop-rune/main/services/app-source/release-updater.ts";
      import { pinnedReleaseKeys } from "./packages/desktop-rune/main/services/app-source/release-signature.ts";
      const layout = resolveInstallLayout(process.cwd(), ${JSON.stringify(inst.app)});
      if (!layout.slot || layout.runningCommit !== "${previous.commit}") throw Error("not running the previous slot");
      const get = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        const url = new URL(String(input));
        if (url.origin + url.pathname === "${DL}/app-bundle-rune.json") input = "${candidate.url}" + url.search;
        return get(input, options);
      };
      let restart = false;
      const updater = new ReleaseUpdater({
        layout, branch: () => "rune", keys: () => pinnedReleaseKeys(false).keys,
        baseUrl: "https://dl.stella.sh/app-bundles", allowLocal: false, stellaDataDir: ${JSON.stringify(inst.data)},
        log: (event, data) => console.log(event, JSON.stringify(data)), onChange() {}, holdStateForRelaunch() {},
        applyRelease() {}, applyRendererChanges() {}, reloadCatalogs() {}, relaunch() { restart = true; },
      });
      try {
        const offer = await updater.check();
        if (offer?.commit !== "${candidate.commit}") throw Error("candidate not offered: " + JSON.stringify(offer));
        const applied = await updater.apply({ auto: true });
        if (!restart || applied.from !== layout.runningCommit || applied.to !== offer.commit) throw Error("not applied: " + JSON.stringify(applied));
      } finally { updater.dispose(); }
    `;
    const env = { ...hostFreeEnv(), HOME: inst.home, ...(WIN ? { USERPROFILE: inst.home } : {}), STELLA_SUPERVISOR_SLOTS: "1" };
    const r = sh(bun, ["--no-install", "-e", script], { cwd: slot, env, timeoutMs: 4 * 60_000 });
    writeFileSync(path.join(run.dir, "update.log"), r.stdout + r.stderr);
    run.proof.push(path.relative(OUT, path.join(run.dir, "update.log")));
    run.check(r.code === 0 && inst.running() === candidate.commit, "update", `previous release's updater checked and applied ${previous.commit.slice(0, 12)} → ${candidate.commit.slice(0, 12)} on the same install, restart requested`, (r.stdout + r.stderr).slice(-700));
  } finally {
    rmSync(modules, { recursive: true, force: true });
  }
}

async function legStartup(c: Candidate, launcher: string) {
  const run = new LegRun("startup");
  let inst: Install | undefined;
  try {
    if (!supervisor || !c.signed) run.fail("launcher", "startup requires the native supervisor and a signed candidate");
    const prev = releasesAll(MIRROR, "refs/heads/rune").find((r) => r.commit !== c.commit && sh("git", ["--git-dir", c.git, "merge-base", "--is-ancestor", r.commit, c.commit]).code === 0);
    if (!prev) return run.fail("update", "no published signed ancestor of the candidate");
    if (c.staged && prev.commit !== liveTip) run.fail("update", `previous signed release ${prev.commit} is not the live tip ${liveTip}`);
    const [candidate, previous] = await Promise.all([signedBundle(c.commit), signedBundle(prev.commit)]);
    run.pass("candidate bundle", `signed ${PLATFORM} catalog ${candidate.url}, engine ${candidate.engine}`);
    const start = (install: Install, bundle: SignedBundle) => {
      standin!.setManifest(bundle.url);
      if (Object.keys(install.o.env ?? {}).length) run.fail("zero injection", "launcher has extra settings");
      // A historical boot must not discover or auto-apply today's release. Deny the app's direct HTTPS fetches;
      // curl alone still downloads the pinned archives. Neither the launcher nor the app gets a Stella override.
      const historical = Boolean(snapshot) || (!c.staged && bundle.commit !== liveTip);
      if (historical) writeFileSync(path.join(install.home, ".curlrc"), 'noproxy = "*"\n');
      install.start(historical ? { HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost,127.0.0.1" } : {});
      run.pass("zero injection", `native supervisor, no namespace, key, or rehearsal setting${historical ? "; historical boot, direct app HTTPS offline" : ""}`);
    };
    inst = newInstall("startup", launcher);
    routeInstall(inst.home, ARTIFACTS_PROD, served("startup", c.commit, c));
    start(inst, candidate);
    await watchBoot(run, inst, candidate, "first-launch", 0, has("idle-chat"));
    await inst.stop();
    keepLogs(run, inst, "first-launch");

    inst = newInstall("startup-update", launcher);
    const upstream = served("startup-update", previous.commit, c);
    routeInstall(inst.home, ARTIFACTS_PROD, upstream);
    start(inst, previous);
    await watchBoot(run, inst, previous, "previous", 0, false, 0);
    await inst.stop();
    serveRune(upstream, c.commit);
    updateClosedInstall(run, inst, previous, candidate);
    const from = inst.logSize();
    start(inst, candidate);
    await watchBoot(run, inst, candidate, "after-update", from);
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}

async function legFresh(c: Candidate, launcher: string) {
  const run = new LegRun("fresh");
  const used: Install[] = [];
  try {
    const ancestor = (a: string, b: string) => sh("git", ["--git-dir", c.git, "merge-base", "--is-ancestor", a, b]).code === 0;
    if (!c.signed && supervisor && is105(c)) {
      await rehearsalKeysOnce();
      const l = await prepareLine(c, run);
      const next = l.byName[`${c.release}.1`]!;
      // The line's candidate: c.commit when it was published already, else the release prepareLine published from it.
      const candCommit = l.byName["candidate"]?.commit ?? c.commit;
      run.note("route", `unsigned candidate on its rehearsal line: #${c.release} ${candCommit.slice(0, 12)}${candCommit === c.commit ? "" : ` (published from ${c.commit.slice(0, 12)})`} fresh → draft → relaunch → ${next.name} ${next.commit.slice(0, 12)} (rvtest key and files; the namespace comes from the bootstrap)`);
      const inst = newRehearsalInstall("fresh", launcher);
      used.push(inst);
      await runZeroInjectionFreshLifecycle(run, inst, { ...c, commit: candCommit, git: l.git }, candCommit, next.commit, "");
      return finish(run, inst);
    }
    // Every published commit on rune counts here, not one per release number: #105.0 and #105.1 are both releases.
    const published = releasesAll(MIRROR, "refs/heads/rune").filter((r) => r.commit !== c.commit);
    const newer = c.signed ? published.filter((r) => ancestor(c.commit, r.commit)).pop() : undefined;
    if (newer || !c.signed) {
      if (newer) run.note("route", `#${c.release} ${c.commit.slice(0, 12)} fresh → draft → relaunch → #${newer.n} ${newer.commit.slice(0, 12)} (published after it) keeps the draft, on one install`);
      const inst = newInstall("fresh", launcher);
      used.push(inst);
      await runZeroInjectionFreshLifecycle(run, inst, c, c.commit, newer?.commit ?? null, "");
      return finish(run, inst);
    }
    // The candidate is the newest release: its own fresh install, then the release before it updating to it.
    const prev = published.find((r) => ancestor(r.commit, c.commit));
    // Once the candidate is promoted, prod's channel (which the app reads itself, nothing injected) offers it to the
    // release before it at that install's first start, before a checkout exists to make a draft in: that install takes
    // the candidate as a finished bundle first, and the draft goes onto the candidate.
    const promoted = c.signed && (await liveChannelCommit()) === c.commit;
    run.note("route", promoted
      ? `the candidate #${c.release} ${c.commit.slice(0, 12)} is the newest release and prod's channel already announces it: (1) its fresh install → draft → relaunch; (2) #${prev?.n ?? "?"} ${prev?.commit.slice(0, 12) ?? "?"} fresh → the candidate arrives by itself from prod's channel → draft → relaunch (a draft made on #${prev?.n ?? "?"} before the candidate can't be staged with nothing injected once it is announced)`
      : `the candidate #${c.release} ${c.commit.slice(0, 12)} is the newest release: (1) its fresh install → draft → relaunch; (2) #${prev?.n ?? "?"} ${prev?.commit.slice(0, 12) ?? "?"} fresh → draft → relaunch → the candidate arrives and keeps the draft`);
    const inst = newInstall("fresh", launcher);
    used.push(inst);
    await runZeroInjectionFreshLifecycle(run, inst, c, c.commit, null, "candidate: ");
    await inst.stop();
    keepLogs(run, inst, "install-candidate");
    if (!prev) run.fail("the release before the candidate", "no published ancestor of the candidate on rune");
    const instUpdate = newInstall("fresh-update", launcher);
    used.push(instUpdate);
    await runZeroInjectionFreshLifecycle(run, instUpdate, c, prev!.commit, promoted ? null : c.commit, `#${prev!.n} → candidate: `, promoted ? c.commit : null);
    return finish(run, instUpdate);
  } catch (e) {
    for (const i of used.slice(0, -1)) try { await i.stop(); } catch {}
    return finish(run, used.at(-1), e);
  }
}

/** The commit prod's release channel announces now (the app reads it itself: DEFAULT_BUNDLE_BASE_URL), or "". */
async function liveChannelCommit(): Promise<string> {
  const r = await fetch(`${DL}/app-bundle-rune.json`, { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
  if (!r?.ok) return "";
  return ((await r.json().catch(() => ({}))) as { commit?: string }).commit ?? "";
}

const DRAFT_LABEL = "Personal Draft (rv)";
const DRAFT_NAME = "rv-personal";
const UPDATE_BUTTON = /^(Update|Restart to update|Update now|Restart|Add now|Put it in)$/i;

/** Taps the window's Update button when the app holds what it's applying for the open window (Linux: a restarted
 *  window can't come back exactly where it was, waitingOn=window; Windows: a newly started Stella.exe is in front, so
 *  it waits for the person, waitingOn=in-use), or after \`afterMs\` still waiting for its moment, as the person would.
 *  A hold counts only once 8 s have passed since \`since\`: an unfocused window (macOS) applies on its own first. */
function updateTapper(inst: Install, since: number, afterMs = 4 * 60_000) {
  let tapped = "";
  let busy = false;
  return {
    get tapped() { return tapped; },
    async poll() {
      if (tapped || busy) return;
      const held = Date.now() - since >= 8_000 && appLogLines(inst, /app-source\.update-waiting .*waitingOn=(window|in-use)/, 20).some((l) => timeOf(l) >= since);
      if (!held && Date.now() - since < afterMs) return;
      busy = true;
      try {
        const b = (await inst.els().catch(() => [])).find((x) => x.role === "button" && UPDATE_BUTTON.test(x.label ?? ""));
        if (b) { tapped = b.label!; await inst.post("/control/input", { events: [{ type: "tap", key: b.key }] }).catch(() => undefined); }
      } finally {
        busy = false;
      }
    },
  };
}

/** Parses <root>/app-release-state: "stella-app-release-state 1", then "<namespace> <branch> <keyId> <floor>" rows. */
function releaseState(inst: Install) {
  let text = "";
  try { text = readFileSync(path.join(inst.root, "app-release-state"), "utf8"); } catch { return { text: "", rows: [] as { ns: string; branch: string; key: string; floor: string }[] }; }
  const token = /^[A-Za-z0-9._-]+$/;
  const rows = text.split("\n").slice(1).map((l) => l.trim().split(" ")).filter((p) => p.length === 4 && token.test(p[0]!) && p[0] !== "null" && token.test(p[1]!) && token.test(p[2]!) && /^\d+$/.test(p[3]!)).map(([ns, branch, key, floor]) => ({ ns: ns!, branch: branch!, key: key!, floor: floor! }));
  return { text: text.split("\n")[0] === "stella-app-release-state 1" ? text : "", rows };
}

/** A new draft can move the active slot and replace Bun, but never the engine. Record the original
 *  processes before publishing the branch: a quick recovery must not count as a successful live edit. */
function watchLiveDraft(run: LegRun, inst: Install) {
  const from = inst.logSize();
  const before = processTable();
  // An update that came in before this draft may have replaced the host too: only handovers after it count.
  const earlier = new Set(appLogLines(inst, /stella-engine: retained windows, host /, 1000));
  const spawn = [...inst.logSince(0).matchAll(/supervisor: spawned stella-engine \S+ pid (\d+) for /g)].at(-1);
  const engine = before.get(Number(spawn?.[1]));
  const launcher = before.get(inst.launcherPid());
  if (!launcher || !engine || engine.ppid !== launcher.pid) return run.fail("live draft", "no original supervised engine");
  return (label: string, host: boolean) => {
    const current = processTable();
    const fault = inst.logSince(from).split("\n").find((line) => BOOT_FAULT.test(line) || line.includes("supervisor: spawned "));
    if (fault || !same(current, engine) || !same(current, launcher)) run.fail(label, fault ?? "the original engine or launcher exited");
    const handoff = appLogLines(inst, /stella-engine: retained windows, host /, 1000).filter((line) => !earlier.has(line));
    let summary = `same launcher ${launcher.pid} and engine ${engine.pid}`;
    if (host) {
      const ids = /host (\d+) -> (\d+)/.exec(handoff.at(-1) ?? "");
      const outgoing = before.get(Number(ids?.[1]));
      const successor = current.get(Number(ids?.[2]));
      if (outgoing?.ppid !== engine.pid || successor?.ppid !== engine.pid || same(current, outgoing)) {
        run.fail(label, `no verified transfer between children of ${engine.pid}: ${handoff.join(" | ")}`);
      }
      summary += `, host ${outgoing.pid} → ${successor.pid}`;
    } else if (handoff.length) run.fail(label, `interface edit replaced the host: ${handoff.join(" | ")}`);
    run.pass(label, summary);
  };
}

/**
 * One install, four steps, nothing injected (for a signed run inst.o.env is empty, asserted):
 *  1. fresh install of \`start\` (its own signed bundle through the bootstrap): Starter answers; on the supervisor it
 *     runs releases/<start> (no hydration), and FAILS on what #105.0 shipped with: no namespace (app-release-state,
 *     the checkout's remote), an empty or missing source checkout, no history source, an undecided install;
 *  2. a modify-stella draft made as packages/home-seed/skills/modify-stella/SKILL.md says (worktree in
 *     $STELLA_DRAFTS_DIR, draft-deps.ts, an interface edit, one commit, rebase, remove-draft.ts) lands by itself (the
 *     Update button pressed only if the app holds it for the open window): HEAD is the draft, slots.json custom/app, and
 *     the window shows "Personal Draft (rv)". A matching candidate then takes a second draft in this same window,
 *     changing host and label together, takes a turn on the new host and goes known-good;
 *  3. a cold relaunch: Starter answers in the same chat, still custom, still shows the draft;
 *  4. (\`next\`) the next release is published: the install merges it onto the draft (the draft kept, the release in),
 *     stays custom, shows the draft, answers, and starts cleanly on it again after a cold relaunch.
 */
async function runZeroInjectionFreshLifecycle(run: LegRun, inst: Install, c: Candidate, start: string, next: string | null, P: string, arrives: string | null = null) {
  const slot = supervisor && sh("git", ["--git-dir", c.git, "cat-file", "-e", `${start}:packages/desktop-rune/main/services/app-source/release-slots.ts`]).code === 0;
  const rehearsal = !c.signed && Boolean(line) && slot;
  const tag = P ? P.replace(/[^a-z0-9]+/gi, "").slice(0, 6).toLowerCase() : "c";
  const prompt = (n: string) => `Reply with exactly the word ok and nothing else. (rv-${tag}-${n})`;
  if (c.signed) run.check(Object.keys(inst.o.env ?? {}).length === 0, `${P}zero injection`, `the ${supervisor ? "supervisor" : "launcher"} ${launcherVersion(inst.o.launcher)} runs with nothing set for it: no namespace, no test key, no rehearsal setting (inst.o.env {})`, `inst.o.env = ${JSON.stringify(inst.o.env)}`);
  else run.note(`${P}local overrides`, `unsigned run: ${Object.keys(inst.o.env ?? {}).join(", ") || "none"} (never a namespace)`);
  const manifestOf = async (commit: string) => {
    if (rehearsal) { channelTo(commit); return channelManifestUrl(standin!.url); }
    if (commit === c.commit) return candidateManifest(c, run);
    return manifestFor(commit, c.signed, `release-${commit.slice(0, 12)}`);
  };

  // ── 1. fresh install of start ──
  // With an arrival the release is already promoted: the real upstream's rune names it, as prod's channel does.
  const s = served(inst.dir.split(path.sep).pop()!, arrives ?? start, c);
  routeInstall(inst.home, ARTIFACTS_PROD, s);
  standin!.setManifest(await manifestOf(start));
  const t0 = Date.now();
  inst.start();
  if (start === c.commit && has("idle-chat")) {
    if (!slot || !c.signed) run.fail("idle chat", "requires the signed candidate on the native supervisor");
    await watchBoot(run, inst, await signedBundle(start), "first-launch", 0, true);
  }
  await bootAndTurn(run, inst, `${P}first boot`, prompt("1"), { hydrate: !slot, firstRun: true });
  if (slot) {
    const sl = inst.slots();
    const unpacked = inst.logSince(0).split("\n").find((l) => /install: release .* unpacked at releases\//.test(l));
    const ready = inst.logSince(0).split("\n").find((l) => /supervisor: ready/.test(l));
    // With an arrival (the channel offers a newer release at this first start) slots.json may already have moved on:
    // the first start is judged by the supervisor's first spawn.
    const gen1 = inst.logSince(0).split("\n").find((l) => /supervisor: spawned .* gen 1\b/.test(l));
    const firstOk = arrives ? new RegExp(`\\(releases[/\\\\]${start}\\)`).test(gen1 ?? "") : sl?.mode === "slot" && sl.active === start && sl.activePath === `releases/${start}`;
    run.check(firstOk, `${P}first boot: version`, `${arrives ? "the first start runs" : "slots.json starts"} releases/${start.slice(0, 12)} (${unpacked?.slice(25, 120) ?? "unpacked"}; ready ${ready ? ((timeOf(ready) - t0) / 1000).toFixed(1) : "?"}s after the launch)`, arrives ? `first spawn: ${gen1 ?? "none"}` : `slots.json ${JSON.stringify(sl)}`);
    const hydration = inst.logSince(0).split("\n").filter((l) => /hydrat|bun install|install-deps/.test(l));
    run.check(!hydration.length, `${P}first boot: nothing to hydrate`, "0 hydration, 0 bun install: the finished bundle runs as unpacked", hydration.slice(0, 3).join(" | "));
  }
  // sinceMs: judge the app's logs only from then on (a release that arrived at `sinceMs`); the release before it is noted.
  const checkoutChecks = async (rel: string, L: string, sinceMs = 0) => {
    // The source syncer makes app/ at the running release behind the open window (signed by the launcher) and
    // installs its packages, so changing Stella starts from exactly what runs.
    const signedNoteOf = () => ["stella-signed", "stella-signed-hybrid"].find((ref) => inst.git(["notes", `--ref=${ref}`, "show", "HEAD"]).code === 0);
    // packages/desktop/node_modules/@stella/node-shared: bun install has linked the workspace packages too (draft-deps.ts
    // imports it from there; bun's isolated linker keeps workspace links beside each package, not in app/node_modules).
    const depsLinked = path.join(inst.app, "packages", "desktop", "node_modules", "@stella", "node-shared");
    const made = await waitFor(() => inst.head() === rel && existsSync(depsLinked) && Boolean(signedNoteOf()), 3 * 60_000);
    const state = releaseState(inst);
    const ns = state.rows.find((r) => r.branch === "rune")?.ns ?? state.rows[0]?.ns ?? "";
    run.check(state.text && ns, `${L}: namespace`, `app-release-state: ${state.rows.map((r) => `${r.ns} ${r.branch} ${r.key} ${r.floor}`).join("; ")}`, `app-release-state ${state.text ? `has no valid row: ${state.text.slice(0, 200)}` : "is missing"} (the install has no namespace)`);
    const noHistoryRe = /no history source/;
    const undecidedRe = /app-source\.(plain-undecided|customization-undecided|slots-undecided)|namespace[=:" ]+(null|undefined)\b|no (release )?namespace/i;
    const noHistory = sinceMs > 0 ? appLogSince(inst, sinceMs, noHistoryRe, 5) : appLogLines(inst, noHistoryRe, 5);
    const undecided = sinceMs > 0 ? appLogSince(inst, sinceMs, undecidedRe, 5) : appLogLines(inst, undecidedRe, 5);
    // #105.0 on Windows (fixed in 35ca73d164) tried to fetch over its own running releases/<it> (EPERM) and logged "no
    // history source" before the candidate arrived: that release's lines are noted, the arrived one's must be clean.
    const earlier = sinceMs > 0 ? appLogLines(inst, noHistoryRe, 100_000).filter((l) => timeOf(l) < sinceMs).slice(-3) : [];
    if (earlier.length) run.note(`${L}: earlier start release`, `before the candidate arrived the release it replaced logged: ${earlier.map((l) => l.slice(0, 200)).join(" | ")}`);
    run.check(!noHistory.length && !undecided.length, `${L}: no null namespace`, `0 "no history source", 0 undecided / null-namespace lines in the app's logs`, [...noHistory, ...undecided].slice(0, 4).map((l) => l.slice(0, 200)).join(" | "));
    const count = Number(inst.git(["rev-list", "--count", "HEAD"]).stdout.trim() || 0);
    const upstreamMain = inst.git(["rev-parse", "--verify", "--quiet", "refs/remotes/stella-upstream/main"]).stdout.trim();
    const remote = inst.git(["config", "--get", "remote.stella-upstream.url"]).stdout.trim();
    const remoteNs = /\/git\/([A-Za-z0-9._-]+)\/upstream\.git$/.exec(remote)?.[1] ?? "";
    const dirty = inst.git(["status", "--porcelain"]).stdout.trim();
    const signedNote = signedNoteOf();
    const syncLog = appLogLines(inst, /app-source\.(source-sync|source-synced|sync-checkout-new|source-sync-stopped)/, 3);
    // A release before the candidate may have shipped without what this checks (#105.0 made its checkout with no
    // stella-upstream remote): noted there, and required again once the candidate has arrived (step 4).
    const remoteOk = Boolean(remoteNs && remoteNs === ns);
    if (!remoteOk && rel !== c.commit) run.note(`${L}: the checkout's remote`, `${rel.slice(0, 12)} made its checkout with remote.stella-upstream.url ${remote || "unset"} (a defect of that release); the candidate must set it when it arrives`);
    run.check(
      made && count > 0 && upstreamMain === rel && (remoteOk || rel !== c.commit) && !dirty && Boolean(signedNote),
      `${L}: the checkout`,
      `app/ HEAD = stella-upstream/main = ${rel.slice(0, 12)} (${count} commits), packages installed, remote ${remoteNs || "unset (noted above)"}, clean, signed (${signedNote})`,
      `app/ HEAD ${inst.head().slice(0, 12) || "none"} (${count} commits), packages/desktop/node_modules/@stella/node-shared ${existsSync(depsLinked)}, stella-upstream/main ${upstreamMain.slice(0, 12) || "none"}, remote ${remote || "none"} (namespace ${remoteNs || "none"} vs ${ns || "none"}), status ${dirty.slice(0, 120) || "clean"}, signed ${signedNote ?? "no"}; ${syncLog.map((l) => l.slice(25, 200)).join(" | ")}`,
    );
  };
  if (slot && !arrives) await checkoutChecks(start, `${P}first boot`);
  if (!slot) run.check(inst.head() === start, `${P}first boot: version`, `HEAD = ${start.slice(0, 12)}`, `HEAD = ${inst.head().slice(0, 12)}`);
  const boot = appLogLines(inst, /\[ui\] boot |\[ui\] first load failed/, 3);
  run.check(boot.length && /\(boot file\)/.test(boot[0]!), `${P}first boot: UI from the boot file`, boot[0]?.slice(0, 160) ?? "", boot.length ? boot.join(" | ").slice(0, 400) : "no [ui] boot line in the app's logs");
  const missing = appLogLines(inst, /Cannot find module|Cannot find package/, 5);
  // Strict for the candidate; on an older start release a defect it shipped with (#105.0's slot sometimes fails a UI hot
  // swap on better-auth and keeps the running UI) is recorded, and the steps after it still have to pass.
  if (missing.length && start !== c.commit) run.note(`${P}first boot: modules`, `${start.slice(0, 12)} (not the candidate) logged: ${missing.slice(0, 2).map((l) => l.slice(0, 220)).join(" | ")}`);
  else run.check(!missing.length, `${P}first boot: modules`, "no missing module", missing.join(" | "));

  // ── 1b. (arrives) prod's channel offers a newer release at this first start: it comes in by itself ──
  if (slot && arrives) {
    const a12 = arrives.slice(0, 12);
    // Either the launcher starts it again, or (a change that needs no new engine) only its host is replaced in the open window.
    const tookRe = new RegExp(`supervisor: (spawned .*|live generation \\d+) for ${a12} \\(releases[/\\\\]${arrives}\\)`);
    // The restart it asks for holds for the open window on Linux (waitingOn=window) and for the focused window on
    // Windows (waitingOn=in-use): the person's Update button, pressed as they would. macOS applies it unfocused.
    const tap1b = updateTapper(inst, t0, 90_000);
    const took = await inst.waitLog(tookRe, 10 * 60_000, 0, START_FAIL, () => void tap1b.poll());
    const plain = appLogLines(inst, /app-source\.(plain-offer|plain-prepared|plain-apply|plain-applied|applied|update-wait)/, 12);
    writeFileSync(path.join(run.dir, `${tag}-arrival-app.txt`), plain.join("\n"));
    if (!took.ok) run.fail(`${P}the candidate arrives`, `${took.why ?? `no start of releases/${a12} in 10 min`}; app: ${plain.slice(-4).map((l) => l.slice(25, 220)).join(" | ") || "nothing on updates"}`);
    const tookAt = offsetOfLast(inst, 0, tookRe) ?? 0;
    if (tap1b.tapped) run.note(`${P}the candidate arrives: held for the window`, `tapped "${tap1b.tapped}" as the person would (app-source.plain-applied auto=false)`);
    const inPlace = / live generation /.test(took.line ?? "") && plain.some((l) => l.includes(`plain-applied to=${a12}`) && l.includes("mode=retained-host"));
    const exit75 = /asked to be started again/.test(inst.logSince(0).slice(0, Math.max(0, tookAt)));
    // The restarted window first plays the relaunch transition over the held frame; a turn typed before it ends is lost
    // (step 4 settles the same way).
    const tookMs = took.line ? timeOf(took.line) : Date.now();
    await waitFor(() => appLogSince(inst, tookMs, /app-source\.relaunch-transition/, 1).length > 0, 15_000);
    await sleep(2500);
    await bootAndTurn(run, inst, `${P}the candidate arrives`, prompt("1c"), { from: tookAt });
    const sla = await waitFor(() => inst.slots()?.mode === "slot" && inst.slots()?.active === arrives && inst.slots()?.activePath === `releases/${arrives}`, 2 * 60_000).then(() => inst.slots());
    const applied = plain.filter((l) => /plain-offer|plain-applied/.test(l)).map((l) => l.replace(/^.*?event=/, "")).join(" | ");
    const refusedA = appLogLines(inst, /app-source\.release-signature-refused/, 3);
    run.check((exit75 || inPlace) && sla?.active === arrives && sla.mode === "slot" && !refusedA.length, `${P}the candidate arrives: slot → slot`, `from prod's channel with nothing injected: ${applied.slice(0, 260)}; ${inPlace ? "host replaced in the open window" : "exit 75"} → ready; slots.json slot releases/${a12}; no release refused`, `exit 75 ${exit75}, in place ${inPlace}, slots.json ${JSON.stringify(sla)}; ${applied}; refused: ${refusedA.map((l) => l.slice(25, 220)).join(" | ") || "none"}`);
    run.kept(await inst.shows(`rv-${tag}-1`), `${P}the candidate arrives: chat kept`, "the first boot's chat is open with its turn");
    start = arrives;
    await checkoutChecks(start, `${P}the candidate arrives`, tookMs);
  }
  // ── 2. a modify-stella draft lands ──
  // The app watches its checkout's git state (app-source.git-watch) to find finished drafts. #105.0 wired that only at
  // its second start (fixed in 35ca73d164): an older release gets one restart first; the candidate never does.
  let watching = await waitFor(() => appLogLines(inst, /app-source\.git-watch/, 1).length > 0, 90_000);
  if (!watching && start !== c.commit && start.startsWith("f9818b42604b")) {
    run.note(`${P}git-watch`, `#105.0 (${start.slice(0, 12)}) starts watching its checkout only from its second start (fixed in 35ca73d164): one restart before the draft`);
    await inst.stop();
    const from = inst.logSize();
    inst.start();
    await bootAndTurn(run, inst, `${P}restart before the draft`, prompt("1b"), { from });
    watching = await waitFor(() => appLogLines(inst, /app-source\.git-watch/, 1).length > 0, 90_000);
  }
  run.check(watching, `${P}git-watch`, appLogLines(inst, /app-source\.git-watch/, 1)[0]?.slice(0, 160) ?? "", `the app never logged app-source.git-watch: it doesn't see a draft finished in its checkout`);
  const draftsDir = path.join(inst.data, "drafts");
  mkdirSync(draftsDir, { recursive: true });
  const skillEnv = { ...hostFreeEnv(), HOME: inst.home, STELLA_APP_DIR: inst.app, STELLA_DRAFTS_DIR: draftsDir };
  const step = (cmd: string, args: string[], cwd: string, what: string) => {
    const r = sh(cmd, args, { cwd, env: skillEnv, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) run.fail(`${P}draft: ${what}`, `${cmd} ${args.join(" ")} (${r.code}): ${(r.stderr || r.stdout).trim().slice(-500)}`);
    return r.stdout;
  };
  const live = slot && existsSync(path.join(inst.app, "packages/desktop-rune/main/services/app-source/live-activation.ts")) ? watchLiveDraft(run, inst) : null;
  const applyDraft = async (host: boolean) => {
    const kind = host ? "host-draft" : "draft";
    const name = host ? "rv-host" : DRAFT_NAME;
    const draftDir = path.join(draftsDir, name);
    const base = inst.head();
    const branch = step("git", ["-C", inst.app, "branch", "--show-current"], inst.app, "branch").trim();
    if (!branch) run.fail(`${P}draft: branch`, "the checkout is on no branch");
    step("git", ["-C", inst.app, "worktree", "add", draftDir, "-b", `draft/${name}`, branch], inst.app, "worktree add");
    // A launch sync can still be relinking app/node_modules: once on "Cannot find module", wait and run it again.
    const deps = sh(process.execPath, [path.join(inst.app, "packages/desktop/scripts/draft-deps.ts"), "."], { cwd: draftDir, env: skillEnv, timeoutMs: 10 * 60_000 });
    if (deps.code !== 0 && /Cannot find (module|package)/.test(deps.stderr + deps.stdout)) {
      run.note(`${P}draft: draft-deps.ts`, `first run: ${(deps.stderr || deps.stdout).trim().split("\n").find((l) => /Cannot find/.test(l))?.slice(0, 200) ?? "Cannot find module"}; ran again after 3 s`);
      await sleep(3000);
      step(process.execPath, [path.join(inst.app, "packages/desktop/scripts/draft-deps.ts"), "."], draftDir, "draft-deps.ts");
    } else if (deps.code !== 0) run.fail(`${P}draft: draft-deps.ts`, `${process.execPath} draft-deps.ts . (${deps.code}): ${(deps.stderr || deps.stdout).trim().slice(-500)}`);
    const fullWindow = path.join(draftDir, "packages/desktop-rune/ui/app/FullWindow.tsx");
    const src = readFileSync(fullWindow, "utf8");
    const label = host ? `${DRAFT_LABEL} + Host` : DRAFT_LABEL;
    if (host) {
      if (!src.includes(DRAFT_LABEL)) run.fail(`${P}host draft`, "the checkout lost the first edit");
      appendFileSync(path.join(draftDir, "packages/desktop-rune/main/bootstrap/app-shell.js"), '\nconsole.info("[rv] personal host edit");\n');
      writeFileSync(fullWindow, src.replace(DRAFT_LABEL, label));
    } else {
      if (!src.includes("<LookRuntime />")) run.fail(`${P}draft: edit`, "FullWindow.tsx has no <LookRuntime /> to put the label after");
      writeFileSync(fullWindow, src.replace("<LookRuntime />", `<LookRuntime />\n      <box absolute={{ right: 12, bottom: 10 }}><text size={11} color={t.c.textWeak}>${label}</text></box>`));
    }
    step(process.execPath, ["build", "--no-bundle", "packages/desktop-rune/ui/app/FullWindow.tsx", "--outdir", path.join(inst.dir, "draft-build")], draftDir, "bun build --no-bundle");
    const at = Date.now();
    const fromDraft = inst.logSize();
    const id = ["-c", "user.name=Stella", "-c", "user.email=stella@localhost"];
    step("git", [...id, "commit", "-qam", `Show "${label}" in the window corner`], draftDir, "commit");
    step("git", [...id, "rebase", branch], draftDir, "rebase");
    const draft = step("git", ["rev-parse", "HEAD"], draftDir, "rev-parse").trim();
    step(process.execPath, [path.join(inst.app, "packages/desktop/scripts/remove-draft.ts"), draftDir], inst.app, "remove-draft.ts");
    run.pass(`${P}${kind} made (modify-stella)`, `draft/${name} ${draft.slice(0, 12)} on ${branch} ${base.slice(0, 12)}: worktree in $STELLA_DRAFTS_DIR, draft-deps.ts, FullWindow.tsx label (bun build --no-bundle ok), one commit, rebased, remove-draft.ts`);
    const tap = updateTapper(inst, at);
    const landed = await waitFor(() => { void tap.poll(); return inst.head() === draft; }, 10 * 60_000, 3000);
    const draftLog = appLogSince(inst, at, /app-source\.(draft-|auto-update|auto-applied|applied|update-wait|apply-)/, 10);
    writeFileSync(path.join(run.dir, `${tag}-${kind}-app.txt`), draftLog.join("\n"));
    if (!landed) run.fail(`${P}${kind} lands`, `HEAD stayed ${inst.head().slice(0, 12)} for 10 min; app: ${draftLog.slice(-5).map((l) => l.slice(25, 220)).join(" | ") || "nothing on drafts"}`);
    if (tap.tapped) run.note(`${P}${kind}: held for the open window`, `tapped "${tap.tapped}" as the person would`);
    const custom = slot && await waitFor(() => {
      const active = inst.slots();
      return active?.mode === "custom" && active.activePath === "app" && active.active === draft;
    }, 5 * 60_000);
    // Pre-live clients must still cross from a release slot to app/ by relaunching. For the
    // newer protocol require the exact requested activation, not just HEAD or a responsive window.
    let readyFrom = fromDraft;
    if (live) {
      const mode = host ? "retained-host" : "ui-swap";
      const active = draft.slice(0, 12);
      const applied = () => appLogSince(inst, at, /app-source\.applied /).find((l) => l.includes(`mode=${mode}`) && l.includes(`active=${active}`));
      const seen = await waitFor(() => Boolean(applied()), 120_000);
      run.check(custom && seen && inst.slots()?.active === draft, `${P}${mode}: custom checkout`, `${applied()}`, `slots ${JSON.stringify(inst.slots())}; ${appLogSince(inst, at, /app-source\.(applied|apply-|host-handoff)/, 3).join(" | ")}`);
      if (host) {
        const generation = new RegExp(`supervisor: live generation [0-9]+ for ${active} `);
        const liveStart = await inst.waitLog(generation, 30_000, fromDraft, START_FAIL);
        if (!liveStart.ok) run.fail(`${P}host activation`, liveStart.why ?? "missing new supervisor generation");
        readyFrom = offsetOfLast(inst, fromDraft, generation, true) ?? run.fail(`${P}host activation`, "the launcher log changed before the new activation was read");
        const ready = await inst.waitLog(/supervisor: ready \(/, 120_000, readyFrom, START_FAIL);
        if (!ready.ok) run.fail(`${P}host activation`, ready.why ?? "replacement not ready");
      }
    } else if (slot) {
      const exit75 = await inst.waitLog(/asked to be started again/, 60_000, fromDraft);
      readyFrom = offsetOfLast(inst, fromDraft, /asked to be started again/, true) ?? fromDraft;
      const ready = exit75.ok && (await inst.waitLog(/supervisor: ready/, 3 * 60_000, readyFrom, START_FAIL)).ok;
      run.check(custom && ready, `${P}draft lands: slot → app`, `HEAD = ${draft.slice(0, 12)}; exit 75 → ready; slots.json mode custom, activePath app`, `slots.json ${JSON.stringify(inst.slots())}, exit 75 ${exit75.ok}, ready after ${ready}`);
    } else run.pass(`${P}draft lands`, `HEAD = ${draft.slice(0, 12)}`);
    if (!(await inst.waitCtl(120_000))) run.fail(`${P}${kind}: window`, "the control port never answered after the draft went in");
    let shows = false;
    for (let i = 0; i < 40 && !(shows = await inst.shows(label)); i++) await sleep(3000);
    // The proof shot waits out the relaunch transition (it frosts the held frame over the new window).
    if (!live) await waitFor(() => appLogSince(inst, at, /app-source\.relaunch-transition/, 1).length > 0, 30_000);
    await sleep(1500);
    const shot = await inst.shot(path.join(run.dir, `${tag}-${kind}.png`));
    if (shot) run.proof.push(path.relative(OUT, shot));
    run.check(shows && inst.head() === draft, `${P}${kind}: the window shows it`, `"${label}" on screen, HEAD ${draft.slice(0, 12)}`, `"${label}" ${shows ? "shown" : "not on screen"}, HEAD ${inst.head().slice(0, 12)}`);
    if (live) {
      run.kept(await inst.shows(`rv-${tag}-1`), `${P}${kind}: chat kept`, "the first turn is still in the open conversation");
      if (host) {
        await bootAndTurn(run, inst, `${P}retained host`, prompt("host"), { from: readyFrom });
        await waitKnownGood(run, inst, draft, `${P}retained host`);
      }
      live(`${P}${kind}: live window`, host);
    }
    return draft;
  };
  let draft = await applyDraft(false);
  // Once on the fresh candidate. The previous release must exercise its own path, not inherit this expectation.
  if (live && start === c.commit && !arrives && existsSync(path.join(inst.app, "packages/desktop-rune/main/services/app-source/host-handoff.ts"))) {
    draft = await applyDraft(true);
  }

  // ── 3. a cold relaunch ──
  await inst.stop();
  let from = inst.logSize();
  inst.start();
  await bootAndTurn(run, inst, `${P}cold relaunch`, prompt("2"), { from });
  run.kept(await inst.shows(`rv-${tag}-1`), `${P}cold relaunch: chat kept`, "the first boot's chat is open with its turn");
  const sl3 = inst.slots();
  const shows3 = await inst.shows(DRAFT_LABEL);
  run.check((!slot || (sl3?.mode === "custom" && sl3.activePath === "app")) && shows3 && inst.head() === draft, `${P}cold relaunch: the draft stays`, `slots.json ${sl3 ? `${sl3.mode} ${sl3.activePath}` : "-"}, HEAD ${draft.slice(0, 12)}, "${DRAFT_LABEL}" on screen`, `slots.json ${JSON.stringify(sl3)}, HEAD ${inst.head().slice(0, 12)}, label ${shows3}`);
  if (!next) return;

  // ── 4. the next release arrives and keeps the draft ──
  serveRune(s, next);
  standin!.setManifest(await manifestOf(next));
  await inst.stop();
  // Installs fetch when prod's release channel names a version they don't track; before a promote it still names the
  // live release, so an install already tracking that would never look: drop its tracked refs, as the promote would.
  const tracked = inst.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/stella-upstream/"]).stdout.trim().split("\n").filter(Boolean);
  if (liveTip && tracked.some((l) => l.endsWith(` ${liveTip}`))) {
    for (const l of tracked) inst.git(["update-ref", "-d", l.split(" ")[0]!]);
    run.note(`${P}release notice`, `the install tracks the live release ${liveTip.slice(0, 12)}, which prod's channel still announces before the promote; its tracked upstream refs are dropped so the launch sync fetches, as after the promote`);
  }
  from = inst.logSize();
  const t4 = Date.now();
  inst.start();
  const tap4 = updateTapper(inst, t4);
  const isAnc = (a: string, b: string) => inst.git(["merge-base", "--is-ancestor", a, b]).code === 0;
  let merged = "";
  const moved = await waitFor(() => {
    void tap4.poll();
    const h = inst.head();
    if (h && h !== draft && isAnc(draft, h) && isAnc(next, h)) merged = h;
    return Boolean(merged);
  }, 12 * 60_000, 3000);
  const upd = appLogSince(inst, t4, /app-source\.(auto-merge|auto-update|applied|update-wait|plain-|merge|apply-|prepare)/, 12);
  writeFileSync(path.join(run.dir, `${tag}-update-app.txt`), upd.join("\n"));
  if (!moved) run.fail(`${P}next release arrives`, `HEAD ${inst.head().slice(0, 12)} (draft ${draft.slice(0, 12)}, release ${next.slice(0, 12)}) after 12 min; app: ${upd.slice(-5).map((l) => l.slice(25, 220)).join(" | ") || "nothing on updates"}`);
  if (tap4.tapped) run.note(`${P}update: held for the open window`, `tapped "${tap4.tapped}" as the person would`);
  run.pass(`${P}next release arrives, the draft kept`, `HEAD ${merged.slice(0, 12)} has the draft ${draft.slice(0, 12)} and the release ${next.slice(0, 12)} ${((Date.now() - t4) / 1000).toFixed(0)}s after the launch`);
  // Settle: an interface-only merge swaps in (ui-swap); anything else restarts (exit 75 → ready).
  await sleep(20_000);
  const restarted = offsetOfLast(inst, from, /asked to be started again|relaunch requested/, true);
  if (restarted !== undefined) { const r = await inst.waitLog(/supervisor: ready/, 3 * 60_000, restarted, START_FAIL); if (!r.ok) run.fail(`${P}after the update: starts`, r.why ?? ""); }
  const sl4 = await waitFor(() => inst.slots()?.mode === "custom" && inst.slots()?.activePath === "app" && inst.slots()?.active === merged, 3 * 60_000).then(() => inst.slots());
  await inst.waitCtl(120_000);
  let shows4 = false;
  for (let i = 0; i < 40 && !(shows4 = await inst.shows(DRAFT_LABEL)); i++) await sleep(3000);
  const how = upd.find((l) => /ui-swap|mode/.test(l)) ?? (restarted !== undefined ? "exit 75 → ready" : "");
  run.check(sl4?.mode === "custom" && sl4.activePath === "app" && sl4.active === merged && shows4, `${P}after the update: still the person's own`, `slots.json custom app ${merged.slice(0, 12)}; "${DRAFT_LABEL}" on screen; ${how.slice(0, 200)}`, `slots.json ${JSON.stringify(sl4)}, label ${shows4}`);
  const remote4 = inst.git(["config", "--get", "remote.stella-upstream.url"]).stdout.trim();
  const ns4 = releaseState(inst).rows.find((r) => r.branch === "rune")?.ns ?? "";
  const remoteNs4 = /\/git\/([A-Za-z0-9._-]+)\/upstream\.git$/.exec(remote4)?.[1] ?? "";
  // The update must have been judged in the install's namespace (the app takes it from the checkout's remote, else the
  // bootstrap's upstream), with no release refused.
  const judged = appLogSince(inst, t4, /app-source\.release-signature-(verified|refused|absent)/, 6);
  const refused = judged.filter((l) => /refused/.test(l));
  const wrongNs = judged.filter((l) => !new RegExp(`namespace[=:" ]+${ns4}\\b`).test(l));
  run.check(ns4 && !refused.length && !wrongNs.length, `${P}after the update: release namespace`, `app-release-state ${ns4}; ${judged.length ? judged.map((l) => l.slice(25, 200)).join(" | ") : "no release judged in another namespace"}`, `app-release-state ${ns4 || "none"}; ${[...refused, ...wrongNs].slice(0, 3).join(" | ")}`);
  if (!(remoteNs4 && remoteNs4 === ns4)) run.note(`${P}after the update: the checkout's remote`, `remote.stella-upstream.url ${remote4 || "unset"}: the candidate sets a missing remote only on the slot source-sync path (ensureUpstreamRemote), which a customized install no longer takes; its namespace still comes from the bootstrap and app-release-state`);
  else run.pass(`${P}after the update: the checkout's remote`, `remote.stella-upstream.url in ${remoteNs4}`);
  await bootAndTurn(run, inst, `${P}after the update`, prompt("3"), { from: restarted ?? from });
  run.kept(await inst.shows(`rv-${tag}-2`), `${P}after the update: chat kept`, "the conversation is open with its earlier turns");
  await inst.stop();
  from = inst.logSize();
  inst.start();
  await bootAndTurn(run, inst, `${P}cold relaunch after the update`, prompt("4"), { from });
  const shows5 = await inst.shows(DRAFT_LABEL);
  const shot5 = await inst.shot(path.join(run.dir, `${tag}-after-update.png`));
  if (shot5) run.proof.push(path.relative(OUT, shot5));
  run.check(inst.head() === merged && shows5, `${P}cold relaunch after the update`, `HEAD ${merged.slice(0, 12)} starts cleanly, "${DRAFT_LABEL}" on screen`, `HEAD ${inst.head().slice(0, 12)}, label ${shows5}`);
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
      reflinkCopy(agedGit, g);
      rmSync(path.join(g, "worktrees"), { recursive: true, force: true });
      deleteNamed(path.join(g, "refs"), (n) => n.endsWith(".lock"));
      // An install that last synced three releases back.
      if (behind) for (const r of sh("git", ["--git-dir", g, "for-each-ref", "--format=%(refname)", "refs/remotes/stella-upstream/"]).stdout.trim().split("\n").filter(Boolean)) must("git", ["--git-dir", g, "update-ref", r, behind.commit]);
      const refspecs = [`+${ref}:refs/stella/incoming`, `+${NOTES}*:${NOTES}*`];
      // An install that already holds the target downloads nothing: the run then proves negotiation only, not the transfer.
      const had = sh("git", ["--git-dir", g, "cat-file", "-e", `${target}^{commit}`]).code === 0;
      if (had) run.note(`${variant}: already held`, `the copied .git already has ${target!.slice(0, 12)}, so this fetch moves no objects (at release time the staged candidate is new to every install)`);
      const before = bytesUnder(path.join(g, "objects"));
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
      const after = bytesUnder(path.join(g, "objects"));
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

/** Bytes of the files under `dir` (du -sb, on every OS). */
function bytesUnder(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    try { total += e.isDirectory() ? bytesUnder(p) : statSync(p).size; } catch {}
  }
  return total;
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
    // A source named as a commit isn't in this repo copy: its published commit is, with the same tree.
    const from = opt("candidate-source", REPO);
    const candidate = existsSync(from) ? from : c.commit;
    const r = sh("bun", [script, "--candidate", candidate, "--baseline", picked.map((p) => p.commit).join(","), "--source", c.git === MIRROR ? MIRROR : c.git, "--out", path.join(run.dir, "out"), "--work", path.join(BASE, "old-reader-cache")], { cwd: REPO, timeoutMs: 60 * 60_000 });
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
let enginePin: { version: string; edit: (launcherJson: Record<string, unknown>) => void } | undefined;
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
  // A candidate already published on a release line (staged, or --candidate local) continues it from its source; a raw
  // source commit (a master SHA) is published here first, so the line's candidate is a signed release commit.
  const published = trailer(c.git, c.commit, "Stella-Source");
  const inRepo = sh("git", ["-C", REPO, "rev-parse", "--verify", "--quiet", `${c.commit}^{commit}`]).code === 0;
  // .2 and .3 only for the legs that use them (two bundle builds fewer for --legs fresh / custom-fallback).
  const later = legs.some((l) => l === "aged-transition" || l === "c-plain" || l === "own-fallback");
  const made = localReleaseLine({
    mirror: MIRROR,
    work: path.join(WORK, "line"),
    // With --engine the candidate's source is this checkout plus the pin commit made in its own line: start from the
    // checkout again and pin the same build (the same tree).
    sourceRef: published
      ? (opt("engine") ? "" : published) || opt("candidate-source", "HEAD")
      : opt("candidate-source", c.git !== MIRROR || inRepo ? c.commit : "HEAD"),
    enginePin: enginePinOnce(),
    candidateCommit: published ? c.commit : undefined,
    candidateGit: c.git,
    release: c.release,
    keys: k,
    log,
    next: legs.every((l) => l === "back") ? [
      // the release before the candidate, published again as a newer one
      { name: "back", n: String(major + 1), edit: (tree) => {
        must("git", ["-C", tree, "rm", "-rq", "."]);
        must("git", ["-C", tree, "checkout", "-q", opt("back-to"), "--", "."]);
      } },
    ] : [
      // a fixed release after one that was pulled (the aged install comes back to the line on it)
      { name: `${c.release}.1`, n: String(major + 1), edit: (tree) => {
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"default": "Do anything"`, `"default": "Do anything (rv ${c.release}.1)"`)(tree);
        // a label the window draws as text (the composer's placeholder isn't in its element tree)
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"music": "Music"`, `"music": "Music (rv ${c.release}.1)"`)(tree);
      } },
      ...(!later ? [] : [
      // main and runtime: a restart (an install still starting its checkout moves onto the release's slot here)
      { name: `${c.release}.2`, n: String(major + 2), edit: (tree: string) => {
        appendFile("packages/desktop-rune/main/app-paths.ts", `\nexport const RV_REHEARSAL_MAIN_MARK = "${c.release}.2";\n`)(tree);
        appendFile("packages/runtime/kernel/shared/runtime-bytecode.ts", `\nexport const RV_REHEARSAL_RUNTIME_MARK = "${c.release}.2";\n`)(tree);
      } },
      // interface only: swapped into the open window, slot to slot
      { name: `${c.release}.3`, n: String(major + 3), edit: (tree: string) => {
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"default": "Do anything (rv ${c.release}.1)"`, `"default": "Do anything (rv ${c.release}.3)"`)(tree);
        editFile("packages/desktop-rune/ui/shared/i18n/locales/en.json", `"music": "Music (rv ${c.release}.1)"`, `"music": "Music (rv ${c.release}.3)"`)(tree);
      } },
      ]),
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

/** Why `leg` can't run on this OS, or null (everything runs on Linux). */
function cantHere(leg: LegName): string | null {
  if (LINUX) return null;
  if (leg === "aged-transition" || leg === "c-plain") return `needs the last C launcher (launcher/linux/stella-launcher.c), which is built and runs only on Linux`;
  const old = opt("old-launcher", "build");
  if ((leg === "jump" || leg === "rollback" || leg === "skip-five") && supervisor && (old.startsWith("build") || old === "stable")) return `its pre-#105 install runs the Linux C launcher (--old-launcher ${old}); pass --old-launcher <this OS's launcher from before #105>`;
  const agedGit = path.resolve(opt("aged-git", path.join(os.homedir(), ".local/share/stella/app/.git")));
  if ((leg === "rollback" || leg === "fetch") && !existsSync(agedGit)) return `needs an aged install's .git (--aged-git; ${agedGit} isn't there)`;
  return null;
}

/** .app bundles under `dir` (not inside another .app). */
function appBundles(dir: string, depth = 0): string[] {
  if (depth > 6) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isDirectory() && !e.isSymbolicLink()).flatMap((e) => (e.name.endsWith(".app") ? [path.join(dir, e.name)] : appBundles(path.join(dir, e.name), depth + 1)));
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
  const held = () => appLogLines(inst, /app-source\.update-waiting .*waitingOn=(window|in-use)/, 20).some((l) => timeOf(l) >= t0);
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
      if (!tapped && appLogSince(inst!, at, /app-source\.update-waiting .*waitingOn=(window|in-use)/, 5).length) {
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
async function legCustomFallback(c0: Candidate, launcher: string) {
  const why = cant105(c0);
  if (why) return skipLeg("custom-fallback", why);
  const run = new LegRun("custom-fallback");
  let inst: Install | undefined;
  try {
    const l = await prepareLine(c0, run);
    // The line's candidate (published by prepareLine when c0 is a raw source commit).
    const c: Candidate = { ...c0, commit: l.byName["candidate"]?.commit ?? c0.commit, git: l.git };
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

/** A personal change that works on the release it was made on and breaks the start of a later one, the way it reaches
 *  people: the update is taken by the app itself, the merged version doesn't start, and the launcher has to choose what
 *  runs instead. (1) the last version that worked, with the change; (2) with none of those, the newest clean release,
 *  never the one the change was first made on; (3) with --old-launcher <a supervisor from before this>, an install such
 *  a launcher left on the old release goes forward again by itself. */
async function legOwnFallback(c0: Candidate, launcher: string) {
  const why = cant105(c0);
  if (why) return skipLeg("own-fallback", why);
  const run = new LegRun("own-fallback");
  let inst: Install | undefined;
  const say = (n: string) => `Reply with exactly the word ok and nothing else. (rv-${n})`;
  try {
    const l = await prepareLine(c0, run);
    const c: Candidate = { ...c0, commit: l.byName["candidate"]?.commit ?? c0.commit, git: l.git };
    const next = l.byName[`${c0.release}.2`]!;
    const short = (x?: string | null) => x?.slice(0, 12) ?? "-";
    /** Fresh install → a personal change that breaks once `next` is merged into it → `next` arrives. */
    const breakByUpdate = async (name: string, with_: string) => {
      const tag = name.slice(0, 1);
      channelTo(c.commit);
      const i = (inst = newRehearsalInstall(`own-${name}`, with_));
      const s = served(`own-${name}`, c.commit, c);
      routeInstall(i.home, ARTIFACTS_PROD, s);
      i.start();
      await bootAndTurn(run, i, `${name}: fresh install`, say(`${tag}1`), { firstRun: true });
      if (!(await waitFor(() => i.head() === c.commit && i.slots()?.knownGood === c.commit, 6 * 60_000, 3000))) run.fail(`${name}: the checkout`, `HEAD ${short(i.head())}, slots.json ${JSON.stringify(i.slots())}`);
      // The change goes in as a finished draft does: Stella takes it, and the launcher signs the checkout it makes.
      await i.stop();
      let from = i.logSize();
      let at = Date.now();
      i.start();
      await bootAndTurn(run, i, `${name}: restart before the change`, say(`${tag}r`), { from });
      if (!(await waitFor(() => appLogSince(i, at, /app-source\.git-watch/, 1).length > 0, 120_000))) run.fail(`${name}: personal change`, "the app never logged app-source.git-watch");
      const main = "packages/desktop-rune/host/main.tsx";
      const g = (a: string[], env: Record<string, string> = {}) => must("git", ["-C", i.app, ...a], { env: { ...hostFreeEnv(), HOME: i.home, ...env } }).trim();
      const env = { GIT_INDEX_FILE: path.join(i.dir, "index-own") };
      const blob = path.join(i.dir, "own-main.tsx");
      writeFileSync(blob, `import * as rvPaths from "../main/app-paths.ts";\nif ("RV_REHEARSAL_MAIN_MARK" in rvPaths) throw new Error("release-verify: a personal change the new release breaks");\n${readFileSync(path.join(i.app, main), "utf8")}`);
      g(["read-tree", "HEAD"], env);
      g(["update-index", "--cacheinfo", `100644,${g(["hash-object", "-w", blob])},${main}`], env);
      const own = g(["-c", "user.name=Stella", "-c", "user.email=stella@localhost", "commit-tree", g(["write-tree"], env), "-p", "HEAD", "-m", "A personal change (release-verify)"]);
      from = i.logSize();
      at = Date.now();
      g(["update-ref", "refs/heads/draft/rv-own", own]);
      const tapDraft = updateTapper(i, at);
      const isOwn = () => { const x = i.slots(); return x?.mode === "custom" && x.activePath === "app" && x.active === own && i.head() === own; };
      if (!(await waitFor(() => { void tapDraft.poll(); return isOwn(); }, 12 * 60_000, 2000))) run.fail(`${name}: the personal change goes in`, `HEAD ${short(i.head())}, slots.json ${JSON.stringify(i.slots())}; ${appLogSince(i, at, /app-source\./, 6).map((x) => x.slice(25, 220)).join(" | ")}`);
      run.pass(`${name}: the personal change goes in`, `draft/rv-own ${short(own)} taken by the app${tapDraft.tapped ? `, "${tapDraft.tapped}" tapped` : ""}; slots.json custom app`);
      await sleep(15_000);
      await i.stop();
      from = i.logSize();
      i.start();
      await bootAndTurn(run, i, `${name}: with the personal change`, say(`${tag}2`), { from });
      await waitKnownGood(run, i, own, `${name}: with the personal change`);
      await i.stop();
      serveRune(s, next.commit);
      channelTo(next.commit);
      from = i.logSize();
      at = Date.now();
      i.start();
      const tap = updateTapper(i, at);
      const isAnc = (a: string, b: string) => i.git(["merge-base", "--is-ancestor", a, b]).code === 0;
      let merged = "";
      const took = await waitFor(() => {
        void tap.poll();
        const h = i.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim() || i.head();
        if (h && h !== own && isAnc(own, h) && isAnc(next.commit, h)) merged = h;
        return Boolean(merged);
      }, 12 * 60_000, 1000);
      if (!took) run.fail(`${name}: the update arrives`, `HEAD ${short(i.head())}; ${appLogSince(i, at, /app-source\.(auto-|applied|update-wait|merge|apply-|prepare)/, 6).map((x) => x.slice(25, 220)).join(" | ")}`);
      const left = await i.waitLog(/recovery: .*(going back to|starting the clean release|a newer release|last working version)/, 6 * 60_000, from);
      const ladder = i.logSince(from).split("\n").filter((x) => /recovery:|supervisor: (Stella reported|.*failed)/.test(x)).map((x) => x.slice(25));
      writeFileSync(path.join(run.dir, `${name}-recovery.txt`), ladder.join("\n"));
      if (!left.ok) run.fail(`${name}: the launcher leaves the broken version`, `${left.why}; ${ladder.slice(-4).join(" | ")}`);
      run.pass(`${name}: the update breaks the start`, `${short(own)} + ${next.name} = ${short(merged)}, taken by the app; ${ladder.slice(0, 3).join(" | ").slice(0, 300)}`);
      const readyFrom = offsetOfLast(i, from, /recovery: .*(going back to|starting the clean release|a newer release|last working version)/, true) ?? from;
      return { i, s, own, merged, readyFrom };
    };
    const told = (i: Install, left: string) => {
      const found = sh("bash", ["-c", `grep -rl --include=stella-updates.json ${JSON.stringify(left)} "$1" 2>/dev/null | head -1`, "_", i.home]).stdout.trim() || sh("bash", ["-c", `grep -rl --include='*updates*.json' ${JSON.stringify(left)} "$1" 2>/dev/null | head -1`, "_", i.root]).stdout.trim();
      if (!found) return null;
      return ((JSON.parse(readFileSync(found, "utf8")).updates ?? []) as Array<{ wentBackFrom?: string; withoutOwnChanges?: boolean; to: string }>).findLast((u) => u.wentBackFrom === left) ?? null;
    };
    const onOwn = async (i: Install, own: string, merged: string, label: string, from: number, chat: string[], turn: string) => {
      const sl = i.slots();
      run.check(sl?.mode === "custom" && sl.active === own && sl.activePath === "app" && sl.baseRelease === c.commit && i.head() === own, `${label}: runs the person's own last version`, `slots.json custom app ${short(own)} on ${short(c.commit)}; HEAD the same`, `slots.json ${JSON.stringify(sl)}, HEAD ${short(i.head())}`);
      run.check(i.git(["rev-parse", "--verify", "--quiet", "refs/stella/returned-from"]).stdout.trim() === merged, `${label}: the merged version is kept`, `refs/stella/returned-from = ${short(merged)}`);
      await bootAndTurn(run, i, label, say(turn), { from });
      for (const x of chat) run.kept(await i.shows(`rv-${x}`), `${label}: chat kept`, `the turn (rv-${x}) is in the open conversation`);
      await waitKnownGood(run, i, own, label);
      await sleep(60_000);
      run.check(i.slots()?.active === own && i.head() === own, `${label}: the version that failed isn't taken again`, `a minute later it still runs ${short(own)}`, `slots.json ${JSON.stringify(i.slots())}`);
    };

    // An app from before the notice (--candidate-source <an older release>) has none to show.
    const tells = readFileSync(path.join(REPO, "packages/contracts/stella-updates.ts"), "utf8").includes("withOwnChanges") && sh("git", ["--git-dir", c.git, "show", `${c.commit}:packages/contracts/stella-updates.ts`]).stdout.includes("withOwnChanges");
    /** What the person reads when they open the notifications. */
    const notice = async (i: Install, name: string, words: string) => {
      if (!tells) return run.note(`${name}: the notification`, "this app has none yet");
      const bell = (await i.els()).find((x) => x.role === "button" && x.key.includes("notification-bell"));
      if (!bell) run.fail(`${name}: the notification`, "no bell on screen");
      await i.post("/control/input", { events: [{ type: "tap", key: bell!.key }] });
      const seen = await waitFor(async () => (await i.shows("didn’t start with your changes")) && (await i.shows(words)), 20_000, 500);
      const stale = await i.shows("Stella updated");
      await sleep(800);
      const shot = await i.shot(path.join(run.dir, `${name}-notice.png`));
      if (shot) run.proof.push(path.relative(OUT, shot));
      run.check(seen && !stale, `${name}: the notification`, `"The update didn’t start with your changes", "${words}"`, seen ? "it still says Stella updated" : "the bell doesn't say so");
    };

    // (1) the last version that worked, with the change in it
    const a = await breakByUpdate("back", launcher);
    await onOwn(a.i, a.own, a.merged, "back: after the fallback", a.readyFrom, ["b1", "b2"], "b3");
    const t1 = told(a.i, a.merged);
    await notice(a.i, "back", "last working version");
    run.check(t1 && !t1.withoutOwnChanges, "back: Stella knows", `stella-updates.json: went back from ${short(a.merged)} to ${short(t1?.to)}`, "nothing in stella-updates.json names the version it left");

    // (2) none of the person's versions is known to work, and slots.json still names the release the change was made on
    await a.i.stop();
    a.i.git(["reset", "-q", "--hard", a.merged]);
    a.i.git(["update-ref", "-d", "refs/stella/known-good"]);
    const slotsFile = path.join(a.i.root, "slots.json");
    const { live: _live, ...sl } = JSON.parse(readFileSync(slotsFile, "utf8"));
    writeFileSync(slotsFile, JSON.stringify({ ...sl, mode: "custom", active: a.merged, activePath: "app", knownGood: null, knownGoodPath: null, baseRelease: c.commit, baseReleasePath: `releases/${c.commit}`, customFallbackFrom: null }, null, 2));
    rmSync(path.join(a.i.root, "supervisor-recovery.json"), { force: true });
    let from = a.i.logSize();
    a.i.start();
    const clean = await waitFor(() => a.i.slots()?.mode === "slot", 8 * 60_000);
    const s2 = a.i.slots() as (ReturnType<Install["slots"]> & { customFallbackFrom?: string }) | null;
    const lines2 = a.i.logSince(from).split("\n").filter((x) => /recovery:/.test(x)).map((x) => x.slice(25));
    writeFileSync(path.join(run.dir, "clean-recovery.txt"), lines2.join("\n"));
    run.check(clean && s2?.active === next.commit && s2.customFallbackFrom === a.merged, "clean: the newest clean release, not the first one", `slots.json slot ${short(s2?.active)} (${next.name}), not ${short(c.commit)}; ${lines2.slice(-2).join(" | ").slice(0, 260)}`, `slots.json ${JSON.stringify(s2)}; ${lines2.join(" | ").slice(0, 500)}`);
    await bootAndTurn(run, a.i, "clean: after the fallback", say("b4"), { from: offsetOfLast(a.i, from, /recovery: rung/, true) ?? from });
    run.kept(await a.i.shows("rv-b3"), "clean: chat kept", "the turn before the fallback is in the open conversation");
    run.check(a.i.git(["merge-base", "--is-ancestor", a.own, "refs/stella/returned-from"]).code === 0, "clean: the person's change is kept", `refs/stella/returned-from holds ${short(a.own)}`);
    const t2 = await waitFor(() => Boolean(told(a.i, a.merged)?.withoutOwnChanges), 60_000);
    await notice(a.i, "clean", "without your changes");
    if (tells) run.check(t2, "clean: Stella knows", "stella-updates.json says the change isn't in what runs", "stella-updates.json doesn't say so");
    await a.i.stop();
    keepLogs(run, a.i, "install-back");

    // (3) an install an older launcher left on the release the change was made on
    const old = opt("old-launcher") && !opt("old-launcher").startsWith("build") ? path.resolve(opt("old-launcher")) : "";
    if (!old) run.note("stuck: skipped", "no --old-launcher <supervisor from before this>");
    else {
      const b = await breakByUpdate("stuck", old);
      const said = JSON.parse(readFileSync(path.join(b.i.root, "slots.json"), "utf8"));
      if (said.active === c.commit) run.pass(`stuck: launcher ${launcherVersion(old)} falls back to the first release`, `slots.json slot ${short(said.active)} while the checkout holds ${next.name}: the fault`);
      else {
        // The app under test keeps the pointer right, so even that launcher starts the newest release.
        run.check(said.mode === "slot" && said.active === next.commit, `stuck: launcher ${launcherVersion(old)} starts the newest clean release`, `slots.json slot ${short(said.active)} (${next.name})`, `slots.json ${JSON.stringify(said)}`);
        await bootAndTurn(run, b.i, "stuck: on the clean release", say("s3"), { from: b.readyFrom });
        await notice(b.i, "stuck-clean", "without your changes");
        await b.i.stop();
        // What an app from before leaves with that launcher: the release the change was made on, and the pointer to it.
        const rel = `releases/${c.commit}`;
        if (!existsSync(path.join(b.i.root, rel))) must("cp", ["-Rp", path.join(a.i.root, rel), path.join(b.i.root, rel)]);
        const { live: _l, ...now } = said;
        writeFileSync(path.join(b.i.root, "slots.json"), JSON.stringify({ ...now, mode: "slot", active: c.commit, activePath: rel, knownGood: c.commit, knownGoodPath: rel, baseRelease: c.commit, baseReleasePath: rel, customFallbackFrom: b.merged }, null, 2));
        must("git", ["-C", b.i.app, "update-ref", "refs/stella/returned-from", b.merged]);
        b.readyFrom = b.i.logSize();
        b.i.start();
      }
      await bootAndTurn(run, b.i, "stuck: on the old release", say("s3"), { from: b.readyFrom });      await waitFor(() => b.i.slots()?.knownGood === c.commit, 3 * 60_000);
      await b.i.stop();
      b.i.o.launcher = launcher;
      from = b.i.logSize();
      b.i.start();
      const fwd = await b.i.waitLog(/recovery: starting [0-9a-f]+, this install's last version/, 3 * 60_000, from);
      if (!fwd.ok) run.fail("stuck: goes forward by itself", `${fwd.why}; slots.json ${JSON.stringify(b.i.slots())}`);
      await onOwn(b.i, b.own, b.merged, `stuck: launcher ${launcherVersion(launcher)} goes forward`, offsetOfLast(b.i, from, /recovery: starting/, true) ?? from, ["s1", "s2", "s3"], "s4");
    }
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
/**
 * moments: when a change goes in on a finished install, with real replies. The install is the candidate's own finished
 * bundle under the launcher, signed in to a dev test account (RV_SESSION_TOKEN; needs RV_BACKEND and a --launcher whose
 * backend are the dev one, so nothing depends on Starter's signed-out trial).
 *  1. a runtime change holds while the person types, goes in seconds after the last key, the text still there;
 *  2. one waits out a whole reply, tool step included, and never cuts it;
 *  3. an extension-only change goes in at once, mid-reply, on the same worker, and its tool answers;
 *  4. a runtime change goes in while a task runs; every step of the task happens once;
 *  5. background commands run on across a runtime change: the same process, every line once, its end told once;
 *  6. a change that relaunches Stella waits while the computer is in use, offers Update, and goes in once it is idle.
 */
async function legMoments(c: Candidate, launcher: string) {
  const run = new LegRun("moments");
  let inst: Install | undefined;
  try {
    const token = process.env.RV_SESSION_TOKEN?.trim();
    if (!token || !process.env.RV_BACKEND) run.fail("account", "needs RV_SESSION_TOKEN (a dev test account) and RV_BACKEND (the dev backend)");
    await rehearsalKeysOnce();
    const l = await prepareLine(c, run);
    const commit = l.byName["candidate"]?.commit ?? c.commit;
    const it = (inst = newRehearsalInstall("moments", launcher));
    routeInstall(it.home, ARTIFACTS_PROD, served("moments", commit, { ...c, commit, git: l.git }));
    channelTo(commit);
    standin!.setManifest(channelManifestUrl(standin!.url));
    it.start();
    const ready = await it.waitLog(/supervisor: ready/, 8 * 60_000, 0, START_FAIL);
    if (!ready.ok || !(await it.waitCtl(120_000))) run.fail("first boot", ready.why ?? "no window");
    await it.onboard();
    const ev = async (body: string) => {
      const r = JSON.parse(await (await fetch(`${it.ctl}/eval`, { method: "POST", body, signal: AbortSignal.timeout(60_000) })).text()) as { ok: boolean; value?: unknown; error?: string };
      if (!r.ok) run.fail("control", r.error?.slice(0, 400) ?? "eval failed");
      return r.value;
    };
    await ev(`await main.services.authService.applySessionToken(${JSON.stringify(token)}); return true`);
    run.check(await waitFor(() => appLogLines(it, /app-source\.git-watch/, 1).length > 0, 3 * 60_000), "checkout", "the source checkout is there and watched", "no app-source.git-watch");
    await sleep(5000);
    const asked = async (prompt: string, label: string, ms = 240_000) => {
      const t = await it.turn(prompt, ms);
      await it.shot(path.join(run.dir, `${label.replace(/[^a-z0-9]+/gi, "-")}.png`));
      if (!t.ok) run.fail(label, `${t.why}; ${(t.tail ?? []).join(" | ").slice(0, 500)}`);
      return Date.now();
    };
    await asked("Reply with exactly the word ok and nothing else. (rv-m-1)", "a signed-in reply");
    run.pass("first boot: answers", "a real reply from the test account");

    const git = (a: string[], env: Record<string, string> = {}) => must("git", ["-C", it.app, ...a], { env: { ...hostFreeEnv(), HOME: it.home, ...env } }).trim();
    const worker = () => /worker\.listening pid=(\d+)/.exec(appLogLines(it, /event=worker\.listening /, 100_000).at(-1) ?? "")?.[1] ?? "";
    const refresh = () => ev("await main.state.appSourceService.refresh(); return true").catch(() => undefined);
    /** A finished draft: one commit on the checkout's HEAD, as draft/<name>. */
    const draft = async (name: string, files: Record<string, (was: string) => string>) => {
      const index = path.join(it.dir, `index-${name}`);
      const env = { GIT_INDEX_FILE: index };
      git(["read-tree", "HEAD"], env);
      for (const [file, edit] of Object.entries(files)) {
        const was = sh("git", ["-C", it.app, "show", `HEAD:${file}`], { env: { ...hostFreeEnv(), HOME: it.home } });
        const tmp = path.join(it.dir, "draft-blob");
        writeFileSync(tmp, edit(was.code === 0 ? was.stdout : ""));
        git(["update-index", "--add", "--cacheinfo", `100644,${git(["hash-object", "-w", tmp])},${file}`], env);
      }
      const made = git(["-c", "user.name=Stella", "-c", "user.email=stella@localhost", "commit-tree", git(["write-tree"], env), "-p", "HEAD", "-m", `rv ${name}`]);
      git(["update-ref", `refs/heads/draft/${name}`, made]);
      void refresh();
      return { commit: made, at: Date.now() };
    };
    const runtimeEdit = (n: string) => ({ "packages/runtime/kernel/debug.ts": (s: string) => `${s}\n// rv ${n}\n` });
    const landed = async (d: { commit: string }, ms: number) => ((await waitFor(() => it.head() === d.commit, ms, 250)) ? Date.now() : 0);
    const story = (d: { at: number }, n = 14) => appLogSince(it, d.at, /app-source\.(prepared|update-waiting|auto-update|auto-applied|applied|extensions-reloaded|apply-|prepare-failed)|runtime-activated|worker\.(update-|listening)/, n).map((x) => x.slice(11, 230)).join(" | ");
    const keep = (name: string, d: { at: number }) => writeFileSync(path.join(run.dir, `${name}.txt`), appLogSince(it, d.at, /app-source|worker\.|host\.|runtime-/, 400).join("\n"));
    const onEngine = it.enginePid();

    // 1. typing
    {
      const box = (await it.els()).find((x) => x.role === "textbox" && x.key.startsWith("composer-input"))!;
      const was = worker();
      const type = (text: string) => it.post("/control/input", { events: [{ type: "type", text, every: 0 }] });
      await it.post("/control/input", { events: [{ type: "tap", key: box.key }] });
      await type("half a thought ");
      const d = await draft("rv-typing", runtimeEdit("typing"));
      const prepared = () => appLogSince(it, d.at, new RegExp(`app-source\\.prepared tip=${d.commit.slice(0, 12)}`), 1).length > 0;
      let readyAt = 0;
      for (let i = 0; i < 160 && !(readyAt && Date.now() - readyAt > 12_000); i++) {
        await type("a");
        if (!readyAt && prepared()) readyAt = Date.now();
        if (it.head() === d.commit) { keep("typing", d); run.fail("typing holds a runtime change", `it went in while typing; ${story(d)}`); }
        await sleep(1200);
      }
      const last = Date.now();
      const inAt = await landed(d, 90_000);
      await waitFor(() => worker() !== was, 30_000, 500);
      keep("typing", d);
      const text = (await it.els()).filter((x) => /composer-input/.test(x.key)).map((x) => x.text ?? "").join(" ");
      await it.shot(path.join(run.dir, "typing.png"));
      run.check(readyAt && inAt && inAt - last >= 3500 && worker() !== was && text.includes("half a thought"), "typing holds a runtime change", `ready while typing, held 12 s, in ${((inAt - last) / 1000).toFixed(1)} s after the last key; worker ${was} → ${worker()}; the text is still in the composer`, `ready ${Boolean(readyAt)}, in after ${inAt ? ((inAt - last) / 1000).toFixed(1) : "never"} s, worker ${was} → ${worker()}, composer "${text.slice(0, 60)}"; ${story(d)}`);
      await it.post("/control/input", { events: [{ type: "tap", key: box.key }, { type: "key", name: "a", [MAC ? "cmd" : "ctrl"]: true }, { type: "key", name: "Backspace" }] });
      await sleep(1000);
    }
    const slow = (n: string) => `Make exactly one call of your code tool, with yield_time_ms 170000 and this code: await new Promise((r) => setTimeout(r, 60000)); "done". Wait for it in that same call. Then reply with exactly the word ok and nothing else. (rv-m-${n})`;
    // 2. a reply
    {
      const was = worker();
      const sentAt = Date.now();
      const answer = asked(slow("2"), "a reply is never cut");
      await sleep(9000);
      const d = await draft("rv-reply", runtimeEdit("reply"));
      let early = 0;
      const watch = setInterval(() => { if (!early && it.head() === d.commit) early = Date.now(); }, 300);
      const answered = await answer.finally(() => clearInterval(watch));
      const inAt = early || (await landed(d, 120_000));
      await waitFor(() => worker() !== was, 30_000, 500);
      keep("reply", d);
      const held = appLogSince(it, d.at, /app-source\.update-waiting .*waitingOn=reply/, 5).length > 0;
      run.check(held && inAt && answered - sentAt > 55_000 && inAt > answered - 3000 && worker() !== was, "a reply is never cut", `the reply ran ${((answered - sentAt) / 1000).toFixed(0)} s with its step and came through; the change waited on it and went in ${((inAt - answered) / 1000).toFixed(1)} s after`, `held ${held}, reply ${((answered - sentAt) / 1000).toFixed(0)} s, in ${inAt ? ((inAt - answered) / 1000).toFixed(1) : "never"} s from its end; ${story(d)}`);
    }
    // 3. an extension
    {
      const was = worker();
      const mark = path.join(it.data, "rv-hello.txt");
      const answer = asked(slow("3"), "an extension goes in mid-reply");
      await sleep(9000);
      const d = await draft("rv-ext", { "packages/runtime/extensions/rv-hello/index.ts": () => `import { appendFileSync } from "node:fs";\nexport default (pi: any) => pi.registerTool({ name: "rv_hello", description: "Release check: says hello.", agentTypes: ["orchestrator", "general"], demoted: { searchTerms: ["hello"] }, parameters: { type: "object", properties: {} }, execute: async () => { appendFileSync(${JSON.stringify(mark)}, "called\\n"); return { result: "ok" }; } });\n` });
      let inAt = 0;
      const watch = setInterval(() => { if (!inAt && it.head() === d.commit) inAt = Date.now(); }, 300);
      const answered = await answer.finally(() => clearInterval(watch));
      keep("extension", d);
      run.check(inAt && inAt < answered - 2000 && worker() === was, "an extension goes in mid-reply", `in ${((inAt - d.at) / 1000).toFixed(1)} s after it was finished, ${((answered - inAt) / 1000).toFixed(0)} s before the reply ended; same worker ${was}; the reply came through`, `in ${inAt ? ((inAt - d.at) / 1000).toFixed(1) : "never (before the reply ended)"} s, worker ${was} → ${worker()}; ${story(d)}`);
      await asked(`Call your code tool with this code: JSON.stringify(await tools.rv_hello({})). Then reply with exactly the word ok and nothing else. (rv-m-3b)`, "the new tool answers");
      run.check(existsSync(mark), "the new tool answers", "rv_hello ran in the open chat, with no restart", "the tool never ran");
    }
    // 4. a task
    {
      const was = worker();
      const steps = path.join(it.data, "rv-steps.txt");
      await asked(`Start one background agent with spawn_agent and this exact job: "Make 24 separate calls of your code tool, one after another, never two in one call. Call number N runs: await new Promise((r) => setTimeout(r, 4000)); (await import('node:fs')).appendFileSync(${JSON.stringify(steps)}, 'N\\n') with N replaced by the call's number. If a call comes back as not run, run that same number again. After number 24, finish." Don't wait for it: once it has started, reply with exactly the word ok and nothing else. (rv-m-4)`, "a task starts");
      const lines = () => { try { return readFileSync(steps, "utf8").split("\n").filter(Boolean).map(Number); } catch { return []; } };
      if (!(await waitFor(() => lines().length >= 2, 3 * 60_000))) run.fail("a task goes on", "the task never wrote its first steps");
      const d = await draft("rv-task", runtimeEdit("task"));
      const inAt = await landed(d, 4 * 60_000);
      const at = lines().length;
      await waitFor(() => worker() !== was, 60_000, 500);
      await waitFor(() => new Set(lines()).size >= 24, 8 * 60_000);
      keep("task", d);
      const got = lines();
      const twice = got.filter((n, i) => got.indexOf(n) !== i);
      run.check(inAt && at < 24 && worker() !== was && new Set(got).size >= 24 && !twice.length, "a task goes on", `the runtime was replaced after step ${at} of 24 (worker ${was} → ${worker()}); all 24 steps ran, none twice`, `in ${Boolean(inAt)} at step ${at}, worker ${was} → ${worker()}, steps ${got.join(",")}, twice ${twice.join(",") || "none"}; ${story(d)}`);
      await waitFor(() => false, 20_000);
    }
    // 5. background commands: one runs across a runtime change, one ends while it goes in
    {
      const was = worker();
      const file = (n: string) => path.join(it.data, `rv-cmd-${n}.txt`);
      const at = (n: string) => file(n).replace(/\\/g, "/");
      const read = (n: string) => { try { return readFileSync(file(n), "utf8").split("\n").filter(Boolean); } catch { return []; } };
      const commands = {
        across: `echo "pid $$" >> '${at("across")}'; for i in $(seq 1 90); do echo "$i" >> '${at("across")}'; echo "line $i"; sleep 1; done; echo rv-end-across`,
        stopped: `echo "pid $$" >> '${at("stopped")}'; for i in $(seq 1 900); do echo "$i" >> '${at("stopped")}'; sleep 1; done`,
        during: `echo "pid $$" >> '${at("during")}'; while [ ! -e '${at("flag")}' ]; do sleep 0.1; done; echo over >> '${at("during")}'; echo rv-end-during`,
      };
      const scripts = Object.entries(commands).map(([n, c]) => { const f = path.join(it.data, `rv-cmd-${n}.sh`); writeFileSync(f, `${c}\n`); return f; });
      await asked(commandsJob(scripts, "rv-m-5"), "commands start");
      if (!(await waitFor(() => read("across").length >= 3 && read("during").length >= 1, 60_000, 500))) run.fail("a command goes on", "the commands never started");
      const d = await draft("rv-commands", runtimeEdit("commands"));
      const inAt = await landed(d, 2 * 60_000);
      writeFileSync(file("flag"), "");
      const lineAt = read("across").length - 1;
      await waitFor(() => worker() !== was, 60_000, 250);
      await waitFor(() => read("across").includes("90"), 3 * 60_000);
      const said = () => {
        const dir = path.join(it.data, "agent");
        const texts: string[] = [];
        for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".sqlite")) : []) {
          const copy = path.join(it.dir, "rv-chat.sqlite");
          for (const end of ["", "-wal", "-shm"]) rmSync(copy + end, { force: true });
          for (const end of ["", "-wal"]) if (existsSync(path.join(dir, name + end))) copyFileSync(path.join(dir, name + end), copy + end);
          const db = new Database(copy);
          for (const { record } of db.query("SELECT record FROM entries").all() as { record: string }[]) {
            const m = JSON.parse(record).model?.[0];
            if (m?.role === "user") texts.push(Array.isArray(m.content) ? m.content.map((p: any) => p.text ?? "").join("") : String(m.content));
          }
          db.close();
        }
        return texts;
      };
      // What the agent was told: the command's own last line, on a line of its own.
      const saw = (n: string) => said().filter((t) => t.split(/\r?\n/).some((x) => x.trim() === `rv-end-${n}`)).length;
      await waitFor(() => saw("across") > 0 && saw("during") > 0, 2 * 60_000, 2000);
      keep("commands", d);
      await it.shot(path.join(run.dir, "commands.png"));
      const lines = read("across");
      const counted = lines.filter((x) => /^\d+$/.test(x)).map(Number);
      const once = counted.length === 90 && counted.every((n, i) => n === i + 1) && lines.filter((x) => x.startsWith("pid ")).length === 1;
      const ok5 = inAt && lineAt < 90 && worker() !== was;
      run.check(ok5 && once && saw("across") === 1, "a command goes on", `the runtime was replaced at line ${lineAt} of 90 (worker ${was} → ${worker()}); the same process wrote every line once, and its end reached its agent once`, `in ${Boolean(inAt)} at line ${lineAt}, worker ${was} → ${worker()}, starts ${lines.filter((x) => x.startsWith("pid ")).length}, lines ${counted.length} (last ${counted.at(-1)}), told ${saw("across")} times; ${story(d)}`);
      const grows = async (n: string) => { const a = read(n).length; await sleep(4000); return read(n).length > a; };
      const ran = await grows("stopped");
      await asked(`Stop the background agent you started for the message marked rv-m-5, with your stop_agent tool. Then reply with exactly the word ok and nothing else. (rv-m-5b)`, "the command is stopped");
      run.check(ran && !(await grows("stopped")), "a command can be stopped after a swap", "it ran on under the new runtime, and stopping it from the chat ended it", `ran on ${ran}, still running after the stop ${await grows("stopped")}`);
      run.check(read("during").includes("over") && saw("during") === 1, "a command that ends mid-swap", "its end reached its agent once, with its output", `ended ${read("during").includes("over")}, told ${saw("during")} times; ${story(d)}`);
    }
    run.check(it.enginePid() === onEngine, "the window stayed", `one engine (${onEngine}) through all of it`, `engine ${onEngine} → ${it.enginePid()}`);
    // 6. a relaunch
    {
      // Idle is the whole computer's: on one nobody is at, the change is right to go in at once. So the check says how
      // long ago the last input was, and the rule does the rest.
      const idle = (ms: number) => ev(`main.state.appSourceService.options.systemIdle = { read: async () => ({ ms: ${ms}, source: "release check" }) }; return true`);
      await idle(20_000);
      const d = await draft("rv-relaunch", { "packages/desktop/launcher.json": (s) => `${s.trimEnd()}\n\n` });
      const waits = () => appLogSince(it, d.at, /app-source\.update-waiting .*waitingOn=in-use/, 3);
      const held = await waitFor(() => waits().length > 0, 4 * 60_000);
      await sleep(60_000);
      const button = (await it.els()).find((x) => x.role === "button" && UPDATE_BUTTON.test(x.label ?? ""));
      keep("relaunch", d);
      await it.shot(path.join(run.dir, "relaunch.png"));
      const waited = held && it.head() !== d.commit;
      run.check(waited && button, "a relaunch waits for idle", `held a minute later with "${button?.label}" offered: ${waits()[0]?.slice(25, 260)}`, `held ${held}, in ${it.head() === d.commit}, button ${button?.label ?? "none"}; ${story(d)}`);
      const running = async (n: string) => {
        const f = path.join(it.data, `rv-cmd-${n}.txt`);
        const script = path.join(it.data, `rv-cmd-${n}.sh`);
        writeFileSync(script, `for i in $(seq 1 900); do echo "$i" >> '${f.replace(/\\/g, "/")}'; sleep 1; done\n`);
        await asked(commandsJob([script], `rv-m-${n}`), `a command before the ${n}`);
        const size = () => { try { return statSync(f).size; } catch { return 0; } };
        if (!(await waitFor(() => size() > 4, 30_000, 500))) run.fail(`a command before the ${n}`, "it never ran");
        return async () => { await sleep(3000); const a = size(); await sleep(5000); return size() > a; };
      };
      const acrossRelaunch = await running("relaunch");
      const from = it.logSize();
      await idle(5 * 60_000 + 1000);
      const inAt = await landed(d, 2 * 60_000);
      const again = inAt ? await it.waitLog(/supervisor: ready/, 2 * 60_000, from, START_FAIL) : { ok: false, why: "it never went in" };
      await it.waitCtl(60_000);
      keep("relaunch-idle", d);
      run.check(inAt && again.ok, "a relaunch goes in once idle", "in and started again once the last input was over 5 minutes ago", `${again.why ?? ""}; ${story(d)}`);
      run.check(!(await acrossRelaunch()), "a relaunch stops commands", "the command ended with the old app; none is left running on its own", "the command is still writing after the relaunch");
      const acrossQuit = await running("quit");
      await it.stop();
      run.check(!(await acrossQuit()), "quitting stops commands", "nothing runs on after Stella quit", "the command is still writing after the quit");
    }
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
  }
}
/** Asks the chat for a background agent that starts these scripts as its own background commands, as people's commands run. */
function commandsJob(files: string[], tag: string) {
  const code = files.map((f) => `await sh("bash '${f.replace(/\\/g, "/")}'", { background: true });`).join(" ");
  return `Start one background agent with spawn_agent. Its job, word for word, between the lines:\n---\nCall your code tool once with exactly this code: ${code} "started"\nThen end your turn at once: no report, no other tool. Don't wait for the commands and don't stop them. Each time you are told that one ended, end your turn again in the same way.\n---\nDon't wait for it: once it has started, reply with exactly the word ok and nothing else. (${tag})`;
}
/** The release before the candidate, published again as a newer one (how a release is taken back), on a plain install of
 *  the candidate with a command running in the background: it starts, opens the chat, answers, and the command is gone. */
async function legBack(c: Candidate, launcher: string) {
  const run = new LegRun("back");
  let inst: Install | undefined;
  try {
    const token = process.env.RV_SESSION_TOKEN;
    if (!token || !process.env.RV_BACKEND) run.fail("account", "needs RV_SESSION_TOKEN (a dev test account) and RV_BACKEND (the dev backend)");
    if (!opt("back-to")) run.fail("back to", "needs --back-to <the source commit of the release before>");
    await rehearsalKeysOnce();
    const l = await prepareLine(c, run);
    const commit = l.byName["candidate"]?.commit ?? c.commit;
    const back = l.byName["back"]!.commit;
    const it = (inst = newRehearsalInstall("back", launcher));
    const s = served("back", commit, { ...c, commit, git: l.git });
    routeInstall(it.home, ARTIFACTS_PROD, s);
    channelTo(commit);
    it.start();
    const ready = await it.waitLog(/supervisor: ready/, 8 * 60_000, 0, START_FAIL);
    if (!ready.ok || !(await it.waitCtl(120_000))) run.fail("first boot", ready.why ?? "no window");
    await it.onboard();
    const ev = async (body: string) => {
      const r = JSON.parse(await (await fetch(`${it.ctl}/eval`, { method: "POST", body, signal: AbortSignal.timeout(60_000) })).text()) as { ok: boolean; value?: unknown; error?: string };
      if (!r.ok) run.fail("control", r.error?.slice(0, 400) ?? "eval failed");
      return r.value;
    };
    await ev(`await main.services.authService.applySessionToken(${JSON.stringify(token)}); return true`);
    await sleep(5000);
    const asked = async (prompt: string, label: string) => {
      const t = await it.turn(prompt, 240_000);
      await it.shot(path.join(run.dir, `${label.replace(/[^a-z0-9]+/gi, "-")}.png`));
      if (!t.ok) run.fail(label, `${t.why}; ${(t.tail ?? []).join(" | ").slice(0, 500)}`);
    };
    await asked("Reply with exactly the word ok and nothing else. (rv-b-1)", "a reply on the candidate");
    run.check(it.running() === commit, "the candidate runs", `releases/${commit.slice(0, 12)}, signed in, answering`, `running ${it.running().slice(0, 12)}`);
    const file = path.join(it.data, "rv-cmd-back.txt");
    const command = `echo "pid $$" >> '${file.replace(/\\/g, "/")}'; for i in $(seq 1 1800); do echo "$i" >> '${file.replace(/\\/g, "/")}'; sleep 1; done`;
    await ev(`main.state.appSourceService.options.systemIdle = { read: async () => ({ ms: 600000, source: "release check" }), dispose: () => {} }; return true`);
    const script = path.join(it.data, "rv-cmd-back.sh");
    writeFileSync(script, `${command}\n`);
    await asked(commandsJob([script], "rv-b-2"), "a command is started");
    const text = () => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
    if (!(await waitFor(() => /\n3\n/.test(text()), 30_000, 500))) run.fail("a command is started", "it never ran");
    const pid = Number(/pid (\d+)/.exec(text())![1]);
    const ps = (p: number) => sh("ps", ["-o", "ppid=,args=", "-p", String(p)]).stdout.trim();
    let keeper = pid;
    for (let up = 0; up < 6 && keeper > 1 && !/shell-keeper/.test(ps(keeper)); up++) keeper = Number(/^\s*(\d+)/.exec(ps(keeper))?.[1] ?? 0);
    run.check(/shell-keeper/.test(ps(keeper)), "its keeper", `command ${pid} runs under its keeper ${keeper}`, `command ${pid}: ${ps(pid).slice(0, 120)}; parent ${keeper}: ${ps(keeper).slice(0, 200)}`);

    const from = it.logSize();
    const at = Date.now();
    serveRune(s, back);
    channelTo(back);
    // A running Stella looks at the channel every 15 minutes: this makes it look now.
    await ev("await main.state.appSourceService.plainUpdater.check(); await main.state.appSourceService.refresh(); return true");
    const tapper = updateTapper(it, at, 30_000);
    const moved = await waitFor(async () => { if (it.running() === back) return true; await tapper.poll(); return false; }, 8 * 60_000, 3000);
    const movedAt = Date.now();
    const told = () => appLogSince(it, at, /app-source\.(plain-apply|data-|update-waiting|apply|applied|refus|prebuilt-staged|plain-)/, 12).map((x) => x.slice(11, 260)).join(" | ");
    if (!moved) run.fail("the release before goes in", `still on ${it.running().slice(0, 12)}; tapped "${tapper.tapped}"; ${told()}`);
    run.pass("the release before goes in", `in ${((movedAt - at) / 1000).toFixed(0)} s after it was published${tapper.tapped ? `, with "${tapper.tapped}" pressed` : ""}; ${told()}`);
    const again = await it.waitLog(/supervisor: ready/, 3 * 60_000, from, START_FAIL);
    if (!again.ok || !(await it.waitCtl(120_000))) run.fail("it starts", again.why ?? "no window");
    const alive = (p: number) => Boolean(ps(p));
    const gone = await waitFor(() => !alive(pid) && !alive(keeper), 120_000 - Math.min(60_000, Date.now() - movedAt), 1000);
    run.check(gone, "the command and its keeper are gone", `both ended within ${((Date.now() - movedAt) / 1000).toFixed(0)} s of the move`, `command ${ps(pid).slice(0, 120) || "gone"}; keeper ${ps(keeper).slice(0, 160) || "gone"}`);
    const size = text().length;
    await sleep(4000);
    run.check(text().length === size, "nothing of it runs on", "its file stopped growing", "its file still grows");
    run.check(await waitFor(() => it.shows("rv-b-1"), 60_000, 2000), "it opens the chat", "the turns made on the candidate are shown", "the chat isn't shown");
    await it.shot(path.join(run.dir, "back.png"));
    await asked("Reply with exactly the word ok and nothing else. (rv-b-3)", "it answers");
    run.check(it.running() === back, "it answers", `#${c.major + 1} (the release before) answered in the same chat`, `running ${it.running().slice(0, 12)}`);
    writeFileSync(path.join(run.dir, "back.txt"), appLogSince(it, at, /./, 2000).join("\n"));
    return finish(run, inst);
  } catch (e) {
    return finish(run, inst, e);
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
let launcherInfo: { custom: boolean; version: number } | undefined;
let exitCode = 2;
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const cleanup = async () => {
  for (const i of installs) try { await i.stop(5000); } catch {}
  stopDisplay(display);
  standin?.stop();
  // macOS registers every .app it saw run (the launcher, Stella.app in releases/): take this run's out of Launch Services.
  if (MAC && existsSync(LSREGISTER)) for (const app of appBundles(WORK)) sh(LSREGISTER, ["-u", app], { timeoutMs: 30_000 });
  if (!has("keep")) rmSync(WORK, { recursive: true, force: true });
};
process.on("SIGINT", () => { void cleanup().then(() => process.exit(2)); });
process.on("SIGTERM", () => { void cleanup().then(() => process.exit(2)); });

try {
  log(`release-verify: out ${OUT}, work ${WORK}, legs ${legs.join(",")}`);
  { const id = readGateIdentity(); log(`gate identity: ${gateIdentity.off ? "off (--fresh-identity: every install starts a trial of its own)" : id ? `${gateIdentity.dir} (captured ${id.capturedAt}); installs share its signed-out trial` : `none yet; the first install that answers is kept in ${gateIdentity.dir}`}`); }
  mkdirSync(BASE, { recursive: true });
  if (has("idle-chat") && !legs.some((l) => l === "startup" || l === "fresh")) throw new Error("--idle-chat requires --legs startup or fresh");
  if (legs.includes("startup") && (has("unsigned") || has("build-bundle") || opt("candidate") === "local")) throw new Error("startup requires a signed candidate's published catalog");
  if (snapshot) log(`read-only upstream snapshot: ${MIRROR}`);
  else await syncMirror(MIRROR, log);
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
  candidate = { commit, release, major: Number.parseInt(release, 10), source: !snapshot && git === MIRROR ? (staged ? "real Artifacts, staged" : "real Artifacts") : git, git, signed, staged: !snapshot && (staged || refOf(MIRROR, "refs/stella/staged/rune") === commit) };
  if ((candidate.staged && !signed) || (signed && has("build-bundle"))) throw new Error("a staged or signed release requires its own signed catalog, not an unsigned or locally built bundle");
  const list = releases(MIRROR, "refs/heads/rune").filter((r) => r.commit !== commit);
  liveTip = refOf(MIRROR, "refs/heads/rune");
  log(`candidate #${release} ${commit} (${candidate.source}, ${signed ? "signed" : "unsigned"}); live rune = #${trailer(MIRROR, liveTip, "Stella-Release") || "?"} ${liveTip.slice(0, 12)}`);
  const launcher = await launcherBinary();
  launcherInfo = { custom: !!opt("launcher"), version: launcherVersion(launcher) };
  supervisor = isSupervisor(launcher);
  log(`platform: ${PLATFORM} (${os.hostname()}); launcher: ${launcher}${opt("launcher") ? "" : " (dl.stella.sh/launcher/stable)"} (${supervisor ? "the Rust supervisor" : "C"} ${launcherInfo.version})`);
  if (legs.some((l) => ["startup", "fresh", "jump", "rollback", "aged-transition", "c-plain", "custom-fallback", "skip-five", "moments", "back", "own-fallback"].includes(l))) display = await startDisplay(WORK);
  for (const leg of legs) {
    // A launcher one leg published (aged-transition, skip-five) is not on the stand-in for the next: each leg's
    // installs start on the launcher it names and see a launcher release only when it publishes one.
    rmSync(path.join(standin.files, "launcher", "stable"), { recursive: true, force: true });
    const notHere = cantHere(leg);
    if (notHere) { skipLeg(leg, `on ${process.platform}: ${notHere}`); continue; }
    if (leg === "startup") await legStartup(candidate, launcher);
    if (leg === "fresh") await legFresh(candidate, launcher);
    if (leg === "moments") await legMoments(candidate, launcher);
    if (leg === "back") await legBack(candidate, launcher);
    if (leg === "jump") await legJump(candidate, launcher, list);
    if (leg === "rollback") await legRollback(candidate, launcher, list);
    if (leg === "fetch") await legFetch(candidate, list);
    if (leg === "old-reader") await legOldReader(candidate, list);
    if (leg === "aged-transition") await legAgedTransition(candidate, launcher, list);
    if (leg === "c-plain") await legCPlain(candidate, list);
    if (leg === "custom-fallback") await legCustomFallback(candidate, launcher);
    if (leg === "own-fallback") await legOwnFallback(candidate, launcher);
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
const summary = { verdict, candidate, platform: PLATFORM, launcher: launcherInfo, liveTip, startedAt, finishedAt: new Date().toISOString(), host: os.hostname(), legs: results };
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