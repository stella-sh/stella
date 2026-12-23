// The rig: launcher installs that each run in their own folder with their own HOME and control port, started and
// stopped like a person would (the launcher binary, then the app's own quit). Nothing here touches the user's own
// Stella, ~/.stella or session.
// - Linux: a private headless Wayland display (sway), and each install jailed (bwrap) with its own D-Bus session and
//   keyring; every process it starts is found again by the install's private HOME in its environment.
// - macOS and Windows: the native session draws the window (the control port reads and drives it); each install runs
//   with its own HOME (Windows: USERPROFILE, APPDATA, LOCALAPPDATA under it), a launcher key file instead of the OS key
//   store, and on macOS a scratch keychain file of its own. Its processes are the launcher started (by PID and birth
//   time), what descends from it, and anything that names or holds files under its root (process-table.ts).
import type { LinuxTaskScope } from "../../../packages/node-shared/shared/linux-task-scope.ts";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { descendants, holdingFilesUnder, mentions, processTable, protectedFrom, same, type Proc } from "../../../packages/desktop-rune/scripts/process-table.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
export const LINUX = process.platform === "linux";
export const MAC = process.platform === "darwin";
export const WIN = process.platform === "win32";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const now = () => new Date().toISOString();

export function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, input: opts.input, encoding: "utf8", timeout: opts.timeoutMs ?? 10 * 60_000, maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status ?? (r.signal ? 128 : 1), stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
}

