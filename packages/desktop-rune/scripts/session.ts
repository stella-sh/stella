// Isolated Rune Stella test copies for proofs: what the verify-stella skill drives on the desktop
// (.agents/skills/verify-stella/references/desktop-rune.md). A run folder outside the home with its
// own data dir, user-data dir, HOME, protected-storage key and (by default) a signed-in dev test
// account, on the engine build users run. Never touches the user's ~/.stella or account.
//
// Lifecycle
//   bun scripts/session.ts start [--account signed-in|plus|pro|max|signed-out|lent|stand-in] [--ai stand-in|real] [--stand-in <script.json>]
//       [--email <test account>] [--engine pinned|build|<path>]
//       [--headless] [--show] [--installed] [--first-run] [--keep-data] [--claude-login host|fixture] [--claude-plan <plan>[:<seat tier>]] [--audible] [--speakers] [--default-size] [--real-desktop] [--name <run>]
//       [--open-url <stella://…>]   start it the way the system does for a link
//   bun scripts/session.ts restart          stop, then start again on the same data, home and account (a real app restart)
//   bun scripts/session.ts info             the run record, health and open windows
//   bun scripts/session.ts stand-in <script.json>   a stand-in copy's script: checked, then copied over its stand-in.json (read on every model call)
//   bun scripts/session.ts stop [--keep-data]   stop it and delete the run folder (its logs go to the evidence folder first)
//   bun scripts/session.ts windows-account  Windows, once per computer: make the account copies run as (one UAC approval)
// A run lives only as long as whoever started it (its owner): a Stella task's run ends when that task is stopped or that
// Stella quits, a terminal's when that shell ends, another agent's when its CLI does. A warden (`session.ts warden`,
// started by `start`, outside the copy) watches the owner and stops the run when it goes; on a terminate signal it
// stops the run at once, and on Linux it also stops what's left (the private display, bus and desktop) once the app has
// ended. The copy's host reads a lifeline only the warden holds (STELLA_RUNE_LIFELINE), so a copy whose warden is gone,
// however it went, quits too. What a run started is recorded outside the run folder (the copy can't reach it):
// ~/.cache/stella-verify/run-control/<name>.json, beside the lock that keeps one name's starts and stops from
// interleaving. Only that record says what `stop` ends; a start that fails or is cut short is rolled back from it, and a
// warden's stop (`stop --mark`) ends only its own run, never a newer one of the same name. The run's process groups are in the starting task's ledger (STELLA_TASK_PROCESS_LEDGER),
// so a Stella stopping that task ends them itself. The owner is the nearest ancestor that isn't a shell running a
// command, a script runner or a wrapper: in a Stella task, that Stella's runtime; STELLA_VERIFY_OWNER_PID=<pid> names
// another, STELLA_VERIFY_OWNER_PID=none lets a run outlive everything (stop it yourself).
// Looking and driving (logical window points; `--window <id>` from `info` picks another window)
//   bun scripts/session.ts elements [--key <part>] [--role <role>] [--label <part>] [--text <part>] [--all]
//   bun scripts/session.ts tap (--key|--role|--label|--text … [--nth <n>] | --x <x> --y <y>) [--double] [--secondary]
//   bun scripts/session.ts type --text <text> [--paste] [--enter]
//   bun scripts/session.ts key <name> [--cmd] [--shift] [--alt] [--ctrl]
//   bun scripts/session.ts wait (--key|--role|--label|--text …) [--gone] [--timeout <ms>]
//   bun scripts/session.ts settle [--quiet <ms>] [--timeout <ms>] [--ignore <key part>]…     nothing moves, fades or changes: take the shot now
//   bun scripts/session.ts input '<Rune script events JSON>'
//   bun scripts/session.ts shot <file.png> [--window <id>] [--screen]   the window's pixels; --screen: the whole private display (Linux)
//   bun scripts/session.ts record <dir> [--seconds <s>] [--fps <n>] [--window <id>]
//   bun scripts/session.ts eval '<async function body using api, windows, electron, extra, main>'
// The stand-in desktop (Linux): its own session bus, see privateDesktop below
//   bun scripts/session.ts desktop [state]                       bound global shortcuts, notifications, tray items and menus, keyring items
//   bun scripts/session.ts desktop shortcut <Ctrl+Shift+Y|id>      press a bound global shortcut (portal Activated, then Deactivated)
//   bun scripts/session.ts desktop file-dialog <path>...           answer the next open/save dialog with these paths (none queued: it cancels)
//   bun scripts/session.ts desktop notification <id> [--action <key>]   click a notification (default action unless named)
//   bun scripts/session.ts desktop tray [--click <menu label>]    activate the tray icon, or pick an item from its menu
//
// --engine: `pinned` (default) is the published engine packages/desktop/launcher.json pins, the one the
// launchers start for this source; it is downloaded once into ~/.cache/stella-verify/rune-engine/<version>/.
// `build` is your cargo build of packages/desktop-rune/engine (needed when the change touches engine/).
// BIN=<path> still names a binary directly.
// --keep-data restarts a run stopped with `stop --keep-data` on its own data, user-data and home. A plain `stop`
// deletes the run folder; `start` also deletes other runs whose processes are gone and that sat untouched for 2 hours
// (24 hours after `stop --keep-data`), so runs an agent never stopped can't pile up.
// --claude-login fixture uses a synthetic login and ANTHROPIC_BASE_URL (a loopback proof server), never a borrowed token;
// --claude-plan gives that login a plan and seat tier as Claude Code records them (pro, max, team:team_standard, ...).
// --claude-login host lends the run this computer's Claude Code login (access token only, in the run's own
// CLAUDE_CONFIG_DIR, deleted on stop) and picks Claude Code on Haiku, so a run gets real replies.
// --installed lets app-source updates move this checkout, as in an installed app (prove those from a clone).
// --account lent: no test account; the copy is signed out and its AI is lent by the running Stella whose agent starts it
// (packages/contracts/lent-ai.ts; STELLA_LENT_AI_FILE in that agent's shell): its plan or Starter AI, its model keys, its
// Claude Code and Antigravity logins, its model choices (seeded into the copy's preferences) and its backend.
// --ai stand-in (--account stand-in): no test account and no AI at all: every model the copy calls answers from a script
// (packages/contracts/stand-in.ts), so its turns run through its real harness and spend nothing. The copy is signed out
// (STELLA_DRAFT_COPY=1, STELLA_DRAFT_AI=stand-in); its script is <data>/stand-in.json (`standIn` in the run record),
// seeded with a fallback-only one, or --stand-in <file>'s; `stand-in <file>` replaces it while the copy runs.
// --ai real: the lent AI below (--account lent), starting each engine on its provider's smallest model (the copy's
// preference, which it can change).
// Draft copies: run from a draft of an installed Stella (a worktree of its app, e.g. $STELLA_DRAFTS_DIR/<name>), start
// runs the draft as a Stella of its own on the stand-in (default) or lent AI (--ai real) (never --installed): STELLA_DRAFT_COPY=1 keeps
// its app-source off the shared git data, which the jail hands in read-only with the installed packages, and the UI runs
// in production mode. On Linux without bwrap it runs unjailed (warned); a bwrap that fails refuses; without pactl, muted
// and silent. It never takes --real-desktop, and its run is d<hash>, apart from developer test-account runs (c<hash>).
// A lent or stand-in copy sets STELLA_DRAFT_COPY too (auth-service.ts refuses any session), keeps only such a run's data
// (--keep-data), and when the lender's Claude Code is on its default login, its home holds your ~/.claude and ~/.claude.json.
// --audible plays sound; test copies are muted otherwise (STELLA_RUNE_MUTE_AUDIO). On Linux every run's sound,
// audible or not, goes to the run's own null sink (`sink` in the run record; record `<sink>.monitor`), never a real
// output: Pulse clients (the media page, Chromium, web views) through PULSE_SINK, ALSA/PipeWire ones (the engine's
// player, message sounds) through PIPEWIRE_NODE. --speakers is for a person testing by hand on the real output.
// --mic <audio file|silence|real>: dictation and voice record from a stand-in microphone, never a device
// (RUNE_TEST_MIC, host/services/test-microphone.ts). Silence by default; a file (any format ffmpeg reads)
// is converted to 16 kHz mono WAV and played once per dictation. `real` opens this computer's microphone (on Linux
// only with --speakers or muted, since PIPEWIRE_NODE would point the microphone at the run's sink).
// With STELLA_LAUNCHER=1 and a socket on fd 3, the app gets that launcher channel, as from a launcher.
// Home jail: a copy's agent never sees the user's own files. It gets the run's home (<run>/home, with its own empty
// Desktop, Documents, Downloads, Music, Pictures…): on Linux the real home path itself shows the run's home (bwrap
// mount namespace; /tmp is the run's, other disks, the Docker socket and the user's session sockets are hidden), on
// macOS the real home answers "Operation not permitted" (sandbox-exec), on Windows the copy runs as the local account
// `stella-test-copy` (scripts/win-jail.ts) on a desktop of its own, so the real profile, the user's registry, processes
// and windows answer "Access is denied"; that account is made once with `bun scripts/session.ts windows-account` (one
// administrator approval). Until then a Windows copy runs as the user, with a warning: it can read the user's files.
// Only the checkout, the run's evidence, the shared caches and the tools the run is handed are there by their real
// paths (`homeShared` in the run record); the checkout's secrets (.dev.vars, .env) are closed to a Windows copy.
// A real file a proof needs goes in on purpose: `cp <file> "$(bun scripts/session.ts dir)/home/Downloads/"`.
// STELLA_VERIFY_HOME_JAIL=0 turns it off. `<run>/home-jail.json` is the jail's command, to run anything where the copy runs.
// STELLA_VERIFY_PRINT_JAIL=1 start …: a dry run that prints the jail's command and the copy's env names, and launches nothing.
// Linux runs the engine on a private headless Wayland display (sway on wlroots' headless backend,
// software rendering; SCALE=<n> sets its output scale). macOS runs windows unseen (RUNE_UNSEEN: invisible, click-through, never activated, still
// presenting for shot/record/input); --show puts a real window on screen under a shared window slot
// (~/projects/rune-window-slot.sh), without focus.
// Linux --show runs on the real display (Hyprland: floating, no initial focus, W×H at POS="x y").
// Linux headless runs refresh at 60 Hz; STELLA_VERIFY_HZ (e.g. 240) sets another rate for frame-rate work
// (with STELLA_RUNE_WLR_RENDERER/STELLA_RUNE_WLR_DRM to composite on the GPU).
// Linux runs (--show included) get their own session bus and runtime folder with stand-ins for the
// shortcut portal, notifications, tray and keyring (scripts/harness-desktop.ts): nothing reaches the user's
// desktop services. Light/dark (and accent, contrast, reduced motion) follow the user's real desktop
// unless THEME=dark|light pins it; with no real desktop to read, runs are dark. --real-desktop uses the user's session bus instead (only to prove real portal behaviour).
// --default-size opens the main window as the launcher does (no STELLA_RUNE_W/H: Electron's size and
// place); SCREEN=WxH sizes the private display. The run name defaults to one per checkout.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, cpSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LENT_AI_CREDENTIALS_PATH, LENT_AI_FILE_ENV, LENT_AI_TOKEN_HEADER, parseLentAiEndpoint } from "../../contracts/lent-ai";
import { DRAFT_AI_ENV, DRAFT_COPY_ENV, parseStandInScript, STAND_IN_SCRIPT_PARTS } from "../../contracts/stand-in";
import { launcherRoot, pinnedBunVersion, stellaBun } from "../host/services/stella-bun";
import { borrowClaudeLogin, ensureSway, installedAppSharingGit, isolatedXdgEnv, realUserHome, removeBorrowedClaudeLogin } from "./isolation.mjs";
import { carrying, descendants, installedStellaPaths, mentions, type Proc, processTable, protectedFrom, same } from "./process-table";
import { forceRemove, markRunDir, runDirFor, runsRoot, sweepDeadRuns } from "./run-dirs";
import { noteSinkSurvivors, openRunSink, releaseRunSink } from "./run-sink";
import { callerSids, endJob, grant as winGrant, type LaunchSpec, type ProbeResult, readTestAccount, revoke as winRevoke, TEST_ACCOUNT_RECORD, type TestAccount } from "./win-jail";

const ROOT = path.resolve(import.meta.dir, "..");
const REPO = path.resolve(ROOT, "../..");
let args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? "") : undefined; };
const has = (name: string) => args.includes(name);
const MAC = process.platform === "darwin";
const WIN = process.platform === "win32";
/** One run per checkout unless named: two agents in two checkouts never share (and wipe) a run folder. A draft's run
 * (never signed in, on the stand-in or lent AI) is named apart from developer test-account runs: d<hash>, not c<hash>. */
const defaultRunName = () => `${isDraftCheckout() ? "d" : "c"}${createHash("sha256").update(REPO).digest("hex").slice(0, 7)}`;
/** A draft: a linked worktree of the installed Stella's own git data, where its tasks change Stella (start runs it as a
 * draft copy). A function so the run name can use it before the helpers below exist. */
function isDraftCheckout(): boolean {
  const installed = installedAppSharingGit(REPO);
  if (!installed) return false;
  const gitPath = (which: string) => {
    const out = spawnSync("git", ["rev-parse", "--path-format=absolute", which], { cwd: REPO, encoding: "utf8" }).stdout?.trim() ?? "";
    try { return realpathSync(out); } catch { return out; }
  };
  const real = (entry: string) => { try { return realpathSync(entry); } catch { return path.resolve(entry); } };
  return gitPath("--absolute-git-dir") !== gitPath("--git-common-dir") && real(installed) !== real(REPO);
}
const runName = flag("--name") ?? process.env.STELLA_RUNE_RUN ?? defaultRunName();
/** On disk, with short paths (runtime and bridge sockets live under it): see run-dirs.ts. */
const RUN_DIR = runDirFor(runName);
if (!/^[a-z0-9-]{1,22}$/i.test(runName)) throw new Error(`Run name "${runName}" must be 1-22 of a-z, 0-9 and -.`);
const POINTER = path.join(RUN_DIR, "run.json");
const DEV_BACKEND = "https://stella-v2-cloud-builder-dev.fromyou.workers.dev";
const SLOTS = process.env.STELLA_RUNE_SLOTS ?? path.join(os.homedir(), "projects/rune-window-slot.sh");
const ENGINE_EXE = WIN ? "stella-engine.exe" : "stella-engine";
const ENGINE_CACHE = path.join(os.homedir(), ".cache/stella-verify/rune-engine");

type EngineChoice = { path: string; source: "pinned" | "build" | "path"; version?: string; note?: string };
type Run = {
  runDir: string; dataDir: string; userDataDir: string; homeDir: string; evidenceDir: string; ctlPort: number;
  display?: string; slot?: string; unseen?: boolean; homeJail?: string; homeShared?: string[]; winJail?: { job: string; spec: string; account: string; granted: string[] }; runMark?: string; muted?: boolean; engine?: EngineChoice;
  /** Linux: the null sink all of the run's sound plays into, and its pactl module. */ sink?: { name: string; module: number };
  pids: Record<string, number>; /** each pid's birth (ms), so a reused id is never taken for it */ born?: Record<string, number>;
  /** whom the run lives for (see warden()) */ owner?: Owner; account?: { email?: string; plan?: string; mode?: "lent" | "stand-in" }; /** a stand-in copy's script */ standIn?: string; headless: boolean; startedAt: string; startArgs?: string[];
};

const fail = (message: string): never => {
  console.error(`session: ${message}`);
  process.exit(1);
};

/** Deletes the run folder. On Windows, WebView2's processes keep files in it open for a moment
 * after the engine quits (EPERM, EBUSY), so it tries again for a few seconds before giving up. */
const removeRunDir = () => {
  for (let tries = 0; ; tries++) {
    try {
      forceRemove(RUN_DIR);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (tries >= 25 || !(code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY")) throw error;
      Bun.sleepSync(200);
    }
  }
};

const acquireSlot = () => {
  if (!existsSync(SLOTS)) return undefined;
  const r = spawnSync(SLOTS, ["acquire", `rune-session-${runName}`], { encoding: "utf8", timeout: 600_000 });
  const slot = r.stdout?.trim();
  if (r.status !== 0 || !slot) throw new Error(`No window slot (${SLOTS}): ${r.stderr}`);
  return slot;
};
/** The stand-in microphone a run records from (--mic); see test-microphone.ts. */
function testMic(): string {
  const choice = flag("--mic") || "silence";
  if (choice === "silence" || choice === "real") return choice;
  const source = path.resolve(choice);
  if (!existsSync(source)) fail(`--mic ${choice}: no such file.`);
  mkdirSync(RUN_DIR, { recursive: true });
  const wav = path.join(RUN_DIR, "mic.wav");
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", source, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], { encoding: "utf8" });
  if (r.status !== 0) fail(`--mic ${choice}: ffmpeg could not convert it (${(r.stderr || r.error?.message || "").trim()}).`);
  return wav;
}

const releaseSlot = (slot?: string) => { if (slot) spawnSync(SLOTS, ["release", slot]); };

const readRun = (): Run => {
  if (!existsSync(POINTER)) fail(`no run named ${runName} (${POINTER}); start one first, or pass --name / STELLA_RUNE_RUN.`);
  return JSON.parse(readFileSync(POINTER, "utf8"));
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const cmdline = (pid: number): string[] => {
  if (WIN) {
    const ps = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8" });
    return ps.status === 0 ? ps.stdout.trim().split(/\s+/) : [];
  }
  if (MAC) {
    const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return ps.status === 0 ? ps.stdout.trim().split(/\s+/) : [];
  }
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; }
};

/** The run's private compositor, only while it is the process this script started: its Wayland socket. */
const ownDisplay = (run: Run) => {
  const pid = run.pids.compositor;
  if (!run.display || !pid || !alive(pid) || !cmdline(pid).join(" ").includes(path.join(RUN_DIR, "sway.conf")) || !existsSync(run.display)) throw new Error(`Run ${runName} has no live display of its own.`);
  return run.display;
};

const adminSecret = (): string | null => {
  if (process.env.STELLA_ADMIN_API_SECRET?.trim()) return process.env.STELLA_ADMIN_API_SECRET.trim();
  for (const repo of [REPO, path.join(os.homedir(), "Projects/stella-v2"), path.join(os.homedir(), "projects/stella-v2")]) {
    try {
      const m = readFileSync(path.join(repo, "workers/cloud-builder/.dev.vars"), "utf8").match(/^STELLA_ADMIN_API_SECRET\s*=\s*"?([^"\n]+)"?/m);
      if (m) return m[1]!.trim();
    } catch {}
  }
  return null;
};

const mint = async (mode: string) => {
  const secret = adminSecret();
  if (!secret) throw new Error("STELLA_ADMIN_API_SECRET is unavailable (env or workers/cloud-builder/.dev.vars; copy .dev.vars into a fresh worktree, mode 600).");
  const body: Record<string, string> = { email: flag("--email") ?? `agent-rune-${runName}-${Date.now().toString(36)}@test.stella.local` };
  if (mode === "plus" || mode === "pro" || mode === "max") {
    body.plan = mode;
    body.usageMode = process.env.STELLA_VERIFY_METERED === "1" ? "default" : "unlimited";
  }
  // "spent": the allowance is used up. "near": 90% of the 5-hour limit used (metered paid plans).
  const allowance = process.env.STELLA_VERIFY_ALLOWANCE?.trim();
  if (allowance === "spent" || allowance === "near") body.allowance = allowance;
  const site = (process.env.STELLA_BACKEND_URL?.trim() || DEV_BACKEND).replace(/\/+$/, "");
  const response = await fetch(`${site}/api/admin/test-accounts/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as { sessionToken?: string; email?: string; plan?: string } | null;
  if (!response.ok || !payload?.sessionToken) throw new Error(`Test account mint failed: HTTP ${response.status}`);
  return { sessionToken: payload.sessionToken, email: payload.email ?? body.email!, plan: payload.plan };
};

const freePort = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
};

/** Stella's pinned Bun on every platform (host/services/stella-bun.ts); resolved only for `start`. */
const stellaBunOrExit = () => {
  try {
    const bun = stellaBun();
    const version = bun === process.execPath ? Bun.version : spawnSync(bun, ["--version"], { encoding: "utf8" }).stdout?.trim();
    if (version !== pinnedBunVersion() && process.env.STELLA_RUNE_ANY_BUN !== "1") throw new Error(`${bun} is Bun ${version || "(did not run)"}, not Stella's ${pinnedBunVersion()}.`);
    return bun;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

const git = (...gitArgs: string[]) => spawnSync("git", gitArgs, { cwd: REPO, encoding: "utf8" }).stdout?.trim() ?? "";

/** The engine source as this checkout has it: the git tree id CI publishes under, and uncommitted edits. */
const engineSource = () => ({
  tree: git("rev-parse", "HEAD:packages/desktop-rune/engine").slice(0, 12),
  edited: git("status", "--porcelain", "--", "packages/desktop-rune/engine").length > 0,
});

const platformAsset = () => `${MAC ? "darwin" : WIN ? "win" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;

/** The published engine launcher.json pins for this platform, downloaded and checked once per version. */
const pinnedEngine = async (): Promise<EngineChoice> => {
  const pin = (JSON.parse(readFileSync(path.join(REPO, "packages/desktop/launcher.json"), "utf8")).stellaEngine ?? {}) as { version?: string; assets?: Record<string, { url: string; sha256: string; member?: string; app?: string }> };
  const asset = pin.assets?.[platformAsset()];
  if (!pin.version || !asset) return fail(`launcher.json pins no stella-engine for ${platformAsset()}; start with --engine build (cargo build --release in packages/desktop-rune/engine).`);
  const dir = path.join(ENGINE_CACHE, pin.version);
  const exe = asset.app ? path.join(dir, asset.app, "Contents/MacOS/stella-engine") : path.join(dir, asset.member ?? ENGINE_EXE);
  // The same build where the launchers install it (an installed app's draft has it there already).
  const installed = path.join(launcherRoot(), "runtimes", `stella-engine-${pin.version}`, asset.app ? path.join(asset.app, "Contents/MacOS/stella-engine") : ENGINE_EXE);
  const fromLauncher = !existsSync(path.join(dir, ".complete")) && existsSync(installed);
  if (!fromLauncher && (!existsSync(path.join(dir, ".complete")) || !existsSync(exe))) {
    const response = await fetch(asset.url);
    if (!response.ok) return fail(`engine download ${asset.url}: HTTP ${response.status}`);
    const zip = Buffer.from(await response.arrayBuffer());
    const sha = createHash("sha256").update(zip).digest("hex");
    if (sha !== asset.sha256) return fail(`engine download ${asset.url}: sha256 ${sha}, launcher.json pins ${asset.sha256}`);
    const staging = `${dir}.part-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const zipPath = path.join(staging, "engine.zip");
    writeFileSync(zipPath, zip);
    // Windows' own tar reads zips; Git Bash puts GNU tar first on PATH, which takes "C:" for a remote host.
    const unpack = MAC ? spawnSync("ditto", ["-x", "-k", zipPath, staging]) : WIN ? spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zipPath, "-C", staging]) : spawnSync("unzip", ["-q", "-o", zipPath, "-d", staging]);
    if (unpack.status !== 0) return fail(`could not unpack ${zipPath}: ${unpack.stderr?.toString() ?? unpack.error?.message}`);
    rmSync(zipPath);
    if (!WIN && !asset.app) chmodSync(path.join(staging, asset.member ?? ENGINE_EXE), 0o755);
    writeFileSync(path.join(staging, ".complete"), `${asset.url}\n${sha}\n`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  }
  const src = engineSource();
  const note = src.tree !== pin.version || src.edited
    ? `This checkout's packages/desktop-rune/engine (${src.tree}${src.edited ? ", with uncommitted edits" : ""}) is not the pinned build ${pin.version}: users get this source's host and UI on engine ${pin.version}, so this is what they run. If your change touches engine/, build it and start with --engine build.`
    : undefined;
  return { path: fromLauncher ? installed : exe, source: "pinned", version: pin.version, note };
};

