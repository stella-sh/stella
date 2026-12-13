import { AsyncLocalStorage } from "node:async_hooks";
import { constants as fsConstants, openSync } from "node:fs";
import { Socket } from "node:net";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type net from "node:net";
import type { FdSocket } from "../platform/fd-socket";
import type { ServerWebSocket } from "bun";
import { app } from "../platform/app";
import { engine, onEngine, viaEngine, warnOnce } from "../platform/engine";
import type { WebContents } from "../platform/web-contents";
import { attachHostScopeToEmitter, currentHostScope, HostGenerationScope, runAsKernel, runInHostScope } from "./host-scope";
import type { HostSwapStats } from "./handover";
import { ownByCaller } from "../services/ui-scope";

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

const gateCallStorage = new AsyncLocalStorage<Set<number>>();

export class InFlightGate {
  private nextId = 1;
  private readonly active = new Map<number, string>();
  private swapBarrier: Deferred | null = null;
  private drainWaiters: Array<{ excluded: Set<number>; resolve: () => void }> = [];

  get swapping(): boolean {
    return this.swapBarrier !== null;
  }

  get inFlightCount(): number {
    return this.active.size;
  }

  activeLabels(): string[] {
    return [...this.active.values()];
  }

  async waitIfSwapping(): Promise<void> {
    if (!this.swapBarrier) return;
    if (this.swapOwnerIds && this.isInsideOwner()) return;
    await this.swapBarrier.promise;
  }

  private swapOwnerIds: Set<number> | null = null;
  private isInsideOwner(): boolean {
    const store = gateCallStorage.getStore();
    if (!store || !this.swapOwnerIds) return false;
    for (const id of store) if (this.swapOwnerIds.has(id)) return true;
    return false;
  }

  async run<T>(label: string, fn: () => Promise<T>): Promise<T> {
    while (this.swapBarrier && !this.isInsideOwner()) {
      await this.swapBarrier.promise;
    }
    const id = this.nextId++;
    const parent = gateCallStorage.getStore();
    const chain = new Set<number>(parent ?? undefined);
    chain.add(id);
    this.active.set(id, label);
    try {
      return await gateCallStorage.run(chain, fn);
    } finally {
      this.active.delete(id);
      this.checkDrained();
    }
  }

  async beginSwap(drainTimeoutMs = 5_000): Promise<{ drained: boolean; remaining: number; labels: string[] }> {
    if (this.swapBarrier) {
      throw new Error("A host/main swap is already in progress.");
    }
    const excluded = new Set<number>(gateCallStorage.getStore() ?? undefined);
    this.swapOwnerIds = excluded;
    this.swapBarrier = deferred();

    const remainingIds = () => [...this.active.keys()].filter((id) => !excluded.has(id));
    if (remainingIds().length === 0) {
      return { drained: true, remaining: 0, labels: [] };
    }

    const drained = await new Promise<boolean>((resolve) => {
      const waiter = {
        excluded,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.drainWaiters.indexOf(waiter);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        resolve(false);
      }, drainTimeoutMs);
      this.drainWaiters.push(waiter);
    });

    const left = remainingIds();
    return { drained, remaining: left.length, labels: left.map((id) => this.active.get(id) ?? "?") };
  }

  endSwap(): void {
    const barrier = this.swapBarrier;
    this.swapBarrier = null;
    this.swapOwnerIds = null;
    barrier?.resolve();
  }

  private checkDrained(): void {
    if (this.drainWaiters.length === 0) return;
    for (let i = this.drainWaiters.length - 1; i >= 0; i--) {
      const w = this.drainWaiters[i]!;
      let anyLeft = false;
      for (const id of this.active.keys()) {
        if (!w.excluded.has(id)) { anyLeft = true; break; }
      }
      if (!anyLeft) {
        this.drainWaiters.splice(i, 1);
        w.resolve();
      }
    }
  }
}

export const inFlightGate = new InFlightGate();

export type LauncherMessageHandler = (message: Record<string, unknown>) => void;
export type LauncherStartupPhase = "host-connected" | "window-painted" | "ready";

export const launcherVault = {
  present: null as boolean | null,
  channel: null as net.Socket | FdSocket | null,
  buffered: "",
  live: 0,
  pendingHost: 0,
  // A retained native window can report ready-to-show before the replacement UI has even loaded.
  interfaceStarting: false,
  interfaceBoot: null as ((result: { ok: true } | { ok: false; error: unknown }) => void) | null,
  windowReady: false,
  readySent: false,
  phase: null as LauncherStartupPhase | null,
  channelState: "connecting",
  channelConnects: 0,
  reconnectAttempt: 0,
  reconnectTimer: null as ReturnType<typeof setTimeout> | null,
  /** The fd-3 channel (macOS and Linux launchers) opens once; after it is lost the host connects to STELLA_LAUNCHER_SOCKET. */
  fdChannelTaken: false,
  turn: false,
  turnProbe: null as (() => Promise<boolean>) | null,
  turnTimer: null as ReturnType<typeof setTimeout> | null,
  /** Set when startup failed for good (reportLauncherStartupFailed): the status file then says phase "failed". */
  startupError: null as string | null,
  /** The Stella runtime came up (the host runner started): from then on an uncaught error in main no longer fails the start. */
  runtimeStarted: false,
  startupFaultWatchInstalled: false,
  startupFaultTimer: null as ReturnType<typeof setTimeout> | null,
  exiting: false,
  presentedWindowId: null as number | null,
  paintedAwaitingPresentation: new Map<number, () => void>(),
  relaunchRequested: false,
  /** An unattended restart's window intent ("behind" | "minimized" | "hidden"), told to the launcher so it keeps the restart in the background. */
  relaunchQuiet: null as string | null,
  relaunching: false,
  appDir: null as string | null,
  windowReadyHookInstalled: false,
  activeHandler: null as LauncherMessageHandler | null,
  queuedMessages: [] as Record<string, unknown>[],
  dispatchMessage(message: Record<string, unknown>) {
    if (this.activeHandler) {
      try { this.activeHandler(message); } catch (error) { console.error("[launcher-vault] handler failed:", error); }
    } else {
      this.queuedMessages.push(message);
    }
  },
  setHandler(handler: LauncherMessageHandler | null) {
    this.activeHandler = handler;
    if (handler && this.queuedMessages.length > 0) {
      const queued = this.queuedMessages.splice(0);
      for (const msg of queued) {
        try { handler(msg); } catch (error) { console.error("[launcher-vault] replayed handler failed:", error); }
      }
    }
  },
};

type ShortcutEntry = {
  accelerator: string;
  callback: (() => void) | null;
  pendingRelease: boolean;
};

const normalizeAccel = (a: string) => a.toLowerCase().replace(/\s+/g, "").replace(/commandorcontrol|cmdorctrl/g, "cmdorctrl");

const shortcutEntries = new Map<string, ShortcutEntry>();

