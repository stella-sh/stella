import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isLowMemoryWindowsDevice } from "@stella/node-shared/shared/resource-profile";
import { engine, onEngine, warnOnce } from "./engine";
import { ProcessSingleton } from "./process-singleton";
import { attachHostScopeToEmitter, runAsKernel } from "../kernel/host-scope";
import { noteSharedExeStale } from "../services/shared-exe";
import { bunExecutable, launcherRoot } from "@stella/node-shared/shared/bun-executable";
import { engineNative, enginePid } from "@stella/node-shared/shared/engine-native";

const home = os.homedir();

const appDataDir = () => {
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support");
  if (process.platform === "win32") return process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  return process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
};

const xdgUserDir = (name: string, fallback: string) => {
  if (process.platform !== "linux") return path.join(home, fallback);
  try {
    const conf = readFileSync(path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "user-dirs.dirs"), "utf8");
    const m = conf.match(new RegExp(`^XDG_${name}_DIR="([^"]+)"`, "m"));
    if (m) return m[1]!.replace("$HOME", home);
  } catch {}
  return path.join(home, fallback);
};

export type PreventableEvent = { preventDefault(): void; defaultPrevented: boolean };
export const preventable = (): PreventableEvent => {
  const e: PreventableEvent = { defaultPrevented: false, preventDefault() { e.defaultPrevented = true; } };
  return e;
};

export type AppHooks = {
  exit(code: number): void;
  focus?(): void;
};

class App extends EventEmitter {
  readonly isPackaged = false;
  readonly dock = process.platform === "darwin"
    ? { show: async () => {}, hide: () => {}, isVisible: () => true, setBadge: (label: string) => this.showBadge(label), getBadge: () => this.badgeLabel, bounce: () => 0, cancelBounce: () => {}, setIcon: () => {}, setMenu: () => {}, getMenu: () => null, downloadFinished: () => {} }
    : undefined;
  applicationMenu: unknown = null;
  badgeCount = 0;
  private badgeLabel = "";
  hooks: AppHooks = { exit: (code) => process.exit(code) };
  private name = "Stella";
  private readonly paths = new Map<string, string>();
  private ready = false;
  private readonly readyWaiters: Array<() => void> = [];
  private quitting = false;
  private relaunchRequest: { args?: string[]; execPath?: string } | null = null;
  private lockServer: net.Server | null = null;
  singleInstanceHolder: "answered" | "silent" | null = null;
  private singleton: ProcessSingleton | null = null;
  private appPath = process.cwd();
  private version = "0.0.0";

  constructor() {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
  }

  configure(options: { appPath: string; version?: string; name?: string }) {
    this.appPath = options.appPath;
    if (options.version) this.version = options.version;
    if (options.name) this.name = options.name;
  }

  getName() { return this.name; }
  setName(name: string) { this.name = name; }
  getVersion() { return this.version; }
  getAppPath() { return this.appPath; }

  getPath(name: string): string {
    const set = this.paths.get(name);
    if (set) return set;
    switch (name) {
      case "home": return home;
      case "appData": return appDataDir();
      case "userData":
      case "sessionData": return path.join(appDataDir(), this.name);
      case "temp": return os.tmpdir();
      case "exe": return process.execPath;
      case "module": return process.execPath;
      case "desktop": return xdgUserDir("DESKTOP", "Desktop");
      case "documents": return xdgUserDir("DOCUMENTS", "Documents");
      case "downloads": return xdgUserDir("DOWNLOAD", "Downloads");
      case "music": return xdgUserDir("MUSIC", "Music");
      case "pictures": return xdgUserDir("PICTURES", "Pictures");
      case "videos": return xdgUserDir("VIDEOS", "Videos");
      case "recent": return path.join(appDataDir(), "Microsoft", "Windows", "Recent");
      case "logs": return process.platform === "darwin" ? path.join(home, "Library", "Logs", this.name) : path.join(this.getPath("userData"), "logs");
      case "crashDumps": return path.join(this.getPath("userData"), "Crashpad");
      case "assets": return this.appPath;
      default: throw new Error(`Failed to get '${name}' path`);
    }
  }