/** Your cargo build of this checkout's engine; refuses one older than the engine sources. */
const builtEngine = (): EngineChoice => {
  const candidates = [
    process.env.CARGO_TARGET_DIR ? path.join(process.env.CARGO_TARGET_DIR, "release", ENGINE_EXE) : "",
    path.join(ROOT, "engine/target/release", ENGINE_EXE),
    path.join(os.homedir(), "projects/.rune-target/release", ENGINE_EXE),
  ].filter(Boolean);
  const exe = candidates.find(existsSync);
  if (!exe) return fail(`no engine build (looked in ${candidates.join(", ")}). Run \`cargo build --release\` in packages/desktop-rune/engine, or start with --engine pinned.`);
  const built = statSync(exe).mtimeMs;
  const newest = (dir: string): number => {
    let latest = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      latest = Math.max(latest, entry.isDirectory() ? newest(full) : statSync(full).mtimeMs);
    }
    return latest;
  };
  const engineDir = path.join(ROOT, "engine");
  const sources = Math.max(newest(path.join(engineDir, "src")), ...["Cargo.toml", "Cargo.lock"].map((f) => statSync(path.join(engineDir, f)).mtimeMs));
  const note = sources > built ? `${exe} is older than the engine sources: rebuild (cargo build --release in packages/desktop-rune/engine) unless that is intended.` : undefined;
  return { path: exe, source: "build", version: engineSource().tree, note };
};

const resolveEngine = async (): Promise<EngineChoice> => {
  if (process.env.BIN) return { path: process.env.BIN, source: "path" };
  const choice = flag("--engine") ?? "pinned";
  if (choice === "pinned") return pinnedEngine();
  if (choice === "build") return builtEngine();
  if (!existsSync(choice)) return fail(`--engine ${choice}: no such file`);
  return { path: path.resolve(choice), source: "path" };
};

/** Where proof goes: outside the run folder (deleted on stop, wiped by the next start) and outside any worktree. */
const evidenceRoot = () => {
  const configured = process.env.STELLA_VERIFY_EVIDENCE_DIR?.trim();
  if (configured) return configured;
  // Never inside the checkout: a draft's proof would be committed with it.
  const root = path.join(os.homedir(), ".stella/outputs/verify-stella");
  mkdirSync(root, { recursive: true });
  return root;
};

/** The folders of a home where people keep their own files. A run's home has its own, empty: in a test copy "my
 * Downloads" is the run's, never the user's. A task that needs a real file there copies it in on purpose
 * (`cp <file> "$(bun scripts/session.ts dir)/home/Downloads/"`). */
const PERSONAL_FOLDERS = MAC
  ? ["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]
  : ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Public", "Templates", "Videos"];

/** Removes links found at these paths inside a run folder (see `start --keep-data`). */
const unlinkPlanted = (runDir: string, rels: string[]) => {
  for (const rel of rels) {
    const entry = path.join(runDir, rel);
    try { if (lstatSync(entry).isSymbolicLink()) rmSync(entry); } catch {}
  }
};

/** An entry of the real home (`source`) that a run's home holds as it is, under `name`. */
type HomeEntry = { name: string; source: string };

/**
 * Makes the run home's `name` ready for its HomeEntry: with `mount` (the Linux home jail binds the real one there) an
 * empty folder or file to mount on, else a link to the real one (a junction, or a file link, else a hard link, on
 * Windows). A link a previous run left goes first; a real folder or file with something in it is never replaced:
 * the message says why it isn't shared.
 */
const placeHomeEntry = (homeDir: string, { name, source }: HomeEntry, mount: boolean): string | undefined => {
  const dest = path.join(homeDir, name);
  const folder = statSync(source).isDirectory();
  const found = lstatSync(dest, { throwIfNoEntry: false });
  if (found?.isSymbolicLink()) rmSync(dest);
  else if (found && mount) return undefined;
  else if (found?.isDirectory()) { try { rmdirSync(dest); } catch { return `${dest} already holds files`; } }
  else if (found) { if (found.size) return `${dest} already holds something`; rmSync(dest); }
  if (mount) {
    if (folder) mkdirSync(dest, { recursive: true });
    else writeFileSync(dest, "");
    return undefined;
  }
  try {
    symlinkSync(source, dest, WIN ? (folder ? "junction" : "file") : folder ? "dir" : "file");
  } catch (error) {
    // Windows without the right to make file links (no Developer Mode): a hard link on the same disk.
    if (!WIN || folder) return `${dest}: ${(error as Error).message}`;
    try { linkSync(source, dest); } catch (again) { return `${dest}: ${(again as Error).message}`; }
  }
  return undefined;
};

const seedRunHome = (homeDir: string) => {
  for (const name of PERSONAL_FOLDERS) mkdirSync(path.join(homeDir, name), { recursive: true });
  if (MAC || WIN) return;
  // xdg-user-dir and file pickers read these; without them some tools fall back to the home itself.
  const config = path.join(homeDir, ".config");
  mkdirSync(config, { recursive: true });
  const key = (name: string) => (name === "Public" ? "PUBLICSHARE" : name === "Downloads" ? "DOWNLOAD" : name.toUpperCase());
  writeFileSync(path.join(config, "user-dirs.dirs"), PERSONAL_FOLDERS.map((name) => `XDG_${key(name)}_DIR="$HOME/${name}"\n`).join(""));
};

const canonicalPath = (entry: string) => { try { return realpathSync(entry); } catch { return path.resolve(entry); } };
const isUnder = (root: string) => (entry: string) => { const rel = path.relative(root, entry); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };

/** Top-level folders and files of a home that hold the person's own files, logins or history: never shared into a
 * run, even when a tool on PATH points there. The XDG user folders the real home names (e.g. a localized
 * "Téléchargements") count too. */
const privateHomeEntries = (realHome: string): Set<string> => {
  const names = new Set([
    ...PERSONAL_FOLDERS, "Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public", "Templates", "Videos", "Library",
    ".ssh", ".gnupg", ".aws", ".azure", ".config", ".kube", ".docker", ".netrc", ".git-credentials", ".password-store", ".pki",
    ".mozilla", ".thunderbird", ".claude", ".claude.json", ".codex", ".gemini", ".stella", ".bash_history", ".zsh_history",
    ".node_repl_history", ".python_history", ".local/share/keyrings", ".local/share/Trash",
    // Windows: every app's data (Stella's own runtimes are shared by homeToolFolders all the same), cloud folders.
    ...(WIN ? ["AppData", "OneDrive", "Favorites", "Contacts", "Links", "Saved Games", "Searches", "3D Objects", "Recent", "Start Menu", "SendTo", "Cookies", "Application Data", "Local Settings"] : []),
  ]);
  if (WIN) { try { for (const name of readdirSync(realHome)) if (/^OneDrive\b/i.test(name)) names.add(name); } catch {} }
  try {
    for (const line of readFileSync(path.join(realHome, ".config", "user-dirs.dirs"), "utf8").split("\n")) {
      const value = line.match(/^XDG_\w+_DIR="\$HOME\/([^"/]+)/)?.[1];
      if (value) names.add(value);
    }
  } catch {}
  return names;
};

/**
 * The real-home paths a run is handed, read-only: each PATH folder inside the real home (and `guarded` ones, e.g.
 * cursor themes) with what its links lead to (only the target itself, or the node_modules tree a link points into),
 * and every `named` path exactly (the engine's folder, Bun, the checkout's git folder, sway). A PATH or guarded path
 * is never shared when it is the home itself or sits in (or holds) one of `privateHomeEntries`; those come back as
 * `refused`. Nothing inside ~/.stella (the run's data) or the installed Stella is shared.
 */
const homeToolFolders = (realHome: string, pathList: string, { guarded = [], named = [] }: { guarded?: string[]; named?: string[] }): { shared: string[]; refused: string[] } => {
  const inHome = isUnder(realHome);
  // The real ~/.stella is the run's own data inside the jail: nothing there is shared.
  const inStella = isUnder(path.join(realHome, ".stella"));
  // Nor the installed Stella (its node_modules/.bin is on Stella agents' PATH): a test copy never runs from it, and
  // `stop` leaves alone every process whose command line names it, the copy's own jail included.
  const installed = installedStellaPaths().map((dir) => canonicalPath(dir.replace(/[\\/]$/, "")));
  const inInstalled = (entry: string) => installed.some((dir) => isUnder(dir)(entry));
  const blocked = [...privateHomeEntries(realHome)].map((name) => path.join(realHome, name));
  const fromPath = new Set<string>();
  const add = (into: Set<string>, entry: string) => { const real = canonicalPath(entry); if (existsSync(real) && inHome(real) && !inStella(real) && !inInstalled(real)) into.add(real); };
  for (const dir of [...pathList.split(path.delimiter), ...guarded].filter((dir) => path.isAbsolute(dir))) {
    const real = canonicalPath(dir);
    if (!existsSync(real) || !inHome(real) || inStella(real) || inInstalled(real)) continue;
    fromPath.add(real);
    let entries: string[] = [];
    try { entries = readdirSync(real); } catch {}
    for (const name of entries) {
      let target: string;
      try { target = realpathSync(path.join(real, name)); } catch { continue; }
      if (target === path.join(real, name) || !inHome(target)) continue;
      // A link into a node_modules tree needs the tree (the script requires its siblings); any other only its target.
      const modules = target.lastIndexOf(`${path.sep}node_modules${path.sep}`);
      add(fromPath, modules >= 0 ? target.slice(0, modules + "/node_modules".length) : target);
    }
  }
  // What the harness itself hands the run (the engine's folder, Bun, the checkout's git folder, sway) is shared as named.
  const fromHarness = new Set<string>();
  for (const entry of named) if (entry && existsSync(entry)) add(fromHarness, entry);
  const shared: string[] = [...fromHarness].filter((entry) => entry !== realHome);
  const refused: string[] = [...fromHarness].filter((entry) => entry === realHome);
  // Stella's own runtimes (git, Bun) are tools wherever the launcher keeps them (on macOS inside ~/Library).
  const runtimes = canonicalPath(path.join(launcherRoot(), "runtimes"));
  for (const entry of fromPath) {
    if (isUnder(runtimes)(entry) && entry !== runtimes) shared.push(entry);
    else if (entry === realHome || blocked.some((root) => isUnder(root)(entry) || isUnder(entry)(root))) refused.push(entry);
    else shared.push(entry);
  }
  // Anything inside another shared folder comes with it.
  const outer = [...new Set(shared)].filter((entry) => !shared.some((other) => other !== entry && isUnder(other)(entry)));
  return { shared: outer.sort(), refused: refused.sort() };
};

/**
 * Linux: the engine and host run in a mount namespace (bwrap) where the account's real home is the run's own home:
 * an agent in the test copy that asks for "my Downloads", expands `~` from the passwd entry or lists /home/<user>
 * sees the run's empty folders, never the user's files, and what it writes there lands in the run (models expand
 * `~` themselves: a build once installed 703 MB into the real ~/.local). Back in the real home, by their own paths,
 * are only: `writable` (the checkout, the run's evidence), `readable` (tools the run is handed: homeToolFolders),
 * and `overlays`, which read the real folder and write into the run's own layer (the shared bun and mise caches, and
 * the checkout's node_modules trees, whose files are hardlinks into the bun cache, so an in-place edit there would
 * otherwise change the real cache and every other checkout). The real ~/.stella is the run's data.
 * Outside the home: /tmp is the run's own (`<run>/tmp`); /var/tmp (other runs), /mnt, /media and /run/media (other
 * disks) are empty; the Docker and Podman sockets are closed; and with the stand-in desktop (`runtimeShares`) the
 * user's runtime folder (/run/user/<uid>: his session bus, keyring, agents' sockets) is empty but for the sockets the
 * run shares (sound, systemd, the display with --show). The boundary is the account's home (canonical), not an
 * inherited HOME. Without a jail, `start` refuses to run on Linux (`prefix` undefined).
 */
const homeJail = (runDir: string, homeDir: string, dataDir: string, { writable, readable, overlays, runtimeShares, hidden, homeEntries = [] }: { writable: string[]; readable: string[]; overlays: string[]; runtimeShares?: string[]; hidden?: { readable: string[]; writable: string[] }; homeEntries?: HomeEntry[] }): { prefix?: string[]; status: string; shared?: string[]; plainPrefix?: string[]; noBwrap?: boolean } => {
  if (WIN || MAC) return { prefix: [], status: "unavailable on this platform" };
  if (process.env.STELLA_VERIFY_HOME_JAIL === "0") return { prefix: [], status: "off (STELLA_VERIFY_HOME_JAIL=0)" };
  const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find(existsSync);
  if (!bwrap) return { status: "missing bwrap (install bubblewrap)", noBwrap: true };
  const realHome = canonicalPath(realUserHome());
  const run = canonicalPath(runDir);
  if (isUnder(realHome)(run)) return { status: `the run folder ${run} is inside the home; set STELLA_RUNE_RUNS_DIR outside it` };
  const inHome = isUnder(realHome);
  const existing = (list: string[]) => [...new Set(list.filter(existsSync).map(canonicalPath))];
  // The run's own OS machine id: the signed-out trial is one per computer (runtime/kernel/trial-machine.ts), so with
  // the host's id every test copy shared one long-spent trial and a signed-out copy never got a reply.
  const machineId = path.join(runDir, "machine-id");
  if (!existsSync(machineId)) writeFileSync(machineId, `${randomBytes(16).toString("hex")}\n`);
  const runTmp = path.join(runDir, "tmp");
  mkdirSync(runTmp, { recursive: true, mode: 0o700 });
  // STELLA_VERIFY_HOSTNAME names the run's computer (its device label), so several runs on one account tell apart.
  const named = process.env.STELLA_VERIFY_HOSTNAME?.trim();
  // Other disks: the usual mount folders, and any mount of a removable, foreign or network filesystem wherever it is.
  const foreign = /^(ntfs3?|fuseblk|vfat|exfat|msdos|hfsplus|apfs|iso9660|udf|nfs4?|cifs|smb3|sshfs|9p|virtiofs|fuse\..*)$/;
  const mounts = (() => { try { return readFileSync("/proc/self/mountinfo", "utf8").split("\n"); } catch { return []; } })().flatMap((line) => {
    const [left, right] = line.split(" - ");
    const target = left?.split(" ")[4]?.replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    return target && right && foreign.test(right.split(" ")[0] ?? "") ? [target] : [];
  });
  const emptied = [...new Set(["/var/tmp", "/mnt", "/media", "/run/media", "/srv", ...mounts])]
    .filter((dir) => existsSync(dir) && dir !== "/" && !isUnder(dir)(realHome) && !isUnder(dir)("/tmp") && !isUnder(dir)(run))
    .filter((dir, _, all) => !all.some((other) => other !== dir && isUnder(other)(dir)));
  // The user's runtime folder holds his session bus, keyring and agents' sockets: with the stand-in desktop the run
  // sees it empty but for the sockets its own runtime folder links to (sharedRuntime), by their own paths.
  const realRuntime = process.env.XDG_RUNTIME_DIR && existsSync(process.env.XDG_RUNTIME_DIR) ? canonicalPath(process.env.XDG_RUNTIME_DIR) : undefined;
  const runtimeBinds = runtimeShares && realRuntime ? ["--tmpfs", realRuntime, ...runtimeShares.filter(existsSync).flatMap((entry) => ["--bind", entry, entry])] : [];
  const base = [
    ...(named ? ["--unshare-uts", "--hostname", named] : []),
    // Its own process table: with the host's /proc, /proc/<pid>/root of any of the user's processes is the real home.
    "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--ro-bind", machineId, "/etc/machine-id",
    ...emptied.flatMap((dir) => ["--tmpfs", dir]),
    "--bind", runTmp, "/tmp",
    ...(existsSync("/tmp/.X11-unix") ? ["--ro-bind", "/tmp/.X11-unix", "/tmp/.X11-unix"] : []),
    // A container engine's socket mounts any folder for whoever reaches it (`docker run -v ~:/x`): closed.
    ...[...new Set(["/run/docker.sock", "/var/run/docker.sock", "/run/podman/podman.sock"].filter(existsSync).map(canonicalPath))].flatMap((sock) => ["--ro-bind", "/dev/null", sock]),
    // The run folder before anything under the home: the run home's `.stella` link leads into it.
    "--bind", run, run,
    ...runtimeBinds,
    "--bind", homeDir, realHome,
    // The real ~/.stella, and the run home's own, are the run's data: a mount, so paths through it stay as given.
    "--bind", dataDir, path.join(realHome, ".stella"), "--bind", dataDir, path.join(homeDir, ".stella"),
    // Entries of the real home the run's home holds as they are (the lending Stella's default Claude Code login), at
    // the same place in both of the run's names for its home (placeHomeEntry made the mount points).
    ...homeEntries.filter((entry) => existsSync(entry.source)).flatMap((entry) => ["--bind", entry.source, path.join(homeDir, entry.name), "--bind", entry.source, path.join(realHome, entry.name)]),
  ];
  // Overlays only for the shared caches inside the home; everything named is bound by its own path wherever it is
  // (a checkout in /var/tmp or on another disk would be hidden otherwise), after the masks above.
  const layered = existing(overlays).filter(inHome);
  const shared = existing(readable).filter((entry) => !layered.some((layer) => isUnder(layer)(entry)));
  const binds = [...shared.flatMap((entry) => ["--ro-bind", entry, entry]), ...existing(writable).flatMap((entry) => ["--bind", entry, entry])];
  const overlayArgs = (root: string) => layered.flatMap((entry, index) => {
    const layer = path.join(root, String(index));
    // A kept run's upper layer stays; its work folder is the kernel's scratch, mode 000 inside, so it starts fresh.
    forceRemove(path.join(layer, "work"));
    for (const dir of ["upper", "work"]) mkdirSync(path.join(layer, dir), { recursive: true });
    return ["--overlay-src", entry, "--overlay", path.join(layer, "upper"), path.join(layer, "work"), entry];
  });
  const layers = overlayArgs(path.join(runDir, "home-jail"));
  // `hidden` (a draft's git data and packages in the installed Stella, the lending Stella's files) is shared by an args
  // file, never on the command line: process-table.ts takes a process naming the installed Stella for it, and `stop`
  // would leave the copy running. sh hands bwrap the file on JAIL_ARGS_FD and execs it (same pid, bwrap's own argv).
  const hiddenArgs = hidden ? [...existing(hidden.readable).flatMap((entry) => ["--ro-bind", entry, entry]), ...existing(hidden.writable).flatMap((entry) => ["--bind", entry, entry])] : [];
  const argsFile = path.join(runDir, "home-jail.args");
  if (hiddenArgs.length) writeFileSync(argsFile, hiddenArgs.map((arg) => `${arg}\0`).join(""));
  const lead = hiddenArgs.length ? ["/bin/sh", "-c", `exec "$@" ${JAIL_ARGS_FD}<"$0"`, argsFile, bwrap] : [bwrap];
  const fromFile = hiddenArgs.length ? ["--args", String(JAIL_ARGS_FD)] : [];
  const probe = (args: string[]) => spawnSync(lead[0]!, [...lead.slice(1), ...args, "true"], { encoding: "utf8", timeout: 10_000 });
  // Overlays after the binds: the checkout's node_modules sit inside the writable checkout.
  const full = [...base, ...binds, ...fromFile, ...layers];
  // Without overlay support (older kernels or bwrap) the same folders are read-only instead. The compositor always
  // runs that way: two overlay mounts can't share one upper or work folder ("Device or resource busy"), which is also
  // why the probe has layers of its own: its namespace (a PID namespace's) goes away after `true` returns, not with it.
  const plain = [...base, ...binds, ...fromFile, ...layered.flatMap((entry) => ["--ro-bind", entry, entry])];
  const probeRoot = path.join(runDir, "home-jail-probe");
  const overlaysWork = probe([...base, ...binds, ...fromFile, ...overlayArgs(probeRoot)]).status === 0;
  try { forceRemove(probeRoot); } catch {}
  const sharedAll = [...shared, ...existing([...(hidden?.readable ?? []), ...(hidden?.writable ?? []), ...homeEntries.map((entry) => entry.source)])];
  if (overlaysWork) return { prefix: [...lead, ...full], status: "on", shared: sharedAll, plainPrefix: [...lead, ...plain] };
  const result = probe(plain);
  if (result.status !== 0) return { status: `bwrap failed: ${(result.stderr || result.error?.message || "").trim()}` };
  return { prefix: [...lead, ...plain], status: layers.length ? "on (caches and node_modules read-only: overlay unavailable)" : "on", shared: sharedAll, plainPrefix: [...lead, ...plain] };
};

