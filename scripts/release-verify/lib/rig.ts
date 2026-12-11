// The Linux rig: a private headless Wayland display, and launcher installs that each run in their own folder with their
// own HOME, D-Bus session, keyring and control port, started and stopped like a person would (the launcher binary, then
// the app's own quit). Nothing here touches the user's own Stella, ~/.stella or session: every process the rig starts is
// found again by the install's private HOME in its environment and stopped by that exact PID.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "../../..");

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

/** PIDs whose environment holds exactly `KEY=value` (our own processes only: /proc/<pid>/environ of others is unreadable). */
export function pidsWithEnv(key: string, value: string): number[] {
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
  if (env.PATH) env.PATH = env.PATH.split(":").filter((dir) => !/[/\\]\.stella[/\\]shell-shims\/?$/.test(dir)).join(":");
  return env;
};

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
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

export type Display = { pid: number; socket: string; runtime: string };

/** A private headless sway (wlroots headless backend, pixman), like session.ts gives test copies. */
export async function startDisplay(work: string): Promise<Display> {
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
  return { pid: child.pid!, socket, runtime };
}

export function stopDisplay(d: Display | undefined) {
  if (!d) return;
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
};

/**
 * The launcher asks the backend's public bootstrap which app bundle a fresh install gets, with curl from PATH
 * (bootstrap_access in launcher/linux/stella-launcher.c). This curl, first on the install's PATH, sends only that one
 * request to RV_BOOTSTRAP_URL and passes every other call (downloads, the app's own uses) to the real curl unchanged.
 */
function bootstrapWrapper(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "curl"), CURL_WRAPPER, { mode: 0o755 });
}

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
    : path.join(os.homedir(), ".local/state/stella-release-verify/identity"),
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