export const shortcutVault = {
  normalizeAccel,
  count(): number {
    let n = 0;
    for (const e of shortcutEntries.values()) if (!e.pendingRelease) n++;
    return n;
  },
  listKeys(): string[] {
    return [...shortcutEntries.entries()].filter(([, e]) => !e.pendingRelease).map(([k]) => k);
  },
  isRegistered(accelerator: string): boolean {
    const entry = shortcutEntries.get(normalizeAccel(accelerator));
    return Boolean(entry && !entry.pendingRelease);
  },
  beginSwap(): void {
    for (const entry of shortcutEntries.values()) {
      entry.pendingRelease = true;
      entry.callback = null;
    }
  },
  register(
    accelerator: string,
    callback: () => void,
    registerInEngine: () => Promise<boolean>,
  ): boolean {
    if (refusedPublish(`shortcut ${accelerator}`, currentHostScope())) return false;
    const key = normalizeAccel(accelerator);
    const existing = shortcutEntries.get(key);
    if (existing) {
      if (!existing.pendingRelease) return false;
      existing.accelerator = accelerator;
      existing.callback = callback;
      existing.pendingRelease = false;
      return true;
    }
    const entry: ShortcutEntry = { accelerator, callback, pendingRelease: false };
    shortcutEntries.set(key, entry);
    void registerInEngine().then((ok) => {
      if (!ok && shortcutEntries.get(key) === entry) {
        shortcutEntries.delete(key);
        console.error(`[globalShortcut] ${accelerator} is taken by another application`);
      }
    });
    return true;
  },
  unregister(accelerator: string, unregisterInEngine: () => void): void {
    const key = normalizeAccel(accelerator);
    if (!shortcutEntries.delete(key)) return;
    unregisterInEngine();
  },
  unregisterAll(unregisterAllInEngine: () => void): void {
    shortcutEntries.clear();
    unregisterAllInEngine();
  },
  commitSwap(): void {
    const toRemove: string[] = [];
    for (const [key, entry] of shortcutEntries) {
      if (entry.pendingRelease) {
        toRemove.push(entry.accelerator);
        shortcutEntries.delete(key);
      }
    }
    for (const accel of toRemove) {
      void viaEngine("shortcut.unregister", (e) => e.shortcut.unregister(accel), () => {});
    }
  },
};

runAsKernel(() => {
  onEngine("shortcut", (event) => {
    const key = normalizeAccel(event.accel);
    const entry = shortcutEntries.get(key);
    if (!entry || entry.pendingRelease || !entry.callback) return;
    try { entry.callback(); } catch (error) { console.error("[globalShortcut] handler failed:", error); }
  });
});

type TrayEntry = {
  idPromise: Promise<string | null>;
  id: string | null;
  pendingRelease: boolean;
  onEvent: ((kind: string, item?: string) => void) | null;
};

const trayEntries = new Set<TrayEntry>();
const trayById = new Map<string, TrayEntry>();

export const trayVault = {
  count(): number {
    let n = 0;
    for (const e of trayEntries) if (!e.pendingRelease) n++;
    return n;
  },
  beginSwap(): void {
    for (const entry of trayEntries) {
      entry.pendingRelease = true;
      entry.onEvent = null;
    }
  },
  claimPending(onEvent: (kind: string, item?: string) => void): Promise<string | null> | null {
    for (const entry of trayEntries) {
      if (entry.pendingRelease) {
        entry.pendingRelease = false;
        entry.onEvent = onEvent;
        return entry.idPromise;
      }
    }
    return null;
  },
  register(idPromise: Promise<string | null>, onEvent: (kind: string, item?: string) => void): TrayEntry {
    const entry: TrayEntry = { idPromise, id: null, pendingRelease: false, onEvent };
    trayEntries.add(entry);
    void idPromise.then((id) => {
      if (id && trayEntries.has(entry)) {
        entry.id = id;
        trayById.set(id, entry);
      }
    });
    return entry;
  },
  remove(idPromise: Promise<string | null>): void {
    for (const entry of trayEntries) {
      if (entry.idPromise === idPromise) {
        trayEntries.delete(entry);
        if (entry.id) trayById.delete(entry.id);
        entry.onEvent = null;
        return;
      }
    }
  },
  commitSwap(): void {
    for (const entry of [...trayEntries]) {
      if (!entry.pendingRelease) continue;
      trayEntries.delete(entry);
      if (entry.id) trayById.delete(entry.id);
      void entry.idPromise.then((id) => {
        if (id) void viaEngine("tray.destroy", (e) => e.tray.destroy(id), () => {});
      });
    }
  },
};

runAsKernel(() => {
  onEngine("tray", (event) => {
    const entry = trayById.get(event.id);
    if (!entry || entry.pendingRelease || !entry.onEvent) return;
    try { entry.onEvent(event.kind, event.item); } catch (error) { console.error("[tray] handler failed:", error); }
  });
});

export type PowerBlockerEntry = { type: string; child: ChildProcess | null; engine: boolean };

export const powerBlockerVault = {
  blockers: new Map<number, PowerBlockerEntry>(),
  leases: new Map<string, number>(),
  nextId: 1,
  stop(id: number): boolean {
    const b = this.blockers.get(id);
    if (!b) return false;
    b.child?.kill();
    this.blockers.delete(id);
    for (const [name, leased] of this.leases) if (leased === id) this.leases.delete(name);
    if (b.engine) void viaEngine("power.unblock", (e) => e.power.unblock(id), () => false);
    return true;
  },
};

runAsKernel(() => {
  app.once("will-quit", () => {
    for (const id of [...powerBlockerVault.blockers.keys()]) powerBlockerVault.stop(id);
  });
});

export type MessageBoxOptions = {
  type?: string;
  title?: string;
  message: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
  checkboxLabel?: string;
  checkboxChecked?: boolean;
};

export type HostDialogRequest = {
  id: number;
  windowId: string | null;
  kind: "message" | "error";
  options: MessageBoxOptions;
  resolve(result: { response: number; checkboxChecked: boolean }): void;
};

const cancelIdOf = (o: HostDialogRequest["options"]) => {
  if (o.cancelId !== undefined) return o.cancelId;
  const buttons = o.buttons ?? [];
  const i = buttons.findIndex((b) => /^(cancel|no|close|quit)$/i.test(b));
  return i >= 0 ? i : 0;
};

class HostDialogs extends EventEmitter {
  private nextId = 1;
  readonly pending = new Map<number, HostDialogRequest>();
  constructor() {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
  }
  hasRenderer() { return this.listenerCount("request") > 0; }
  request(kind: HostDialogRequest["kind"], windowId: string | null, options: HostDialogRequest["options"]) {
    return new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
      const id = this.nextId++;
      const request: HostDialogRequest = {
        id, windowId, kind, options,
        resolve: (result) => { this.pending.delete(id); this.emit("resolved", id); resolve(result); },
      };
      this.pending.set(id, request);
      if (!this.hasRenderer()) {
        console.error(`[dialog] ${kind}: ${options.title ?? ""} ${options.message}${options.detail ? ` — ${options.detail.slice(0, 400)}` : ""}`);
        if (kind === "message") request.resolve({ response: cancelIdOf(options), checkboxChecked: options.checkboxChecked ?? false });
        else request.resolve({ response: 0, checkboxChecked: false });
        return;
      }
      this.emit("request", request);
    });
  }
}

