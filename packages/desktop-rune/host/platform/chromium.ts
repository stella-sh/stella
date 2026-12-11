// The on-demand browser behind web pages Electron would render offscreen or in a WebContentsView
// (the in-app browser's tabs, agent browsing, page snapshots, media probes). One headless Chromium
// per persistent profile, driven over --remote-debugging-pipe, started on first use and stopped
// once it has had no pages for a while. Each page is a CDP target with its own flat session.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { installManagedChrome, managedChrome, managedChromeAvailable } from "./chrome-runtime";

export type CdpMessage = { id?: number; method?: string; params?: Record<string, unknown>; result?: any; error?: { code: number; message: string }; sessionId?: string };

const IDLE_STOP_MS = 60_000;

const CANDIDATES: Record<string, string[]> = {
  linux: ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/opt/google/chrome/chrome", "/snap/bin/chromium"],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  ],
  win32: [
    path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
  ],
};

/**
 * STELLA_RUNE_CHROMIUM (a path, or "managed" for Stella's own download only), else the Chrome
 * Stella downloaded, the stella-browser CLI's, or a Chrome/Chromium on the system.
 */
export function resolveChromium(): string | null {
  const configured = process.env.STELLA_RUNE_CHROMIUM?.trim();
  if (configured === "managed") return managedChrome();
  if (configured) return existsSync(configured) ? configured : null;
  return managedChrome() ?? stellaBrowserChrome() ?? (CANDIDATES[process.platform] ?? []).find((p) => existsSync(p)) ?? null;
}

/** A Chromium to run, downloading Stella's Chrome when the computer has none (Electron brings its own). */
export async function ensureChromium(): Promise<string> {
  const found = resolveChromium();
  if (found) return found;
  const configured = process.env.STELLA_RUNE_CHROMIUM?.trim();
  if (configured && configured !== "managed") throw new Error(`STELLA_RUNE_CHROMIUM is ${configured}, which doesn't exist.`);
  const installed = await installManagedChrome();
  registry.majorVersion = undefined;
  return installed;
}

/** The newest Chrome for Testing the stella-browser CLI installed (`~/.stella-browser/browsers/chrome-<version>`). */
function stellaBrowserChrome(): string | null {
  const root = path.join(os.homedir(), ".stella-browser", "browsers");
  let versions: string[];
  try {
    versions = readdirSync(root).filter((name) => name.startsWith("chrome-")).sort().reverse();
  } catch {
    return null;
  }
  const inner = process.platform === "darwin"
    ? ["Google Chrome for Testing.app", `chrome-mac-${process.arch === "arm64" ? "arm64" : "x64"}/Google Chrome for Testing.app`].map((app) => `${app}/Contents/MacOS/Google Chrome for Testing`)
    : process.platform === "win32" ? ["chrome.exe", "chrome-win64/chrome.exe"] : ["chrome", "chrome-linux64/chrome"];
  for (const version of versions) {
    const found = inner.map((rel) => path.join(root, version, rel)).find((p) => existsSync(p));
    if (found) return found;
  }
  return null;
}

type ChromiumRegistry = {
  processes: Map<string, ChromiumProcess>;
  starting: Map<string, Promise<ChromiumProcess>>;
  stoppingByProfile: Map<string, Promise<void>>;
  liveProcesses: Set<ChromiumProcess>;
  exitHooked: boolean;
  majorVersion: string | null | undefined;
};

const REGISTRY_KEY = Symbol.for("stella.rune.chromium.registry");
const registry: ChromiumRegistry = (() => {
  const g = globalThis as Record<symbol, ChromiumRegistry | undefined>;
  let existing = g[REGISTRY_KEY];
  if (!existing) {
    existing = {
      processes: new Map(),
      starting: new Map(),
      stoppingByProfile: new Map(),
      liveProcesses: new Set(),
      exitHooked: false,
      majorVersion: undefined,
    };
    g[REGISTRY_KEY] = existing;
  } else if (!existing.stoppingByProfile) {
    existing.stoppingByProfile = new Map();
  }
  return existing;
})();