  setPath(name: string, value: string) {
    this.paths.set(name, value);
    // WebView2 keeps its pages' storage under userData. The engine holds WebView2 (its hidden
    // warm-up included) until main settles userData here, then fixes that folder for the process,
    // so a launcher's isolated root (STELLA_LAUNCHER_USER_DATA_DIR) never shares pages' data with
    // another profile. Low-memory Windows devices skip the warm-up: WebView2's browser and
    // renderer start with the first page instead.
    if (name === "userData" && process.platform === "win32") {
      void engine()
        ?.webview.dataDir(path.join(value, "WebView2"), { prewarm: !isLowMemoryWindowsDevice() })
        .catch((error) => console.error(`[host] WebView2 data folder refused: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  isReady() { return this.ready; }
  whenReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  markReady() {
    if (this.ready) return;
    this.ready = true;
    this.emit("will-finish-launching");
    this.emit("ready", {}, {});
    for (const resolve of this.readyWaiters.splice(0)) resolve();
  }

  /** Whether a quit got past before-quit and will-quit (or `exit` was called): the process is on its way out. */
  isQuitting() { return this.quitting; }

  quit() {
    if (this.quitting) return;
    const before = preventable();
    this.emit("before-quit", before);
    if (before.defaultPrevented) return;
    const will = preventable();
    this.emit("will-quit", will);
    if (will.defaultPrevented) return;
    this.quitting = true;
    this.emit("quit", {}, 0);
    this.exit(0);
  }

  exit(code = 0) {
    this.quitting = true;
    this.releaseSingleInstanceLock();
    noteSharedExeStale();
    if (this.relaunchRequest) this.spawnRelaunch(this.relaunchRequest);
    this.hooks.exit(code);
  }

  relaunch(options: { args?: string[]; execPath?: string } = {}) {
    this.relaunchRequest = options;
  }

  private spawnRelaunch(options: { args?: string[]; execPath?: string }) {
    const execPath = options.execPath ?? process.env.STELLA_RUNE_ENGINE_EXE;
    if (!execPath) {
      warnOnce("relaunch", "app.relaunch without STELLA_RUNE_ENGINE_EXE: the launcher restarts Stella");
      return;
    }
    const child = spawn(execPath, options.args ?? process.argv.slice(2), { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  }

  focus(_options?: unknown) { this.hooks.focus?.(); }

  requestSingleInstanceLock(additionalData?: unknown): boolean {
    if (this.singleton?.held || this.lockServer) return true;
    const userData = this.getPath("userData");
    mkdirSync(userData, { recursive: true });
    if (process.platform !== "win32") {
      const singleton = new ProcessSingleton(userData, (m) => {
        this.emit("second-instance", preventable(), m.argv, m.cwd, m.data);
        return true;
      });
      if (!singleton.acquire(process.argv, process.cwd(), additionalData, enginePid())) return false;
      this.singleton = singleton;
      return true;
    }
    const lockPath = `\\\\.\\pipe\\stella-rune-${createHash("sha256").update(path.resolve(userData).toLowerCase()).digest("hex").slice(0, 40)}`;
    const message = JSON.stringify({ argv: process.argv, cwd: process.cwd(), data: additionalData ?? null });
    // The holder answers "ACK" once it has taken the message (exit 0). A holder that accepts the
    // connection but never answers (stuck, or a host whose engine is gone) is exit 2: this
    // instance can't start either, and says so (bootstrap reports it to the launcher).
    // Atomic in-process probe: FILE_FLAG_FIRST_PIPE_INSTANCE succeeds iff no other instance
    // owns this pipe (zero GetLastError dependency, zero timeout, zero connection to a live server).
    const native = engineNative();
    let pipeAbsent = native?.net.carries?.(lockPath) === true;
    if (!pipeAbsent && native) {
      try {
        pipeAbsent = native.platform.firstPipeInstance(lockPath);
      } catch {}
    } else if (!pipeAbsent) {
      try {
        const ffi = require("bun:ffi") as {
          dlopen: (p: string, s: Record<string, { args: string[]; returns: string }>) => { symbols: Record<string, (...a: unknown[]) => bigint | number> };
          ptr: (b: ArrayBufferView) => number;
        };
        const k32 = ffi.dlopen("kernel32.dll", {
          CreateNamedPipeW: { args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"], returns: "i64" },
          CloseHandle: { args: ["i64"], returns: "i32" },
        });
        const wideName = Buffer.from(`${lockPath}\0`, "utf16le");
        const PIPE_ACCESS_DUPLEX = 0x3;
        const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000;
        const h = k32.symbols.CreateNamedPipeW!(ffi.ptr(wideName), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE, 0, 1, 0, 0, 0, 0) as bigint;
        if (h !== -1n && h !== 0n) {
          k32.symbols.CloseHandle!(h);
          pipeAbsent = true;
        }
      } catch {}
    }
    if (!pipeAbsent) {
      let answer: number | null;
      if (native) {
        const r = native.net.requestSync(lockPath, `${message}\n`, 4000, "ACK");
        answer = !r.connected ? 1 : new TextDecoder().decode(r.reply).includes("ACK") ? 0 : 2;
      } else {
        const probe = Bun.spawnSync([bunExecutable(), "-e", `
          let connected = false, got = "";
          const s = require("node:net").connect(${JSON.stringify(lockPath)});
          s.setEncoding("utf8");
          s.on("connect", () => { connected = true; s.write(${JSON.stringify(`${message}\n`)}); });
          s.on("data", (d) => { got += d; if (got.includes("ACK")) process.exit(0); });
          s.on("error", () => process.exit(connected ? 2 : 1));
          s.on("close", () => process.exit(connected ? 2 : 1));
          setTimeout(() => process.exit(connected ? 2 : 1), 4000);
        `], { stdout: "ignore", stderr: "ignore", env: process.env });
        answer = probe.exitCode;
      }
      if (answer === 0 || answer === 2) {
        this.singleInstanceHolder = answer === 0 ? "answered" : "silent";
        return false;
      }
    }
    const server = net.createServer((socket) => {
      let body = "";
      let taken = false;
      socket.setEncoding("utf8");
      const take = () => {
        if (taken) return;
        taken = true;
        try {
          const parsed = JSON.parse(body.split("\n")[0]!) as { argv: string[]; cwd: string; data: unknown };
          this.emit("second-instance", preventable(), parsed.argv, parsed.cwd, parsed.data);
        } catch {}
        socket.end("ACK\n");
      };
      socket.on("data", (chunk) => {
        body += chunk;
        if (body.includes("\n")) take();
      });
      socket.on("end", take);
      socket.on("error", () => {});
    });
    server.on("error", (error) => console.error("[app] single-instance listener failed:", error));
    server.listen(lockPath);
    server.unref();
    this.lockServer = server;
    return true;
  }


  releaseSingleInstanceLock() {
    this.singleton?.release();
    this.singleton = null;
    this.lockServer?.close();
    this.lockServer = null;
  }

  setAppUserModelId(id: string) {
    if (process.platform !== "win32") return;
    void engine()?.app.setAppUserModelId(id).catch((error: Error) => warnOnce("app.setAppUserModelId", `engine app.setAppUserModelId failed: ${error.message}`));
  }
  /** Electron registers its own COM toast activator under this class; the engine serves the class Stella.lnk names. */
  setBadgeCount(count?: number) {
    this.badgeCount = Math.max(0, Math.floor(count ?? 0));
    this.showBadge(this.badgeCount > 0 ? String(this.badgeCount) : "", this.badgeCount);
    return true;
  }

  showBadge(label: string, count?: number, description?: string) {
    this.badgeLabel = label;
    void engine()?.app.setBadge(label || null, count, description).catch((error: Error) => warnOnce("app.setBadge", `engine app.setBadge failed: ${error.message}`));
  }

  /** The account record a last frame is kept for; null while none may be kept. */
  private lastFrameAccount: { hash: string[]; exists: string[] } | null = null;
  private lastFrameDropped = false;
  private earlierLastFramesRemoved = false;

  keepLastFrame(witness: { hash: string[]; exists: string[] }) {
    this.lastFrameAccount = witness;
    if (!this.earlierLastFramesRemoved) {
      this.earlierLastFramesRemoved = true;
      // Going back to an earlier version would show the message box as it was there, and Enter would send that text. This
      // launch's own is already read; the engine writes a new one once the window is quiet.
      this.removeLastFrames();
    }
    if (!this.lastFrameDropped) engine()?.command({ cmd: "lastFrame.config", ...witness });
  }

  forgetLastFrame() {
    this.lastFrameAccount = null;
    engine()?.command({ cmd: "lastFrame.forget" });
    this.removeLastFrames();
  }

  /** The engine names its file after the folder the app runs from, new with every update: it doesn't know the earlier ones. */
  private removeLastFrames() {
    const dir = path.join(launcherRoot(), "last-frame");
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".bin"));
    } catch {}
    for (const name of names) {
      try {
        rmSync(path.join(dir, name), { force: true });
      } catch (error) {
        console.warn("[app] couldn't remove an earlier last frame:", (error as Error).message);
      }
    }
  }

  /** Until `renewLastFrame`, no last frame is kept, also not at a quit: its message box would show another text. */
  dropLastFrame() {
    this.lastFrameDropped = true;
    engine()?.command({ cmd: "lastFrame.forget" });
  }

  renewLastFrame() {
    this.lastFrameDropped = false;
    if (this.lastFrameAccount) this.keepLastFrame(this.lastFrameAccount);
  }

  getAppMetrics() {
    const usage = process.resourceUsage();
    return [{
      pid: process.pid,
      type: "Browser",
      creationTime: Date.now() - process.uptime() * 1000,
      cpu: { percentCPUUsage: 0, idleWakeupsPerSecond: 0, cumulativeCPUUsage: (usage.userCPUTime + usage.systemCPUTime) / 1e6 },
      memory: { workingSetSize: Math.round(process.memoryUsage().rss / 1024), peakWorkingSetSize: Math.round(usage.maxRSS), privateBytes: Math.round(process.memoryUsage().rss / 1024) },
      sandboxed: false,
      integrityLevel: "unknown",
      name: "Stella host",
      serviceName: "host",
    }];
  }
}

export const app = new App();

const pendingOpenUrls: string[] = [];
let launchUrlSeen = false;
const deliverOpenUrl = (url: string) => {
  if (!launchUrlSeen && process.argv.slice(1).includes(url)) {
    launchUrlSeen = true;
    return;
  }
  if (app.listenerCount("open-url") === 0) {
    pendingOpenUrls.push(url);
    return;
  }
  app.emit("open-url", preventable(), url);
};
runAsKernel(() => {
  app.on("newListener", (name) => {
    if (name !== "open-url" || pendingOpenUrls.length === 0) return;
    queueMicrotask(() => {
      for (const url of pendingOpenUrls.splice(0)) app.emit("open-url", preventable(), url);
    });
  });
  onEngine("open-url", (event) => deliverOpenUrl(event.url));
  onEngine("reopen", (event) => app.emit("activate", preventable(), event.visible));
  onEngine("gpu-notice", (event) => {
    console.warn(`[gpu] a window's GPU ${event.kind === "software" ? "is a software renderer" : event.kind === "adapter-changed" ? "moved to another adapter" : "changed"}: ${event.backend} ${event.adapter}${event.previous ? ` (before: ${event.previous})` : ""}`);
    app.emit("gpu-notice", event);
  });
});