class NativeTheme extends EventEmitter {
  private systemDark = process.env.STELLA_RUNE_THEME ? process.env.STELLA_RUNE_THEME === "dark" : true;
  private source: "system" | "light" | "dark" = "system";
  prefersReducedTransparency = false;
  shouldUseHighContrastColors = false;
  inForcedColorsMode = false;
  private systemReducedMotion = false;
  constructor() {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
  }
  get shouldUseDarkColors() { return this.source === "system" ? this.systemDark : this.source === "dark"; }
  get prefersReducedMotion() { return this.systemReducedMotion; }
  get shouldUseDarkColorsForSystemIntegratedUI() { return this.systemDark; }
  get themeSource() { return this.source; }
  set themeSource(next: "system" | "light" | "dark") {
    if (this.source === next) return;
    this.source = next;
    this.emit("updated");
  }
  get systemPrefersDark() { return this.systemDark; }
  setSystemAppearance(a: { dark: boolean; reducedMotion?: boolean; reduceTransparency?: boolean; increaseContrast?: boolean; forcedColors?: boolean }) {
    const next = {
      systemDark: a.dark,
      systemReducedMotion: a.reducedMotion ?? this.systemReducedMotion,
      prefersReducedTransparency: Boolean(a.reduceTransparency),
      shouldUseHighContrastColors: Boolean(a.increaseContrast || a.forcedColors),
      inForcedColorsMode: Boolean(a.forcedColors),
    };
    if (
      this.systemDark === next.systemDark &&
      this.systemReducedMotion === next.systemReducedMotion &&
      this.prefersReducedTransparency === next.prefersReducedTransparency &&
      this.shouldUseHighContrastColors === next.shouldUseHighContrastColors &&
      this.inForcedColorsMode === next.inForcedColorsMode
    ) return;
    Object.assign(this, next);
    this.emit("updated");
  }
}

class PowerMonitor extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
  }
}

export const hostDialogs = new HostDialogs();
export const nativeTheme = new NativeTheme();
export const powerMonitor = new PowerMonitor();

runAsKernel(() => {
  onEngine("appearance", (event) => nativeTheme.setSystemAppearance(event));
  onEngine("power", (event) => {
    if (event.kind === "resume" && event.user === false) return;
    powerMonitor.emit(event.kind);
  });
});

export type AudioPlaybackHandle = {
  readonly elapsedSeconds: number;
  readonly finished: Promise<"ended" | "stopped" | "failed">;
  readonly playing: Promise<boolean>;
  readonly failure?: string | null;
  setVolume(volume: number): void;
  setOutput(deviceId: string | null): void;
  pause(): void;
  resume(): void;
  stop(): void;
};

export type AudioDeviceLike = {
  deviceId: string;
  kind: "audioinput" | "audiooutput";
  label: string;
  groupId: string;
};

export const audioHooks = {
  audioDevices: (async () => (await engine()?.audio.devices().catch(() => null)) ?? []) as () => Promise<AudioDeviceLike[]>,
  playAudioFile: (() => null) as (file: string, options: { volume: number; deviceId: string | null }) => AudioPlaybackHandle | null,
};

export const domActionHooks = {
  readClipboardText: (async () => (await engine()?.clipboard.readText().catch(() => null)) ?? "") as () => Promise<string>,
  writeClipboardText: (async (text: string) => { await engine()?.clipboard.writeText(text).catch(() => {}); }) as (text: string) => Promise<void>,
  readClipboardImagePng: (async () => {
    const png = await engine()?.clipboard.readImage().catch(() => null);
    return png ? new Uint8Array(png) : null;
  }) as () => Promise<Uint8Array | null>,
  writeClipboardImagePng: (async (png: Uint8Array) => { await engine()?.clipboard.writeImage(png).catch(() => {}); }) as (png: Uint8Array) => Promise<void>,
  openExternal: ((url: string) => { void engine()?.shell.openExternal(url).catch(() => {}); }) as (url: string) => void,
};

export type LocalOwnerWatcher = {
  view: string;
  args: unknown;
  send: (frame: any) => void;
  release: () => void;
};

export type LocalOwnerEndpointInfo = {
  baseUrl: string;
  token: string;
  pid: number;
};

export type LocalOwnerLiveSocket = {
  watches: Map<string, () => void>;
};

export type LocalOwnerBackend = {
  handleFetch(request: Request, server: ReturnType<typeof Bun.serve<LocalOwnerLiveSocket, never>>, url: URL): Promise<Response | undefined>;
  handleWsMessage(socket: ServerWebSocket<LocalOwnerLiveSocket>, message: string | Buffer): void;
  handleWsClose(socket: ServerWebSocket<LocalOwnerLiveSocket>): void;
  api(): any;
};

let localOwnerServer: ReturnType<typeof Bun.serve<LocalOwnerLiveSocket, never>> | null = null;
let localOwnerEndpoint: LocalOwnerEndpointInfo | null = null;
let localOwnerBackend: LocalOwnerBackend | null = null;
let localOwnerScope: HostGenerationScope | null = null;
let lifelineQuit: (() => void) | null = null;

async function watchLifeline(file: string): Promise<void> {
  try {
    const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    if (hostRunsInEngine()) {
      const pipe = new Socket({ fd, allowHalfOpen: true });
      await new Promise<void>((resolve) => {
        pipe.once("end", resolve);
        pipe.once("close", resolve);
        pipe.once("error", () => resolve());
        pipe.resume();
      });
    } else {
      for await (const _ of Bun.file(fd).stream()) {
        // The warden never writes: anything here is only waited past.
      }
    }
  } catch (error) {
    console.error(`[quit] the run's lifeline (${file}) failed: ${(error as Error).message}`);
  }
  console.error("[quit] the run's warden is gone (its task, terminal or stop ended it): quitting");
  lifelineQuit?.();
}

export const lifelineVault = {
  watch(file: string, quit: () => void): void {
    const watching = lifelineQuit !== null;
    lifelineQuit = quit;
    if (!watching) void watchLifeline(file);
  },
};

const localOwnerWatchers = new Set<LocalOwnerWatcher>();
const releaseNothing = (): void => undefined;
const stopWatching = (watcher: LocalOwnerWatcher) => (): void => {
  if (!localOwnerWatchers.delete(watcher)) return;
  const release = watcher.release;
  watcher.release = releaseNothing;
  release();
};
type LocalOwnerLiveFrame = { t: "value"; value: unknown } | { t: "error"; error: unknown };