/** The major version of the Chromium pages run in, read from the install without starting it. */
export function chromiumMajorVersion(): string | null {
  if (registry.majorVersion !== undefined) return registry.majorVersion;
  registry.majorVersion = null;
  const binary = resolveChromium();
  if (!binary) return null;
  const fromPath = binary.match(/\bchrome-(\d+)\.\d+/i)?.[1];
  if (fromPath) {
    registry.majorVersion = fromPath;
    return registry.majorVersion;
  }
  try {
    if (process.platform === "darwin") {
      const plist = readFileSync(path.resolve(binary, "../../Info.plist"), "utf8");
      registry.majorVersion = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)/)?.[1] ?? null;
    } else if (process.platform === "win32") {
      registry.majorVersion = readdirSync(path.dirname(binary)).map((d) => d.match(/^(\d+)\.\d+\.\d+\.\d+$/)?.[1]).find(Boolean) ?? null;
    } else {
      const out = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5000 }).stdout ?? "";
      registry.majorVersion = out.match(/(\d+)\.\d+\.\d+/)?.[1] ?? null;
    }
  } catch {}
  return registry.majorVersion;
}

function cacheMajorFromProduct(product: unknown) {
  if (typeof product !== "string") return;
  const match = product.match(/(?:Chrome|Chromium)\/(\d+)\./i)?.[1];
  if (match) registry.majorVersion = match;
}

const PLATFORM = process.platform === "darwin"
  ? { token: "Macintosh; Intel Mac OS X 10_15_7", name: "macOS" }
  : process.platform === "win32" ? { token: "Windows NT 10.0; Win64; x64", name: "Windows" } : { token: "X11; Linux x86_64", name: "Linux" };

/** macOS evaluates TLS trust through the account's keychains, found from HOME, so every https load
 * hangs under an isolated HOME. A run with its own HOME names the account's home in
 * STELLA_RUNE_ACCOUNT_HOME, and Chrome then stays off the login keychain. */
const accountHome = process.platform === "darwin" ? process.env.STELLA_RUNE_ACCOUNT_HOME?.trim() || null : null;
const chromiumEnv = (): NodeJS.ProcessEnv => (accountHome ? { ...process.env, HOME: accountHome } : process.env);