export function must(cmd: string, args: string[], opts: Parameters<typeof sh>[2] = {}) {
  const r = sh(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).slice(-1500)}`);
  return r.stdout;
}

/** PIDs whose environment holds exactly `KEY=value` (our own processes only: /proc/<pid>/environ of others is unreadable). Linux. */
export function pidsWithEnv(key: string, value: string): number[] {
  if (!LINUX) return [];
  const needle = Buffer.from(`${key}=${value}\0`);
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const env = readFileSync(`/proc/${name}/environ`);
      if (env.indexOf(needle) === 0 || env.indexOf(Buffer.concat([Buffer.from("\0"), needle])) >= 0) out.push(Number(name));
    } catch {}
  }
  return out;
}

/** This process's environment without Stella's own settings (STELLA_*, VITE_*): run from inside a Stella (an agent's
 *  shell), they are that Stella's (STELLA_LAUNCHER_PUBLISHED=1, its backend, its data dir) and would shape the
 *  launchers and bundles built here. Where its tools are (the node/bun/git shims there need them) stays. */
const TOOL_PATHS = /^STELLA_(NODE_BIN|NODE_SHIM_DIR|BUN_PATH|GIT_BIN|REAL_GIT_BIN)$/;
export const hostFreeEnv = (): Record<string, string> => {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && (TOOL_PATHS.test(e[0]) || !/^(STELLA_|VITE_)/.test(e[0]))));
  // Stella's shell shims (node as its Electron, git through its wrapper) belong to the Stella around this process.
  for (const key of Object.keys(env).filter((k) => k.toUpperCase() === "PATH")) env[key] = env[key]!.split(path.delimiter).filter((dir) => !/[/\\]\.stella[/\\]shell-shims[/\\]?$/.test(dir)).join(path.delimiter);
  return env;
};

export const alive = (pid: number) => {
  if (!(pid > 0)) return false;
  if (WIN) return processTable().has(pid);
  try {
    process.kill(pid, 0);
    if (!LINUX) return true;
    return !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z");
  } catch {
    return false;
  }
};

function swayBinary() {
  const cache = path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache"), "stella-verify", "sway");
  const r = sh(path.join(REPO, "packages/desktop-rune/scripts/fetch-sway.sh"), [], { env: { ...process.env, STELLA_VERIFY_SWAY_DIR: cache } });
  const found = r.stdout.trim().split("\n").pop() ?? "";
  if (r.code !== 0 || !found) throw new Error(`no sway for the private display: ${r.stderr.trim()}`);
  return { bin: found, libDir: found.startsWith(cache) ? path.join(cache, "usr/lib") : undefined };
}

export type Display = { pid: number; socket: string; runtime: string; taskScope?: LinuxTaskScope };

/** A private headless sway (wlroots headless backend, pixman), like session.ts gives test copies. On macOS and Windows
 *  the native session draws the window (the control port reads it and takes screenshots): nothing to start. */
export async function startDisplay(work: string): Promise<Display> {
  if (!LINUX) return { pid: 0, socket: "", runtime: "" };
  const runtime = path.join(work, "wl");
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const conf = path.join(work, "sway.conf");
  writeFileSync(conf, ["xwayland disable", "output HEADLESS-1 mode --custom 1320x860@60Hz position 0 0", "default_border none", "focus_on_window_activation none", `for_window [app_id=".*"] floating enable, move position 0 0`, ""].join("\n"));
  const sway = swayBinary();
  const child = spawn(sway.bin, ["--unsupported-gpu", "-c", conf], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    env: { HOME: work, PATH: "/usr/bin:/bin", USER: process.env.USER ?? "", XDG_RUNTIME_DIR: runtime, WLR_BACKENDS: "headless", WLR_RENDERER: "pixman", WLR_HEADLESS_OUTPUTS: "1", WLR_LIBINPUT_NO_DEVICES: "1", ...(sway.libDir ? { LD_LIBRARY_PATH: sway.libDir } : {}) },
  });
  child.unref();
  const socket = path.join(runtime, "wayland-1");
  for (let i = 0; i < 200 && !existsSync(socket); i++) await sleep(50);
  if (!existsSync(socket)) throw new Error("the private display (sway) did not start");
  // Hold delegation across launcher handovers and cold restarts. Only the
  // cgroup path crosses the jail, never the host's user manager socket.
  const { openLinuxTaskScope } = await import("../../../packages/node-shared/shared/linux-task-scope.ts");
  const taskScope = await openLinuxTaskScope().catch((error) => {
    console.warn("The release rig could not delegate a Linux task scope:", String(error));
    return undefined;
  });
  return { pid: child.pid!, socket, runtime, taskScope };
}

export function stopDisplay(d: Display | undefined) {
  if (!d?.pid) return;
  if (d.taskScope?.alive()) {
    try { process.kill(d.taskScope.pid, "SIGTERM"); } catch {}
  }
  try { process.kill(d.pid, "SIGTERM"); } catch {}
}

export type El = { role?: string; label?: string; key: string; text?: string; path?: string; rect?: number[] };

export type InstallOptions = {
  /** Folder of this install: <dir>/root is the launcher root, <dir>/root/home its HOME. */
  dir: string;
  launcher: string;
  display: Display;
  ctlPort: number;
  /** Where the launcher's bootstrap call goes instead of the backend's (see bootstrapWrapper); the app keeps the real
   *  backend, so its environment (VITE_STELLA_BACKEND_URL, which keys the UI boot file) is exactly a real install's. */
  bootstrapUrl?: string;
  env?: Record<string, string>;
  /** Linux: share the user's sound server with the jail (only the PipeWire and Pulse sockets, bound back by their own
   *  paths and linked into the install's runtime folder, as session.ts does), so a copy sent to a private null sink with
   *  PULSE_SINK / PIPEWIRE_NODE is heard on that sink's monitor. Off by default: the jail hides /run/user entirely. */
  sound?: boolean;
};

/**
 * The launcher asks the backend's public bootstrap which app bundle a fresh install gets, with curl from PATH
 * (bootstrap_access in launcher/linux/stella-launcher.c). This curl, first on the install's PATH, sends only that one
 * request to RV_BOOTSTRAP_URL and passes every other call (downloads, the app's own uses) to the real curl unchanged.
 */
function bootstrapWrapper(dir: string, work: string) {
  mkdirSync(dir, { recursive: true });
  if (!WIN) return writeFileSync(path.join(dir, "curl"), CURL_WRAPPER, { mode: 0o755 });
  // Windows: a curl.exe of the same kind (the launcher runs curl.exe from Path), built once per run.
  const exe = windowsCurlWrapper(path.join(work, "curl-wrap"));
  if (!existsSync(path.join(dir, "curl.exe"))) copyFileSync(exe, path.join(dir, "curl.exe"));
}

let curlExe = "";
/** <work>\curl-wrap\curl.exe: compiled with Windows' own C# compiler (.NET Framework 4, on every Windows 10/11), or
 *  with `bun build --compile` where it is missing. */
function windowsCurlWrapper(dir: string) {
  if (curlExe && existsSync(curlExe)) return curlExe;
  mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, "curl.exe");
  const sys = process.env.SystemRoot || "C:\\Windows";
  const csc = path.join(sys, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(exe) && existsSync(csc)) {
    const src = path.join(dir, "curl-wrap.cs");
    writeFileSync(src, CURL_WRAPPER_CS);
    const r = sh(csc, ["/nologo", "/target:exe", "/optimize+", `/out:${exe}`, src], { cwd: dir, timeoutMs: 120_000 });
    if (r.code !== 0) rmSync(exe, { force: true });
  }
  if (!existsSync(exe)) {
    const src = path.join(dir, "curl-wrap.ts");
    writeFileSync(src, CURL_WRAPPER_TS);
    must(process.execPath, ["build", "--compile", src, "--outfile", exe], { cwd: dir, timeoutMs: 300_000 });
  }
  curlExe = exe;
  return exe;
}

/** The Windows wrapper: the bootstrap URL argument becomes RV_BOOTSTRAP_URL; System32's curl.exe does the rest with
 *  this process's stdin, stdout and stderr, and its exit code is ours. */
const CURL_WRAPPER_CS = `using System;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
class CurlWrap {
  static int Main(string[] args) {
    string to = Environment.GetEnvironmentVariable("RV_BOOTSTRAP_URL");
    StringBuilder line = new StringBuilder();
    foreach (string a in args) {
      string arg = !string.IsNullOrEmpty(to) && Regex.IsMatch(a, "^https?://[^\\\\s]+/api/app-source/bootstrap$") ? to : a;
      if (line.Length > 0) line.Append(' ');
      line.Append(Quote(arg));
    }
    string sys = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\\Windows";
    ProcessStartInfo info = new ProcessStartInfo(System.IO.Path.Combine(sys, @"System32\\curl.exe"), line.ToString());
    info.UseShellExecute = false;
    using (Process p = Process.Start(info)) { p.WaitForExit(); return p.ExitCode; }
  }
  static string Quote(string s) {
    if (s.Length > 0 && s.IndexOfAny(new char[] { ' ', '\\t', '\\n', '\\v', '"' }) < 0) return s;
    StringBuilder b = new StringBuilder("\\"");
    for (int i = 0; ; i++) {
      int slashes = 0;
      while (i < s.Length && s[i] == '\\\\') { i++; slashes++; }
      if (i == s.Length) { b.Append('\\\\', slashes * 2); break; }
      if (s[i] == '"') b.Append('\\\\', slashes * 2 + 1).Append('"');
      else b.Append('\\\\', slashes).Append(s[i]);
    }
    return b.Append('"').ToString();
  }
}
`;

const CURL_WRAPPER_TS = `const to = process.env.RV_BOOTSTRAP_URL;
const args = process.argv.slice(2).map((a) => (to && /^https?:\\/\\/\\S+\\/api\\/app-source\\/bootstrap$/.test(a) ? to : a));
const sys = process.env.SystemRoot || "C:\\\\Windows";
const r = Bun.spawnSync([sys + "\\\\System32\\\\curl.exe", ...args], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(r.exitCode ?? 1);
`;

const CURL_WRAPPER = `#!/bin/bash
# release-verify: routes the launcher's bootstrap POST to the scenario's stand-in; everything else is plain curl.
args=()
for a in "$@"; do
  case "$a" in
    http*://*/api/app-source/bootstrap) if [ -n "$RV_BOOTSTRAP_URL" ]; then args+=("$RV_BOOTSTRAP_URL"); else args+=("$a"); fi ;;
    *) args+=("$a") ;;
  esac
done
exec /usr/bin/curl "\${args[@]}"
`;

/** The gate's signed-out identity (Starter AI's trial), kept across runs so gate installs don't each start a trial.
 *  Prod admits 50 new signed-out trials per IP per day (cloud-builder billing/anon-trial.ts), and every new device key
 *  counts, even one joining a machine's existing trial; a gate run starts 20+ installs, so two runs a day used to leave
 *  every later install (and the person's own fresh installs from that IP) refused with sign_in_required. Instead the
 *  first install that answers is captured (its machine id, its keyring, which holds "Stella Safe Storage", and the
 *  device key files sealed with it), and every later install is seeded with it before its first start: they all use
 *  one existing trial, which counts against nothing. A seeded install refused anyway has a used-up trial ($0.20 or 30
 *  days), so the identity is retired and the next install captures a new one (one new trial). --fresh-identity, or
 *  STELLA_RV_IDENTITY=off, gives every install a computer of its own as before. */
export const gateIdentity = {
  dir: process.env.STELLA_RV_IDENTITY && process.env.STELLA_RV_IDENTITY !== "off"
    ? path.resolve(process.env.STELLA_RV_IDENTITY)
    : path.join(os.homedir(), ".local/state/stella-release-verify", MAC ? "identity-mac" : WIN ? "identity-win" : "identity"),
  off: process.env.STELLA_RV_IDENTITY === "off",
};
type IdentityManifest = { capturedAt: string; from: string; files: string[] };
const DEVICE_FILE = /^device(-pq\.[0-9A-Za-z-]+)?\.json$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "logs", "outputs", "drive", "agent", "agents", "runtimes", "cache", "views"]);

/** Device key files under a stella-home (relative paths), found where the app keeps them rather than assumed. */
function deviceFiles(data: string, rel = "", depth = 0): string[] {
  let names: string[] = [];
  try { names = readdirSync(path.join(data, rel)); } catch { return []; }
  const out: string[] = [];
  for (const name of names) {
    const r = path.join(rel, name);
    let st;
    try { st = statSync(path.join(data, r)); } catch { continue; }
    if (st.isDirectory()) { if (depth < 3 && !SKIP_DIRS.has(name)) out.push(...deviceFiles(data, r, depth + 1)); }
    else if (DEVICE_FILE.test(name)) out.push(r);
  }
  return out;
}

/** The kept identity: identity.json (written by captureIdentity), or a Mac gate's hand-kept folder (test.keychain-db and
 *  stella-home/device*.json, from a launcher test root), read as the same manifest. */
export function readGateIdentity(): IdentityManifest | null {
  if (gateIdentity.off) return null;
  // Windows: without the Local State that sealed them the device files are unreadable (the app makes a new key).
  if (WIN && !existsSync(path.join(gateIdentity.dir, "Local State"))) return null;
  try { return JSON.parse(readFileSync(path.join(gateIdentity.dir, "identity.json"), "utf8")) as IdentityManifest; } catch {}
  if (!MAC || !existsSync(path.join(gateIdentity.dir, "test.keychain-db"))) return null;
  const files = deviceFiles(path.join(gateIdentity.dir, "stella-home"));
  return files.length ? { capturedAt: "", from: gateIdentity.dir, files } : null;
}

/** Where the kept identity's device key files are: data/ (captured here) or stella-home/ (a Mac gate's folder). */
const identityData = () => (existsSync(path.join(gateIdentity.dir, "data")) ? path.join(gateIdentity.dir, "data") : path.join(gateIdentity.dir, "stella-home"));

/** Retires a used-up identity (kept beside it for a look, never reused). */
export function retireGateIdentity(why: string) {
  if (!readGateIdentity()) return;
  const to = `${gateIdentity.dir}.retired-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
  try { renameSync(gateIdentity.dir, to); writeFileSync(path.join(to, "retired.txt"), `${now()} ${why}\n`); } catch {}
}
export class Install {
  readonly dir: string;
  readonly root: string;
  readonly home: string;
  readonly run: string;
  readonly ctl: string;
  private starts = 0;
  /** Start <root>/bin/stella-launcher (the launcher the install itself keeps, as a person's desktop entry does) once it
   *  is there, instead of the binary the install was made with: after a launcher update or handover they differ. */
  useInstalled = false;
  constructor(readonly o: InstallOptions) {
    this.dir = o.dir;
    this.root = path.join(o.dir, "root");
    this.home = path.join(this.root, "home");
    this.run = path.join(o.dir, "run");
    this.ctl = `http://127.0.0.1:${o.ctlPort}`;
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.run, { recursive: true });
  }

  get app() { return path.join(this.root, "app"); }
  /** The app's data dir: a launcher root set by STELLA_LAUNCHER_ROOT keeps it at <root>/stella-home (a real install's is ~/.stella). */
  get data() { return path.join(this.root, "stella-home"); }
  /** Electron's userData for a launcher root (the supervisor's isolated_user_data: <root>/user-data). */
  get userData() { return path.join(this.root, "user-data"); }
  get launcherLog() { return path.join(this.root, "logs", "launcher.log"); }
  get installedLauncher() { return path.join(this.root, "bin", "stella-launcher"); }
  /** The binary start() runs. */
  get binary() { return this.useInstalled && existsSync(this.installedLauncher) ? this.installedLauncher : this.o.launcher; }

  /** Seeded from the gate identity before its first start (see gateIdentity). */
  seeded = false;

  /** Gives this install the gate's identity before its first start: machine id, keyring and device key files (an aged
   *  install's own device files, sealed by a keyring it doesn't have, are replaced). */
  private seedIdentity() {
    if (!readGateIdentity()) return;
    try {
      if (LINUX) {
        copyFileSync(path.join(gateIdentity.dir, "machine-id"), path.join(this.dir, "machine-id"));
        const keyrings = path.join(this.home, ".local/share/keyrings");
        mkdirSync(keyrings, { recursive: true, mode: 0o700 });
        cpSync(path.join(gateIdentity.dir, "keyrings"), keyrings, { recursive: true });
      } else if (MAC) {
        // The scratch keychain that sealed the device files ("Stella Safe Storage"); unlocked before the start.
        copyFileSync(path.join(gateIdentity.dir, "test.keychain-db"), this.keychain);
      } else if (WIN) {
        // The device files are sealed (os_crypt v10, AES-GCM) with the key in Electron's "Local State", which DPAPI
        // protects for this Windows user: the same Local State in the install's userData unseals them.
        mkdirSync(this.userData, { recursive: true });
        copyFileSync(path.join(gateIdentity.dir, "Local State"), path.join(this.userData, "Local State"));
      }
      this.seeded = true;
      this.seedDeviceFiles();
    } catch (error) {
      this.seeded = false;
      console.error(`${this.dir}: couldn't seed the gate identity (${String(error)}); this install starts a trial of its own`);
    }
  }

  /** Puts the gate identity's device key files into the data dir again, e.g. after an aged install's data replaced it
   *  (its own device.json is sealed by a keyring this install doesn't have, so the app would make a new key, a new
   *  trial). The keyring seeded at the first start still unseals them. */
  seedDeviceFiles() {
    const id = readGateIdentity();
    if (!id || !this.seeded) return;
    for (const old of deviceFiles(this.data)) rmSync(path.join(this.data, old), { force: true });
    for (const rel of id.files) {
      mkdirSync(path.dirname(path.join(this.data, rel)), { recursive: true, mode: 0o700 });
      copyFileSync(path.join(identityData(), rel), path.join(this.data, rel));
    }
  }

  /** Whether the app is still on the gate identity's device key (a refusal then means its trial is used up). */
  usesGateIdentity() {
    const id = (file: string) => { try { return (JSON.parse(readFileSync(file, "utf8")) as { deviceId?: string }).deviceId ?? ""; } catch { return ""; } };
    const mine = deviceFiles(this.data).find((f) => path.basename(f) === "device.json");
    const kept = readGateIdentity()?.files.find((f) => path.basename(f) === "device.json");
    return Boolean(this.seeded && mine && kept && id(path.join(this.data, mine)) === id(path.join(identityData(), kept)) && id(path.join(this.data, mine)));
  }

  /** Keeps this install's identity as the gate's, when there is none yet (call after Starter answered it). */
  captureIdentity() {
    if (gateIdentity.off || readGateIdentity() || this.seeded) return false;
    const files = deviceFiles(this.data);
    const keyrings = path.join(this.home, ".local/share/keyrings");
    if (!files.some((f) => path.basename(f) === "device.json")) return false;
    if (LINUX && (!existsSync(keyrings) || !existsSync(path.join(this.dir, "machine-id")))) return false;
    if (MAC && !existsSync(this.keychain)) return false;
    if (WIN && !existsSync(path.join(this.userData, "Local State"))) return false;
    const tmp = `${gateIdentity.dir}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      if (LINUX) {
        copyFileSync(path.join(this.dir, "machine-id"), path.join(tmp, "machine-id"));
        cpSync(keyrings, path.join(tmp, "keyrings"), { recursive: true });
      }
      if (MAC) copyFileSync(this.keychain, path.join(tmp, "test.keychain-db"));
      if (WIN) copyFileSync(path.join(this.userData, "Local State"), path.join(tmp, "Local State"));
      for (const rel of files) {
        mkdirSync(path.dirname(path.join(tmp, "data", rel)), { recursive: true, mode: 0o700 });
        copyFileSync(path.join(this.data, rel), path.join(tmp, "data", rel));
      }
      writeFileSync(path.join(tmp, "identity.json"), JSON.stringify({ capturedAt: now(), from: this.dir, files } satisfies IdentityManifest, null, 1));
      // A folder readGateIdentity doesn't accept (e.g. a Windows one kept before Local State was) can't be used; set it aside.
      if (existsSync(gateIdentity.dir)) renameSync(gateIdentity.dir, `${gateIdentity.dir}.retired-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
      renameSync(tmp, gateIdentity.dir);
      return true;
    } catch {
      rmSync(tmp, { recursive: true, force: true });
      return false;
    }
  }
  /** Starts the launcher the way a person opens Stella: a fresh launcher process on this root. */
  start(extra: Record<string, string> = {}) {
    if (this.launcherAlive()) throw new Error(`${this.dir}: the launcher is still running`);
    if (this.starts === 0) this.seedIdentity();
    this.starts++;
    if (!LINUX) return this.startNative(extra);
    const rt = path.join(this.run, `rt-${this.starts}`);
    rmSync(rt, { recursive: true, force: true });
    mkdirSync(rt, { recursive: true, mode: 0o700 });
    const vk = ["lvp_icd.json", `lvp_icd.${os.machine()}.json`].map((n) => path.join("/usr/share/vulkan/icd.d", n)).find(existsSync);
    const env: Record<string, string> = {
      HOME: this.home, USER: "stella", LANG: "C.UTF-8", PATH: `${this.o.bootstrapUrl ? `${path.join(this.run, "bin")}:` : ""}/usr/local/bin:/usr/bin:/bin`,
      ...(this.o.bootstrapUrl ? { RV_BOOTSTRAP_URL: this.o.bootstrapUrl } : {}),
      ...(this.o.display.taskScope ? { STELLA_TASK_CGROUP: this.o.display.taskScope.root } : {}),
      XDG_RUNTIME_DIR: rt, WAYLAND_DISPLAY: this.o.display.socket, XDG_SESSION_TYPE: "wayland",
      XDG_CONFIG_HOME: path.join(this.home, ".config"), XDG_DATA_HOME: path.join(this.home, ".local/share"), XDG_CACHE_HOME: path.join(this.home, ".cache"),
      STELLA_LAUNCHER_ROOT: this.root, STELLA_RUNE_CTL_PORT: String(this.o.ctlPort),
      ...(vk ? { VK_ICD_FILENAMES: vk } : {}),
      ...this.o.env, ...extra,
    };
    try { symlinkSafe(this.o.display.socket, path.join(rt, "wayland-0")); } catch {}
    // Sound (opt-in): libpulse refuses a symlinked `pulse` folder, so a real folder with only the socket linked in.
    const realRt = process.env.XDG_RUNTIME_DIR;
    const sound = this.o.sound && realRt ? ["pipewire-0", "pulse/native"].map((n) => path.join(realRt, n)).filter(existsSync) : [];
    for (const s of sound) { const link = path.join(rt, path.relative(realRt!, s)); mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 }); symlinkSafe(s, link); }
    if (this.o.bootstrapUrl) bootstrapWrapper(path.join(this.run, "bin"), path.dirname(this.dir));
    rmSync(path.join(this.run, "launcher.exit"), { force: true });
    const fd = require("node:fs").openSync(path.join(this.run, `out-${this.starts}.log`), "a");
    // The install runs jailed: /home and /run/user are empty tmpfs inside, so nothing it does (or any absolute path
    // in an aged install's copied state) can reach the user's own home, Stella, session bus or keyring.
    const inner = path.join(this.run, "inner.sh");
    copyFileSync(path.join(HERE, "inner.sh"), inner);
    // A machine id of the install's own, not this host's: the gate identity's when seeded (gateIdentity), else a new one
    // (Starter AI's signed-out trial is one per machine; a used-up one answers "Sign in to keep going").
    const machineId = path.join(this.dir, "machine-id");
    if (!existsSync(machineId)) writeFileSync(machineId, `${require("node:crypto").randomBytes(16).toString("hex")}\n`);
    // D-Bus's copy is often a symlink to /etc/machine-id (bwrap can't mount on a symlink); bind wherever it really lives.
    let dbusId = "";
    try { dbusId = require("node:fs").realpathSync("/var/lib/dbus/machine-id"); } catch {}
    const jail = ["--dev-bind", "/", "/", "--tmpfs", "/home", "--tmpfs", "/run/user", ...sound.flatMap((s) => ["--bind", s, s]), "--ro-bind", machineId, "/etc/machine-id", ...(dbusId && dbusId !== "/etc/machine-id" ? ["--ro-bind", machineId, dbusId] : []), "--die-with-parent"];
    const child = spawn("/usr/bin/bwrap", [...jail, "/usr/bin/dbus-run-session", "--", "bash", inner, this.binary, this.run], { detached: true, stdio: ["ignore", fd, fd], env });
    child.unref();
    writeFileSync(path.join(this.run, "session.pid"), String(child.pid));
    return child.pid!;
  }

  // ── macOS and Windows: no jail; the launcher runs in the person's session with this install's own HOME ──

  /** The keychain file this install's Stella keeps "Stella Safe Storage" in (macOS, STELLA_RUNE_KEYCHAIN). */
  get keychain() { return path.join(this.home, "test.keychain-db"); }
  /** The launcher process start() made (PID and birth time: a PID alone may be reused). */
  private launcherProc: Proc | null = null;
  private firstStartAt = 0;

  /** A keychain of this install's own, by path (never the login keychain, never the search list), unlocked and set to
   *  stay unlocked: a locked one would put a SecurityAgent password prompt on the person's screen. */
  private prepareKeychain() {
    const env = { ...process.env, HOME: this.home };
    if (!existsSync(this.keychain)) must("security", ["create-keychain", "-p", "", this.keychain], { env });
    must("security", ["unlock-keychain", "-p", "", this.keychain], { env });
    must("security", ["set-keychain-settings", this.keychain], { env });
  }

  /** The launcher's environment: this install's HOME and root, a launcher key file instead of the OS key store, the
   *  control port, and (Windows) the system's own settings with every per-user folder under HOME. Nothing of the
   *  computer's own Stella or of the shell running this script. */
  private nativeEnv(extra: Record<string, string>): Record<string, string> {
    const bin = path.join(this.run, "bin");
    const common: Record<string, string> = {
      HOME: this.home,
      STELLA_LAUNCHER_ROOT: this.root,
      STELLA_LAUNCHER_KEY_FILE: path.join(this.root, "launcher.key"),
      STELLA_RUNE_CTL_PORT: String(this.o.ctlPort),
      ...(this.o.bootstrapUrl ? { RV_BOOTSTRAP_URL: this.o.bootstrapUrl } : {}),
    };
    if (MAC) {
      const tmp = path.join(this.home, "tmp");
      mkdirSync(tmp, { recursive: true });
      return {
        ...common,
        USER: process.env.USER ?? "stella", LOGNAME: process.env.LOGNAME ?? process.env.USER ?? "stella", LANG: "en_US.UTF-8", TMPDIR: tmp,
        PATH: `${this.o.bootstrapUrl ? `${bin}:` : ""}/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        STELLA_RUNE_KEYCHAIN: this.keychain,
        ...this.o.env, ...extra,
      };
    }
    const sys = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
    const local = path.join(this.home, "AppData", "Local");
    const roaming = path.join(this.home, "AppData", "Roaming");
    const temp = path.join(local, "Temp");
    for (const d of [local, roaming, temp]) mkdirSync(d, { recursive: true });
    const KEEP = /^(SystemDrive|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|ProgramData|CommonProgramFiles|CommonProgramFiles\(x86\)|CommonProgramW6432|PROCESSOR_[A-Z_]+|NUMBER_OF_PROCESSORS|OS|COMPUTERNAME|USERNAME|USERDOMAIN|PUBLIC|ALLUSERSPROFILE|DriverData|PATHEXT|COMSPEC)$/i;
    const kept = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && KEEP.test(e[0])));
    const host = Object.entries(hostFreeEnv()).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
    const system = [path.join(sys, "System32"), sys, path.join(sys, "System32", "Wbem"), path.join(sys, "System32", "WindowsPowerShell", "v1.0"), path.join(sys, "System32", "OpenSSH")];
    const Path = [...new Set([...(this.o.bootstrapUrl ? [bin] : []), ...system, ...host.split(";").filter(Boolean)])].join(";");
    return {
      ...kept,
      ...common,
      USERPROFILE: this.home, SystemRoot: sys, WINDIR: sys, COMSPEC: process.env.COMSPEC || path.join(sys, "System32", "cmd.exe"),
      PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.MSC", TEMP: temp, TMP: temp, APPDATA: roaming, LOCALAPPDATA: local, Path,
      ...this.o.env, ...extra,
    };
  }

  /** What startNative runs. Windows: Rust's Command::new("curl.exe") looks in the launcher's own folder, then System32,
   *  and only then Path, so System32's curl.exe would answer the bootstrap and the wrapper on Path is never used. The
   *  install's launcher therefore runs from a copy beside the wrapper (<run>\bin\Stella.exe): the same file, nothing set
   *  for it, only where a person might have saved it. */
  private nativeBinary() {
    if (!WIN || !this.o.bootstrapUrl) return this.binary;
    const copy = path.join(this.run, "bin", path.basename(this.binary));
    if (!existsSync(copy) || statSync(copy).size !== statSync(this.binary).size || statSync(copy).mtimeMs < statSync(this.binary).mtimeMs) copyFileSync(this.binary, copy);
    return copy;
  }

  private startNative(extra: Record<string, string>) {
    if (MAC) this.prepareKeychain();
    if (this.o.bootstrapUrl) bootstrapWrapper(path.join(this.run, "bin"), path.dirname(this.dir));
    const exitFile = path.join(this.run, "launcher.exit");
    rmSync(exitFile, { force: true });
    const fd = openSync(path.join(this.run, `out-${this.starts}.log`), "a");
    const binary = this.nativeBinary();
    const child = spawn(binary, [], { detached: true, stdio: ["ignore", fd, fd], env: this.nativeEnv(extra), cwd: this.home });
    const pid = child.pid ?? 0;
    if (!pid) throw new Error(`${this.dir}: ${binary} didn't start`);
    // Only while this child is still the launcher start() made: an earlier start's exit, reported after the next start
    // cleared launcher.exit, would otherwise mark the new launcher as exited.
    child.on("exit", (code, signal) => { if (this.launcherProc?.pid !== pid) return; try { writeFileSync(exitFile, String(code ?? (signal ? 128 : 1))); } catch {} });
    child.unref();
    writeFileSync(path.join(this.run, "launcher.pid"), String(pid));
    this.launcherProc = processTable().get(pid) ?? { pid, ppid: process.pid, born: Date.now(), command: binary };
    this.firstStartAt ||= Date.now();
    return pid;
  }

  /** macOS and Windows: what this install runs now: the launcher start() made and its descendants, and any process
   *  (not this script's own ancestry, not the computer's installed Stella) that names this install's root or, on
   *  macOS, holds files under it (an engine the launcher relaunched outside its tree). */
  private ownedProcs(): Proc[] {
    const table = processTable();
    const isProtected = protectedFrom(table);
    const out = new Map<number, Proc>();
    const add = (p: Proc) => {
      if (out.has(p.pid) || isProtected(p)) return;
      out.set(p.pid, p);
      for (const d of descendants(p, table)) out.set(d.pid, d);
    };
    if (this.launcherProc && same(table, this.launcherProc)) add(table.get(this.launcherProc.pid)!);
    for (const p of table.values()) if (p.pid !== process.pid && mentions(p, this.root)) add(p);
    if (MAC && this.firstStartAt) {
      const recent = [...table.values()].filter((p) => !out.has(p.pid) && !isProtected(p) && p.born >= this.firstStartAt - 2000 && /stella|bun/i.test(p.command));
      for (const p of holdingFilesUnder(this.root, recent)) add(p);
    }
    return [...out.values()];
  }

  /** Whether the jailed session (bwrap) started last is still running. */
  sessionAlive() {
    if (!LINUX) return this.launcherAlive();
    try { const p = Number(readFileSync(path.join(this.run, "session.pid"), "utf8")); return p > 0 && alive(p); } catch { return true; }
  }

  launcherPid() {
    try { return Number(readFileSync(path.join(this.run, "launcher.pid"), "utf8")); } catch { return 0; }
  }
  /** Running: the launcher started is alive, or (after it handed over to a launcher on trial and exited) a launcher
   *  still holds this install's lock; inner.sh keeps the session up for as long. */
  launcherAlive() {
    if (existsSync(path.join(this.run, "launcher.exit"))) return false;
    if (!LINUX) return Boolean(this.launcherProc && same(processTable(), this.launcherProc));
    const p = this.launcherPid();
    return (p > 0 && alive(p)) || this.lockHeld();
  }
  /** Whether a process holds <root>/launcher.lock (read from /proc/locks, so looking never takes the lock itself). */
  lockHeld() {
    // No /proc/locks on macOS and Windows: there the launcher start() made is followed by its process (launcherAlive).
    if (!LINUX) return false;
    let ino: number;
    try { ino = statSync(path.join(this.root, "launcher.lock")).ino; } catch { return false; }
    try { return readFileSync("/proc/locks", "utf8").split("\n").some((l) => / FLOCK /.test(l) && l.includes(`:${ino} `)); } catch { return false; }
  }
  exitCode() { try { return Number(readFileSync(path.join(this.run, "launcher.exit"), "utf8")); } catch { return null; } }

  /** Every process of this install still running (Linux: found by its private HOME; elsewhere ownedProcs). */
  pids() { return LINUX ? pidsWithEnv("HOME", this.home) : this.ownedProcs().map((p) => p.pid); }

  /** The engine the launcher supervises: a stella-engine whose parent is a stella-launcher of this install (the one
   *  started, or the one it handed over to). */
  enginePid(): number {
    if (!LINUX) {
      const procs = this.ownedProcs();
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      return procs.find((p) => /stella-engine/i.test(p.command) && /stella-launcher|StellaLauncher|Stella\.exe/i.test(byPid.get(p.ppid)?.command ?? ""))?.pid ?? 0;
    }
    for (const pid of this.pids()) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const ppid = Number(stat.split(") ")[1]!.split(" ")[1]);
        const exe = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] ?? "";
        const parent = readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0")[0] ?? "";
        if (/stella-engine/.test(exe) && /stella-launcher/.test(parent)) return pid;
      } catch {}
    }
    return 0;
  }

  logSize() { try { return statSync(this.launcherLog).size; } catch { return 0; } }
  logSince(offset: number) {
    try { return readFileSync(this.launcherLog).subarray(offset).toString("utf8"); } catch { return ""; }
  }

  /** Waits for a launcher log line (after `offset`) matching `re`; fails early on any of `fail`; calls `each` every pass. */
  async waitLog(re: RegExp, timeoutMs: number, offset = 0, fail: RegExp[] = [], each?: () => void): Promise<{ ok: boolean; line?: string; why?: string }> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      each?.();
      const text = this.logSince(offset);
      const hit = text.split("\n").find((l) => re.test(l));
      if (hit) return { ok: true, line: hit };
      for (const f of fail) {
        const bad = text.split("\n").find((l) => f.test(l));
        if (bad) return { ok: false, why: bad };
      }
      if (!this.launcherAlive() && this.starts > 0 && existsSync(path.join(this.run, "launcher.exit"))) return { ok: false, why: `launcher exited (${this.exitCode()})` };
      if (this.starts > 0 && !this.sessionAlive() && !this.lockHeld()) {
        const out = (() => { try { return readFileSync(path.join(this.run, `out-${this.starts}.log`), "utf8").trim().split("\n").slice(-3).join(" | "); } catch { return ""; } })();
        return { ok: false, why: `the install's session ended${out ? `: ${out}` : ""}` };
      }
      await sleep(1000);
    }
    return { ok: false, why: `no line matching ${re} within ${Math.round(timeoutMs / 1000)}s` };
  }

  // ── control port ──
  async els(): Promise<El[]> {
    try {
      const r = await fetch(`${this.ctl}/control/elements`, { signal: AbortSignal.timeout(20_000) });
      return (await r.json()) as El[];
    } catch {
      return [];
    }
  }
  async post(p: string, body: unknown) {
    try {
      const r = await fetch(`${this.ctl}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      return await r.text();
    } catch (e) {
      return `error: ${e}`;
    }
  }
  texts(e: El[]) { return e.filter((x) => x.role === "text" && x.text).map((x) => x.text!); }
  async shot(file: string) {
    // Taken into the install's own run folder (the Linux jail hides /home, where proof folders live), then copied out.
    const inside = path.join(this.run, `shot-${Date.now()}.png`);
    try { await fetch(`${this.ctl}/control/screenshot?path=${encodeURIComponent(inside)}`, { signal: AbortSignal.timeout(30_000) }); } catch {}
    if (!existsSync(inside)) return undefined;
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(inside, file);
    return file;
  }
  async waitCtl(timeoutMs: number) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const e = await this.els();
      if (e.length) return true;
      await sleep(1000);
    }
    return false;
  }
  /** Taps "Start chatting" on a fresh install's welcome, if it is there. */
  async onboard() {
    for (let i = 0; i < 20; i++) {
      const e = await this.els();
      const b = e.find((x) => x.role === "button" && x.label === "Start chatting");
      if (b) {
        await this.post("/control/input", { events: [{ type: "tap", key: b.key }] });
        await sleep(3000);
        return "tapped Start chatting";
      }
      if (e.some((x) => x.role === "textbox" && x.key.startsWith("composer-input"))) return "no onboarding";
      await sleep(1500);
    }
    return "no composer";
  }
  /** Sends `prompt` in the open chat and waits for an assistant reply that is exactly "ok".
   *  `stopIf`: ends the wait early (a refusal the caller can see in the app's logs).
   *  `withoutChanges`: the install just fell back to a clean release, so a reply that tells the person their own changes
   *  aren't in what runs counts too (Stella says that first, with or without the "ok"). */
  async turn(prompt: string, timeoutMs = 150_000, stopIf?: () => boolean, withoutChanges = false): Promise<{ ok: boolean; secs?: number; reply?: string; why?: string; tail?: string[] }> {
    let e: El[] = [];
    let box: El | undefined;
    for (let i = 0; i < 40 && !box; i++) {
      e = await this.els();
      box = e.find((x) => x.role === "textbox" && x.key.startsWith("composer-input"));
      if (!box) await sleep(1500);
    }
    if (!box) return { ok: false, why: "no composer", tail: this.texts(e).slice(-10) };
    const typed = await this.post("/control/input", { events: [{ type: "tap", key: box.key }, { type: "type", text: prompt, every: 0 }] });
    await sleep(1500 + prompt.length * 15);
    e = await this.els();
    const send = e.find((x) => x.role === "button" && x.label === "Send");
    if (!send) return { ok: false, why: "no Send button", tail: this.texts(e).slice(-10) };
    const t0 = Date.now();
    const sent = await this.post("/control/input", { events: [{ type: "tap", key: send.key }] });
    const failed = async (r: { ok: false; why: string; tail?: string[] }) => {
      // What the window held when the turn failed: its elements, the keys the turn pressed and what the presses said.
      const stamp = Date.now();
      try { writeFileSync(path.join(this.run, `turn-fail-${stamp}.json`), JSON.stringify({ why: r.why, box: box!.key, send: send.key, typed, sent, elements: await this.els() }, null, 1)); } catch {}
      await this.shot(path.join(this.run, `turn-fail-${stamp}.png`));
      const hold = Number(process.env.RV_HOLD_ON_FAIL_MS ?? 0);
      if (hold > 0) { console.log(`${this.dir}: turn failed, holding ${hold} ms (ctl ${this.ctl})`); await sleep(hold); }
      return r;
    };
    while (Date.now() - t0 < timeoutMs) {
      await sleep(2000);
      const t = this.texts(await this.els());
      const at = t.lastIndexOf(prompt);
      if (at >= 0) {
        const after = t.slice(at + 1, at + 4).map((s) => s.trim());
        const ok = after.find((s) => /^ok\b/i.test(s) || (withoutChanges && /\b(your|those) (own )?changes\b/i.test(s)));
        if (ok) return { ok: true, secs: (Date.now() - t0) / 1000, reply: ok };
        const bad = after.find((s) => /couldn.t|could not|went wrong|error|failed|try again|newer version/i.test(s));
        if (bad && Date.now() - t0 > 20_000) return await failed({ ok: false, why: `reply: ${bad}`, tail: t.slice(-8) });
      }
      if (stopIf?.() && Date.now() - t0 > 10_000) return { ok: false, why: "stopped early: the app logged a refusal", tail: t.slice(-8) };
    }
    return await failed({ ok: false, why: `no "ok" reply within ${Math.round(timeoutMs / 1000)}s`, tail: this.texts(await this.els()).slice(-10) });
  }
  /** Whether the open chat shows `marker` (a prompt sent earlier), i.e. that chat is the one on screen. */
  async shows(marker: string) { return this.texts(await this.els()).some((t) => t.includes(marker)); }

  /** Quits like a person (the app's own quit through the control port), then stops whatever is left by exact PID. */
  async stop(graceMs = 30_000) {
    if (this.launcherAlive()) {
      try { await fetch(`${this.ctl}/quit`, { method: "POST", signal: AbortSignal.timeout(10_000) }); } catch {}
      const end = Date.now() + graceMs;
      let asked = false;
      while (Date.now() < end && this.launcherAlive()) {
        // The host's own quit too, when the window's didn't end it.
        if (!asked && Date.now() > end - graceMs + 5000) {
          asked = true;
          try { await fetch(`${this.ctl}/eval`, { method: "POST", body: "platform.app.quit()", signal: AbortSignal.timeout(10_000) }); } catch {}
        }
        await sleep(500);
      }
    }
    this.kill("SIGTERM");
    for (let i = 0; i < 20 && this.pids().length; i++) await sleep(500);
    this.kill("SIGKILL");
  }
  kill(sig: NodeJS.Signals) {
    if (!LINUX) {
      // Only processes ownedProcs found (never protected), each signalled while its PID still has its birth time.
      const procs = this.ownedProcs();
      const table = processTable();
      for (const p of procs) {
        if (!same(table, p)) continue;
        // Each of its processes by its own PID (not /T: Windows' parent links outlive a dead parent, ids are reused).
        if (WIN) sh("taskkill", ["/PID", String(p.pid), "/F"], { timeoutMs: 30_000 });
        else try { process.kill(p.pid, sig); } catch {}
      }
      return;
    }
    for (const pid of this.pids()) try { process.kill(pid, sig); } catch {}
    try { const s = Number(readFileSync(path.join(this.run, "session.pid"), "utf8")); if (s > 0 && alive(s)) process.kill(s, sig); } catch {}
  }

  git(args: string[], opts: { env?: NodeJS.ProcessEnv } = {}) {
    return sh("git", ["-C", this.app, ...args], { env: { ...process.env, ...opts.env } });
  }
  head() { return this.git(["rev-parse", "HEAD"]).stdout.trim(); }
  /** <root>/slots.json (#105: which finished build the supervisor starts), or null. */
  slots(): { mode: string; active: string; activePath: string; knownGood: string | null; knownGoodPath: string | null; baseRelease: string | null; baseReleasePath: string | null; customFallbackFrom?: string | null } | null {
    try { return JSON.parse(readFileSync(path.join(this.root, "slots.json"), "utf8")); } catch { return null; }
  }
  /** The version this install starts: slots.json's active one when it has slots.json, else its checkout's HEAD. */
  running() { return this.slots()?.active ?? this.head(); }
  knownGood() { return this.git(["rev-parse", "--verify", "--quiet", "refs/stella/known-good^{commit}"]).stdout.trim(); }
}

function symlinkSafe(target: string, at: string) {
  require("node:fs").symlinkSync(target, at);
}