export const localOwnerServerVault = {
  get endpoint(): LocalOwnerEndpointInfo | null {
    return localOwnerEndpoint;
  },
  get port(): number | null {
    return localOwnerServer?.port ?? null;
  },
  get watchers(): Set<LocalOwnerWatcher> {
    return localOwnerWatchers;
  },
  watch(view: string, args: unknown, send: (frame: any) => void, attach: (watcher: LocalOwnerWatcher) => void): () => void {
    const watcher: LocalOwnerWatcher = { view, args, send, release: releaseNothing };
    localOwnerWatchers.add(watcher);
    attach(watcher);
    return stopWatching(watcher);
  },
  detachWatchers(): void {
    for (const watcher of localOwnerWatchers) {
      const release = watcher.release;
      watcher.release = releaseNothing;
      try { release(); } catch {}
    }
  },
  liveSender(socket: ServerWebSocket<LocalOwnerLiveSocket>, id: string): (live: LocalOwnerLiveFrame) => void {
    return (live) => {
      if (socket.readyState !== 1) return;
      socket.send(JSON.stringify(live.t === "value" ? { t: "value", id, value: live.value } : { t: "error", id, error: live.error }));
    };
  },
  setBackend(backend: LocalOwnerBackend | null, scope: HostGenerationScope | null): void {
    localOwnerBackend = backend;
    localOwnerScope = scope;
  },
  getBackend(): LocalOwnerBackend | null {
    return localOwnerBackend;
  },
  ensureServer(options: {
    token: string;
    maxRequestBodySize: number;
    maxPayloadLength: number;
  }): LocalOwnerEndpointInfo {
    if (localOwnerServer && localOwnerEndpoint) return localOwnerEndpoint;
    const server = Bun.serve<LocalOwnerLiveSocket, never>({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: options.maxRequestBodySize,
      async fetch(request, srv) {
        await inFlightGate.waitIfSwapping();
        const backend = localOwnerBackend;
        const scope = localOwnerScope;
        if (!backend) return new Response("Local owner store starting", { status: 503 });
        const url = new URL(request.url);
        return await inFlightGate.run(`localOwner:${url.pathname}`, async () =>
          await runInHostScope(scope, () => backend.handleFetch(request, srv, url)),
        );
      },
      websocket: {
        maxPayloadLength: options.maxPayloadLength,
        message(socket, message) {
          const run = () => {
            const backend = localOwnerBackend;
            if (!backend) return;
            runInHostScope(localOwnerScope, () => backend.handleWsMessage(socket, message));
          };
          if (inFlightGate.swapping) void inFlightGate.waitIfSwapping().then(run);
          else run();
        },
        close(socket) {
          const backend = localOwnerBackend;
          if (backend) {
            runInHostScope(localOwnerScope, () => backend.handleWsClose(socket));
          } else {
            for (const stop of socket.data.watches.values()) {
              try { stop(); } catch {}
            }
            socket.data.watches.clear();
          }
        },
      },
    });
    localOwnerServer = server;
    localOwnerEndpoint = { baseUrl: `http://127.0.0.1:${server.port}`, token: options.token, pid: process.pid };
    return localOwnerEndpoint;
  },
};

const SUBSCRIBE_KEY = /^on[A-Z]/;

type RawDesktopApiProvider = (contents: WebContents) => Record<string, any>;

let activeDesktopApiProvider: RawDesktopApiProvider | null = null;
let activeDesktopApiScope: HostGenerationScope | null = null;
const desktopProxyCache = new WeakMap<WebContents, Record<string, any>>();

const KERNEL_FILES_API = Object.freeze({
  getPathForFile: (file: File): string => (file as { path?: string } | null | undefined)?.path ?? "",
});

function buildDesktopNamespaceProxy(contents: WebContents, prefix: string[]): Record<string, any> {
  const childProxies = new Map<string, unknown>();
  const childFunctions = new Map<string, Function>();
  const lastKinds = new Map<string, string>();

  const resolveTarget = (): Record<string, any> | undefined => {
    const root = activeDesktopApiProvider?.(contents);
    let cur: any = root;
    for (const seg of prefix) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[seg];
    }
    return cur;
  };

  const makeCallable = (key: string): Function => {
    const existing = childFunctions.get(key);
    if (existing) return existing;
    const fullPath = [...prefix, key].join(".");
    const isSub = SUBSCRIBE_KEY.test(key);
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const target = resolveTarget();
      const fn = target?.[key];
      if (typeof fn !== "function") {
        if (inFlightGate.swapping) {
          const knownKind = lastKinds.get(key);
          if (knownKind === "event" || (!knownKind && isSub)) {
            let unsub: (() => void) | null = null;
            let canceled = false;
            const cancel = () => {
              canceled = true;
              if (unsub) {
                const u = unsub;
                unsub = null;
                try { u(); } catch {}
              }
            };
            const state = ownByCaller(wrapped, cancel);
            if (state === "retired") return cancel;
            void inFlightGate.waitIfSwapping().then(() => {
              if (canceled) return;
              const nextTarget = resolveTarget();
              const nextFn = nextTarget?.[key];
              if (typeof nextFn !== "function") return;
              const res = runInHostScope(activeDesktopApiScope, () => nextFn.apply(nextTarget, args));
              if (typeof res === "function") {
                if (canceled) { try { (res as () => void)(); } catch {} }
                else unsub = res as () => void;
              }
            });
            return cancel;
          }
          if (knownKind === "send") {
            void inFlightGate.waitIfSwapping().then(() => {
              const nextTarget = resolveTarget();
              const nextFn = nextTarget?.[key];
              if (typeof nextFn === "function") {
                runInHostScope(activeDesktopApiScope, () => nextFn.apply(nextTarget, args));
              }
            });
            return undefined;
          }
          if (knownKind === "sync") {
            throw new Error(`Desktop API sync method "${fullPath}" is temporarily unavailable during host swap.`);
          }
          return inFlightGate.run(`desktop.${fullPath}`, async () => {
            const nextTarget = resolveTarget();
            const nextFn = nextTarget?.[key];
            if (typeof nextFn !== "function") {
              throw new Error(`Desktop API method "${fullPath}" is unavailable.`);
            }
            return await runInHostScope(activeDesktopApiScope, () => nextFn.apply(nextTarget, args));
          });
        }
        throw new Error(`Desktop API method "${fullPath}" is unavailable.`);
      }

      const kind = (fn as { __stellaApiKind?: string }).__stellaApiKind;
      if (kind) lastKinds.set(key, kind);

      if (kind === "event" || (kind === undefined && isSub)) {
        const result = runInHostScope(activeDesktopApiScope, () => fn.apply(target, args));
        if (typeof result === "function") {
          const state = ownByCaller(wrapped, result as () => void);
          if (state === "retired") {
            try { (result as () => void)(); } catch {}
          }
          return result;
        }
        return result;
      }

      if (kind === "invoke") {
        return inFlightGate.run(`desktop.${fullPath}`, async () => {
          const currentTarget = resolveTarget();
          const currentFn = currentTarget?.[key];
          if (typeof currentFn !== "function") {
            throw new Error(`Desktop API method "${fullPath}" is unavailable.`);
          }
          return await runInHostScope(activeDesktopApiScope, () => currentFn.apply(currentTarget, args));
        });
      }

      return runInHostScope(activeDesktopApiScope, () => fn.apply(target, args));
    };
    Object.defineProperty(wrapped, "name", { value: key });
    childFunctions.set(key, wrapped);
    return wrapped;
  };

  return new Proxy({} as Record<string, any>, {
    get(_t, prop) {
      if (typeof prop === "symbol") {
        const target = resolveTarget();
        return target ? Reflect.get(target, prop) : undefined;
      }
      if (prefix.length === 0) {
        if (prop === "platform") return process.platform;
        if (prop === "files") return KERNEL_FILES_API;
      }
      const target = resolveTarget();
      const value = target?.[prop];
      if (typeof value === "function") {
        return makeCallable(prop);
      }
      if (value !== null && typeof value === "object") {
        let nested = childProxies.get(prop);
        if (!nested) {
          nested = buildDesktopNamespaceProxy(contents, [...prefix, prop]);
          childProxies.set(prop, nested);
        }
        return nested;
      }
      if (value !== undefined) return value;
      if (!target && inFlightGate.swapping) {
        if (childProxies.has(prop)) return childProxies.get(prop);
        if (childFunctions.has(prop)) return childFunctions.get(prop);
      }
      return undefined;
    },
    has(_t, prop) {
      if (prefix.length === 0 && (prop === "platform" || prop === "files")) return true;
      const target = resolveTarget();
      return target ? prop in target : false;
    },
    ownKeys() {
      const target = resolveTarget();
      const keys = target ? Reflect.ownKeys(target) : [];
      if (prefix.length === 0) {
        if (!keys.includes("platform")) keys.push("platform");
        if (!keys.includes("files")) keys.push("files");
      }
      return keys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (prefix.length === 0) {
        if (prop === "platform") return { configurable: true, enumerable: true, value: process.platform };
        if (prop === "files") return { configurable: true, enumerable: true, value: KERNEL_FILES_API };
      }
      const target = resolveTarget();
      if (!target || !(prop in target)) return undefined;
      return { configurable: true, enumerable: true, value: Reflect.get(target, prop) };
    },
  });
}