/** Chrome's reduced user agent for the installed Chromium (headless Chromium calls itself HeadlessChrome). */
export function chromeUserAgent() {
  const major = chromiumMajorVersion() ?? "0";
  return `Mozilla/5.0 (${PLATFORM.token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Client hints to match `userAgent` (headless brands itself "HeadlessChrome" there too). */
export function userAgentMetadataFor(userAgent: string) {
  const major = userAgent.match(/\bChrome\/(\d+)/)?.[1] ?? chromiumMajorVersion() ?? "0";
  return {
    brands: [{ brand: "Chromium", version: major }, { brand: "Not_A Brand", version: "24" }],
    fullVersionList: [{ brand: "Chromium", version: `${major}.0.0.0` }, { brand: "Not_A Brand", version: "24.0.0.0" }],
    platform: PLATFORM.name,
    platformVersion: "",
    architecture: process.arch === "arm64" ? "arm" : "x86",
    model: "",
    mobile: false,
    bitness: "64",
  };
}

export class CdpError extends Error {
  constructor(readonly method: string, readonly code: number, message: string) { super(`${method}: ${message}`); }
}

/** One Chromium process and its pipe connection. */
const STDERR_TAIL = 4096;

export class ChromiumProcess extends EventEmitter {
  readonly child: ChildProcess;
  private readonly writer: NodeJS.WritableStream;
  private nextId = 1;
  private readonly waiting = new Map<number, { method: string; resolve(v: any): void; reject(e: Error): void }>();
  private readonly sessions = new Map<string, (m: CdpMessage) => void>();
  private pages = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stderr = "";
  private initialTargetId: string | null = null;
  private stopping = false;
  exited = false;
  readonly exitedPromise: Promise<void>;
  private resolveExited!: () => void;

  get isActive() {
    return !this.exited && !this.stopping;
  }

  setInitialTarget(targetId: string | null) {
    this.initialTargetId = targetId;
  }

  /** Claims the initial `about:blank` tab Chromium launched with, avoiding a second renderer. */
  claimInitialTarget(): string | null {
    const id = this.initialTargetId;
    this.initialTargetId = null;
    return id;
  }

  constructor(readonly profileDir: string, binary: string, private readonly onGone: (exit: string) => void, extraArgs: string[] = []) {
    super();
    this.setMaxListeners(0);
    this.exitedPromise = new Promise<void>((resolve) => {
      this.resolveExited = resolve;
    });
    mkdirSync(profileDir, { recursive: true });
    this.child = spawn(binary, [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter,OptimizationHints",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--window-size=1280,720",
      ...(accountHome ? ["--use-mock-keychain", "--password-store=basic"] : []),
      ...(process.env.STELLA_RUNE_MUTE_AUDIO === "1" ? ["--mute-audio"] : []),
      ...extraArgs,
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env: chromiumEnv() });
    this.writer = this.child.stdio[3] as NodeJS.WritableStream;
    const reader = this.child.stdio[4] as NodeJS.ReadableStream;
    // Messages end in NUL. A screenshot's reply is tens of MB in ~64 KB chunks: keep the chunks of
    // the message in progress and join them once when its NUL arrives. (Joining on every chunk and
    // rescanning from the start copied O(size²) bytes: 16 s and +300 MB of host memory a shot.)
    const parts: Buffer[] = [];
    let partBytes = 0;
    reader.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
        const tail = chunk.subarray(start, end);
        let message: Buffer;
        if (parts.length) {
          if (tail.length) {
            parts.push(tail);
            partBytes += tail.length;
          }
          message = Buffer.concat(parts, partBytes);
          parts.length = 0;
          partBytes = 0;
        } else {
          message = tail;
        }
        start = end + 1;
        try { this.dispatch(JSON.parse(message.toString("utf8"))); } catch (error) { console.error("[chromium] bad message", error); }
      }
      if (start < chunk.length) {
        parts.push(start ? chunk.subarray(start) : chunk);
        partBytes += chunk.length - start;
      }
    });
    (this.child.stdio[2] as NodeJS.ReadableStream).on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      this.stopping = true;
      this.initialTargetId = null;
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
      for (const w of this.waiting.values()) w.reject(new Error(`Chromium exited (${code ?? signal})`));
      this.waiting.clear();
      this.sessions.clear();
      onGone(String(code ?? signal));
      this.resolveExited();
      this.emit("exit");
    });
    console.error(`[chromium] started pid ${this.child.pid} (${path.basename(binary)}, profile ${profileDir})`);
  }

  /** The end of what Chromium wrote to stderr, for diagnosing a launch that went wrong. */
  stderrTail() {
    return this.stderr;
  }

  private dispatch(m: CdpMessage) {
    if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.reject(new CdpError(w.method, m.error.code, m.error.message));
      else w.resolve(m.result ?? {});
      return;
    }
    if (m.sessionId) {
      this.sessions.get(m.sessionId)?.(m);
      return;
    }
    if (m.method === "Target.targetDestroyed" && (m.params as { targetId?: string } | undefined)?.targetId === this.initialTargetId) {
      this.initialTargetId = null;
    }
    this.emit("event", m);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.exited) return Promise.reject(new Error("Chromium is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { method, resolve, reject });
      this.writer.write(`${JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })}\0`);
    });
  }

  /** Routes every message carrying `sessionId` (events of that session) to `listener`. */
  onSession(sessionId: string, listener: (m: CdpMessage) => void) {
    this.sessions.set(sessionId, listener);
    return () => { this.sessions.delete(sessionId); };
  }

  retainPage() {
    this.pages++;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  releasePage() {
    this.pages = Math.max(0, this.pages - 1);
    if (this.pages > 0) return;
    const unused = this.claimInitialTarget();
    if (unused && this.isActive) {
      void this.send("Target.closeTarget", { targetId: unused }).catch(() => {});
    }
    if (this.idleTimer || this.stopping) return;
    this.idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  stop() {
    if (this.exited || this.stopping) return;
    this.stopping = true;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (processes.get(this.profileDir) === this) processes.delete(this.profileDir);
    const waitExit = this.exitedPromise;
    stoppingByProfile.set(this.profileDir, waitExit);
    void waitExit.finally(() => {
      if (stoppingByProfile.get(this.profileDir) === waitExit) stoppingByProfile.delete(this.profileDir);
    });
    void this.send("Browser.close").catch(() => {});
    const killTimer = setTimeout(() => { if (!this.exited) this.child.kill("SIGKILL"); }, 3000);
    killTimer.unref();
  }
}

const { processes, starting, stoppingByProfile, liveProcesses } = registry;

export function chromiumAvailable() {
  return resolveChromium() !== null || managedChromeAvailable();
}

/** True while any Chromium process is running, starting, or stopping on `profileDir`. */
export function hasProfileProcess(profileDir: string): boolean {
  if (processes.has(profileDir) || starting.has(profileDir) || stoppingByProfile.has(profileDir)) {
    return true;
  }
  for (const proc of liveProcesses) {
    if (proc.profileDir === profileDir && !proc.exited) return true;
  }
  return false;
}

/** An already-running, active Chromium (preferring `preferredProfileDir`), or null. */
export function runningChromium(preferredProfileDir?: string): ChromiumProcess | null {
  if (preferredProfileDir) {
    const preferred = processes.get(preferredProfileDir);
    if (preferred?.isActive) return preferred;
  }
  for (const proc of processes.values()) {
    if (proc.isActive) return proc;
  }
  return null;
}

/** The Chromium for `profileDir`, started if it isn't running. Serializes stop → exit → relaunch per profile. */
export function chromiumFor(profileDir: string): Promise<ChromiumProcess> {
  const inflight = starting.get(profileDir);
  if (inflight) return inflight;
  const existing = processes.get(profileDir);
  if (existing?.isActive) return Promise.resolve(existing);
  const launch = (async () => {
    // Wait for any prior Chromium process on this profileDir to exit completely before relaunching,
    // preventing profile lock collisions on --user-data-dir.
    while (stoppingByProfile.has(profileDir)) {
      await stoppingByProfile.get(profileDir);
    }
    const binary = await ensureChromium();
    while (stoppingByProfile.has(profileDir)) {
      await stoppingByProfile.get(profileDir);
    }
    const again = processes.get(profileDir);
    if (again?.isActive) return again;
    if (!registry.exitHooked) {
      registry.exitHooked = true;
      process.once("exit", () => { for (const p of liveProcesses) if (!p.exited) p.child.kill("SIGKILL"); });
    }
    const created = new ChromiumProcess(profileDir, binary, () => {
      liveProcesses.delete(created);
      if (processes.get(profileDir) === created) processes.delete(profileDir);
    });
    liveProcesses.add(created);
    try {
      const [version, , targets] = await Promise.all([
        created.send<{ product?: string }>("Browser.getVersion"),
        created.send("Target.setDiscoverTargets", { discover: true }),
        created.send<{ targetInfos?: Array<{ targetId: string; type: string; url?: string }> }>("Target.getTargets"),
      ]);
      cacheMajorFromProduct(version?.product);
      const initialPages = (targets?.targetInfos ?? []).filter((t) => t.type === "page");
      if (initialPages.length === 1 && initialPages[0]!.url === "about:blank") {
        created.setInitialTarget(initialPages[0]!.targetId);
      }
      if (!created.isActive) throw new Error("Chromium exited during startup");
      processes.set(profileDir, created);
      return created;
    } catch (error) {
      if (processes.get(profileDir) === created) processes.delete(profileDir);
      created.stop();
      throw error;
    }
  })().finally(() => {
    if (starting.get(profileDir) === launch) starting.delete(profileDir);
  });
  starting.set(profileDir, launch);
  return launch;
}

/** Ends the Chromium running `profileDir`, if any, once it has exited. */
export async function stopChromiumFor(profileDir: string) {
  const inflight = starting.get(profileDir);
  if (inflight) await inflight.catch(() => {});
  const running = processes.get(profileDir);
  if (running && !running.exited) {
    running.stop();
    await running.exitedPromise;
    return;
  }
  const stopping = stoppingByProfile.get(profileDir);
  if (stopping) await stopping;
}

export function stopAllChromium() {
  for (const p of liveProcesses) p.stop();
}