export function readGateIdentity(): IdentityManifest | null {
  if (gateIdentity.off) return null;
  try { return JSON.parse(readFileSync(path.join(gateIdentity.dir, "identity.json"), "utf8")) as IdentityManifest; } catch { return null; }
}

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
      copyFileSync(path.join(gateIdentity.dir, "machine-id"), path.join(this.dir, "machine-id"));
      const keyrings = path.join(this.home, ".local/share/keyrings");
      mkdirSync(keyrings, { recursive: true, mode: 0o700 });
      cpSync(path.join(gateIdentity.dir, "keyrings"), keyrings, { recursive: true });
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
      copyFileSync(path.join(gateIdentity.dir, "data", rel), path.join(this.data, rel));
    }
  }

  /** Whether the app is still on the gate identity's device key (a refusal then means its trial is used up). */
  usesGateIdentity() {
    const id = (file: string) => { try { return (JSON.parse(readFileSync(file, "utf8")) as { deviceId?: string }).deviceId ?? ""; } catch { return ""; } };
    const mine = deviceFiles(this.data).find((f) => path.basename(f) === "device.json");
    const kept = readGateIdentity()?.files.find((f) => path.basename(f) === "device.json");
    return Boolean(this.seeded && mine && kept && id(path.join(this.data, mine)) === id(path.join(gateIdentity.dir, "data", kept)) && id(path.join(this.data, mine)));
  }

  /** Keeps this install's identity as the gate's, when there is none yet (call after Starter answered it). */
  captureIdentity() {
    if (gateIdentity.off || readGateIdentity() || this.seeded) return false;
    const files = deviceFiles(this.data);
    const keyrings = path.join(this.home, ".local/share/keyrings");
    if (!files.some((f) => path.basename(f) === "device.json") || !existsSync(keyrings) || !existsSync(path.join(this.dir, "machine-id"))) return false;
    const tmp = `${gateIdentity.dir}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      copyFileSync(path.join(this.dir, "machine-id"), path.join(tmp, "machine-id"));
      cpSync(keyrings, path.join(tmp, "keyrings"), { recursive: true });
      for (const rel of files) {
        mkdirSync(path.dirname(path.join(tmp, "data", rel)), { recursive: true, mode: 0o700 });
        copyFileSync(path.join(this.data, rel), path.join(tmp, "data", rel));
      }
      writeFileSync(path.join(tmp, "identity.json"), JSON.stringify({ capturedAt: now(), from: this.dir, files } satisfies IdentityManifest, null, 1));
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
    const rt = path.join(this.run, `rt-${this.starts}`);
    rmSync(rt, { recursive: true, force: true });
    mkdirSync(rt, { recursive: true, mode: 0o700 });
    const vk = ["lvp_icd.json", `lvp_icd.${os.machine()}.json`].map((n) => path.join("/usr/share/vulkan/icd.d", n)).find(existsSync);
    const env: Record<string, string> = {
      HOME: this.home, USER: "stella", LANG: "C.UTF-8", PATH: `${this.o.bootstrapUrl ? `${path.join(this.run, "bin")}:` : ""}/usr/local/bin:/usr/bin:/bin`,
      ...(this.o.bootstrapUrl ? { RV_BOOTSTRAP_URL: this.o.bootstrapUrl } : {}),
      XDG_RUNTIME_DIR: rt, WAYLAND_DISPLAY: this.o.display.socket, XDG_SESSION_TYPE: "wayland",
      XDG_CONFIG_HOME: path.join(this.home, ".config"), XDG_DATA_HOME: path.join(this.home, ".local/share"), XDG_CACHE_HOME: path.join(this.home, ".cache"),
      STELLA_LAUNCHER_ROOT: this.root, STELLA_RUNE_CTL_PORT: String(this.o.ctlPort),
      ...(vk ? { VK_ICD_FILENAMES: vk } : {}),
      ...this.o.env, ...extra,
    };
    try { symlinkSafe(this.o.display.socket, path.join(rt, "wayland-0")); } catch {}
    if (this.o.bootstrapUrl) bootstrapWrapper(path.join(this.run, "bin"));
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
    const jail = ["--dev-bind", "/", "/", "--tmpfs", "/home", "--tmpfs", "/run/user", "--ro-bind", machineId, "/etc/machine-id", ...(dbusId && dbusId !== "/etc/machine-id" ? ["--ro-bind", machineId, dbusId] : []), "--die-with-parent"];
    const child = spawn("/usr/bin/bwrap", [...jail, "/usr/bin/dbus-run-session", "--", "bash", inner, this.binary, this.run], { detached: true, stdio: ["ignore", fd, fd], env });
    child.unref();
    writeFileSync(path.join(this.run, "session.pid"), String(child.pid));
    return child.pid!;
  }

  /** Whether the jailed session (bwrap) started last is still running. */
  sessionAlive() {
    try { const p = Number(readFileSync(path.join(this.run, "session.pid"), "utf8")); return p > 0 && alive(p); } catch { return true; }
  }

  launcherPid() {
    try { return Number(readFileSync(path.join(this.run, "launcher.pid"), "utf8")); } catch { return 0; }
  }
  /** Running: the launcher started is alive, or (after it handed over to a launcher on trial and exited) a launcher
   *  still holds this install's lock; inner.sh keeps the session up for as long. */
  launcherAlive() {
    if (existsSync(path.join(this.run, "launcher.exit"))) return false;
    const p = this.launcherPid();
    return (p > 0 && alive(p)) || this.lockHeld();
  }
  /** Whether a process holds <root>/launcher.lock (read from /proc/locks, so looking never takes the lock itself). */
  lockHeld() {
    let ino: number;
    try { ino = statSync(path.join(this.root, "launcher.lock")).ino; } catch { return false; }
    try { return readFileSync("/proc/locks", "utf8").split("\n").some((l) => / FLOCK /.test(l) && l.includes(`:${ino} `)); } catch { return false; }
  }
  exitCode() { try { return Number(readFileSync(path.join(this.run, "launcher.exit"), "utf8")); } catch { return null; } }

  /** Every process of this install still running (found by its private HOME). */
  pids() { return pidsWithEnv("HOME", this.home); }

  /** The engine the launcher supervises: a stella-engine whose parent is a stella-launcher of this install (the one
   *  started, or the one it handed over to). */
  enginePid(): number {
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

  /** Waits for a launcher log line (after `offset`) matching `re`; fails early on any of `fail`. */
  async waitLog(re: RegExp, timeoutMs: number, offset = 0, fail: RegExp[] = []): Promise<{ ok: boolean; line?: string; why?: string }> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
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
    try { await fetch(`${this.ctl}/control/screenshot?path=${encodeURIComponent(file)}`, { signal: AbortSignal.timeout(30_000) }); } catch {}
    return existsSync(file) ? file : undefined;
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
  /** Sends `prompt` in the open chat and waits for an assistant reply that is exactly "ok". */
  /** `stopIf`: ends the wait early (a refusal the caller can see in the app's logs). */
  async turn(prompt: string, timeoutMs = 150_000, stopIf?: () => boolean): Promise<{ ok: boolean; secs?: number; reply?: string; why?: string; tail?: string[] }> {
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
        const ok = after.find((s) => /^ok\.?$/i.test(s));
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
      while (Date.now() < end && this.launcherAlive()) await sleep(500);
    }
    this.kill("SIGTERM");
    for (let i = 0; i < 20 && this.pids().length; i++) await sleep(500);
    this.kill("SIGKILL");
  }
  kill(sig: NodeJS.Signals) {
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