function refusedPublish(what: string, scope: HostGenerationScope | null): boolean {
  if (!scope?.revoked) return false;
  console.error(`[host-swap] generation ${scope.id} was revoked; its ${what} is not published`);
  return true;
}

export const desktopApiVault = {
  setProvider(provider: RawDesktopApiProvider | null, scope: HostGenerationScope | null): void {
    if (refusedPublish("desktop API provider", provider ? scope : null)) return;
    activeDesktopApiProvider = provider;
    activeDesktopApiScope = scope;
  },
  forContents(contents: WebContents): any {
    let proxy = desktopProxyCache.get(contents);
    if (!proxy) {
      proxy = buildDesktopNamespaceProxy(contents, []);
      desktopProxyCache.set(contents, proxy);
    }
    return proxy;
  },
};

type SubEntry = {
  attach(host: any): () => void;
  detach: (() => void) | null;
};

export class UiHostVault {
  private current: any = null;
  private scope: HostGenerationScope | null = null;
  private lastWindowsSnapshot: any[] = [];
  private readonly subs = new Set<SubEntry>();
  readonly facade: any;

  constructor() {
    const self = this;
    const NO_FALLBACK = Symbol("no-fallback");

    const persistSub = (attach: (host: any) => () => void): (() => void) => {
      const entry: SubEntry = { attach, detach: null };
      self.subs.add(entry);
      if (self.current) {
        entry.detach = runInHostScope(self.scope, () => attach(self.current));
      }
      return () => {
        if (!self.subs.delete(entry)) return;
        try { entry.detach?.(); } catch {}
        entry.detach = null;
      };
    };

    const call = <R = any>(fn: (host: any) => R, fallback: R | typeof NO_FALLBACK = NO_FALLBACK): R => {
      const h = self.current;
      if (!h) {
        if (fallback !== NO_FALLBACK) return fallback;
        throw new Error("Host services are restarting.");
      }
      return runInHostScope(self.scope, () => fn(h));
    };

    const callAsync = async <R = any>(label: string, fn: (host: any) => Promise<R>): Promise<R> =>
      await inFlightGate.run(label, async () => {
        const h = self.current;
        if (!h) throw new Error("Host services are unavailable.");
        return await runInHostScope(self.scope, () => fn(h));
      });

    const waitForSwapWithAbort = (signal?: AbortSignal): Promise<void> => {
      if (!inFlightGate.swapping) {
        return signal?.aborted ? Promise.reject(new Error("The send was stopped.")) : Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("The send was stopped."));
        const onAbort = () => reject(new Error("The send was stopped."));
        signal?.addEventListener("abort", onAbort, { once: true });
        void inFlightGate.waitIfSwapping().then(() => {
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) reject(new Error("The send was stopped."));
          else resolve();
        });
      });
    };

    const runSwapSafeP2pOp = async <R = any>(
      signal: AbortSignal | undefined,
      fn: (host: any) => Promise<R>,
    ): Promise<R> => {
      for (;;) {
        await waitForSwapWithAbort(signal);
        if (signal?.aborted) throw new Error("The send was stopped.");
        const h = self.current;
        if (!h) {
          if (inFlightGate.swapping) continue;
          throw new Error("Host services are unavailable.");
        }
        try {
          return await runInHostScope(self.scope, () => fn(h));
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === "P2P_LINK_SWAPPED" && !signal?.aborted) {
            continue;
          }
          throw error;
        }
      }
    };

    const kernelConversationChannel = (conversationId: string) => (opening: any) => {
      if (!inFlightGate.swapping && self.current) {
        return runInHostScope(self.scope, () => self.current.p2p.conversations.channel(conversationId)(opening));
      }
      let inner: any = null;
      let closed = false;
      let closeCode = 1000;
      const queuedSends: string[] = [];
      const proxy: any = {
        get readyState() {
          if (closed) return 3;
          return inner ? inner.readyState : 0;
        },
        send(data: string) {
          if (closed) return;
          if (inner) inner.send(data);
          else queuedSends.push(data);
        },
        close(code = 1000, reason?: string) {
          if (closed) return;
          closed = true;
          closeCode = code;
          if (inner) inner.close(code, reason);
          else queueMicrotask(() => proxy.onclose?.({ code: closeCode }));
        },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      void inFlightGate.waitIfSwapping().then(() => {
        if (closed) return;
        const h = self.current;
        if (!h) {
          closed = true;
          proxy.onclose?.({ code: 1006 });
          return;
        }
        let real: any;
        try {
          real = runInHostScope(self.scope, () => h.p2p.conversations.channel(conversationId)(opening));
        } catch {
          closed = true;
          proxy.onclose?.({ code: 1006 });
          return;
        }
        inner = real;
        real.onopen = () => {
          for (const d of queuedSends.splice(0)) {
            if (!closed && real.readyState === 1) real.send(d);
          }
          proxy.onopen?.();
        };
        real.onmessage = (ev: any) => proxy.onmessage?.(ev);
        real.onerror = () => proxy.onerror?.();
        real.onclose = (ev: any) => {
          closed = true;
          proxy.onclose?.(ev);
        };
        if (real.readyState === 3) {
          closed = true;
          proxy.onclose?.({ code: 1006 });
        }
      });
      return proxy;
    };

    const mediaProxy = (which: "media" | "voice") => {
      const getPage = () => self.current?.[which];
      return new Proxy(
        {
          subscribe: (listener: () => void) => persistSub((h) => h[which].subscribe(listener)),
          wanted: () => Boolean(getPage()?.wanted()),
          get running() { return Boolean(getPage()?.running); },
          get elementId() { return getPage()?.elementId ?? "stella-media-page"; },
          get scheme() { return getPage()?.scheme ?? "stella-media"; },
          get url() { return getPage()?.url ?? "stella-media://page/index.html"; },
          get host() { return getPage()?.host ?? "webview"; },
          get caps() { return getPage()?.caps ?? null; },
        } as Record<string, any>,
        {
          get(target, prop) {
            if (prop in target) return Reflect.get(target, prop);
            const page = getPage();
            const v = page ? Reflect.get(page, prop, page) : undefined;
            if (typeof v === "function") {
              return (...args: unknown[]) => {
                const live = getPage();
                if (!live) throw new Error(`Host ${which} page is unavailable.`);
                return runInHostScope(self.scope, () => live[prop](...args));
              };
            }
            return v;
          },
        },
      );
    };

    // The call page lives in the host; listeners re-attach across host swaps, every other member is read from the live page.
    const callsProxy = () => {
      const getPage = () => self.current?.calls;
      const listen = (method: "subscribe" | "onMessage" | "onFrame" | "frames" | "onQuit") =>
        (listener: (...args: any[]) => void) => persistSub((h) => h.calls[method](listener));
      return new Proxy(
        {
          subscribe: listen("subscribe"),
          onMessage: listen("onMessage"),
          onFrame: listen("onFrame"),
          frames: listen("frames"),
          onQuit: listen("onQuit"),
          wanted: () => Boolean(getPage()?.wanted()),
          get isOpen() { return Boolean(getPage()?.isOpen); },
          get kind() { return getPage()?.kind ?? "webview"; },
          get elementId() { return getPage()?.elementId ?? "stella-call-page"; },
          get scheme() { return getPage()?.scheme ?? "stella-call"; },
          get url() { return getPage()?.url ?? "stella-call://page/index.html"; },
        } as Record<string, any>,
        {
          get(target, prop) {
            if (prop in target) return Reflect.get(target, prop);
            const page = getPage();
            const v = page ? Reflect.get(page, prop, page) : undefined;
            if (typeof v === "function") {
              return (...args: unknown[]) => {
                const live = getPage();
                if (!live) throw new Error("Host call page is unavailable.");
                return runInHostScope(self.scope, () => live[prop](...args));
              };
            }
            return v;
          },
        },
      );
    };

    // The native screen publisher: its event listener re-attaches across host swaps; calls run on the live host's publisher.
    const screenShareProxy = () => {
      const live = () => {
        const publisher = self.current?.screenShare;
        if (!publisher) throw new Error("Host screen share is unavailable.");
        return publisher;
      };
      return {
        onEvent: (listener: (...args: any[]) => void) => persistSub((h) => h.screenShare.onEvent(listener)),
        available: () => Boolean(self.current?.screenShare?.available()),
        support: (refresh?: boolean) => runInHostScope(self.scope, () => live().support(refresh)),
        probe: () => runInHostScope(self.scope, () => live().probe()),
        sources: () => runInHostScope(self.scope, () => live().sources()),
        start: (...args: any[]) => runInHostScope(self.scope, () => (live().start as (...a: any[]) => void)(...args)),
        stop: () => runInHostScope(self.scope, () => live().stop()),
        close: () => runInHostScope(self.scope, () => live().close()),
        record: (name: string) => runInHostScope(self.scope, () => live().record(name)),
        stopRecord: () => runInHostScope(self.scope, () => live().stopRecord()),
      };
    };

    this.facade = {
      media: mediaProxy("media"),
      voice: mediaProxy("voice"),
      calls: callsProxy(),
      screenShare: screenShareProxy(),
      canPlayAudioStream: () => call((h) => h.canPlayAudioStream?.() === true, false),
      playAudioStream: (options: { volume: number; deviceId: string | null; format?: string }) => call((h) => h.playAudioStream?.(options) ?? null, null),
      imagePreview: (file: string, maxEdge: number) => callAsync("host.imagePreview", (h) => h.imagePreview(file, maxEdge)),
      uploads: {
        file: (request: unknown, onProgress?: (sent: number) => void) => call((h) => h.uploads.file(request, onProgress)),
        spool: (dataUrl: string, path: string) => callAsync("host.uploads.spool", (h) => h.uploads.spool(dataUrl, path)),
      },
      windows: {
        subscribe: (listener: () => void) => persistSub((h) => h.windows.subscribe(listener)),
        snapshot: () => {
          if (self.current) {
            self.lastWindowsSnapshot = runInHostScope(self.scope, () => self.current.windows.snapshot());
          }
          return self.lastWindowsSnapshot;
        },
      },
      apiFor: (windowId: string) => {
        if (self.current) return runInHostScope(self.scope, () => self.current.apiFor(windowId));
        return null;
      },
      p2p: {
        status: () => callAsync("p2p.status", (h) => h.p2p.status()),
        peers: () => call((h) => h.p2p.peers(), { devices: [], computers: [] }),
        subscribe: (listener: () => void) => persistSub((h) => h.p2p.subscribe(listener)),
        createPairing: (owner?: number) => callAsync("p2p.createPairing", (h) => h.p2p.createPairing(owner)),
        cancelPairing: (owner?: number) => callAsync("p2p.cancelPairing", (h) => h.p2p.cancelPairing(owner)),
        pairingOwner: () => call((h) => h.p2p.pairingOwner(), Date.now()),
        onAccepted: (listener: (d: any) => void) => persistSub((h) => h.p2p.onAccepted(listener)),
        onPaired: (listener: (d: any) => void) => persistSub((h) => h.p2p.onPaired(listener)),
        revokeDevice: (id: string) => callAsync("p2p.revokeDevice", (h) => h.p2p.revokeDevice(id)),
        createShortCode: (owner?: number) => callAsync("p2p.createShortCode", (h) => h.p2p.createShortCode(owner)),
        onShortCodeEnded: (listener: (reason: string) => void) => persistSub((h) => h.p2p.onShortCodeEnded(listener)),
        pair: (code: string) => callAsync("p2p.pair", (h) => h.p2p.pair(code)),
        localNetwork: () => call((h) => h.p2p.localNetwork(), false),
        subscribeLocalNetwork: (listener: () => void) => persistSub((h) => h.p2p.subscribeLocalNetwork(listener)),
        setLocalNetwork: (on: boolean) => callAsync("p2p.setLocalNetwork", (h) => h.p2p.setLocalNetwork(on)),
        nearby: () => call((h) => h.p2p.nearby(), []),
        watchNearby: (listener: () => void) => persistSub((h) => h.p2p.watchNearby(listener)),
        askNearby: (id: string) => callAsync("p2p.askNearby", (h) => h.p2p.askNearby(id)),
        confirmNearby: (id: string, digits: string) => callAsync("p2p.confirmNearby", (h) => h.p2p.confirmNearby(id, digits)),
        cancelNearby: (id: string) => call((h) => h.p2p.cancelNearby(id), undefined),
        onNearbyEnded: (listener: (id: string, reason: string) => void) => persistSub((h) => h.p2p.onNearbyEnded(listener)),
        confirming: () => call((h) => h.p2p.confirming(), null),
        subscribeConfirming: (listener: () => void) => persistSub((h) => h.p2p.subscribeConfirming(listener)),
        allowNearby: (request: number) => callAsync("p2p.allowNearby", (h) => h.p2p.allowNearby(request)),
        denyNearby: (request: number) => callAsync("p2p.denyNearby", (h) => h.p2p.denyNearby(request)),
        forgetComputer: (id: string) => callAsync("p2p.forgetComputer", (h) => h.p2p.forgetComputer(id)),
        conversationFor: (computerId: string) => callAsync("p2p.conversationFor", (h) => h.p2p.conversationFor(computerId)),
        computerForConversation: (conversationId: string) => call((h) => h.p2p.computerForConversation(conversationId), null),
        conversations: {
          owns: (conversationId: string) => call((h) => h.p2p.conversations.owns(conversationId), false),
          channel: (conversationId: string) => kernelConversationChannel(conversationId),
          startTurn: (conversationId: string, turn: any, signal: any, onOffer: any) =>
            runSwapSafeP2pOp(signal, (h) => h.p2p.conversations.startTurn(conversationId, turn, signal, onOffer)),
          withdrawTurn: (conversationId: string, clientMsgId: string, signal: any) =>
            runSwapSafeP2pOp(signal, (h) => h.p2p.conversations.withdrawTurn(conversationId, clientMsgId, signal)),
          localCopy: (conversationId: string, p: string) =>
            callAsync("p2p.localCopy", (h) => h.p2p.conversations.localCopy(conversationId, p)),
          owner: (conversationId: string) => call((h) => h.p2p.conversations.owner(conversationId), null),
          away: (conversationId: string) => call((h) => h.p2p.conversations.away(conversationId), false),
        },
        retry: (computerId?: string) => call((h) => h.p2p.retry(computerId), undefined),
      },
      localOwner: {
        call: (name: string, args: unknown) => callAsync(`localOwner.${name}`, (h) => h.localOwner.call(name, args)),
        watch: (view: string, args: unknown, send: (frame: any) => void) =>
          call((h) => h.localOwner.watch(view, args, send), () => {}),
        fetch: (url: string, init: RequestInit) => callAsync("localOwner.fetch", (h) => h.localOwner.fetch(url, init)),
        imports: {
          list: () => callAsync("localOwner.imports.list", (h) => h.localOwner.imports.list()),
          claim: (item: string, subject: string, mark: string) =>
            callAsync("localOwner.imports.claim", (h) => h.localOwner.imports.claim(item, subject, mark)),
          reserve: (subject: string) => callAsync("localOwner.imports.reserve", (h) => h.localOwner.imports.reserve(subject)),
          reserveAsOf: (subject: string, asOf: number) =>
            callAsync("localOwner.imports.reserveAsOf", (h) => h.localOwner.imports.reserveAsOf(subject, asOf)),
          checkpoint: (item: string, subject: string, mark: string) =>
            callAsync("localOwner.imports.checkpoint", (h) => h.localOwner.imports.checkpoint(item, subject, mark)),
          driveFiles: () => callAsync("localOwner.imports.driveFiles", (h) => h.localOwner.imports.driveFiles()),
        },
        driveBlob: (p: string, version?: string) => callAsync("localOwner.driveBlob", (h) => h.localOwner.driveBlob(p, version)),
      },
      onFocusChange: (windowId: string, listener: (focused: boolean) => void) =>
        persistSub((h) => h.onFocusChange(windowId, listener)),
      isFocused: (windowId: string) => call((h) => h.isFocused(windowId), false),
      open: (openerId: string, url: string, frameName?: string, features?: string) =>
        call((h) => h.open(openerId, url, frameName, features), null),
      mounted: (engineId: string) => call((h) => h.mounted(engineId), undefined),
      unmounted: (engineId: string) => call((h) => h.unmounted(engineId), undefined),
      dialogs: {
        subscribe: (listener: () => void) => persistSub((h) => h.dialogs.subscribe(listener)),
        pending: () => call((h) => h.dialogs.pending(), []),
        answer: (id: number, response: number, checkboxChecked?: boolean) =>
          call((h) => h.dialogs.answer(id, response, checkboxChecked), undefined),
      },
      web: {
        elementId: (contentsId: number) => call((h) => h.web.elementId(contentsId), `web-${contentsId}`),
        schemes: (contentsId?: number) => call((h) => h.web.schemes(contentsId), []),
        request: (contentsId: number | undefined, request: any) => call((h) => h.web.request(contentsId, request), undefined),
        navigated: (contentsId: number, url: string, mainFrame?: boolean) =>
          call((h) => h.web.navigated(contentsId, url, mainFrame), undefined),
        titled: (contentsId: number, title: string) => call((h) => h.web.titled(contentsId, title), undefined),
        loaded: (contentsId: number, phase: string, url?: string, kept?: boolean) =>
          call((h) => h.web.loaded(contentsId, phase, url, kept), undefined),
        message: (contentsId: number, data: unknown) => call((h) => h.web.message(contentsId, data), undefined),
      },
      browser: {
        frames: (contentsId: number, listener: (src: string) => void, maxSize?: { width: number; height: number }) =>
          call((h) => h.browser.frames(contentsId, listener, maxSize), () => {}),
        input: (contentsId: number, event: Record<string, unknown>) => call((h) => h.browser.input(contentsId, event), undefined),
        surface: (contentsId: number, event: any) => call((h) => h.browser.surface(contentsId, event), undefined),
        insertText: (contentsId: number, text: string) => call((h) => h.browser.insertText(contentsId, text), undefined),
        focus: (contentsId: number) => call((h) => h.browser.focus(contentsId), undefined),
      },
    };
  }

  detachCurrent(): void {
    if (this.current) {
      try {
        this.lastWindowsSnapshot = runInHostScope(this.scope, () => this.current.windows.snapshot());
      } catch {}
    }
    for (const entry of this.subs) {
      try { entry.detach?.(); } catch {}
      entry.detach = null;
    }
    this.current = null;
    this.scope = null;
  }

  attach(next: any, scope: HostGenerationScope | null): void {
    if (refusedPublish("UI host", next ? scope : null)) return;
    this.detachCurrent();
    this.current = next;
    this.scope = scope;
    if (!next) return;
    for (const entry of this.subs) {
      try {
        entry.detach = runInHostScope(scope, () => entry.attach(next));
      } catch (error) {
        console.error("[ui-host-vault] re-attach subscription failed:", error);
      }
    }
  }
}