/** The descriptor bwrap reads the hidden half of its arguments from (homeJail). */
const JAIL_ARGS_FD = 9;

/**
 * What of the real home a macOS test copy reads, found from the Seatbelt denials of a copy that starts, chats, runs
 * shell tasks and browses with all of ~/Library closed: the engine's and Chrome's text input (input methods, keyboard
 * layouts, spelling dictionaries, the text encoding file), plus user fonts and colour profiles so pages render as
 * they would. Read-only. Everything else in ~/Library (mail, messages, cloud folders, browsers', editors' and other
 * apps' data, logs, Stella's own install) stays closed, Chrome's updater and crash folders included.
 */
const MAC_HOME_READABLE = [
  "Library/Input Methods", "Library/Keyboard Layouts", "Library/Spelling", "Library/Fonts", "Library/ColorSync", ".CFUserTextEncoding",
];

const sbplString = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * macOS has no mount namespaces: the engine and host run under a Seatbelt profile (sandbox-exec) in which the
 * account's real home can't be read (file contents, folder listings) or written, ~/Library included, but for
 * MAC_HOME_READABLE (read-only), `writable` (the checkout, the run's evidence), `readable`
 * (tools the run is handed: homeToolFolders) and `overlays` (the shared caches, read-write: there is no overlay
 * filesystem here). Other disks (/Volumes) are closed too. The run's own home (HOME) has its own empty Downloads,
 * Documents and so on, so "my Downloads" is the run's; the real ~/Downloads answers "Operation not permitted".
 * The account's own temporary and cache folders (/var/folders/…: TMPDIR, NSTemporaryDirectory; screen recordings and
 * Messages attachments wait there) are closed the same way: the run's processes get the folders macOS keeps for
 * DIRHELPER_USER_DIR_SUFFIX (as WebKit gives its helpers) and TMPDIR (Chrome: MAC_CHROMIUM_TMPDIR) in the run folder.
 * Paths stay visible (stat works), contents don't. STELLA_VERIFY_HOME_JAIL=0 turns it off.
 */
const MAC_DIR_SUFFIX = "stella-test-copy";
/**
 * The shared temporary folders (/tmp is /private/tmp). Seatbelt can't tell who made a file there (no owner filter) or
 * send a path elsewhere, so a copy can't list them, can't read or write what was there when it started (other agents'
 * and tools' files, other runs), nor what MAC_SHARED_TMP_OTHERS name, while its own new paths (`/tmp/x`, `mktemp -d`,
 * a clone into /tmp) work as on any Mac. A file another process makes there later under another name is readable only
 * by its exact path, which the copy can't list.
 */
const MAC_SHARED_TMP = ["/private/tmp", "/private/var/tmp"];
/** Folders agents and tools make in /tmp at any time: Claude Code, Codex, other test copies, launchd and app sockets. */
const MAC_SHARED_TMP_OTHERS = ["claude-", "codex", "srr-", "com.apple.", "com.openai.", "com.stella.", "cc-socks", "bun-node-", "bunx-"];

const macHomeJail = (runDir: string, { writable, readable, overlays }: { writable: string[]; readable: string[]; overlays: string[] }): { prefix?: string[]; status: string; shared?: string[] } => {
  if (process.env.STELLA_VERIFY_HOME_JAIL === "0") return { prefix: [], status: "off (STELLA_VERIFY_HOME_JAIL=0)" };
  const sandboxExec = "/usr/bin/sandbox-exec";
  if (!existsSync(sandboxExec)) return { status: "missing /usr/bin/sandbox-exec" };
  const realHome = canonicalPath(realUserHome());
  const run = canonicalPath(runDir);
  if (isUnder(realHome)(run)) return { status: `the run folder ${run} is inside the home; set STELLA_RUNE_RUNS_DIR outside it` };
  const existing = (list: string[]) => [...new Set(list.filter(existsSync).map(canonicalPath))];
  const shared = existing(readable);
  // The account's per-user folder (0, C, T) and the run's own in it: macOS makes those (SIP-protected, so one suffix
  // for every test copy rather than one per run, which would pile up for good).
  const userTemp = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).stdout?.trim();
  if (!userTemp || !existsSync(userTemp)) return { status: "no DARWIN_USER_TEMP_DIR" };
  const userDir = canonicalPath(path.dirname(userTemp.replace(/\/$/, "")));
  const ownUserDirs = ["0", "C", "T"].map((name) => path.join(userDir, name, MAC_DIR_SUFFIX));
  const tmp = path.join(run, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  // What is in the shared temporary folders now, but for what MAC_SHARED_TMP_OTHERS already covers.
  const sharedTmpEntries = (dir: string) => {
    try { return readdirSync(dir).filter((name) => !MAC_SHARED_TMP_OTHERS.some((prefix) => name.startsWith(prefix))).map((name) => path.join(dir, name)); } catch { return []; }
  };
  const sbplRegex = (dir: string, prefixes: string[]) => `#"^${dir.replace(/[.]/g, "\\.")}/(${prefixes.map((prefix) => prefix.replace(/[.+*?()[\]{}|^$\\]/g, "\\$&")).join("|")})"`;
  const paths = (list: string[]) => list.map((entry) => `(subpath ${sbplString(entry)})`).join(" ");
  const rule = (verb: "allow" | "deny", ops: string, list: string[]) => (list.length ? [`(${verb} ${ops} ${paths(list)})`] : []);
  // The last rule that matches wins.
  const profile = [
    "(version 1)",
    "(allow default)",
    // Other runs (other copies' homes and data) too; this run's own folder is allowed below.
    ...rule("deny", "file-read-data file-write*", [realHome, "/Volumes", path.dirname(run), userDir]),
    `(deny file-read-data ${MAC_SHARED_TMP.map((dir) => `(literal ${sbplString(dir)})`).join(" ")})`,
    ...rule("deny", "file-read-data file-write*", MAC_SHARED_TMP.flatMap((dir) => sharedTmpEntries(dir))),
    `(deny file-read-data file-write* ${MAC_SHARED_TMP.map((dir) => `(regex ${sbplRegex(dir, MAC_SHARED_TMP_OTHERS)})`).join(" ")})`,
    ...rule("allow", "file-read-data file-write*", ownUserDirs),
    ...rule("allow", "file-read-data", [...MAC_HOME_READABLE.map((name) => path.join(realHome, name)).filter(existsSync), ...shared]),
    ...rule("allow", "file-read-data file-write*", [run, ...existing(overlays), ...existing(writable)]),
    "",
  ].join("\n");
  const file = path.join(runDir, "home-jail.sb");
  writeFileSync(file, profile);
  // Chrome and xcrun (/usr/bin/git and the other developer-tool shims) take neither TMPDIR nor the suffix: Chrome's
  // singleton socket would go to the closed account T folder (it exits with 21) and xcrun warns on every call that it
  // can't write its cache there. MAC_CHROMIUM_TMPDIR and xcrun_db are their own; Claude Code's is CLAUDE_CODE_TMPDIR
  // (else /tmp/claude-<uid>, which is closed).
  const prefix = ["/usr/bin/env", `DIRHELPER_USER_DIR_SUFFIX=${MAC_DIR_SUFFIX}`, `TMPDIR=${tmp}/`, `MAC_CHROMIUM_TMPDIR=${tmp}`, `xcrun_db=${path.join(tmp, "xcrun_db")}`, `CLAUDE_CODE_TMPDIR=${tmp}`, sandboxExec, "-f", file];
  const probe = spawnSync(prefix[0]!, [...prefix.slice(1), "/bin/sh", "-c", `ls ${shellQuote(realHome)} >/dev/null 2>&1 && exit 3; ls ${shellQuote(path.join(userDir, "T"))} >/dev/null 2>&1 && exit 4; ls /tmp/ >/dev/null 2>&1 && exit 5; exit 0`], { encoding: "utf8", timeout: 10_000 });
  if (probe.status !== 0) return { status: `sandbox-exec failed: ${probe.status === 3 ? "the real home stayed readable" : probe.status === 4 ? "the account's temporary folder stayed readable" : probe.status === 5 ? "/tmp stayed listable" : (probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}` };
  return { prefix, status: "on", shared };
};

/** A checkout's secret files (the test-account minting key in workers/cloud-builder/.dev.vars, .env files): read by
 * the harness as the user, closed to a Windows copy's account. Not inside node_modules, .git or build output. */
const checkoutSecrets = (root: string): string[] => {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const entry of (() => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } })()) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 10 && !["node_modules", ".git", "target", ".cache", "dist"].includes(entry.name.toLowerCase())) walk(full, depth + 1);
      } else if (/^\.dev\.vars/i.test(entry.name) || (/^\.env(\..+)?$/i.test(entry.name) && !/\.(example|sample|template)$/i.test(entry.name))) found.push(full);
    }
  };
  walk(root, 0);
  return found;
};

/**
 * Windows has no mount namespaces or Seatbelt, and no sandbox inside the user's own account holds here: an
 * AppContainer gets no loopback without an administrator's exemption (the ctl port, the app's own local servers),
 * Low integrity still reads every file, and a restricted token either keeps the logon-session SID (which Windows
 * grants read-memory and terminate on every one of the user's processes, his browser and Stella included) or loses
 * the desktop and console. So the engine and host run as another account, `stella-test-copy` (win-jail.ts; made once
 * by `session.ts windows-account`): Windows then refuses it the user's profile (Desktop, Documents, Downloads,
 * Pictures, Videos, Music, OneDrive, AppData with every app's data and browser profiles, the user's temporary folder),
 * the user's registry (it has its own) and the user's processes, and windows-test-account.ps1 closes C:\Users\Public
 * and other fixed drives to it. The run's home (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP) is `<run>/home`, with
 * its own empty Downloads and the rest; the account's own profile (Known Folders) is empty too. Handed in by ACL:
 * `writable` (the run folder, the checkout, the run's evidence) read-write, `readable` (Bun, git, the engine, PATH
 * tools: homeToolFolders) read-only; the checkout's secrets are denied. The copy runs on a desktop made for the run
 * (not the user's Default desktop with his windows and input; screenshots and input go through the ctl port), and
 * everything it starts sits in one job object that ends when the broker (the recorded engine or host pid) does, or
 * when `stop` ends it. Before the copy starts, a probe run the same way must show the account's own token (none of
 * this user's SIDs, his logon session's included), his home closed, the run's home open, and none of his processes
 * or desktop reachable; anything else refuses. No account yet: the copy runs as the user, with a warning.
 */
/** Why a Windows copy runs as the user: no test account was made yet (the one administrator step). */
const WIN_NO_ACCOUNT = "unavailable (no test account yet: run `bun packages/desktop-rune/scripts/session.ts windows-account` once, which asks Windows for one administrator approval)";

/**
 * Where the broker (win-jail.ts, run as this user) starts: a folder of this user's and SYSTEM's only, outside the
 * checkout, so no .env or bunfig.toml the copy could have written there reaches a process of the user's.
 */
const winLaunchDir = () => {
  const dir = path.join(runsRoot(), ".launch");
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** The broker's own environment: Windows' basics, nothing else of this shell's (the copy's comes in its spec). */
const winBrokerEnv = (): Record<string, string> => {
  const system32 = path.join(process.env.SystemRoot ?? "C:\Windows", "System32");
  const env: Record<string, string> = { PATH: system32, ComSpec: path.join(system32, "cmd.exe") };
  for (const key of ["SystemRoot", "windir", "SystemDrive", "USERPROFILE", "USERNAME", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "ProgramData", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return env;
};

type WinJail = { prefix?: string[]; status: string; shared?: string[]; account?: TestAccount; job?: string; spec?: string };

const winHomeJail = (runDir: string, homeDir: string, bun: string, { writable, readable, secrets }: { writable: string[]; readable: string[]; secrets: string[] }): WinJail => {
  if (process.env.STELLA_VERIFY_HOME_JAIL === "0") return { prefix: [], status: "off (STELLA_VERIFY_HOME_JAIL=0)" };
  const account = readTestAccount();
  if (!account) {
    // A record that is there but can't be read is a broken setup, not a missing one: it refuses, never runs as the user.
    if (existsSync(TEST_ACCOUNT_RECORD)) return { status: `the test account record ${TEST_ACCOUNT_RECORD} can't be read; run \`bun packages/desktop-rune/scripts/session.ts windows-account\` again` };
    return { prefix: [], status: WIN_NO_ACCOUNT };
  }
  const realHome = canonicalPath(realUserHome());
  const run = canonicalPath(runDir);
  if (isUnder(realHome)(run)) return { status: `the run folder ${run} is inside the home; set STELLA_RUNE_RUNS_DIR outside it` };
  const existing = (list: string[]) => [...new Set(list.filter(existsSync).map(canonicalPath))];
  const shared = existing(readable);
  const failed = [...winGrant(account, "rw", existing([run, ...writable])), ...winGrant(account, "rx", shared), ...winGrant(account, "deny", existing(secrets))];
  if (failed.length) return { status: `could not open the run's folders to ${account.user}: ${failed.join("; ")}` };
  const launchDir = winLaunchDir();
  const id = `${runName}-${randomUUID().slice(0, 8)}`;
  const winJail = path.join(import.meta.dir, "win-jail.ts");
  const broker = (spec: string, job: string, hide = false) => [bun, "--no-env-file", winJail, "run", "--spec", spec, "--job", job, ...(hide ? ["--hide"] : []), "--"];
  // Measured from inside, as the copy will run: the account's own token (none of this user's SIDs: no logon session
  // of his, which Windows lets read and end every process of his), his home closed, the run's home open, none of his
  // processes and not his desktop (his windows, his input). Any miss, or a probe that can't tell, refuses.
  const system32 = path.join(process.env.SystemRoot ?? "C:\Windows", "System32");
  const runTmp = path.join(runDir, "tmp");
  mkdirSync(runTmp, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const probeSpec = path.join(launchDir, `${id}-probe.json`);
  const probeOut = path.join(runDir, "home-jail-probe.json");
  rmSync(probeOut, { force: true });
  writeFileSync(probeSpec, JSON.stringify({ account: TEST_ACCOUNT_RECORD, cwd: runDir, env: { SystemRoot: process.env.SystemRoot ?? "C:\Windows", windir: process.env.windir ?? "C:\Windows", ComSpec: path.join(system32, "cmd.exe"), PATH: system32, TEMP: runTmp, TMP: runTmp, USERPROFILE: homeDir } } satisfies LaunchSpec));
  const ran = spawnSync(bun, [...broker(probeSpec, `stella-rune-${id}-probe`, true).slice(1), bun, "--no-env-file", winJail, "probe", "--out", probeOut, "--real-home", realHome, "--run-home", homeDir, "--pid", String(process.pid)], { cwd: launchDir, env: winBrokerEnv(), encoding: "utf8", timeout: 120_000 });
  rmSync(probeSpec, { force: true });
  const result = (() => { try { return JSON.parse(readFileSync(probeOut, "utf8")) as ProbeResult; } catch { return undefined; } })();
  rmSync(probeOut, { force: true });
  if (ran.status !== 0 || !result?.token?.user || !result.token.groups?.length) return { status: `${account.user} could not be confined: the probe failed (${(ran.stderr || ran.error?.message || `exit ${ran.status}`).trim()})` };
  const mine = callerSids();
  const held = [result.token.user, ...result.token.groups.map((group) => group.sid)].filter((sid) => mine.includes(sid));
  const problems = [
    ...(result.token.user !== account.sid ? [`it ran as ${result.token.user}, not the account's ${account.sid}`] : []),
    ...(held.length ? [`its token holds this user's ${held.join(", ")} (secondary logon added the caller's logon session, which may read and end every process of this user's)`] : []),
    ...(result.realHomeListed ? [`it could list ${realHome}`] : []),
    ...(!result.runHomeListed ? [`it could not list the run's home ${homeDir}`] : []),
    ...(result.openedHarness ? ["it could open this user's processes"] : []),
    ...(result.openedDefaultDesktop ? ["it could open this user's desktop (his windows and input)"] : []),
  ];
  if (problems.length) return { status: `${account.user} could not be confined: ${problems.join("; ")}` };
  const spec = path.join(launchDir, `${id}.json`);
  return { prefix: broker(spec, `stella-rune-${id}`), status: "on", shared, account, job: `stella-rune-${id}`, spec };
};

/** The browsers host/platform/chromium.ts looks for on macOS when STELLA_RUNE_CHROMIUM doesn't name one. */
const MAC_CHROMIUM = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
];

/** The browser a macOS test copy runs (STELLA_RUNE_CHROMIUM's path, else the first one installed) and its .app bundle. */
const macChromium = (configured: string | undefined): { binary?: string; bundle?: string } => {
  const binary = configured && configured !== "managed" ? (existsSync(configured) ? configured : undefined) : configured === "managed" ? undefined : MAC_CHROMIUM.find((candidate) => existsSync(candidate));
  return binary ? { binary, bundle: binary.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)?.[1] } : {};
};

/**
 * A process under Seatbelt can't apply a profile of its own (sandbox_apply: Operation not permitted), and Chromium's
 * helpers (renderer, GPU, network service) each apply one at start: inside the home jail they all die and the browser
 * exits with SIGTRAP, over and over. The jail already confines everything the run starts, so the run's Chromium goes
 * without its own sandbox: STELLA_RUNE_CHROMIUM names a launcher in the run folder that execs the browser the host
 * would have picked with --no-sandbox. Its folder is chrome-<version>, where the host reads the version from.
 */
const macUnsandboxedChromium = (runDir: string, binary: string): string => {
  const version = (() => { try { return readFileSync(path.resolve(binary, "../../Info.plist"), "utf8").match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+\.\d+)/)?.[1]; } catch { return undefined; } })();
  const dir = path.join(runDir, "chromium", version ? `chrome-${version}` : "chrome");
  mkdirSync(dir, { recursive: true });
  const launcher = path.join(dir, "chromium");
  writeFileSync(launcher, `#!/bin/sh\nexec ${shellQuote(binary)} --no-sandbox "$@"\n`, { mode: 0o755 });
  return launcher;
};

/** Every node_modules tree in the checkout (the root's and each workspace's), not the ones nested inside them. With
 * `linked`, a node_modules that is a link (a draft's, into the installed Stella or its package sets) adds its target there. */