export const uiHostVault = new UiHostVault();

type ViewSubRecord = {
  filePath: string;
  theme: any;
  listener: (snapshot: any) => void;
  options?: { app?: boolean };
  shown: boolean;
  release: ((() => void) & { setShown?(next: boolean): void }) | null;
};

export class ViewsHostVault {
  private current: any = null;
  private scope: HostGenerationScope | null = null;
  private lastBackend: { client: any; account?: string | null } | null = null;
  private lastRemoteHelpers: any = null;
  private readonly subs = new Set<SubEntry>();
  private readonly viewSubs = new Set<ViewSubRecord>();
  readonly facade: any;

  constructor() {
    const self = this;
    const persistSub = (attach: (v: any) => () => void): (() => void) => {
      const entry: SubEntry = { attach, detach: null };
      self.subs.add(entry);
      if (self.current) {
        entry.detach = runInHostScope(self.scope, () => attach(self.current));
      }
      return () => {
        if (!self.subs.delete(entry)) return;
        try { entry.detach?.(); } catch {}
        entry.detach = null;
      };
    };
    const call = <R = any>(fn: (v: any) => R, fallback?: R): R => {
      const v = self.current;
      if (!v) return fallback as R;
      return runInHostScope(self.scope, () => fn(v));
    };

    this.facade = {
      isViewPath: (p: string) => call((v) => v.isViewPath(p), /\.view\.(tsx|ts|jsx|js)$/i.test(p)),
      subscribe(filePath: string, theme: any, listener: (snapshot: any) => void, options?: { app?: boolean }) {
        const record: ViewSubRecord = { filePath, theme, listener, options, shown: true, release: null };
        self.viewSubs.add(record);
        if (self.current) {
          record.release = runInHostScope(self.scope, () => self.current.subscribe(filePath, theme, listener, options));
        }
        const release = () => {
          if (!self.viewSubs.delete(record)) return;
          try { record.release?.(); } catch {}
          record.release = null;
        };
        const setShown = (next: boolean) => {
          record.shown = next;
          record.release?.setShown?.(next);
        };
        return Object.assign(release, { setShown });
      },
      helperStatus: (filePath: string) => call((v) => v.helperStatus(filePath), null),
      helperFetch: (params: Record<string, unknown>) =>
        self.current ? call((v) => v.helperFetch(params)) : Promise.reject(new Error("Stella on this computer is still starting. Try again in a moment.")),
      history: (filePath: string) => call((v) => v.history(filePath), []),
      previewing: (filePath: string) => call((v) => v.previewing(filePath), null),
      setPreview: (filePath: string, versionId: string | null) => call((v) => v.setPreview(filePath, versionId), undefined),
      onHistory(listener: (filePath: string) => void) {
        return persistSub((v) => v.onHistory(listener));
      },
      subscribePreview: (filePath: string, versionId: string, theme: any, listener: (snapshot: any) => void) =>
        call((v) => v.subscribePreview(filePath, versionId, theme, listener), () => undefined),
      restore: (filePath: string, versionId: string) =>
        inFlightGate.run("views.restore", async () => {
          const v = self.current;
          if (!v) return { restored: false, shared: false, error: "Views host unavailable." };
          return await runInHostScope(self.scope, () => v.restore(filePath, versionId));
        }),
      subscribeCanvas: (filePath: string, canvasId: number, listener: any) =>
        call((v) => v.subscribeCanvas(filePath, canvasId, listener), () => undefined),
      bindCanvas: (filePath: string, canvasId: number, binding: any) =>
        call((v) => v.bindCanvas(filePath, canvasId, binding), () => undefined),
      snapshot: (filePath: string) => call((v) => v.snapshot(filePath), null),
      dispatch: (filePath: string, handler: number, value?: unknown) => call((v) => v.dispatch(filePath, handler, value), undefined),
      key: (filePath: string, chord: string) => call((v) => v.key(filePath, chord), undefined),
      call: (filePath: string, method: string, args: unknown[], progress?: (value: unknown) => void) =>
        self.current ? call((v) => v.call(filePath, method, args, progress)) : Promise.reject(new Error("Stella on this computer is still starting. Try again in a moment.")),
      press: (filePath: string) => call((v) => v.press(filePath), undefined),
      viewport: (filePath: string, width: number, height: number) => call((v) => v.viewport(filePath, width, height), undefined),
      theme: (filePath: string, theme: any) => call((v) => v.theme(filePath, theme), undefined),
      restart: (filePath: string) => call((v) => v.restart(filePath), undefined),
      logs: (filePath: string) => call((v) => v.logs(filePath), []),
      offerMessages: (messages: readonly any[], conversationId?: string | null) =>
        call((v) => v.offerMessages(messages, conversationId), undefined),
      connectBackend(client: any, account?: string | null) {
        self.lastBackend = { client, account };
        call((v) => v.connectBackend(client, account), undefined);
      },
      connectRemoteHelpers(remote: any) {
        self.lastRemoteHelpers = remote;
        call((v) => v.connectRemoteHelpers(remote), undefined);
      },
      syncState: (filePath: string) => call((v) => v.syncState(filePath), null),
      onNotice(listener: (notice: any) => void) {
        return persistSub((v) => v.onNotice(listener));
      },
      reload: (filePath: string) => call((v) => v.reload(filePath), undefined),
      isShown: (filePath: string) => call((v) => v.isShown(filePath), false),
      onShot(listener: (job: any) => void) {
        return persistSub((v) => v.onShot(listener));
      },
      finishShot: (id: string, drawn: any) => call((v) => v.finishShot(id, drawn), Promise.resolve()),
    };
  }

  detachCurrent(): void {
    for (const entry of this.subs) {
      try { entry.detach?.(); } catch {}
      entry.detach = null;
    }
    for (const rec of this.viewSubs) {
      try { rec.release?.(); } catch {}
      rec.release = null;
    }
    this.current = null;
    this.scope = null;
  }

  attach(next: any, scope: HostGenerationScope | null): void {
    if (refusedPublish("views host", next ? scope : null)) return;
    this.detachCurrent();
    this.current = next;
    this.scope = scope;
    if (!next) return;
    runInHostScope(scope, () => {
      if (this.lastBackend) {
        try { next.connectBackend(this.lastBackend.client, this.lastBackend.account); } catch {}
      }
      if (this.lastRemoteHelpers) {
        try { next.connectRemoteHelpers(this.lastRemoteHelpers); } catch {}
      }
      for (const entry of this.subs) {
        try {
          entry.detach = entry.attach(next);
        } catch (error) {
          console.error("[views-host-vault] re-attach subscription failed:", error);
        }
      }
      for (const rec of this.viewSubs) {
        try {
          const rel = next.subscribe(rec.filePath, rec.theme, rec.listener, rec.options);
          rel.setShown?.(rec.shown);
          rec.release = rel;
        } catch (error) {
          console.error("[views-host-vault] re-subscribe failed:", error);
        }
      }
    });
  }
}

export const viewsHostVault = new ViewsHostVault();

export type KernelUiSwapBridge = {
  apply(paths: string[], sourceDir?: string): Promise<
    | { mode: "none" | "hot" }
    | { mode: "swap"; swaps: number }
    | { mode: "reload"; reason?: string }
    | { mode: "failed"; error: string; reloaded: boolean }
  >;
  quietFor(): Promise<number | null>;
  setWatcherPaused?(paused: boolean): void;
  /** Swaps in the interface build of the finished release unpacked at `slotDir` (an in-place update between slots). */
  applyRelease?(slotDir: string): Promise<
    | { mode: "swap"; swaps: number }
    | { mode: "reload"; reason?: string }
    | { mode: "failed"; error: string; reloaded: boolean }
  >;
};

export const hostSwapHooks = {
  checkCanTeardown: null as (() => Promise<{ ok: true } | { ok: false; reason: string }>) | null,
  uiBridge: null as KernelUiSwapBridge | null,
  getStats: (() => null) as () => HostSwapStats | null,
  handleControl: (async () => null) as (req: Request) => Promise<Response | null>,
  warnOnce,
};