const nodeModulesTrees = (root: string, linked?: string[]): string[] => {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    const entries = (() => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } })();
    for (const entry of entries) {
      if (linked && entry.isSymbolicLink() && entry.name === "node_modules") { try { linked.push(realpathSync(path.join(dir, entry.name))); } catch {} continue; }
      if (!entry.isDirectory() || entry.name === ".git" || entry.name === "target" || entry.name === ".cache") continue;
      const full = path.join(dir, entry.name);
      if (entry.name === "node_modules") found.push(full);
      else if (depth < 4) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return found;
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Linux `--show`: Hyprland execs the engine as a floating window that never takes focus; the wrapper records the engine's pid. */
const showOnHyprland = async (env: Record<string, string>, command: string[], w: number, h: number) => {
  const pidFile = path.join(RUN_DIR, "engine.pid");
  const script = path.join(RUN_DIR, "engine.sh");
  const vars = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ");
  const log = shellQuote(path.join(RUN_DIR, "host.log"));
  writeFileSync(script, `#!/bin/sh\ncd ${shellQuote(REPO)} || exit 1\necho $$ > ${shellQuote(pidFile)}\nexec env -i ${vars} ${command.map(shellQuote).join(" ")} >> ${log} 2>&1\n`, { mode: 0o700 });
  const at = (process.env.POS ?? "80 80").trim();
  const rules = `{ float = true, size = "${w} ${h}", move = "${at}", no_initial_focus = true }`;
  // A --keep-data restart still has the last run's pid file: wait for this engine's own.
  rmSync(pidFile, { force: true });
  const r = spawnSync("hyprctl", ["dispatch", `hl.dsp.exec_cmd([[${script}]], ${rules})`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`hyprctl exec failed: ${r.stderr || r.stdout}`);
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(20);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!pid) throw new Error("The engine did not start.");
  return pid;
};

/** What of the user's runtime folder a run with the stand-in desktop shares (privateDesktop links them into its own,
 * the home jail binds them back): sound and, with --show, the real display's Wayland socket. Never a socket that
 * starts programs outside the copy: the systemd user manager (so task containment is off in a copy) or Hyprland's
 * control socket (the harness places a --show window from outside). */
const sharedRuntime = (show: boolean, sound = true): string[] => {
  const real = process.env.XDG_RUNTIME_DIR;
  if (!real) return [];
  const wayland = process.env.WAYLAND_DISPLAY ?? "";
  const names = [...(sound ? ["pipewire-0", "pipewire-0-manager", "pulse/native"] : []), ...(show && wayland && !wayland.includes("/") ? [wayland, `${wayland}.lock`] : [])];
  return names.map((name) => path.join(real, name)).filter(existsSync);
};

/**
 * Linux: the run's own session bus and runtime folder, so a test copy never reaches the user's desktop
 * services. Shortcuts it binds, tray icons, notifications and its keyring entry land on stand-ins
 * (scripts/harness-desktop.ts) that `session.ts desktop` reads and drives, and the owned-process
 * registry and browser-bridge sockets stay in the run folder. Only sound (PipeWire, Pulse) and, with --show,
 * the real display are shared. --real-desktop skips it.
 */
const privateDesktop = async (env: Record<string, string>, show: boolean, sound = true, started?: (name: "bus" | "desktop", pid: number) => void) => {
  const real = process.env.XDG_RUNTIME_DIR;
  const runtime = path.join(RUN_DIR, "xdg");
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const wayland = process.env.WAYLAND_DISPLAY ?? "";
  // libpulse refuses a symlinked `pulse` folder ("Failed to create secure directory") and the copy then
  // has no sound devices at all; a real folder with only the server's socket linked in works.
  if (real) for (const entry of sharedRuntime(show, sound)) {
    const link = path.join(runtime, path.relative(real, entry));
    mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
    symlinkSync(entry, link);
  }
  const socket = path.join(runtime, "bus");
  const conf = path.join(RUN_DIR, "dbus.conf");
  // No <servicedir>: nothing is activated on demand, so a name with no stand-in is simply absent.
  writeFileSync(conf, `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${socket}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>
`);
  const log = openSync(path.join(RUN_DIR, "desktop.log"), "a");
  // Without dbus-daemon (Fedora ships dbus-broker alone): dbus-broker-launch, which takes its socket by socket activation
  // and needs the user's own bus for systemd (its launcher's only, outside the jail; nothing on this bus is activatable).
  const onPath = (name: string) => !!spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout?.trim();
  const broker = !onPath("dbus-daemon") && onPath("dbus-broker-launch") && onPath("systemd-socket-activate");
  const daemon = broker
    ? spawn("systemd-socket-activate", ["-l", socket, ...["PATH", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].filter((key) => process.env[key]).flatMap((key) => ["-E", key]), "dbus-broker-launch", "--scope", "user", `--config-file=${conf}`], { stdio: ["ignore", log, log], detached: true })
    : spawn("dbus-daemon", [`--config-file=${conf}`, "--nofork", "--nopidfile"], { stdio: ["ignore", log, log], detached: true });
  let failed: string | undefined;
  daemon.on("error", (error) => { failed = `${broker ? "dbus-broker-launch" : "dbus-daemon"}: ${error.message} (install dbus-daemon, or start with --real-desktop)`; });
  daemon.unref();
  if (daemon.pid) started?.("bus", daemon.pid);
  for (let i = 0; i < 100 && !failed && !existsSync(socket); i++) await Bun.sleep(30);
  if (failed || !existsSync(socket)) { closeSync(log); try { process.kill(daemon.pid!); } catch {} throw new Error(failed ?? `The run's session bus did not start; see ${path.join(RUN_DIR, "desktop.log")}.`); }
  const address = `unix:path=${socket}`;
  const stateDir = path.join(RUN_DIR, "desktop");
  rmSync(stateDir, { recursive: true, force: true });
  const theme = process.env.THEME === "dark" || process.env.THEME === "light" ? ["--theme", process.env.THEME] : [];
  const desktop = spawn(process.execPath, [path.join(import.meta.dir, "harness-desktop.ts"), address, stateDir, ...theme], { stdio: ["ignore", log, log], detached: true });
  desktop.unref();
  if (desktop.pid) started?.("desktop", desktop.pid);
  closeSync(log);
  for (let i = 0; i < 200 && alive(desktop.pid!) && !existsSync(path.join(stateDir, "control.sock")); i++) await Bun.sleep(25);
  if (!existsSync(path.join(stateDir, "control.sock"))) {
    for (const pid of [desktop.pid, daemon.pid]) { try { process.kill(pid!); } catch {} }
    if (broker) try { process.kill(-daemon.pid!); } catch {}
    throw new Error(`The run's stand-in desktop did not start; see ${path.join(RUN_DIR, "desktop.log")}.`);
  }
  // The host starts on the light/dark the stand-in portal will report (the real desktop's, or THEME).
  let scheme: unknown;
  try { scheme = JSON.parse(readFileSync(path.join(stateDir, "state.json"), "utf8")).appearance?.["color-scheme"]; } catch {}
  Object.assign(env, {
    ...(scheme === 1 || scheme === 2 ? { STELLA_RUNE_THEME: scheme === 1 ? "dark" : "light" } : {}),
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: address,
    ...(show && wayland && !wayland.includes("/") ? { WAYLAND_DISPLAY: path.join(runtime, wayland) } : {}),
  });
  return { bus: daemon.pid!, desktop: desktop.pid! };
};

/** `desktop`: what the app put on the run's stand-in desktop, or a press/click on it. */
async function desktopCommand(action: string | undefined) {
  const run = readRun();
  const sock = path.join(run.runDir, "desktop", "control.sock");
  if (!existsSync(sock)) fail("This run has no stand-in desktop (Linux only; not with --real-desktop).");
  const query = (() => {
    switch (action ?? "state") {
      case "state": return "/state";
      case "shortcut": {
        const which = rest.find((a, i) => i > 0 && !a.startsWith("--") && rest[i - 1] !== "--name");
        if (!which) fail("usage: session.ts desktop shortcut <trigger, e.g. Ctrl+Shift+Y, or shortcut id>");
        return `/shortcut?which=${encodeURIComponent(which!)}`;
      }
      case "notification": {
        const id = rest.find((a, i) => i > 0 && /^\d+$/.test(a));
        if (!id) fail("usage: session.ts desktop notification <id> [--action <key>]");
        return `/notification?id=${id}&action=${encodeURIComponent(flag("--action") ?? "default")}`;
      }
      case "tray": return `/tray${flag("--click") ? `?click=${encodeURIComponent(flag("--click")!)}` : ""}`;
      case "file-dialog": {
        const paths = rest.filter((a, i) => i > 0 && !a.startsWith("--") && rest[i - 1] !== "--name").map((p) => path.resolve(p));
        if (!paths.length) fail("usage: session.ts desktop file-dialog <path>... (answers the next open or save dialog)");
        return `/file-dialog?${paths.map((p) => `path=${encodeURIComponent(p)}`).join("&")}`;
      }
      default: return fail("usage: session.ts desktop [state|shortcut <which>|notification <id> [--action <key>]|tray [--click <label>]|file-dialog <path>...]");
    }
  })();
  const response = await fetch(`http://desktop${query}`, { unix: sock } as RequestInit);
  console.log(JSON.stringify(await response.json(), null, 1));
  if (!response.ok) process.exit(1);
}

/** The last lines of the run's log that say something (sway's own chatter left out). */
const logTail = (lines = 25) => {
  try {
    return readFileSync(path.join(RUN_DIR, "host.log"), "utf8").split("\n")
      .filter((line) => line.trim() && !/^\d\d:\d\d:\d\d\.\d{3} \[(INFO|DEBUG|ERROR)\] \[(sway|wlr|backend|render|types)\//.test(line)).slice(-lines).join("\n");
  } catch { return ""; }
};

/**
 * VITE_STELLA_BACKEND_URL as this process was started with. Bun fills process.env from the working folder's .env files
 * too, and packages/desktop-rune/.env names the dev backend, which must never stand in for the lender's: a value one of
 * them holds counts only when the process's own starting environment had it (Linux), else it is unknown.
 */
const inheritedBackend = (): string | undefined => {
  const value = process.env.VITE_STELLA_BACKEND_URL?.trim();
  if (!value) return undefined;
  const line = (entry: string) => entry.replace(/^\s*(export\s+)?/, "").replace(/\s*=\s*/, "=").replace(/=(["'])(.*)\1\s*$/, "=$2").trim() === `VITE_STELLA_BACKEND_URL=${value}`;
  const envFiles = [".env", ".env.local", `.env.${process.env.NODE_ENV || "development"}`, `.env.${process.env.NODE_ENV || "development"}.local`];
  if (!envFiles.some((name) => { try { return readFileSync(path.join(process.cwd(), name), "utf8").split("\n").some(line); } catch { return false; } })) return value;
  try { return readFileSync("/proc/self/environ", "utf8").split("\0").some((entry) => entry === `VITE_STELLA_BACKEND_URL=${value}`) ? value : undefined; } catch { return undefined; }
};

/** What a lent copy takes from the lending Stella's preferences: its model, engine and reasoning choices. */
const LENT_PREFERENCES = ["defaultModels", "modelOverrides", "reasoningEfforts", "agentRuntimeEngine", "useNativeClaudeCodeRuntime", "codexModel", "codexModelExplicit", "modelRevision", "chatGptModelGeneration", "codexReasoningEffort", "codexServiceTier", "claudeCodeModel", "claudeCodeReasoningEffort", "maxAgentConcurrency", "imageGeneration", "realtimeVoice"];

/** Each provider's smallest model, which a copy on the real AI starts on (a preference it can change). */
const SMALLEST: [RegExp, string][] = [[/^stella(?:\/.*)?$/i, "stella/light"], [/^claude-code(?:\/.*)?$/i, "claude-code/haiku"], [/^(?:chatgpt|codex|codex-cli)\//i, "chatgpt/gpt-6-luna"], [/^antigravity\//i, "antigravity/gemini-4-hydrogen"]];
const smallestModels = (prefs: Record<string, unknown>): Record<string, unknown> => {
  const smallest = (pick: unknown) => {
    if (typeof pick !== "string") return pick;
    const effort = /:(?:low|medium|high|xhigh|max)$/i.exec(pick)?.[0] ?? "";
    return SMALLEST.find(([provider]) => provider.test(pick.slice(0, pick.length - effort.length)))?.[1] ?? pick;
  };
  const picks = (value: unknown) => Object.fromEntries(Object.entries((value && typeof value === "object" ? value : {}) as Record<string, unknown>).map(([key, pick]) => [key, smallest(pick)]));
  const overrides = picks(prefs.modelOverrides);
  // On Stella's own loop with no pick, the conversation runs on Stella's default: its smallest instead.
  if ((prefs.agentRuntimeEngine ?? "default") === "default") for (const key of ["orchestrator", "general"]) overrides[key] ??= "stella/light";
  return { ...prefs, modelOverrides: overrides, defaultModels: picks(prefs.defaultModels), claudeCodeModel: "haiku", codexModel: "gpt-6-luna" };
};

/**
 * --account lent (--ai real): the copy is never signed in; the Stella whose agent runs this lends it its
 * AI (contracts/lent-ai.ts) through the endpoint file its agents' shells name in STELLA_LENT_AI_FILE, which the copy
 * reads by that same path. Its Claude Code login folder and Antigravity home are shared by their own paths too.
 */
const lentAi = async () => {
  const given = process.env[LENT_AI_FILE_ENV]?.trim();
  const text = (() => { try { return given ? readFileSync(given, "utf8") : undefined; } catch { return undefined; } })();
  const endpoint = text === undefined ? null : parseLentAiEndpoint(text);
  if (!given || !endpoint) fail(`--account lent: ${!given ? `${LENT_AI_FILE_ENV} is unset` : text === undefined ? `${given} can't be read` : `${given} holds no endpoint (that Stella isn't running)`}; run this from a task of the Stella whose AI the copy should use.`);
  const file = canonicalPath(given!);
  const lenderDataDir = path.dirname(path.dirname(file));
  const claude = await fetch(`${endpoint!.url}${LENT_AI_CREDENTIALS_PATH}`, {
    method: "POST",
    headers: { [LENT_AI_TOKEN_HEADER]: endpoint!.token, "content-type": "application/json" },
    body: JSON.stringify({ operation: "claude-config" }),
    signal: AbortSignal.timeout(20_000),
  }).then(async (response) => (response.ok ? await response.json() as { configDir?: unknown; signedIn?: unknown } : null)).catch(() => null);
  const claudeConfigDir = typeof claude?.configDir === "string" && existsSync(claude.configDir) ? canonicalPath(claude.configDir) : undefined;
  // Signed in on Claude Code's default login (no config folder of its own): the copy's Claude Code finds it where the
  // CLI looks by default, ~/.claude and ~/.claude.json of its HOME, which hold the real ones (start, placeHomeEntry).
  const claudeHome: HomeEntry[] = claude?.configDir === null && claude?.signedIn === true
    ? [".claude", ".claude.json"].map((name) => ({ name, source: path.join(realUserHome(), name) })).filter((entry) => existsSync(entry.source)).map((entry) => ({ ...entry, source: canonicalPath(entry.source) }))
    : [];
  const agy = path.join(lenderDataDir, "antigravity-cli", "default");
  const lenderPrefs = (() => { try { return JSON.parse(readFileSync(path.join(lenderDataDir, "preferences.json"), "utf8")) as Record<string, unknown>; } catch { return {}; } })();
  const preferences = smallestModels(Object.fromEntries(LENT_PREFERENCES.filter((key) => lenderPrefs[key] !== undefined).map((key) => [key, lenderPrefs[key]])));
  return { file, claudeConfigDir, claudeHome, antigravityHome: existsSync(agy) ? canonicalPath(agy) : undefined, preferences, claudeAnswered: !!claude };
};

/** `start`: under the run's lock (see withRunLock). */
function start() {
  return withRunLock(startRun);
}

/** A stand-in copy's first script: no rules, so every model call answers with a line naming what it answered. */
const STARTER_STAND_IN = `${JSON.stringify({
  about: "This copy's AI: a scripted stand-in that spends nothing (format: packages/contracts/stand-in.ts). Replace it with `session.ts stand-in <file>` or edit it here; it is read on every model call.",
  rules: [],
}, null, 1)}\n`;

/** A stand-in script's text, once it reads as one (a rule it can't read is skipped, as in the copy). */
const readStandInScript = (file: string): string => {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (error) { fail(`${file} can't be read (${(error as Error).message}).`); }
  const script = parseStandInScript(text);
  if (!script) fail(`${file} isn't a stand-in script: JSON with "rules" (see packages/contracts/stand-in.ts).`);
  if (!script!.rules.length && script!.fallback === undefined) console.error(`session: ${file} has no rules and no fallback; every reply will name its trigger.`);
  return text;
};

/** Where a stand-in copy's script is, under the run folder: from RUN_DIR, never from the run record (the copy can
 * rewrite its run folder, run.json included). */
const STAND_IN_PARTS = ["data", ...STAND_IN_SCRIPT_PARTS] as const;

/**
 * Writes `text` to `parts` under RUN_DIR, which the copy can write into: every folder on the way must be a real
 * folder (no link) inside RUN_DIR, and a link or anything but a file where the file goes is replaced, never followed.
 * The text goes into a new file of a random name (created exclusively, never through a link), checked to be where it
 * was meant to be, then renamed over the old one in one step.
 */
const writeInRunDir = (parts: readonly string[], text: string): string => {
  const root = canonicalPath(RUN_DIR);
  let dir = RUN_DIR;
  for (const part of ["", ...parts.slice(0, -1)]) {
    dir = part ? path.join(dir, part) : dir;
    let info;
    try { info = lstatSync(dir); } catch (error) { fail(`${dir} can't be read (${(error as Error).message}).`); }
    if (info!.isSymbolicLink() || !info!.isDirectory()) fail(`${dir} isn't a folder of run ${runName} (a link or a file is there); not writing through it.`);
  }
  if (canonicalPath(dir) !== path.join(root, ...parts.slice(0, -1))) fail(`${dir} leads out of run ${runName}'s folder; not writing there.`);
  const target = path.join(dir, parts.at(-1)!);
  const temp = path.join(dir, `.${parts.at(-1)}.${randomBytes(12).toString("hex")}.tmp`);
  const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    writeFileSync(fd, text);
    const written = fstatSync(fd);
    const there = lstatSync(temp);
    if (canonicalPath(path.dirname(temp)) !== canonicalPath(dir) || there.ino !== written.ino || there.dev !== written.dev) {
      rmSync(temp, { force: true });
      fail(`run ${runName}'s folder changed while ${target} was written; not writing there.`);
    }
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
  return target;
};

/** `stand-in <file>`: the running stand-in copy's script, replaced (the copy reads it on its next model call). */
async function standInCommand(file: string | undefined) {
  if (!file) fail("usage: session.ts stand-in <script.json>");
  const run = readRun();
  if (run.account?.mode !== "stand-in") fail(`run ${runName} isn't on the stand-in AI (start it with --ai stand-in).`);
  const text = readStandInScript(file!);
  const standIn = writeInRunDir(STAND_IN_PARTS, text);
  const script = parseStandInScript(text)!;
  console.log(JSON.stringify({ standIn, rules: script.rules.length, fallback: script.fallback !== undefined }));
}

async function startRun() {
  // A draft: a worktree of the installed Stella (where its tasks change Stella). It runs as a draft copy: app-source
  // inert (STELLA_DRAFT_COPY), the shared git data and the installed packages read-only, never signed in, on the stand-in AI or the lent one.
  const installedApp = installedAppSharingGit(REPO);
  const linkedWorktree = !!installedApp && canonicalPath(git("rev-parse", "--absolute-git-dir")) !== canonicalPath(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (installedApp && (!linkedWorktree || canonicalPath(installedApp) === canonicalPath(REPO))) fail(`INSTALLED_APP_CHECKOUT: this is the installed Stella's own checkout (${installedApp}); a test copy here would rewrite its update refs. Run from a draft (a worktree of it), the stella-v2 clone, or a separate clone.`);
  const draft = !!installedApp;
  const accountFlag = flag("--account");
  const aiFlag = flag("--ai");
  if (aiFlag !== undefined && aiFlag !== "stand-in" && aiFlag !== "real") fail(`--ai takes stand-in or real, not ${aiFlag}.`);
  // --ai picks the AI of a copy that is never signed in: the scripted stand-in, or the real one lent by this task's Stella.
  const aiAccount = aiFlag === "real" ? "lent" : aiFlag;
  if (aiAccount && accountFlag !== undefined && accountFlag !== aiAccount) fail(`--ai ${aiFlag} with --account ${accountFlag}: a copy on --ai is never signed in; leave --account out.`);
  if (draft && accountFlag !== undefined && accountFlag !== "lent" && accountFlag !== "stand-in") fail(`--account ${accountFlag}: a draft copy is never signed in; it runs on the stand-in AI (default) or the real one of the Stella whose task starts it (--ai real).`);
  const accountMode = aiAccount ?? accountFlag ?? (draft ? "stand-in" : "pro");
  if (!["signed-in", "plus", "pro", "max", "signed-out", "lent", "stand-in"].includes(accountMode)) fail(`--account takes signed-in, plus, pro, max, signed-out, lent or stand-in, not ${accountMode}.`);
  const standInMode = accountMode === "stand-in";
  const givenScript = flag("--stand-in");
  if (givenScript !== undefined && !standInMode) fail("--stand-in: the script is for a copy on the stand-in AI (--ai stand-in).");
  const givenScriptText = givenScript === undefined ? undefined : readStandInScript(givenScript);
  if (draft && has("--installed")) fail("--installed: a draft copy never moves the installed Stella's git data.");
  if (draft && process.env.STELLA_VERIFY_HOME_JAIL === "0") fail("STELLA_VERIFY_HOME_JAIL=0: a draft copy always runs in the home jail where this computer has one.");
  // Nothing that lets the copy's programs start outside the jail: your session bus and runtime folder (systemd, portals).
  if (draft && has("--real-desktop")) fail("--real-desktop: a draft copy never gets your session bus or runtime folder; programs it asked them to start would run outside the home jail.");
  if (accountMode === "lent" && flag("--claude-login")) fail("--claude-login: a copy on lent AI uses the lending Stella's own Claude Code login.");
  if (standInMode && flag("--claude-login")) fail("--claude-login: a copy on the stand-in AI holds no real login; every engine answers from its script.");
  // In a lent copy the backend is the lender's (its gateway answers only its own): the one this shell inherited from it.
  // A stand-in copy calls no AI on it; signed out, it still reaches one for the rest (the inherited one, else the dev one).
  const backendUrl = process.env.STELLA_BACKEND_URL?.trim() || (accountMode === "lent" || standInMode ? inheritedBackend() : undefined) || (standInMode ? DEV_BACKEND : undefined);
  if (draft && !backendUrl) fail("no backend address (VITE_STELLA_BACKEND_URL or STELLA_BACKEND_URL): run this from a task of the Stella whose AI the copy should use.");
  const lent = accountMode === "lent" ? await lentAi() : undefined;
  const BUN = stellaBunOrExit();
  const prior = readGen();
  const priorPids = [...Object.values(existsSync(POINTER) ? readRun().pids : {}), ...Object.values(prior?.pids ?? {})];
  if (priorPids.some(alive)) fail(`Run ${runName} is still running; stop it first (or use another --name).`);
  // A dead run's warden may still watch its owner: it goes before this run takes the folder (its later stop, if any,
  // is for its own generation and leaves this one alone).
  if (prior) await endWarden(prior);
  // A run that died without a stop, or a start that failed, may have left its own sink: it goes now that nothing of
  // that run plays, and only it (by its recorded module); its record would go with the folder otherwise.
  if (!releaseRunSink(RUN_DIR, prior?.sink ?? (existsSync(POINTER) ? readRun().sink : undefined))) {
    fail(`the private audio sink a previous ${runName} run left (${path.join(RUN_DIR, "sink.json")}) can't be unloaded yet: a process of it still runs, or pactl can't confirm.`);
  }
  const lastRun = path.join(RUN_DIR, "last-run.json");
  const previous: Run | null = existsSync(POINTER) ? readRun() : existsSync(lastRun) ? JSON.parse(readFileSync(lastRun, "utf8")) : null;
  const keepData = has("--keep-data") && existsSync(path.join(RUN_DIR, "data"));
  // A copy on lent AI is never signed in: it keeps only a store that was a lent copy's, never a test account's session.
  if (keepData && (accountMode === "lent" || standInMode) && previous?.account?.mode !== "lent" && previous?.account?.mode !== "stand-in") fail(`--keep-data: run ${runName}'s data isn't a copy's that was never signed in (it may hold a signed-in session); start it without --keep-data, or use another --name.`);
  if (!keepData) removeRunDir();
  try { markRunDir(RUN_DIR); } catch (error) { fail((error as Error).message); }
  const sweptRuns = sweepDeadRuns(RUN_DIR);
  const runMark = `${RUN_DIR}#${randomUUID()}`;
  const dataDir = path.join(RUN_DIR, "data");
  const userDataDir = path.join(RUN_DIR, "user-data");
  const homeDir = path.join(RUN_DIR, "home");
  // A kept run folder was the copy's to write: a link it left where the harness expects a folder or file would point
  // the next start (its home jail, its seeding) at the real home. Links there go before anything uses them.
  if (keepData) unlinkPlanted(RUN_DIR, ["data", "user-data", "home", "tmp", "machine-id", "home-jail", "xdg", "wl", "b", "home/.config", "home/.config/user-dirs.dirs", "home/.cache", "home/.stella", "home/.gitconfig", ...(WIN ? ["home/AppData", "home/AppData/Local", "home/AppData/Roaming", "home/AppData/Local/Stella", "home/.bun"] : []), ...PERSONAL_FOLDERS.map((name) => `home/${name}`)]);
  for (const dir of [dataDir, userDataDir, homeDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  // The kept evidence folder comes from the run's record, which the copy could rewrite: only one inside the evidence root.
  const keptEvidence = keepData && previous?.evidenceDir && isUnder(canonicalPath(evidenceRoot()))(canonicalPath(previous.evidenceDir)) && !lstatSync(previous.evidenceDir, { throwIfNoEntry: false })?.isSymbolicLink() ? previous.evidenceDir : undefined;
  const evidenceDir = keptEvidence ?? path.join(evidenceRoot(), `rune-${runName}-${stamp}`);
  mkdirSync(evidenceDir, { recursive: true });
  // This run's generation, before anything of it starts: its warden then stops it when its owner goes even mid-start,
  // and rolls back a start that fails or is cut short (each process is added as it starts, see track below).
  const owner = runOwner();
  writeGen({ mark: runMark, state: "starting", starter: { pid: process.pid, born: birthOf(process.pid) ?? 0 }, ...(owner ? { owner } : {}), pids: {}, born: {}, evidenceDir });
  process.on("exit", () => updateGen(runMark, (gen) => (gen.state === "starting" ? { state: "failed" } : {})));
  // The warden before anything of the copy runs: it holds the lifeline the copy's host reads (see warden()).
  const guard = startWarden(runMark, evidenceDir);
  // The NVIDIA driver keeps its shader cache in ~/.cache only if the folder exists; without it every launch compiles
  // every shader again and the engine keeps ~100 MB more, so timings and memory wouldn't match a real home.
  mkdirSync(path.join(homeDir, ".cache"), { recursive: true });
  // The run home's ~/.stella is its data: a link, or on Linux a folder the home jail mounts the data on (a link there
  // would turn every path through ~/.stella into the run folder's own once resolved).
  const homeStella = path.join(homeDir, ".stella");
  const jailed = !MAC && !WIN && process.env.STELLA_VERIFY_HOME_JAIL !== "0";
  if (jailed) { try { if (lstatSync(homeStella).isSymbolicLink()) rmSync(homeStella); } catch {} mkdirSync(homeStella, { recursive: true }); }
  else if (!existsSync(homeStella)) symlinkSync(dataDir, homeStella, WIN ? "junction" : "dir");
  seedRunHome(homeDir);
  writeFileSync(path.join(homeDir, ".gitconfig"), "[user]\n\tname = Stella Rune Verify\n\temail = verify@test.stella.local\n");
  const keyFile = path.join(RUN_DIR, "protected-storage.key");
  if (!keepData || !existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
  const firstRun = has("--first-run");
  const claudeLogin = flag("--claude-login");
  if (claudeLogin && claudeLogin !== "host" && claudeLogin !== "fixture") fail("--claude-login takes host or fixture.");
  const fixtureUrl = claudeLogin === "fixture" ? URL.parse(process.env.ANTHROPIC_BASE_URL ?? "") : null;
  if (claudeLogin === "fixture" && (!fixtureUrl || !["http:", "https:"].includes(fixtureUrl.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(fixtureUrl.hostname))) fail("--claude-login fixture needs a loopback ANTHROPIC_BASE_URL.");
  const claudeConfigDir = path.join(RUN_DIR, "provider-homes", "claude");
  if (!keepData) {
    writeFileSync(path.join(dataDir, "ui-state.json"), JSON.stringify(firstRun ? {} : { "stella-onboarding-complete": "true" }));
    const prefs = { ...(lent?.preferences ?? {}), ...(firstRun ? {} : { onboardingCompleted: true }), ...(claudeLogin ? { agentRuntimeEngine: "claude_code_local", claudeCodeModel: "haiku" } : {}) };
    writeFileSync(path.join(dataDir, "preferences.json"), JSON.stringify(prefs));
  }
  // The stand-in's script: the one given, else the kept one, else a fallback-only starter.
  // A kept one only when it is a file of its own: a link (the copy could have left one) is replaced, never followed.
  const standInScript = standInMode ? path.join(RUN_DIR, ...STAND_IN_PARTS) : undefined;
  const keptScript = (() => { try { return !!standInScript && lstatSync(standInScript).isFile(); } catch { return false; } })();
  if (standInScript && (givenScriptText !== undefined || !keptScript)) writeInRunDir(STAND_IN_PARTS, givenScriptText ?? STARTER_STAND_IN);
  const headless = has("--headless");
  const engineChoice = headless ? undefined : await resolveEngine();
  let muted = !has("--audible");
  const speakers = has("--speakers");
  if (!MAC && !WIN && !speakers && flag("--mic") === "real" && !muted) fail("--mic real with --audible needs --speakers on Linux: the run's sink would take the microphone's place.");
  const claudePlan = flag("--claude-plan");
  if (claudePlan !== undefined && (claudeLogin !== "fixture" || !/^[a-z_]+(?::[a-z0-9_]+)?$/.test(claudePlan))) fail("--claude-plan takes <plan>[:<seat tier>] with --claude-login fixture.");
  if (claudeLogin) borrowClaudeLogin({ claudeConfigDir, oauthToken: fixtureUrl ? "stella-local-fixture" : process.env.STELLA_VERIFY_CLAUDE_OAUTH_TOKEN, ...(claudePlan ? { fixturePlan: claudePlan } : {}) });
  const minted = accountMode === "signed-out" || accountMode === "lent" || standInMode ? null : await mint(accountMode);
  const ctlPort = await freePort();

  const env: Record<string, string> = {};
  if (fixtureUrl) env.ANTHROPIC_BASE_URL = fixtureUrl.href;
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "XDG_RUNTIME_DIR", "TMPDIR", "XMODIFIERS", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[key]) env[key] = process.env[key]!;
  env.MIMALLOC_PURGE_DELAY = "0";
  // BUN_OPTIONS reaches the host and its Bun children (e.g. `--preload <probe.ts>` to profile a launch);
  // STELLA_RUNE_UI_MODE=production runs the UI as installed Stella does (perf.ts sets it).
  // STELLA_RUNTIME_AOT=0 / STELLA_RUNTIME_BYTECODE=0 / STELLA_RUNTIME_FROM_SOURCE=1 pick how the runtime worker runs;
  // STELLA_RUNE_HOST_EXE=0 keeps the host on Bun, STELLA_AOT_HOST=0 builds the executable without the host and keeps the host on Bun,
  // STELLA_AOT_HOST_EXCLUDE leaves boot files out of the executable.
  // STELLA_MEETING_MIC_TARGET / STELLA_MEETING_SYSTEM_TARGET point the Meetings recorder at named sources (a proof's pipe source).
  // STELLA_DICTATION_MODEL_URL serves Linux/Windows local dictation's model from elsewhere (a local server in a proof);
  // STELLA_WAKE_MODEL_BASE_URL does the same for the wake word's two models.
  // PULSE_SOURCE points Pulse clients' microphone (the media page's browser microphone, which dictation falls back
  // to) at one source, e.g. a virtual one a proof plays speech into. PULSE_SINK and PIPEWIRE_NODE are the run's own
  // (its null sink, below), never taken from this shell.
  for (const [key, value] of Object.entries(process.env)) if (/^(BUN_OPTIONS$|WAYLAND_DEBUG$|GDK_DEBUG$|GDK_GL$|WEBKIT_|PULSE_SOURCE$|MIMALLOC_|STELLA_LOW_MEMORY_WINDOWS$|BUN_JSC_|GST_|RUNE_|STELLA_CHAT_FIXTURE_|STELLA_RUNE_(VOICE_HOST|CHROMIUM|UI_MODE|UI_MODULES|SWAP_FX|SWAP_FX_DEBUG|SWAP_HOLD_MS|TRACE|TRACE_WATCH|BOOT_TRACE|RELEASE_GPU_AFTER_S)$|STELLA_RUNTIME_(AOT|BYTECODE|FROM_SOURCE)$|STELLA_AOT_HOST(_EXCLUDE)?$|STELLA_RUNE_HOST_EXE$|STELLA_DICTATION_(MODEL_URL|DEBUG_WAV)$|STELLA_WAKE_MODEL_BASE_URL$|STELLA_MEETING_(MIC|SYSTEM)_TARGET$|STELLA_ANTIGRAVITY_CLI_(BIN|HOME)$)/.test(key) && value) env[key] = value;
  const launcherChannel = (() => { try { return process.env.STELLA_LAUNCHER === "1" && fstatSync(3).isSocket(); } catch { return false; } })();
  if (launcherChannel) env.STELLA_LAUNCHER = "1";
  if (has("--installed")) env.STELLA_APP_SOURCE_INSTALLED = "1";
  env.RUNE_TEST_MIC = testMic();
  const pids: Record<string, number> = {};
  // No pactl (or, for a draft copy, no sound server it reaches): no sink, muted, and no sound sockets shared.
  const noPactl = !MAC && !WIN && !speakers && !!spawnSync("pactl", ["--version"]).error;
  const opened = !MAC && !WIN && !speakers && !noPactl ? openRunSink(RUN_DIR, runName) : undefined;
  const soundless = noPactl || (draft && typeof opened === "string");
  if (typeof opened === "string" && !soundless) fail(`no private audio sink (${opened}). A test copy never plays to this computer's speakers; start with --speakers only when a person is testing by hand.`);
  if (soundless) muted = true;
  if (muted) env.STELLA_RUNE_MUTE_AUDIO = "1";
  const sink = typeof opened === "string" ? undefined : opened;
  if (sink) updateGen(runMark, () => ({ sink }));
  // Until the run record holds it, a start that fails unloads the sink itself, unless something it launched still
  // runs: then the sink and its record stay (a leftover sink is harmless, a stream moved to the speakers isn't)
  // for the next start or the sweep of dead runs.
  let sinkRecorded = false;
  if (sink) process.on("exit", () => {
    if (sinkRecorded) return;
    const survivors = Object.values(pids).filter((pid) => pid && alive(pid));
    if (survivors.length) noteSinkSurvivors(RUN_DIR, survivors);
    else releaseRunSink(RUN_DIR);
  });
  if (sink) {
    env.PULSE_SINK = sink.name;
    if (flag("--mic") !== "real") env.PIPEWIRE_NODE = sink.name;
  }
  env.PATH = (env.PATH ?? "").split(path.delimiter).filter((p) => path.basename(p) !== "shell-shims").join(path.delimiter);
  const realHome = realUserHome();
  for (const [key, rel] of [["BUN_INSTALL_CACHE_DIR", ".bun/install/cache"], ["MISE_DATA_DIR", ".local/share/mise"]] as const) {
    if (existsSync(path.join(realHome, rel))) env[key] = path.join(realHome, rel);
  }
  Object.assign(env, {
    HOME: homeDir,
    // Every XDG base folder under the run's home too (the shared rule in isolation.mjs): agent shells export
    // them pointing at the real home, and a HOME change alone once let a test keyring land in the real one.
    ...(process.platform === "linux" ? isolatedXdgEnv(homeDir) : {}),
    STELLA_RUNE_ACCOUNT_HOME: realHome,
    NODE_ENV: "development",
    STELLA_DATA_DIR: dataDir,
    // Inherited by everything the copy starts: `stop` ends what outlived its parent by it (process-table.ts `carrying`).
    STELLA_RUNE_RUN_MARK: runMark,
    STELLA_V2_DEV_DATA_DIR: dataDir,
    STELLA_DEV_HARNESS: "1",
    STELLA_DEV_HARNESS_STORAGE_KEY_FILE: keyFile,
    STELLA_V2_DEV_USER_DATA_DIR: userDataDir,
    STELLA_RUNE_USER_DATA_DIR: userDataDir,
    STELLA_RUNTIME_IPC_DIR: RUN_DIR,
    // The browser bridge's sockets (agent-<thread id>.sock) need a short folder: under the run's own
    // runtime folder (xdg/stella-browser/i-<hash>) they pass the 103-byte socket-path limit, and every
    // agent browser call (draft previews included) failed with "Socket path ... is too long".
    ...(process.platform !== "win32" ? { STELLA_BROWSER_SOCKET_DIR: path.join(RUN_DIR, "b") } : {}),
    STELLA_SAVED_VALUES_STORE: "protected_file",
    STELLA_SKIP_BROWSER_HYDRATE: "1",
    STELLA_CLAUDE_CLI_UPDATES: "off",
    STELLA_ANTIGRAVITY_CLI_UPDATES: "off",
    STELLA_RUNE_EXTERNAL_OPEN: "log",
    STELLA_RUNE_CTL_PORT: String(ctlPort),
    STELLA_BUN_PATH: BUN,
    ...(claudeLogin ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
    ...(process.env.STELLA_P2P_NAME?.trim() ? { STELLA_P2P_NAME: process.env.STELLA_P2P_NAME.trim() } : {}),
    ...(process.env.STELLA_P2P_RELAY?.trim() ? { STELLA_P2P_RELAY: process.env.STELLA_P2P_RELAY.trim() } : {}),
    ...(process.env.STELLA_P2P_RENDEZVOUS?.trim() ? { STELLA_P2P_RENDEZVOUS: process.env.STELLA_P2P_RENDEZVOUS.trim() } : {}),
    ...(backendUrl ? { VITE_STELLA_BACKEND_URL: backendUrl } : {}),
    // A local stella.sh build (`next start` in packages/website) for pages the app loads from the site: What's New demos, map embeds.
    ...(process.env.STELLA_WEB_URL?.trim() ? { VITE_STELLA_WEB_URL: process.env.STELLA_WEB_URL.trim() } : {}),
    ...(minted ? { STELLA_DEV_HARNESS_SESSION_TOKEN: minted.sessionToken } : {}),
  });
  // A copy on the stand-in or lent AI (every draft copy) never signs in: auth-service.ts refuses a stored session and any sign-in.
  if (lent || standInMode) env[DRAFT_COPY_ENV] = "1";
  if (lent || standInMode) env[DRAFT_AI_ENV] = standInMode ? "stand-in" : "real";
  // As installed Stella runs it.
  if (draft) env.STELLA_RUNE_UI_MODE ??= "production";
  if (lent) {
    env[LENT_AI_FILE_ENV] = lent.file;
    if (lent.antigravityHome && !env.STELLA_ANTIGRAVITY_CLI_HOME) env.STELLA_ANTIGRAVITY_CLI_HOME = lent.antigravityHome;
  }
  // A stand-in copy's Antigravity is the stand-in in a home of its own (under its data dir): never this shell's agy or
  // its home, whose sign-in the copy's sign-out would delete.
  if (standInMode) {
    delete env.STELLA_ANTIGRAVITY_CLI_HOME;
    delete env.STELLA_ANTIGRAVITY_CLI_BIN;
  }
  const privateBus = !MAC && !WIN && !has("--real-desktop");
  // What of the real home the run is handed by path (read-only): its tools, the engine, Bun and the checkout's git folder.
  const gitCommon = (() => { const dir = git("rev-parse", "--path-format=absolute", "--git-common-dir"); return dir && !dir.startsWith(REPO + path.sep) ? dir : ""; })();
  // A draft's git data and packages are the installed Stella's: read-only, and on Linux off bwrap's command line (homeJail).
  const linkedModules: string[] = [];
  const modulesTrees = MAC && !draft ? [] : nodeModulesTrees(REPO, draft ? linkedModules : undefined);
  const hidden = {
    readable: [...(draft ? [gitCommon, ...linkedModules] : []), ...(lent ? [lent.file] : [])].filter(Boolean),
    writable: [...(lent ? [lent.claudeConfigDir, lent.antigravityHome].filter((dir): dir is string => !!dir) : []), ...((MAC || WIN) ? (lent?.claudeHome ?? []).map((entry) => entry.source) : [])],
  };
  // The lender's default Claude Code login, where the copy's HOME has it: mounted by the Linux home jail (on mount points
  // made here), linked into the run's home anywhere else (below, once the jail is known) and opened to it by path.
  const claudeHome = lent?.claudeHome ?? [];
  const mountHome = !MAC && !WIN && jailed;
  const homeEntryNotes: string[] = [];
  if (mountHome) for (const entry of claudeHome) { const note = placeHomeEntry(homeDir, entry, true); if (note) homeEntryNotes.push(note); }
  // The engine's own folder (on macOS the folder holding its .app bundle).
  const engineFolder = engineChoice ? (engineChoice.path.match(/^(.*)\/[^/]+\.app\/Contents\/MacOS\//)?.[1] ?? path.dirname(engineChoice.path)) : "";
  const chromium = MAC ? macChromium(env.STELLA_RUNE_CHROMIUM) : {};
  // The private display's compositor runs in the jail too (its IPC can start programs), so its files are handed in.
  const swayChoice = !MAC && !WIN && !headless && !has("--show") ? ensureSway() : undefined;
  // A Windows copy without its account runs as the user (winHomeJail): nothing to hand in.
  const tools = WIN && (process.env.STELLA_VERIFY_HOME_JAIL === "0" || !existsSync(TEST_ACCOUNT_RECORD)) ? { shared: [] as string[], refused: [] as string[] } : homeToolFolders(realUserHome(), env.PATH ?? "", {
    guarded: WIN ? [] : (process.env.XCURSOR_PATH ?? "").split(path.delimiter),
    // Windows: Bun by its folder (the account runs it from there), the engine's folder and Stella's runtimes.
    named: [engineFolder, WIN ? path.dirname(BUN) : BUN, draft ? "" : gitCommon, chromium.bundle ?? "", ...(WIN ? [path.join(launcherRoot(), "runtimes")] : []), ...(swayChoice?.path ? [swayChoice.path] : []), ...(swayChoice?.libDir ? [swayChoice.libDir] : [])],
  });
  const jailPaths = {
    writable: [REPO, evidenceDir],
    readable: tools.shared,
    overlays: [...[env.BUN_INSTALL_CACHE_DIR, env.MISE_DATA_DIR].filter((dir): dir is string => !!dir), ...(MAC ? [] : modulesTrees)],
  };
  // macOS (a profile file) and Windows (ACLs) take the hidden paths as any other.
  const withHidden = { ...jailPaths, readable: [...jailPaths.readable, ...hidden.readable], writable: [...jailPaths.writable, ...hidden.writable] };
  let jail: WinJail & { plainPrefix?: string[]; noBwrap?: boolean } = WIN
    ? winHomeJail(RUN_DIR, homeDir, BUN, { writable: withHidden.writable, readable: withHidden.readable, secrets: checkoutSecrets(REPO) })
    : MAC ? macHomeJail(RUN_DIR, withHidden) : homeJail(RUN_DIR, homeDir, dataDir, { ...jailPaths, hidden, homeEntries: mountHome ? claudeHome : [], runtimeShares: privateBus ? sharedRuntime(has("--show") && !headless, !soundless) : undefined });
  // A draft copy on a computer without bwrap runs as a Windows copy without its account does: warned, HOME and XDG
  // still the run's, its home's ~/.stella a link to its data (there is no mount for it). A bwrap that is there but
  // fails is something to fix: the draft copy doesn't start.
  if (!jail.prefix && draft && !MAC && !WIN && !jail.noBwrap) fail(`the home jail can't start (${jail.status}), so the draft copy won't run outside it; fix that and start again.`);
  if (!jail.prefix && draft && !MAC && !WIN) {
    console.error(`session: no home jail (${jail.status}); the draft copy runs without one.`);
    jail = { prefix: [], status: `off (${jail.status})` };
    try { rmdirSync(homeStella); symlinkSync(dataDir, homeStella, "dir"); } catch {}
  }
  if (!jail.prefix) fail(`no home jail (${jail.status}), so agents in the test copy could read your personal files and write anywhere in your real home. Fix that, or start with STELLA_VERIFY_HOME_JAIL=0 to run without one.`);
  const jailPrefix = jail.prefix ?? [];
  // Unjailed, or a macOS or Windows jail: the run's home links to the real entries (the jail opened them by path).
  if (!(mountHome && jailPrefix.length)) for (const entry of claudeHome) { const note = placeHomeEntry(homeDir, entry, false); if (note) homeEntryNotes.push(note); }
  if (process.env.STELLA_VERIFY_PRINT_JAIL === "1") {
    const argsFile = path.join(RUN_DIR, "home-jail.args");
    const hiddenArgs = !MAC && !WIN && jailPrefix.includes(argsFile) && existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\0").filter(Boolean) : null;
    console.log(JSON.stringify({ status: jail.status, prefix: jailPrefix, plainPrefix: jail.plainPrefix ?? null, hiddenArgs, writable: jailPaths.writable, readable: jailPaths.readable, overlays: jailPaths.overlays, hidden, homeEntries: claudeHome, homeEntryNotes, envKeys: Object.keys(env).sort() }, null, 1));
    process.exit(0);
  }
  if (WIN && jailPrefix.length) {
    // The run's home is the copy's whole profile: what Windows programs read for "the user's folders" points there.
    const local = path.join(homeDir, "AppData", "Local");
    const roaming = path.join(homeDir, "AppData", "Roaming");
    const runTmp = path.join(RUN_DIR, "tmp");
    for (const dir of [local, roaming, runTmp]) mkdirSync(dir, { recursive: true });
    // Stella's runtimes (Bun, git) where the launcher keeps them, under the run's LOCALAPPDATA (read-only to the account).
    const runtimes = path.join(local, "Stella", "runtimes");
    if (!existsSync(runtimes) && existsSync(path.join(launcherRoot(), "runtimes"))) { mkdirSync(path.dirname(runtimes), { recursive: true }); symlinkSync(path.join(launcherRoot(), "runtimes"), runtimes, "junction"); }
    Object.assign(env, {
      HOME: homeDir, USERPROFILE: homeDir, HOMEDRIVE: homeDir.slice(0, 2), HOMEPATH: homeDir.slice(2), LOCALAPPDATA: local, APPDATA: roaming,
      TEMP: runTmp, TMP: runTmp, TMPDIR: runTmp, USERNAME: jail.account!.user,
      // The shared Bun cache is read-only to the account: the copy's installs fill its own.
      BUN_INSTALL_CACHE_DIR: path.join(homeDir, ".bun", "install", "cache"),
    });
    delete env.MISE_DATA_DIR;
    // The account's process gets exactly this environment (headless runs too): Windows' own variables come along.
    for (const key of ["SystemRoot", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS", "SystemDrive", "PUBLIC", "ALLUSERSPROFILE", "COMPUTERNAME"]) {
      if (process.env[key] && env[key] === undefined) env[key] = process.env[key]!;
    }
    // PATH folders inside the real home that weren't handed in would only fail: they go.
    const realHome = canonicalPath(realUserHome());
    const inShared = (dir: string) => (jail.shared ?? []).some((root) => isUnder(root)(canonicalPath(dir)));
    env.PATH = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir && (!isUnder(realHome)(canonicalPath(dir)) || inShared(dir))).join(path.delimiter);
  }
  // The jail's command, to run anything else exactly where the copy runs: `jq -r '.[]' <run>/home-jail.json`.
  if (jailPrefix.length) writeFileSync(path.join(RUN_DIR, "home-jail.json"), JSON.stringify(jailPrefix));
  if (MAC && jailPrefix.length && chromium.binary) env.STELLA_RUNE_CHROMIUM = macUnsandboxedChromium(RUN_DIR, chromium.binary);
  const chromiumNote = MAC && jailPrefix.length && !chromium.binary
    ? `The copy's browser won't start: Chrome's own sandbox can't run inside the home jail, and with ${env.STELLA_RUNE_CHROMIUM ? `STELLA_RUNE_CHROMIUM=${env.STELLA_RUNE_CHROMIUM}` : "no Chrome or Chromium in /Applications"} it would download one that starts sandboxed. Install Google Chrome or set STELLA_RUNE_CHROMIUM to a browser's path.`
    : undefined;
  // Inside the jail /tmp is the run's own; a TMPDIR from this shell (often inside the real home) isn't there.
  if (jailPrefix.length && !MAC && !WIN) env.TMPDIR = "/tmp";
  // --open-url <stella://…>: start Stella the way the system does for a link (its launch argument).
  const openUrl = flag("--open-url");
  if (openUrl && !/^stella:\/\//i.test(openUrl)) fail("--open-url takes a stella:// link.");
  const openUrlArgs = openUrl ? [openUrl] : [];

  const log = openSync(path.join(RUN_DIR, "host.log"), "a");
  if (guard.lifeline) env.STELLA_RUNE_LIFELINE = guard.lifeline;
  let display: string | undefined;
  let softwareVulkan: string | undefined;
  let slot: string | undefined;
  const winJail = (): Run["winJail"] => jail.job && jail.spec && jail.account ? { job: jail.job, spec: jail.spec, account: jail.account.sid, granted: [RUN_DIR, evidenceDir, ...[...hidden.readable, ...hidden.writable].filter(existsSync).map(canonicalPath)] } : undefined;
  // Each process the run starts goes in its generation as it starts (with its birth), so a start cut short is rolled back.
  const track = () => updateGen(runMark, (gen) => ({
    pids: { ...pids },
    born: { ...gen.born, ...Object.fromEntries(Object.entries(pids).filter(([name, pid]) => pid > 0 && !gen.born[name]).map(([name, pid]) => [name, birthOf(pid) ?? 0])) },
    ...(engineChoice ? { engine: engineChoice.path } : {}),
    ...(slot ? { slot } : {}),
    ...(winJail() ? { winJail: winJail() } : {}),
  }));
  track();
  let spawnError: string | undefined;
  const unseen = MAC && !headless && !has("--show");
  const launch = (command: string[], stdio: ("ignore" | number)[]) => {
    const [bin, ...rest] = [...jailPrefix, ...command];
    // Windows home jail: the copy's working folder and its whole environment go to the broker in its spec (a file of
    // this user's only); the broker itself starts outside the checkout with Windows' basics alone.
    if (WIN && jail.spec) writeFileSync(jail.spec, JSON.stringify({ account: TEST_ACCOUNT_RECORD, cwd: REPO, env } satisfies LaunchSpec));
    const child = WIN && jail.spec
      ? spawn(bin!, rest, { cwd: path.dirname(jail.spec), env: winBrokerEnv(), stdio, detached: true })
      : spawn(bin!, rest, { cwd: REPO, env, stdio, detached: true });
    child.on("error", (error) => { spawnError = `${bin}: ${error.message}`; });
    child.unref();
    return child.pid ?? 0;
  };
  if (privateBus) Object.assign(pids, await privateDesktop(env, has("--show") && !headless, !soundless, (name, pid) => { pids[name] = pid; track(); }));
  if (headless) {
    const stdoutLog = openSync(path.join(RUN_DIR, "host.stdout"), "a");
    pids.host = launch([BUN, path.join(ROOT, "host/services/headless.ts"), ...openUrlArgs], ["ignore", stdoutLog, log, ...(launcherChannel ? [3] : [])]);
    track();
    closeSync(stdoutLog);
  } else {
    const w = Number(process.env.W ?? 1400);
    const h = Number(process.env.H ?? 940);
    if (WIN) {
      env.RUNE_OPEN_INACTIVE = "1";
      // In the home jail TEMP, LOCALAPPDATA and APPDATA are already the run's own (set above).
      for (const key of ["SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "SystemDrive"]) {
        if (process.env[key] && env[key] === undefined) env[key] = process.env[key]!;
      }
      env.USERPROFILE = homeDir;
      // A Windows profile always has these; Chromium refuses its debugging pipe in a home without them.
      for (const dir of ["Local", "Roaming"]) mkdirSync(path.join(homeDir, "AppData", dir), { recursive: true });
      // The in-app browser's bootstrap port is one per user on Windows: a run takes its own so it never reaches an installed Stella.
      env.STELLA_IN_APP_BROWSER_INIT_PORT = String(await freePort());
    } else if (MAC) {
      env.RUNE_OPEN_INACTIVE = "1";
      if (unseen) env.RUNE_UNSEEN = "1";
      else { slot = acquireSlot(); track(); }
    } else if (has("--show")) {
      for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "HYPRLAND_INSTANCE_SIGNATURE", "XMODIFIERS", "GTK_IM_MODULE", "QT_IM_MODULE", "GDK_SCALE", "XCURSOR_THEME", "XCURSOR_SIZE", "XCURSOR_PATH"]) {
        if (privateBus && ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY"].includes(key)) continue;
        if (process.env[key]) env[key] = process.env[key]!;
      }
    } else {
      const sway = swayChoice ?? ensureSway();
      if (!sway.path) fail(`no sway for the run's private display: install sway (apt install sway, dnf install sway, pacman -S sway…), or set STELLA_VERIFY_SWAY=<path to a sway>${process.env.HYPRLAND_INSTANCE_SIGNATURE ? ", or start with --show" : ""}. ${sway.output ?? ""}`.trim());
      const [sw, sh] = process.env.SCREEN?.split("x").map(Number) ?? [w + 40, h + 40];
      const scale = Number(process.env.SCALE ?? 1) || 1;
      // The compositor's own runtime folder: the socket, and nothing of the user's session (the app
      // gets the run's own one from privateDesktop, with PipeWire shared).
      const runtime = path.join(RUN_DIR, "wl");
      rmSync(runtime, { recursive: true, force: true });
      mkdirSync(runtime, { recursive: true, mode: 0o700 });
      const conf = path.join(RUN_DIR, "sway.conf");
      writeFileSync(conf, [
        "xwayland disable",
        `output HEADLESS-1 mode --custom ${Math.round(sw * scale)}x${Math.round(sh * scale)}@${Number(process.env.STELLA_VERIFY_HZ ?? 60) || 60}Hz scale ${scale} position 0 0`,
        "default_border none",
        "default_floating_border none",
        "focus_on_window_activation none",
        // Floating at its own size, as on the user's screen, from the top left (the main window
        // fills the screen as Electron sizes it: SCREEN is W+40×H+40 unless set).
        `for_window [app_id=".*"] floating enable, move position 0 0`,
        "",
      ].join("\n"));
      const [swayBin, ...swayArgs] = [...((jail as { plainPrefix?: string[] }).plainPrefix ?? jailPrefix), sway.path!, "--unsupported-gpu", "-c", conf];
      const compositor = spawn(swayBin!, swayArgs, {
        stdio: ["ignore", log, log],
        detached: true,
        env: {
          HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin", USER: process.env.USER ?? "", XDG_RUNTIME_DIR: runtime,
          WLR_BACKENDS: "headless", WLR_RENDERER: "pixman", WLR_HEADLESS_OUTPUTS: "1", WLR_LIBINPUT_NO_DEVICES: "1",
          // STELLA_RUNE_WLR_RENDERER=gles2 (with STELLA_RUNE_WLR_DRM=/dev/dri/renderD128) composites on the GPU, e.g.
          // to see what NVIDIA's driver does to web frames without the user's screen.
          ...(process.env.STELLA_RUNE_WLR_RENDERER ? { WLR_RENDERER: process.env.STELLA_RUNE_WLR_RENDERER } : {}),
          ...(process.env.STELLA_RUNE_WLR_DRM ? { WLR_RENDER_DRM_DEVICE: process.env.STELLA_RUNE_WLR_DRM } : {}),
          // A Vulkan compositor (STELLA_RUNE_WLR_RENDERER=vulkan) also needs its driver: STELLA_RUNE_VK_ICD=/usr/share/vulkan/icd.d/nvidia_icd.json.
          ...(process.env.STELLA_RUNE_VK_ICD ? { VK_ICD_FILENAMES: process.env.STELLA_RUNE_VK_ICD } : {}),
          ...(sway.libDir ? { LD_LIBRARY_PATH: sway.libDir } : {}),
        },
      });
      pids.compositor = compositor.pid!;
      track();
      compositor.unref();
      display = path.join(runtime, "wayland-1");
      softwareVulkan = process.env.STELLA_RUNE_VK_ICD || [`lvp_icd.json`, `lvp_icd.${os.machine()}.json`].map((name) => path.join("/usr/share/vulkan/icd.d", name)).find(existsSync);
      for (let i = 0; i < 100 && alive(compositor.pid!) && !existsSync(display); i++) await Bun.sleep(50);
      if (!alive(compositor.pid!) || !existsSync(display)) throw new Error(`The run's private display (sway) could not start; see ${path.join(RUN_DIR, "host.log")}.`);
      Object.assign(env, {
        // An absolute socket path: the engine's XDG_RUNTIME_DIR is not the compositor's.
        WAYLAND_DISPLAY: display,
        XDG_SESSION_TYPE: "wayland",
        // Software Vulkan (lavapipe) unless the caller names a driver (e.g. NVIDIA's ICD, to measure real GPU memory).
        ...(softwareVulkan ? { VK_ICD_FILENAMES: softwareVulkan } : {}),
        STELLA_RUNE_SCREEN_W: String(sw),
        STELLA_RUNE_SCREEN_H: String(sh),
      });
    }
    Object.assign(env, {
      STELLA_RUNE_ROOT: ROOT,
      STELLA_RUNE_BUN: BUN,
      STELLA_RUNE_T0: String(Date.now()),
      STELLA_RUNE_METRICS: path.join(RUN_DIR, "metrics.jsonl"),
      ...(has("--default-size") ? {} : { STELLA_RUNE_W: String(w), STELLA_RUNE_H: String(h) }),
      STELLA_RUNE_THEME: process.env.THEME ?? env.STELLA_RUNE_THEME ?? "dark",
      STELLA_RUNE_SERVICES: has("--no-services") ? "0" : "1",
      ...Object.fromEntries(["STELLA_RUNE_APP", "STELLA_RUNE_WINDOW", "STELLA_RUNE_GALLERY", "STELLA_VIEW_FILE", "STELLA_VIEW_THEME", "STELLA_WEBHOST_TRACE", "RUST_BACKTRACE"].filter((key) => process.env[key]).map((key) => [key, process.env[key]!])),
    });
    // Rune's own diagnostics (RUNE_FRAME_LOG, RUNE_LOOP_CHECK) reach the engine as set.
    for (const [key, value] of Object.entries(process.env)) if (key.startsWith("RUNE_") && key !== "RUNE_RUN" && value) env[key] ??= value;
    // On the private display the only GPU is lavapipe. Rune's default (CPU first, hand over to a software GPU when a
    // frame needs it) gave a loaded machine "no GPU gave a device" on the hand-over, and after 3 tries a window that
    // never showed a GPU frame is given up mid-proof ("window not open"). The window starts on the GPU instead, as on
    // a machine with a real one; RUNE_CPU_FIRST=auto in this shell tests the hand-over itself.
    if (display && softwareVulkan && !process.env.RUNE_CPU_FIRST) env.RUNE_CPU_FIRST = "0";
    if (!MAC && !WIN && has("--show")) pids.engine = await showOnHyprland(env, [...jailPrefix, engineChoice!.path], w, h);
    else pids.engine = launch([engineChoice!.path, ...openUrlArgs], ["ignore", log, log, ...(launcherChannel ? [3] : [])]);
    track();
  }
  closeSync(log);
  const born = (() => { try { const table = processTable(); return Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, table.get(pid)?.born ?? 0])); } catch { return {}; } })();
  // A restart keeps the script the copy has now (`stand-in <file>` may have replaced the one given at start).
  const startArgs = args.filter((a, i) => !["--keep-data"].includes(a) && args[i - 1] !== "--email" && a !== "--email" && args[i - 1] !== "--stand-in" && a !== "--stand-in");
  const run: Run = { runDir: RUN_DIR, dataDir, userDataDir, homeDir, evidenceDir, ctlPort, display, slot, unseen: unseen || undefined, homeJail: jail.status, ...(jail.shared?.length ? { homeShared: jail.shared } : {}), ...(winJail() ? { winJail: winJail() } : {}), runMark, muted, engine: engineChoice, sink, pids, born, ...(owner ? { owner } : {}), headless, account: minted ? { email: minted.email, plan: minted.plan } : lent ? { mode: "lent" } : standInMode ? { mode: "stand-in" } : undefined, startedAt: new Date().toISOString(), startArgs, ...(standInScript ? { standIn: standInScript } : {}) };
  writeFileSync(POINTER, JSON.stringify(run, null, 1));
  updateGen(runMark, (gen) => ({ state: "running", pids: { ...pids }, born: { ...gen.born, ...Object.fromEntries(Object.entries(born).filter(([, b]) => b > 0)) } }));
  sinkRecorded = true;
  recordInTaskLedger(Object.values(pids));
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !spawnError) {
    if (!Object.values(pids).every((pid) => pid && alive(pid))) break;
    try { if ((await fetch(`http://127.0.0.1:${ctlPort}/health`)).ok) break; } catch {}
    await Bun.sleep(300);
  }
  const ready = await fetch(`http://127.0.0.1:${ctlPort}/health`).then((r) => r.ok).catch(() => false);
  const warnings = [
    ...(engineChoice?.note ? [engineChoice.note] : []),
    ...(WIN && jail.status === WIN_NO_ACCOUNT ? [`Windows has no home jail yet: agents in this test copy can read your personal files by absolute path. Don't let a copy's AI look for "your" files here. To jail copies, run \`bun packages/desktop-rune/scripts/session.ts windows-account\` once (one administrator approval).`] : []),
    ...(!jail.status.startsWith("on") && jail.status !== WIN_NO_ACCOUNT ? [`Agents in the test copy can still read your personal files and write the real home (~/.stella included) by absolute path: home jail ${jail.status}`] : []),
    ...(tools.refused.length ? [`Not shared into the run (personal folders): ${tools.refused.join(", ")}`] : []),
    ...(chromiumNote ? [chromiumNote] : []),
    ...(lent && !lent.claudeAnswered ? ["The lending Stella didn't answer for its Claude Code login; on Claude Code the copy may not reply."] : []),
    ...(claudeHome.length ? [`The copy's Claude Code uses your default login: its home holds your ${claudeHome.map((entry) => `~/${entry.name}`).join(" and ")}.`] : []),
    ...homeEntryNotes.map((note) => `Not shared into the run's home: ${note}.`),
    ...(soundless ? ["No private audio sink (pactl is missing or reaches no sound server): the copy is muted and has no sound."] : []),
    ...(WIN && jailPrefix.length ? [`The copy runs as ${jail.account!.user} on a desktop of its own: it can't open your files, registry, processes or windows.`] : []),
    ...(!MAC && !WIN && has("--real-desktop") ? ["--real-desktop gives the copy your session bus and runtime folder (systemd, keyring, portals): programs it asks them to start run outside the home jail."] : []),
  ];
  console.log(JSON.stringify({ ...run, ready, log: path.join(RUN_DIR, "host.log"), ...(sweptRuns.length ? { sweptRuns } : {}), ...(warnings.length ? { warnings } : {}) }, null, 1));
  if (!ready) {
    console.error(`session: run ${runName} is not ready${spawnError ? ` (${spawnError})` : ""}. Last log lines:\n${logTail()}`);
    process.exitCode = 1;
  }
}

const control = async (route: string, init?: RequestInit & { timeoutMs?: number }) => {
  const run = readRun();
  const response = await fetch(`http://127.0.0.1:${run.ctlPort}${route}`, { ...init, signal: AbortSignal.timeout(init?.timeoutMs ?? 30_000) })
    .catch((error: Error) => fail(`run ${runName} does not answer on its control port (${error.message}); is it running?`));
  const text = await response.text();
  if (!response.ok) fail(`${route}: HTTP ${response.status} ${text.slice(0, 600)}`);
  try { return JSON.parse(text); } catch { return text; }
};

/** `--window` as the engine names it: accepts the host id `info` lists (w1, w2…) or the engine's own id. */
const engineWindow = async (): Promise<string | undefined> => {
  const wanted = flag("--window");
  if (!wanted) return undefined;
  const windows = await control("/windows") as { id: string; engineId?: string }[];
  const found = windows.find((w) => w.id === wanted || w.engineId === wanted);
  if (!found?.engineId) fail(`no open window ${wanted}; \`info\` lists them.`);
  return found!.engineId;
};

async function evaluate(body: string) {
  // EVAL_TIMEOUT_MS: for a body that waits on something slow (a browser starting on a small CI machine).
  const timeoutMs = Number(process.env.EVAL_TIMEOUT_MS) || undefined;
  console.log(JSON.stringify(await control("/eval", { method: "POST", body, timeoutMs }), null, 1));
}

async function info() {
  const run = readRun();
  const health = await fetch(`http://127.0.0.1:${run.ctlPort}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
  const windows = health ? (await control("/windows") as { id: string; engineId?: string; kind: string; title: string; visible: boolean; bounds: unknown }[]).map(({ id, engineId, kind, title, visible, bounds }) => ({ id, engineId, kind, title, visible, bounds })) : [];
  const processes = Object.fromEntries(Object.entries(run.pids).map(([name, pid]) => [name, { pid, alive: alive(pid) }]));
  console.log(JSON.stringify({ name: runName, ...run, healthy: health, processes, windows }, null, 1));
}

type Element = { key: string | null; path: string; role: string | null; label: string | null; text: string | null; rect: number[]; opacity: number; focused: boolean; focusable: boolean; inert: boolean; exiting: boolean };

const fetchElements = async (): Promise<Element[]> => {
  const window = await engineWindow();
  return control(`/control/elements${window ? `?window=${encodeURIComponent(window)}` : ""}`);
};

const hasTarget = () => ["--key", "--role", "--label", "--text"].some(has);

/** Elements matching every given filter (substring, case-insensitive; --role is exact), drawn and not leaving. */
const matching = (els: Element[]) => {
  const part = (value: string | null, wanted?: string) => wanted === undefined || (value ?? "").toLowerCase().includes(wanted.toLowerCase());
  const role = flag("--role");
  return els.filter((e) => !e.exiting && e.opacity > 0 && e.rect[2]! > 0 && e.rect[3]! > 0
    && part(e.key, flag("--key")) && (role === undefined || e.role === role) && part(e.label, flag("--label")) && part(e.text, flag("--text")));
};

const brief = (e: Element) => ({
  key: e.key, role: e.role, ...(e.label ? { label: e.label } : {}), ...(e.text ? { text: e.text.length > 100 ? `${e.text.slice(0, 100)}…` : e.text } : {}),
  rect: e.rect.map((n) => Math.round(n)), ...(e.focused ? { focused: true } : {}), ...(e.focusable ? { focusable: true } : {}), ...(e.inert ? { inert: true } : {}),
});

async function elements() {
  const els = await fetchElements();
  const shown = hasTarget() ? matching(els) : els.filter((e) => !e.exiting && (has("--all") || (e.role && e.role !== "group") || e.label || e.text));
  console.log(JSON.stringify(shown.map(brief), null, 1));
}

/** Plays Rune script events in the window and returns once the last one is due, so the next command sees its effect. */
const play = async (events: Record<string, unknown>[]) => {
  const window = await engineWindow();
  await control("/control/input", { method: "POST", body: JSON.stringify({ events, ...(window ? { window } : {}) }) });
  const length = (e: Record<string, unknown>) =>
    Number(e.dur ?? 0) + Number(e.hold ?? 0.08) + (e.type === "type" ? String(e.text ?? "").length * Number(e.every ?? 0.035) : 0) + (/double|triple/.test(String(e.type)) ? 2 * Number(e.gap ?? 0.15) : 0);
  const last = Math.max(0, ...events.map((e) => Number(e.t ?? 0) + length(e)));
  await Bun.sleep(last * 1000 + 150);
};

const target = async (): Promise<Record<string, unknown>> => {
  if (flag("--x") !== undefined && flag("--y") !== undefined) return { x: Number(flag("--x")), y: Number(flag("--y")) };
  if (!hasTarget()) fail("name a target: --key, --role, --label or --text (or --x and --y).");
  const all = await fetchElements();
  const found = matching(all).filter((e) => !e.inert);
  const nth = flag("--nth");
  const pick = nth !== undefined ? found[Number(nth)] : found.length === 1 ? found[0] : undefined;
  if (!pick) {
    console.error(JSON.stringify({ error: found.length ? "AMBIGUOUS_TARGET" : "NO_TARGET", matches: found.length, candidates: found.slice(0, 20).map(brief) }, null, 1));
    process.exit(2);
  }
  // By key Rune finds the element where it is when the event plays; a key that isn't unique goes by its centre.
  const unique = pick.key && all.filter((e) => e.key === pick.key).length === 1;
  return unique ? { key: pick.key } : { x: pick.rect[0]! + pick.rect[2]! / 2, y: pick.rect[1]! + pick.rect[3]! / 2 };
};

async function tap() {
  const at = await target();
  const type = has("--double") ? "double-click" : has("--secondary") ? "secondary-click" : "tap";
  await play([{ type, ...at }]);
  console.log(JSON.stringify({ tapped: at, type }));
}

async function typeText() {
  const text = flag("--text");
  if (text === undefined) fail("type needs --text.");
  if (has("--paste") || text!.length > 40) await play([{ type: "paste", text }]);
  else await play([{ type: "type", text, every: 0.02 }]);
  // Enter goes in its own request: in the same batch it can fire before the text lands.
  if (has("--enter")) await play([{ type: "key", name: "Enter" }]);
  console.log(JSON.stringify({ typed: text!.length, enter: has("--enter") }));
}

async function key(name?: string) {
  if (!name) fail("key needs a name (Enter, Escape, Tab, Backspace, ArrowDown, a letter with --cmd, …).");
  const mods = Object.fromEntries(["cmd", "shift", "alt", "ctrl"].filter((m) => has(`--${m}`)).map((m) => [m, true]));
  await play([{ type: "key", name, ...mods }]);
  console.log(JSON.stringify({ key: name, ...mods }));
}

async function wait() {
  if (!hasTarget()) fail("wait needs --key, --role, --label or --text.");
  const gone = has("--gone");
  const deadline = Date.now() + Number(flag("--timeout") ?? 10_000);
  for (;;) {
    const found = matching(await fetchElements());
    if (gone ? found.length === 0 : found.length > 0) {
      console.log(JSON.stringify({ ok: true, matches: found.length, ...(found[0] ? { first: brief(found[0]) } : {}) }));
      return;
    }
    if (Date.now() > deadline) {
      console.log(JSON.stringify({ ok: false, matches: found.length, ...(found[0] ? { first: brief(found[0]) } : {}) }));
      process.exit(2);
    }
    await Bun.sleep(200);
  }
}

/** Waits until nothing drawn moves, fades or changes text for `--quiet` ms: run it before a screenshot. */
async function settle() {
  const quiet = Number(flag("--quiet") ?? 500);
  const deadline = Date.now() + Number(flag("--timeout") ?? 10_000);
  // Inert elements sit behind a layer (a decorative orbit there loops forever); --ignore skips other decorative loops by key.
  const ignore = args.flatMap((a, i) => (args[i - 1] === "--ignore" ? [a] : []));
  const signature = (els: Element[]) => JSON.stringify(els.filter((e) => !e.inert && !ignore.some((k) => e.key?.includes(k))).map((e) => [e.key, e.text, e.exiting, Math.round(e.opacity * 50), ...e.rect.map(Math.round)]));
  let last = signature(await fetchElements());
  let since = Date.now();
  while (Date.now() - since < quiet) {
    if (Date.now() > deadline) {
      console.log(JSON.stringify({ settled: false, quietMs: quiet }));
      process.exit(2);
    }
    await Bun.sleep(100);
    const now = signature(await fetchElements());
    if (now !== last) { last = now; since = Date.now(); }
  }
  console.log(JSON.stringify({ settled: true, quietMs: quiet }));
}

async function input(json?: string) {
  if (!json) fail("input needs a JSON array of Rune script events.");
  const events = JSON.parse(json!);
  await play(Array.isArray(events) ? events : events.events);
  console.log(JSON.stringify({ played: (Array.isArray(events) ? events : events.events).length }));
}

async function shot(file: string) {
  const run = readRun();
  const target = path.resolve(file);
  mkdirSync(path.dirname(target), { recursive: true });
  if (!has("--screen") || MAC || WIN || !run.display) {
    // The engine writes the PNG; through the run's folder, so a jailed engine never writes inside the real ~/.stella.
    const scratch = path.join(RUN_DIR, `shot-${process.pid}.png`);
    const window = await engineWindow();
    const query = new URLSearchParams({ path: scratch, ...(window ? { window } : {}) });
    const body = await control(`/control/screenshot?${query}`);
    if (JSON.stringify(body).includes('"error"')) fail(`screenshot failed: ${JSON.stringify(body)}`);
    cpSync(scratch, target);
    rmSync(scratch, { force: true });
    console.log(target);
    return;
  }
  // --screen: everything on the run's private display, separate pop-up windows included.
  const tools = ensureSway();
  const grimEnv: Record<string, string | undefined> = { ...process.env, WAYLAND_DISPLAY: ownDisplay(run) };
  if (tools.grimLibDir) grimEnv.LD_LIBRARY_PATH = [tools.grimLibDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const r = spawnSync(tools.grim ?? "grim", [target], { env: grimEnv, stdio: "inherit" });
  if (r.status !== 0) fail("screenshot failed (`grim` on the run's display)");
  console.log(target);
}

async function record(dir: string) {
  const target = path.resolve(dir);
  const scratch = path.join(RUN_DIR, `record-${process.pid}`);
  const seconds = Number(flag("--seconds") ?? 3);
  const window = await engineWindow();
  const query = new URLSearchParams({ dir: scratch, seconds: String(seconds), fps: flag("--fps") ?? "30", ...(window ? { window } : {}) });
  const result = await control(`/control/record?${query}`, { timeoutMs: (seconds + 60) * 1000 });
  mkdirSync(target, { recursive: true });
  if (existsSync(scratch)) { cpSync(scratch, target, { recursive: true }); rmSync(scratch, { recursive: true, force: true }); }
  console.log(JSON.stringify({ ...result, dir: target }));
}

/** A run's own logs, kept with its evidence before the run folder goes. */
const RUN_LOGS = ["host.log", "host.stdout", "desktop.log", "metrics.jsonl", "launch-probe.json", "data/logs"];
const saveRunLogs = (evidenceDir: string) => {
  const target = path.join(evidenceDir, "run-logs");
  const saved: string[] = [];
  for (const name of RUN_LOGS) {
    const source = path.join(RUN_DIR, name);
    if (!existsSync(source)) continue;
    try { cpSync(source, path.join(target, name), { recursive: true }); saved.push(name); } catch {}
  }
  return saved.length ? target : undefined;
};

/**
 * Stops run `runName`: what it started (by the run's generation, a record outside the run folder) and what still
 * carries its mark. With `how.mark` (`--mark`, STELLA_RUNE_STOP_MARK: a warden's stop) only that generation: a newer
 * run of the same name is left as it is.
 */
async function stop(keepData = has("--keep-data"), how: { fast?: boolean; reason?: string; mark?: string } = { fast: process.env.STELLA_RUNE_STOP_FAST === "1", reason: process.env.STELLA_RUNE_STOP_REASON || undefined, mark: flag("--mark") ?? (process.env.STELLA_RUNE_STOP_MARK || undefined) }): Promise<Run | null> {
  return withRunLock(() => stopLocked(keepData, how));
}

async function stopLocked(keepData: boolean, how: { fast?: boolean; reason?: string; mark?: string }): Promise<Run | null> {
  const gen = readGen();
  if (how.mark && gen?.mark !== how.mark) {
    console.log(JSON.stringify({ untouched: runName, reason: `the run generation asked to stop is no longer run ${runName}'s` }));
    return null;
  }
  let recorded: Run | undefined;
  try { recorded = existsSync(POINTER) ? JSON.parse(readFileSync(POINTER, "utf8")) as Run : undefined; } catch {}
  if (!gen && !recorded) { console.log("no run"); return null; }
  // What is signalled, ended and deleted comes from the generation: the run folder's record is the copy's to rewrite.
  // Runs from before generations: their record alone. A start cut short: its generation alone.
  const base: Run = recorded ?? { runDir: RUN_DIR, dataDir: path.join(RUN_DIR, "data"), userDataDir: path.join(RUN_DIR, "user-data"), homeDir: path.join(RUN_DIR, "home"), evidenceDir: gen!.evidenceDir ?? "", ctlPort: 0, pids: {}, headless: false, startedAt: new Date().toISOString() };
  const run: Run = gen
    ? { ...base, runDir: RUN_DIR, pids: gen.pids, born: gen.born, runMark: gen.mark, evidenceDir: gen.evidenceDir ?? "", slot: gen.slot, sink: gen.sink, winJail: gen.winJail, engine: gen.engine ? { ...(base.engine ?? { source: "path" as const }), path: gen.engine } : undefined }
    : base;
  if (gen) await endWarden(gen);
  // A generation's pids each carry their birth (one without is never taken for ours); runs from before generations
  // fall back to "no later than the record".
  const startedAt = gen ? Number.NEGATIVE_INFINITY : Date.parse(run.startedAt);  const app = run.pids.host ? "host" : run.pids.engine ? "engine" : undefined;
  const marker: Record<string, string | undefined> = { host: "host/services/headless.ts", engine: run.engine?.path ?? process.env.BIN ?? "stella-engine", compositor: path.join(RUN_DIR, "sway.conf"), bus: path.join(RUN_DIR, "dbus.conf"), desktop: "harness-desktop.ts" };
  // A recorded pid is this run's only while it carries the run's marker and its birth: recorded at start, or
  // (runs from before that) no later than the run record was written. Ids are reused, on Windows quickly.
  const roots = (table: Map<number, Proc>): Record<string, Proc> => {
    const isProtected = protectedFrom(table);
    const out: Record<string, Proc> = {};
    for (const [name, pid] of Object.entries(run.pids)) {
      const p = table.get(pid);
      const recorded = run.born?.[name];
      const bornOk = !!p && p.born > 0 && (recorded ? Math.abs(p.born - recorded) < 1 : !(p.born > startedAt + 1000));
      if (p && bornOk && !!marker[name] && mentions(p, marker[name]!) && !isProtected(p)) out[name] = p;
    }
    return out;
  };
  const first = processTable();
  const ours = roots(first);
  const tree = app && ours[app] ? descendants(ours[app]!, first) : [];
  const appProc = app ? ours[app] : undefined;
  const quitAt = Date.now();
  if (appProc && alive(appProc.pid) && !how.fast) {
    await fetch(`http://127.0.0.1:${run.ctlPort}/eval`, { method: "POST", body: "setTimeout(() => electron.app.quit(), 10); return true;" }).catch(() => {});
    for (let i = 0; i < 80 && alive(appProc.pid); i++) await Bun.sleep(100);
  }
  const appExitMs = appProc && !alive(appProc.pid) ? Date.now() - quitAt : null;
  for (let i = 0; i < 30 && tree.some((p) => alive(p.pid)); i++) await Bun.sleep(100);
  const all = [...Object.values(ours), ...tree];
  // Only what is still the very process found above (same id, same birth): an id freed meanwhile may be anyone's now.
  const remaining = () => { const now = processTable(); return all.filter((p) => same(now, p)); };
  const lingering = remaining().filter((p) => tree.includes(p)).map((p) => ({ pid: p.pid, command: p.command.split(/\s+/).slice(0, 3).join(" ") }));
  const signal = (sig: NodeJS.Signals) => {
    for (const p of remaining()) {
      // POSIX roots lead their own process group (spawned detached); Windows has no groups.
      if (!WIN && Object.values(ours).includes(p)) { try { process.kill(-p.pid, sig); continue; } catch {} }
      try { process.kill(p.pid, sig); } catch {}
    }
  };
  const anyAlive = () => all.some((p) => alive(p.pid));
  signal("SIGTERM");
  for (let i = 0; i < 50 && anyAlive(); i++) await Bun.sleep(100);
  if (remaining().length) signal("SIGKILL");
  for (let i = 0; i < 20 && anyAlive(); i++) await Bun.sleep(100);
  // Windows home jail: the copy's processes are the test account's, which this user can't signal (alive() can't see
  // them either). They all sit in the run's job: ended here, from this side, and waited for until it is empty (a job
  // already gone ended with its broker). Anything short of that throws, and the run's record stays for another stop.
  if (WIN && run.winJail) endJob(run.winJail.job);
  // What the copy started and that outlived its parent (a helper's exiftool, a build an agent's shell left
  // running) is no longer under the tree above; its inherited mark finds it. Runs from before the mark: its data dir.
  const mark = run.runMark ? `STELLA_RUNE_RUN_MARK=${run.runMark}` : `STELLA_DATA_DIR=${run.dataDir}`;
  const strays = carrying(mark, processTable());
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const live = () => { const now = processTable(); return strays.filter((p) => same(now, p)); };
    for (const p of live()) try { process.kill(p.pid, sig); } catch {}
    for (let i = 0; i < 30 && live().length; i++) await Bun.sleep(100);
  }
  const left = [...remaining(), ...strays.filter((p) => same(processTable(), p))];
  releaseSlot(run.slot);
  if (left.length) throw new Error(`Run ${runName} did not stop: ${left.map((p) => p.pid).join(", ")}`);
  // Its record stays when the unload can't be confirmed, so `stop` can be run again for it.
  if (!releaseRunSink(RUN_DIR, run.sink)) throw new Error(`Run ${runName} stopped, but its private audio sink ${run.sink?.name} (module ${run.sink?.module}) could not be unloaded; run stop again.`);
  if (WIN && run.winJail) {
    // The account's grants on the run folder and its evidence go with the run; the checkout's and the tools' stay.
    const revokeFailed = winRevoke({ user: "", sid: run.winJail.account, password: "" }, run.winJail.granted);
    if (revokeFailed.length) throw new Error(`Run ${runName} stopped, but the test account's access could not be taken back: ${revokeFailed.join("; ")}; run stop again.`);
    rmSync(run.winJail.spec, { force: true });
  }
  const stopped = { ...run };
  rmSync(POINTER, { force: true });
  // The generation goes last: until here a failed stop can be run again for it.
  if (gen) for (const file of [GEN_FILE, STOP_FILE]) rmSync(file, { force: true });
  const claudeLoginRemoved = removeBorrowedClaudeLogin(path.join(RUN_DIR, "provider-homes", "claude"));
  let logs: string | undefined;
  if (keepData) {
    // Keep the record beside the data so `restart` (and start --keep-data) can reuse its account and evidence folder.
    writeFileSync(path.join(RUN_DIR, "last-run.json"), JSON.stringify({ ...stopped, keptData: true }, null, 1));
  } else {
    // The run folder holds a whole Stella data dir; left behind, stopped runs pile up (see run-dirs.ts).
    logs = run.evidenceDir ? saveRunLogs(run.evidenceDir) : undefined;
    removeRunDir();
  }
  console.log(JSON.stringify({ ...(how.reason ? { endedBy: how.reason } : {}), stopped: run.pids, appExitMs, lingeringAfterQuit: lingering, ...(strays.length ? { strays: strays.map((p) => ({ pid: p.pid, command: p.command.split(/\s+/).slice(0, 3).join(" ") })) } : {}), evidenceDir: run.evidenceDir, ...(logs ? { logs } : {}), runDir: keepData ? RUN_DIR : "deleted", ...(claudeLoginRemoved ? { claudeLoginRemoved } : {}) }));
  return stopped;
}

/** Whom a run lives for: a process and its birth, so a reused id is never taken for it. */
type Owner = { pid: number; born: number; /** its program's name only: a command line can hold a prompt or a secret */ exe: string };

const SHELL_NAMES = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "tcsh", "csh", "fish", "pwsh", "powershell", "cmd"]);
/** Programs that only run something else for a moment: never a run's owner. */
const WRAPPER_NAMES = new Set(["bun", "bunx", "node", "npx", "npm", "pnpm", "pnpx", "yarn", "deno", "tsx", "ts-node", "env", "timeout", "nohup", "setsid", "stdbuf", "nice", "ionice", "xargs", "make", "flock", "sudo", "doas", "script", "time", "mise", "direnv", "uv", "uvx", "python", "python3", "bwrap", "sandbox-exec", "stella-task-scope"]);
/** Agent CLIs a Stella task runs commands under: Stella closes them between turns, so in a Stella task its runtime owns the run. */
const AGENT_CLI_NAMES = new Set(["claude", "codex", "agy", "antigravity", "gemini", "opencode"]);

/** A process's program name and arguments, as well as its listed command line tells them. */
const programOf = (p: Proc): { name: string; args: string[]; login: boolean } => {
  const exe = WIN ? (p.command.match(/^(.*?\.exe)(?=\s|$)/i)?.[1] ?? p.command.split(/\s+/)[0] ?? "") : (p.command.split(/\s+/)[0] ?? "");
  const rest = WIN ? p.command.slice(exe.length).trim().replace(/^("[^"]*"|\S+)\s*/, "") : p.command.split(/\s+/).slice(1).join(" ");
  const base = (WIN ? path.win32.basename(exe) : path.basename(exe)).toLowerCase().replace(/\.exe$/, "");
  return { name: base.replace(/^-/, ""), args: rest.split(/\s+/).filter(Boolean), login: base.startsWith("-") };
};

/** Whether `p` only runs a command for a moment (a shell running one, a script runner, a wrapper): not an owner. */
const runsACommand = (p: Proc, stellaTask: boolean) => {
  const { name, args, login } = programOf(p);
  if (WRAPPER_NAMES.has(name) || (stellaTask && AGENT_CLI_NAMES.has(name))) return true;
  if (!SHELL_NAMES.has(name) || login) return false;
  if (name === "cmd") return args.some((a) => /^\/c$/i.test(a));
  if (name === "pwsh" || name === "powershell") return args.some((a) => /^-(c|command|f|file|encodedcommand|e|ec)$/i.test(a) || !a.startsWith("-"));
  // `bash -lc …`, `sh -c …`, `bash script.sh`: a command; `bash`, `bash -l`, `zsh -i`: someone's shell.
  return args.some((a) => /^-[a-z]*c[a-z]*$/i.test(a) || !a.startsWith("-"));
};

/**
 * The run's owner: STELLA_VERIFY_OWNER_PID's, else in a Stella task the Stella runtime running it
 * (STELLA_RUNTIME_WORKER_PID, when it is this script's ancestor), else this script's nearest ancestor that isn't only
 * running a command (`runsACommand`): a terminal's shell, an agent's CLI. None past init or a service manager.
 */
function runOwner(): Owner | undefined {
  const given = process.env.STELLA_VERIFY_OWNER_PID?.trim();
  if (given === "none") return undefined;
  let table: Map<number, Proc>;
  try { table = processTable(); } catch (error) { console.error(`session: no owner for the run (${(error as Error).message}); it lives until stopped.`); return undefined; }
  const owner = (p: Proc | undefined): Owner | undefined => p && p.born > 0 ? { pid: p.pid, born: p.born, exe: programOf(p).name } : undefined;
  if (given) return owner(table.get(Number(given))) ?? fail(`STELLA_VERIFY_OWNER_PID=${given}: no such process.`);
  const chain: Proc[] = [];
  for (let child = table.get(process.pid); child && chain.length < 64;) {
    const parent = table.get(child.ppid);
    // Windows keeps a dead parent's id as ParentProcessId: a "parent" born after its child is someone else.
    if (!parent || parent.pid === child.pid || parent.pid <= 1 || (parent.born > 0 && child.born > 0 && parent.born > child.born)) break;
    chain.push(parent);
    child = parent;
  }
  const stellaTask = !!process.env.STELLA_TASK_PROCESS_OWNER;
  const worker = Number(process.env.STELLA_RUNTIME_WORKER_PID);
  if (stellaTask && worker > 0) { const found = chain.find((p) => p.pid === worker); if (found) return owner(found); }
  for (const p of chain) {
    if (/(^|[\\/])(systemd|launchd|init|services|wininit|svchost)(\.exe)?$/i.test(programOf(p).name)) return undefined;
    if (!runsACommand(p, stellaTask)) return owner(p);
  }
  return undefined;
}

/** When process `pid` started (ms, as processTable reads it), or undefined when none runs. One process, cheaply. */
function birthOf(pid: number): number | undefined {
  if (!(pid > 0)) return undefined;
  try {
    if (WIN) {
      const ps = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToFileTimeUtc() }`], { encoding: "utf8", timeout: 30_000 });
      const ticks = Number(ps.stdout.trim());
      return ps.status === 0 && ticks > 0 ? ticks / 10_000 - 11_644_473_600_000 : undefined;
    }
    if (MAC) {
      // A zombie (ended, not yet reaped by its parent) has ended.
      const ps = spawnSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      const m = ps.stdout.trim().match(/^(\S+)\s+\w{3} (\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4})$/);
      if (!m || m[1]!.startsWith("Z")) return undefined;
      m.splice(1, 1);
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return new Date(Number(m[6]), months.indexOf(m[1]!), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
    }
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return undefined;
    const bootMs = Number(readFileSync("/proc/stat", "utf8").match(/^btime (\d+)/m)?.[1] ?? 0) * 1000;
    return bootMs + Number(fields[19]) * 10;
  } catch {
    return undefined;
  }
}

/** Whether `p` (pid and birth) still runs; `thorough` checks the birth too (always but on Windows, where that's slow).
 * Births are read the same way everywhere (processTable, birthOf), so the very process matches to the millisecond. */
const stillRuns = (p: { pid: number; born: number }, thorough = true) => {
  try { process.kill(p.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
  if (!thorough || !(p.born > 0)) return true;
  const born = birthOf(p.pid);
  return born !== undefined && Math.abs(born - p.born) < 1;
};

/** The process group `pid` is in (POSIX), so only a group's leader goes in a task's ledger. */
function groupOf(pid: number): number | undefined {
  try {
    if (MAC) return Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()) || undefined;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Puts the run's process groups (each root is started detached, so it leads its own) in the starting Stella task's
 * ledger (packages/runtime/kernel/shared/task-processes.ts): stopping that task then ends them, however the copy was
 * started and whatever its processes' environments show. Not on Windows, where a task's processes sit in its job.
 */
function recordInTaskLedger(pids: number[]) {
  const ledger = process.env.STELLA_TASK_PROCESS_LEDGER;
  if (WIN || !ledger || !existsSync(ledger)) return;
  for (const pid of pids) {
    if (!(pid > 0) || groupOf(pid) !== pid) continue;
    try {
      writeFileSync(path.join(ledger, String(pid)), "");
      writeFileSync(path.join(ledger, `${pid}.end`), "");
    } catch {}
  }
}

/**
 * The run's control record, its lock and its stop requests live in a folder of the person's own (~/.cache/stella-verify/run-control),
 * never in the run folder: a copy can write all of its run folder, and it can't reach this one (the Linux home jail
 * mounts the run's home over the real one, the macOS sandbox denies the real home, and Windows denies the test account
 * the real profile). What `stop` signals and deletes, and which warden goes with a run, is read from here only.
 */
const CONTROL_DIR = path.join(realUserHome(), ".cache", "stella-verify", "run-control");
const GEN_FILE = path.join(CONTROL_DIR, `${runName}.json`);
const LOCK_FILE = path.join(CONTROL_DIR, `${runName}.lock`);
const STOP_FILE = path.join(CONTROL_DIR, `${runName}.stop`);

/**
 * One run's generation: `start` writes it (state "starting") before it starts anything of the run, adds each process as
 * it starts, and marks it "running" once the run is recorded, or "failed" when the start ends without that.
 */
type Gen = {
  mark: string; state: "starting" | "running" | "failed"; starter: { pid: number; born: number }; owner?: Owner; warden?: { pid: number; born: number };
  pids: Record<string, number>; born: Record<string, number>; evidenceDir?: string; engine?: string; slot?: string; sink?: Run["sink"]; winJail?: Run["winJail"];
};

const readGen = (): Gen | undefined => { try { return JSON.parse(readFileSync(GEN_FILE, "utf8")) as Gen; } catch { return undefined; } };
const writeGen = (gen: Gen) => {
  mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
  const temp = `${GEN_FILE}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(gen, null, 1), { mode: 0o600 });
  renameSync(temp, GEN_FILE);
};
/** Changes the generation `mark`, only while it is still the run's current one. */
const updateGen = (mark: string, change: (gen: Gen) => Partial<Gen>) => {
  const gen = readGen();
  if (gen?.mark === mark) writeGen({ ...gen, ...change(gen) });
};

let lockDepth = 0;
/**
 * Runs `work` holding run `runName`'s lock: start, stop and restart of one name never interleave, and a stop of an older
 * generation never lands in a newer one's start. Re-entrant (restart stops and starts under one hold). A holder that
 * died (by its pid and birth) is replaced.
 */
async function withRunLock<T>(work: () => Promise<T>): Promise<T> {
  if (lockDepth > 0) {
    lockDepth++;
    try { return await work(); } finally { lockDepth--; }
  }
  mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
  const me = { pid: process.pid, born: birthOf(process.pid) ?? 0 };
  const until = Date.now() + 20 * 60_000;
  for (let told = false; ;) {
    try { writeFileSync(LOCK_FILE, JSON.stringify(me), { flag: "wx", mode: 0o600 }); break; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    let holder: { pid: number; born: number } | undefined;
    try { holder = JSON.parse(readFileSync(LOCK_FILE, "utf8")); } catch {}
    // A lock with no readable holder is one being written, unless it has stayed so for a while (its writer died).
    const stale = holder ? !stillRuns(holder) : Date.now() - (statSync(LOCK_FILE, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 5000;
    if (stale) {
      // Moved aside first, so of two processes that found it dead only one deletes it; one that moved a fresh lock puts it back.
      const aside = `${LOCK_FILE}.${process.pid}.${randomUUID()}`;
      try {
        renameSync(LOCK_FILE, aside);
        const moved = (() => { try { return JSON.parse(readFileSync(aside, "utf8")); } catch { return undefined; } })();
        if (holder ? moved?.pid === holder.pid && moved?.born === holder.born : !moved) rmSync(aside, { force: true });
        else { try { linkSync(aside, LOCK_FILE); } catch {} rmSync(aside, { force: true }); }
      } catch {}
      continue;
    }
    if (Date.now() > until) fail(`run ${runName} is busy: process ${holder?.pid} is starting or stopping it (${LOCK_FILE}).`);
    if (!told) { console.error(`session: waiting for process ${holder?.pid ?? "?"}, which is starting or stopping run ${runName}…`); told = true; }
    await Bun.sleep(200);
  }
  lockDepth = 1;
  const release = () => {
    try { const held = JSON.parse(readFileSync(LOCK_FILE, "utf8")); if (held.pid === me.pid && held.born === me.born) rmSync(LOCK_FILE, { force: true }); } catch {}
  };
  process.on("exit", release);
  try {
    return await work();
  } finally {
    lockDepth = 0;
    release();
    process.off("exit", release);
  }
}

/**
 * Starts the run's warden (`session.ts warden`), detached and outside the copy, before anything of the copy runs. On
 * POSIX it holds the write end of the run's lifeline (a FIFO in the run folder) and nothing else does: the copy's host
 * reads it (host/services/quit.ts) and quits when it ends, so a copy outlives its warden by no more than its quit.
 * The warden is recorded in the run's generation only (never in the run folder): it is asked to go, never killed.
 */
function startWarden(runMark: string, evidenceDir: string): { lifeline?: string } {
  const lifeline = WIN ? undefined : path.join(RUN_DIR, "lifeline");
  let end: number | undefined;
  if (lifeline) {
    rmSync(lifeline, { force: true });
    const made = spawnSync("mkfifo", ["-m", "600", lifeline], { encoding: "utf8" });
    if (made.status !== 0) fail(`no lifeline for the run (mkfifo: ${(made.stderr || made.error?.message || "").trim()}).`);
    // The write end opens without waiting only while a reader is there (POSIX leaves read-write on a FIFO undefined):
    // a reader of its own for that moment. Closed here as soon as the warden has the write end, before the copy starts.
    const reader = openSync(lifeline, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try { end = openSync(lifeline, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK); } finally { closeSync(reader); }
  }
  const out = openSync(path.join(evidenceDir, "warden.log"), "a");
  const child = spawn(process.execPath, [import.meta.path, "warden", "--name", runName], {
    cwd: REPO,
    env: { ...process.env, STELLA_RUNE_WARDEN_MARK: runMark },
    stdio: ["ignore", out, out, ...(end !== undefined ? [end] : [])],
    detached: true,
  });
  child.unref();
  closeSync(out);
  if (end !== undefined) closeSync(end);
  if (!child.pid) fail("the run's warden did not start.");
  updateGen(runMark, () => ({ warden: { pid: child.pid!, born: birthOf(child.pid!) ?? 0 } }));
  recordInTaskLedger([child.pid!]);
  return { lifeline };
}

/** Asks generation `gen`'s warden to go (so it never stops the run a second time under this stop), and waits a moment. */
async function endWarden(gen: Gen) {
  if (!gen.warden || gen.warden.pid === process.pid) return;
  try { writeFileSync(STOP_FILE, gen.mark, { mode: 0o600 }); } catch {}
  for (let i = 0; i < 60 && stillRuns(gen.warden, !WIN || i % 10 === 0); i++) await Bun.sleep(50);
}

/**
 * `session.ts warden` (started by `start`): stops the run when its owner ends (a stopped task, a closed terminal, a quit
 * Stella), at once on a terminate signal (a Stella stopping the task signals it: its environment and ledger entry are
 * the task's), rolls back a start that failed or was cut short, and on Linux stops the run once the app has ended with
 * nothing of the copy left but its private display, bus and desktop. It reads only the run's generation (host-only),
 * and leaves when that generation is stopped or replaced; with it goes the lifeline.
 */
async function warden() {
  const mark = process.env.STELLA_RUNE_WARDEN_MARK ?? "";
  const say = (line: string) => console.error(`[warden ${new Date().toISOString()}] ${runName}: ${line}`);
  const first = readGen();
  if (!first || first.mark !== mark) { say("no such run generation"); process.exit(0); }
  const owner = first!.owner;
  say(owner ? `watching owner ${owner.pid} (${owner.exe})` : "no owner: the run lives until stopped");
  let ending = false;
  // The stop runs in a process of its own, detached and not the task's (no owner, no ledger entry): a Stella stopping
  // the task signals this warden and kills it 1.5 s later, which would cut the stop short (the run's sound sink, its
  // record). It stops this generation only (--mark): a newer run of the same name is left alone.
  const end = async (reason: string, fast: boolean, keepData = false) => {
    if (ending) return;
    ending = true;
    say(`stopping the run: ${reason}`);
    // A start still under way is ended first (its identity is the generation's, outside the copy): the stop waits for it.
    const gen = readGen();
    if (gen?.mark === mark && gen.state === "starting" && stillRuns(gen.starter)) { try { process.kill(gen.starter.pid, "SIGTERM"); } catch {} }
    const env: Record<string, string | undefined> = { ...process.env, STELLA_RUNE_STOP_REASON: reason, STELLA_RUNE_STOP_FAST: fast ? "1" : "", STELLA_RUNE_STOP_MARK: mark };
    delete env.STELLA_TASK_PROCESS_OWNER;
    delete env.STELLA_TASK_PROCESS_LEDGER;
    delete env.STELLA_RUNE_WARDEN_MARK;
    const stopper = spawn(process.execPath, [import.meta.path, "stop", "--name", runName, "--mark", mark, ...(keepData ? ["--keep-data"] : [])], { cwd: REPO, env, stdio: ["ignore", 1, 2], detached: true });
    stopper.on("error", (error) => say(`the stop did not start: ${error.message}`));
    stopper.unref();
    await Bun.sleep(100);
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void end(`the warden got ${signal}`, true));
  let appGoneAt = 0;
  for (let tick = 0; ; tick++) {
    await Bun.sleep(250);
    if (ending) continue;
    const gen = readGen();
    if (!gen || gen.mark !== mark) { say("the run was stopped or replaced"); process.exit(0); }
    let asked: string | undefined;
    try { asked = readFileSync(STOP_FILE, "utf8"); } catch {}
    if (asked === mark) { say("the run is being stopped"); process.exit(0); }
    if (tick % 4) continue;
    const poll = tick / 4;
    const thorough = !WIN || poll % 10 === 0;
    if (owner && !stillRuns(owner, thorough)) { await end(`its owner (${owner.pid}: ${owner.exe}) ended`, gen!.state !== "running"); continue; }
    if (gen!.state === "failed") { await end("its start failed", true); continue; }
    if (gen!.state === "starting") {
      if (!stillRuns(gen!.starter, thorough)) await end("its start was cut short", true);
      continue;
    }
    if (process.platform !== "linux") continue;
    // The app (engine, or a headless host) ended: what's left of the copy goes, once nothing carries the run's mark.
    const app = gen!.pids.engine ? "engine" : gen!.pids.host ? "host" : undefined;
    if (!app || stillRuns({ pid: gen!.pids[app]!, born: gen!.born[app] ?? 0 })) { appGoneAt = 0; continue; }
    appGoneAt ||= Date.now();
    if (Date.now() - appGoneAt < 4000) continue;
    let left: Proc[] = [];
    try { left = carrying(`STELLA_RUNE_RUN_MARK=${mark}`, processTable()); } catch {}
    // Something of the copy still carries the mark (ending, or a build it left): checked again at the next poll.
    if (left.length === 0) await end(`its ${app} ended`, false, true);
  }
}
/** Windows: makes (or repairs) the local account test copies run as, with one administrator approval (UAC). */
async function windowsAccount() {
  if (!WIN) fail("windows-account is for Windows; Linux and macOS jail copies without another account.");
  const script = path.join(import.meta.dir, "windows-test-account.ps1");
  const ps = (value: string) => `'${value.replaceAll("'", "''")}'`;
  console.error("session: asking Windows for administrator approval (a UAC prompt on this computer's screen) to make the local account stella-test-copy…");
  const r = spawnSync("powershell", ["-NoProfile", "-Command", `try { $p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${ps(`"${script}"`)},'-Store',${ps(`"${TEST_ACCOUNT_RECORD}"`)}; exit $p.ExitCode } catch { Write-Error $_.Exception.Message; exit 1223 }`], { encoding: "utf8", stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail(r.status === 1223 ? "the administrator approval was declined or timed out; nothing changed." : `the account setup failed (exit ${r.status}).`);
  const account = readTestAccount();
  if (!account) fail(`the setup finished but left no readable record at ${TEST_ACCOUNT_RECORD}.`);
  console.log(JSON.stringify({ account: account!.user, sid: account!.sid, record: TEST_ACCOUNT_RECORD, denied: account!.denied ?? [] }));
}

async function restart() {
  // One hold of the run's lock for the stop and the start: no other start or stop of this name lands in between.
  await withRunLock(async () => {
    const run = await stop(true, { fast: false });
    if (!run) fail(`no run named ${runName} to restart.`);
    writeFileSync(POINTER, JSON.stringify({ ...run, pids: {}, born: {} }, null, 1));
    args = ["start", ...(run!.startArgs ?? []).filter((a) => a !== "start"), "--keep-data", ...(run!.account?.email ? ["--email", run!.account.email] : [])];
    await startRun();
  });
}

const [command, ...rest] = args;
const SWITCHES = ["--paste", "--enter", "--gone", "--all", "--double", "--secondary", "--cmd", "--shift", "--alt", "--ctrl", "--screen"];
const positional = rest.find((a, i) => !a.startsWith("--") && !(rest[i - 1]?.startsWith("--") && !SWITCHES.includes(rest[i - 1]!)));
const commands: Record<string, () => Promise<unknown>> = {
  start, restart, stop, info, elements, tap, wait, settle, record: () => record(positional ?? path.join(readRun().evidenceDir, `record-${Date.now()}`)),
  type: typeText, key: () => key(positional), input: () => input(positional), eval: () => evaluate(rest.filter((a, i) => a !== "--name" && rest[i - 1] !== "--name").join(" ")),
  shot: () => shot(positional ?? path.join(readRun().evidenceDir, `shot-${Date.now()}.png`)), dir: async () => console.log(RUN_DIR),
  desktop: () => desktopCommand(positional),
  "stand-in": () => standInCommand(positional),
  "windows-account": windowsAccount,
  warden,
};
const run = command ? commands[command] : undefined;
if (!run) {
  console.error("usage: session.ts start|restart|info|stop|stand-in|elements|tap|type|key|wait|settle|input|shot|record|eval|desktop|dir|windows-account (see the header of scripts/session.ts)");
  process.exit(2);
}
await run();
