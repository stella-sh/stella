import { existsSync, realpathSync, rmSync, watch, type FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { command, engine, engineApi, now, onEngineEvent, request, type ElementInfo } from "../bridge";
import { createScopedRoot, pressedByKeys, type ScopedRoot } from "../reconciler";
import { createStore, makeUseStore, type AppState, type Store } from "../store";
import { MemoryStorage } from "../dom/storage";
import { WebContentsView, type WindowSnapshot } from "../platform/browser-window";
import { serveInBrowser, WebContents } from "../platform/web-contents";
import { createUiLoader } from "./ui-loader";
import { scopeUiFacing } from "./ui-scope";
import { desktopApiFor } from "./desktop-api";
import type { UiHost } from "./ui-host";
import { previewPage } from "./draft-preview-page";
import { DRAFT_REF_PREFIX, isDraftName, listWorktrees } from "@stella/node-shared/app-source/git";
import { prepareDraftDependencies } from "@stella/node-shared/app-source/draft-deps";
import { getSourceUrl } from "@stella/node-shared/renderer/window-url";
import { mainContext } from "./main-context";
import { UI_EXTERNALS } from "./host-modules";
import { t } from "../../main/services/i18n-service.js";

export type DraftPreview = {
  view: WebContentsView;
  url: string;
  dispose: () => void;
};

const RUNE_DIR = path.join(import.meta.dir, "../..");
const HOST_ENTRY = path.join(RUNE_DIR, "ui/App.tsx");
const GENERATIONS_PER_PREVIEW = 1_000_000;
const OFF_SCREEN: [number, number] = [-20_000, 0];
const DEFAULT_SIZE = { width: 1280, height: 720 };
const ACTIVE_FRAME_MS = 150;
const IDLE_FRAME_MS = 1000;
const ACTIVE_FOR_MS = 3000;
const POLL_GONE_MS = 4000;
const FIRST_FRAME_MS = 20_000;
const SETTLE_AFTER_MS = 3000;
const SETTLE_MAX_MS = 2000;
const READS = ["get", "useStore", "now", "snapshot", "pressedByKeys"];
const API_PATH = "/__preview/";
const SCHEME = "stella-preview";
/** The page's API answers only its own page: a header no other page can send without asking first (CORS). */
const API_HEADER = "x-stella-preview";
const IDLE_CLOSE_MS = 30_000;
const IDLE_CHECK_MS = 5_000;
const MISSING_POLL_MS = 10_000;
const GONE_SETTLE_MS = 500;

let opened = 0;

const realOrSelf = (dir: string) => {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

/** What a draft's build and its lazy imports may read: the draft, and the approved package set its node_modules links to. */
const draftReadRoots = (worktree: string) => [...new Set([realOrSelf(worktree), realOrSelf(path.join(worktree, "node_modules"))])];

const insideAny = (roots: string[], file: string) => {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return false;
  }
  return roots.some((root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
};

/** The draft's own app-folder relocation (`__stellaAppPath`/`__stellaAppUrl`) and computed `import()`, limited to its read set. */
const draftRelocation = (worktree: string, roots: string[]) => {
  const hostImport = (globalThis as { __stellaImport?: (specifier: unknown) => Promise<unknown> }).__stellaImport;
  return {
    __stellaAppPath: (relative: string) => path.join(worktree, relative),
    __stellaAppUrl: (relative: string) => pathToFileURL(path.join(worktree, relative)).href,
    __stellaImport: (specifier: unknown) => {
      const id = String(specifier);
      const file = id.startsWith("file:") ? fileURLToPath(id) : id;
      if (!path.isAbsolute(file) || !insideAny(roots, file)) {
        return Promise.reject(Object.assign(new Error(`A draft preview can't import ${id}: only files in the draft and its packages`), { code: "ERR_MODULE_NOT_FOUND" }));
      }
      return hostImport ? hostImport(file) : import(file);
    },
  };
};

type Frame = { seq: number; png: Uint8Array<ArrayBuffer> | null; hash: bigint | number; width: number; height: number; elements: PageElement[] };
export type PageElement = { key: string; role: string; label: string | null; text: string | null; rect: [number, number, number, number]; focused: boolean; focusable: boolean };

/** A build that failed opening a file or folder (Bun's resolver reports ENOENT in the message). */
const missingFile = (error: unknown) => (error as { code?: unknown } | null)?.code === "ENOENT" || /\bENOENT\b/.test(String((error as Error | null)?.message ?? error));

const errorText = (error: unknown) => (error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 4000);

const pageElements = (list: ElementInfo[]): PageElement[] =>
  list
    .filter((e) => !e.inert && e.opacity > 0.01 && e.rect[2] >= 1 && e.rect[3] >= 1 && (e.label || e.text || e.focusable || (e.role && e.role !== "text" && e.role !== "group")))
    .map((e) => ({ key: e.key ?? e.path, role: e.role, label: e.label, text: e.text, rect: e.rect, focused: e.focused, focusable: e.focusable }));

class Preview {
  readonly engineId: string;
  private readonly renderer: WebContents;
  private readonly loader: ReturnType<typeof createUiLoader>;
  private readonly root: ScopedRoot;
  private readonly snapshot: WindowSnapshot;
  private readonly globals: Record<string, unknown>;
  private readonly readRoots: string[];
  private readonly watchers: FSWatcher[] = [];
  private readonly shotPath: string;
  private readonly store: Store = createStore({} as AppState);
  private seeded = false;
  private error: string | null = null;
  private rendered = false;
  private shown: ReturnType<typeof createElement> | null = null;
  private disposed = false;
  private building: Promise<void> | null = null;
  private buildAgain = false;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private size = { ...DEFAULT_SIZE };
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private frame: Frame = { seq: 0, png: null, hash: 0, width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height, elements: [] };
  private frameWaiters: Array<() => void> = [];
  private ackWaiters: Array<{ seq: number; resolve: () => void }> = [];
  private capturing: Promise<void> | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPoll = 0;
  private lastActive = 0;
  private pageLoads = 0;
  private renderedAt = 0;
  private holds = 0;
  private readonly createdAt = Date.now();
  private readonly idleTimer: ReturnType<typeof setInterval>;

  constructor(readonly name: string, readonly worktree: string, private readonly onClosed: () => void) {
    const n = ++opened;
    this.engineId = `preview:${name}`;
    const url = getSourceUrl("full");
    this.renderer = new WebContents({ partition: `stella-preview-${name}` });
    this.renderer.actsAsAppRenderer(url);
    this.renderer.on("did-start-loading", () => void this.build());
    this.shotPath = path.join(os.tmpdir(), `stella-preview-${process.pid}-${n}.png`);
    this.root = createScopedRoot(this.engineId, { kind: "background", isolated: true, position: OFF_SCREEN }, this.engineId, (error) => this.fail(error));
    this.snapshot = {
      id: this.engineId,
      engineId: this.engineId,
      contentsId: this.renderer.id,
      kind: "app",
      mode: "full",
      url,
      title: `Preview: ${name}`,
      visible: true,
      activate: true,
      focusable: false,
      alwaysOnTop: false,
      opacity: 1,
      ignoreMouseEvents: false,
      forwardMouseEvents: false,
      bounds: { x: OFF_SCREEN[0], y: OFF_SCREEN[1], ...this.size },
      resizable: false,
      frameless: true,
      transparent: false,
      skipTaskbar: true,
      windowKind: "background" as WindowSnapshot["windowKind"],
      fullscreen: false,
      reloadToken: 0,
      zoom: 1,
      parentId: null,
      openerId: null,
      frameName: null,
      modal: false,
      views: [],
      browser: false,
      drawsNothing: false,
    };
    this.readRoots = draftReadRoots(worktree);
    this.globals = this.createGlobals();
    const ui = path.join(worktree, "packages/desktop-rune");
    this.loader = createUiLoader({
      entry: path.join(ui, "ui/App.tsx"),
      tsconfig: path.join(ui, "tsconfig.build.json"),
      external: UI_EXTERNALS,
      confinedTo: this.readRoots,
      requireFrom: HOST_ENTRY,
      firstGeneration: n * GENERATIONS_PER_PREVIEW,
      globals: () => this.globals,
    });
    this.loader.warm();
    this.idleTimer = setInterval(() => this.closeIfIdle(), IDLE_CHECK_MS);
    this.idleTimer.unref?.();
    for (const dir of [path.join(ui, "ui")]) {
      if (!existsSync(dir)) continue;
      try {
        this.watchers.push(watch(dir, { recursive: true }, (_event, file) => {
          if (file && /\.(tsx?|json|css)$/.test(String(file))) this.scheduleRebuild();
        }));
      } catch (error) {
        console.error(`[preview] not watching ${dir}:`, error);
      }
    }
  }

  private createGlobals(): Record<string, unknown> {
    const g = globalThis as any;
    const app = g.stella as Record<string, any>;
    const engineId = this.engineId;
    const windowEvents = new EventTarget();
    const documentEvents = new EventTarget();
    const events = (target: EventTarget) => ({
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });
    const localStorage = new MemoryStorage();
    try {
      const seed = g.localStorage as Storage;
      for (let i = 0; i < seed.length; i++) {
        const key = seed.key(i);
        if (key !== null) localStorage.setItem(key, seed.getItem(key) ?? "");
      }
    } catch {}
    const desktop = desktopApiFor(this.renderer);
    const shadow = (target: object, own: Record<PropertyKey, unknown>) => {
      const bound = new WeakMap<Function, Function>();
      const bind = (fn: Function) => {
        const known = bound.get(fn);
        if (known) return known;
        const made = fn.bind(target);
        bound.set(fn, made);
        return made;
      };
      return new Proxy(target, {
        get(t, key) {
          if (key in own) return own[key];
          const value = Reflect.get(t, key);
          return typeof value === "function" && !/^[A-Z]/.test(String(key)) ? bind(value) : value;
        },
        set(_t, key, value) { own[key] = value; return true; },
        has(t, key) { return key in own || key in t; },
        deleteProperty(_t, key) { delete own[key]; return true; },
      });
    };
    const scopedRequest = <T = void>(cmd: string, args: Record<string, unknown> = {}) =>
      request<T>(cmd, args.window == null ? { ...args, window: engineId } : args);
    const scopedCommand = (v: Record<string, unknown>) => command(v.window == null ? { ...v, window: engineId } : v);
    const appHost = app.host as UiHost | undefined;
    const shown = [this.snapshot];
    const noDialogs: never[] = [];
    const windows = { subscribe: (_listener: () => void) => () => {}, snapshot: () => shown };
    const host = appHost && scopeUiFacing({
      imagePreview: appHost.imagePreview,
      windows,
      apiFor: (id: string) => (id === engineId ? desktop : null),
      onFocusChange: (_id: string, _listener: (focused: boolean) => void) => () => {},
      isFocused: (_id: string) => false,
      open: (_opener: string, _url: string) => null,
      mounted: (_id: string) => {},
      unmounted: (_id: string) => {},
      dialogs: { subscribe: (_listener: () => void) => () => {}, pending: () => noDialogs, answer: () => {} },
      web: appHost.web,
      browser: appHost.browser,
    } as Partial<UiHost>, READS);
    const stella = {
      store: this.store,
      useStore: makeUseStore(this.store),
      command: scopedCommand,
      now,
      engine: engineApi(scopedRequest, scopedCommand),
      on: onEngineEvent,
      windowPortal: this.root.windowPortal,
      pressedByKeys,
      host,
      get chat() { return app.chat; },
    };
    scopeUiFacing(stella, READS);
    const sessionStorage = new MemoryStorage();
    const relocation = draftRelocation(this.worktree, this.readRoots);
    const windowOwn: Record<PropertyKey, unknown> = { ...events(windowEvents), localStorage, sessionStorage, desktop, stella, ...relocation };
    const documentOwn: Record<PropertyKey, unknown> = { ...events(documentEvents) };
    const window = shadow(g, windowOwn);
    const document = shadow(g.document, documentOwn);
    for (const key of ["window", "self", "globalThis", "top", "parent", "frames"]) windowOwn[key] = window;
    windowOwn.document = document;
    documentOwn.defaultView = window;
    return { window, self: window, globalThis: window, document, localStorage, sessionStorage, desktop, stella, ...relocation, ...events(windowEvents) };
  }

  build(): Promise<void> {
    if (this.building) {
      this.buildAgain = true;
      return this.building;
    }
    const run = (async () => {
      do {
        this.buildAgain = false;
        await this.buildOnce();
      } while (this.buildAgain && !this.disposed);
    })().finally(() => { this.building = null; });
    this.building = run;
    return run;
  }

  private scheduleRebuild() {
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = setTimeout(() => { this.rebuildTimer = null; void this.build(); }, 60);
  }

  private closeIfGone() {
    const present = (rel: string) => existsSync(path.join(this.worktree, rel));
    if (present(".git") && present("packages/desktop-rune/ui")) return false;
    this.error = t("desktop.draftPreview.gone", { name: this.name });
    console.error(`[preview] ${this.name}: the draft is gone`);
    this.close();
    closePagesShowing(this.name);
    return true;
  }

  private async buildOnce() {
    if (this.disposed || this.closeIfGone()) return;
    const t0 = now();
    try {
      const mod = await this.loader.load();
      if (this.disposed) return;
      const tree = mod.Root ? createElement(mod.Root as ComponentType) : mod.App ? createElement("window", { id: this.engineId }, createElement(mod.App as ComponentType)) : null;
      if (!tree) {
        this.loader.revert();
        throw new Error("The draft's ui/App.tsx exports neither Root nor App.");
      }
      if (!this.seeded) {
        this.seeded = true;
        this.store.set(mod.initialState?.() ?? {});
      }
      const failed = this.root.renderChecked(this.loader.wrap(tree));
      if (failed) {
        if (this.loader.revert() && this.shown) this.root.renderChecked(this.loader.wrap(this.shown));
        this.loader.retireReplaced();
        throw failed.error;
      }
      this.shown = tree;
      this.error = null;
      this.rendered = true;
      this.renderedAt = Date.now();
      this.loader.retireReplaced();
      const { kind, swap } = this.loader.lastLoad();
      console.error(`[preview] ${this.name}: built and rendered in ${(now() - t0).toFixed(0)} ms (${kind}${swap && kind !== "fresh" ? `, ${swap.evaluated} modules` : ""})`);
    } catch (error) {
      if (this.disposed || this.closeIfGone()) return;
      if (missingFile(error)) {
        await new Promise((resolve) => setTimeout(resolve, GONE_SETTLE_MS));
        if (this.disposed || this.closeIfGone()) return;
      }
      this.fail(error);
    }
    if (this.disposed) return;
    this.active();
    void this.capture(true);
  }

  private fail(error: unknown) {
    this.error = errorText(error);
    console.error(`[preview] ${this.name}:`, error);
    this.frame = { ...this.frame, seq: this.frame.seq + 1 };
    this.wake();
  }

  private active() {
    this.lastActive = Date.now();
    this.loop();
  }

  private loop() {
    if (this.loopTimer || this.disposed) return;
    const tick = async () => {
      this.loopTimer = null;
      if (this.disposed || Date.now() - this.lastPoll > POLL_GONE_MS) return;
      await this.capture(false);
      const busy = Date.now() - this.lastActive < ACTIVE_FOR_MS;
      this.loopTimer ??= setTimeout(() => void tick(), busy ? ACTIVE_FRAME_MS : IDLE_FRAME_MS);
    };
    this.loopTimer = setTimeout(() => void tick(), 0);
  }

  private capture(force: boolean): Promise<void> {
    if (!this.rendered || this.disposed) return Promise.resolve();
    if (this.capturing) return force ? this.capturing.then(() => this.capture(true)) : this.capturing;
    const run = (async () => {
      const shot = await engine.control.screenshot(this.shotPath, this.engineId).catch(() => null);
      if (!shot || this.disposed) return;
      const png = new Uint8Array(await Bun.file(shot.path).arrayBuffer());
      const hash = Bun.hash(png);
      if (!force && hash === this.frame.hash) return;
      const elements = pageElements(await engine.control.elements(this.engineId).catch(() => [] as ElementInfo[]));
      const scale = shot.scale || 1;
      this.frame = { seq: this.frame.seq + 1, png, hash, width: Math.round(shot.width / scale), height: Math.round(shot.height / scale), elements };
      if (!force) this.lastActive = Date.now();
      this.wake();
    })().catch((error) => console.error(`[preview] ${this.name}: capture failed:`, error)).finally(() => { this.capturing = null; });
    this.capturing = run;
    return run;
  }

  private wake() {
    for (const resolve of this.frameWaiters.splice(0)) resolve();
  }

  async fresh() {
    const until = Date.now() + FIRST_FRAME_MS;
    while (!this.disposed && Date.now() < until && (this.building || this.rebuildTimer || (!this.rendered && !this.error) || !this.lastPoll)) await Bun.sleep(25);
    if (this.disposed || !this.rendered) return;
    if (Date.now() - this.renderedAt < SETTLE_AFTER_MS) await this.settled();
    await this.capture(true);
    if (Date.now() - this.lastPoll > POLL_GONE_MS) return;
    const seq = this.frame.seq;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 2000);
      function done() { clearTimeout(timer); resolve(); }
      this.ackWaiters.push({ seq, resolve: done });
    });
  }

  private async settled() {
    const until = Date.now() + SETTLE_MAX_MS;
    let last = "";
    while (!this.disposed && Date.now() < until) {
      const list = await engine.control.elements(this.engineId).catch(() => [] as ElementInfo[]);
      const now = JSON.stringify(list.map((e) => [e.key, e.rect, e.opacity]));
      if (now === last) return;
      last = now;
      await Bun.sleep(120);
    }
  }

  private acked(seen: number) {
    this.ackWaiters = this.ackWaiters.filter((w) => (w.seq <= seen ? (w.resolve(), false) : true));
  }

  private resize(width: number, height: number) {
    if (!(width >= 1 && height >= 1) || (width === this.size.width && height === this.size.height)) return;
    this.size = { width: Math.round(width), height: Math.round(height) };
    this.snapshot.bounds = { x: OFF_SCREEN[0], y: OFF_SCREEN[1], ...this.size };
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      void engine.window.setBounds(this.engineId, this.snapshot.bounds).catch(() => {}).then(() => this.active());
    }, 80);
  }

  async serve(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith(API_PATH)) {
      if (req.method !== "GET" || (url.pathname !== "/" && !url.pathname.endsWith(".html"))) return new Response(null, { status: 404 });
      if (this.pageLoads++ > 0 || !this.rendered) void this.build();
      this.lastPoll = 0;
      return new Response(previewPage(this.name), { headers: PAGE_HEADERS });
    }
    if (req.headers.get(API_HEADER) !== "1") return new Response(null, { status: 403 });
    const route = url.pathname.slice(API_PATH.length);
    if (route === "next") {
      if (!this.rendered && !this.building && !this.error) void this.build();
      const seen = Number(url.searchParams.get("seen") ?? 0);
      this.lastPoll = Date.now();
      this.acked(seen);
      this.resize(Number(url.searchParams.get("w")), Number(url.searchParams.get("h")));
      this.loop();
      if (this.frame.seq <= seen) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 10_000);
          const self = this;
          function done() { clearTimeout(timer); self.frameWaiters = self.frameWaiters.filter((w) => w !== done); resolve(); }
          this.frameWaiters.push(done);
        });
      }
      const f = this.frame;
      return Response.json({ seq: f.seq, png: f.png ? f.seq : 0, width: f.width, height: f.height, elements: f.elements, error: this.error, building: this.building !== null }, { headers: { "cache-control": "no-store" } });
    }
    if (route.startsWith("frame/")) {
      const png = this.frame.png;
      return png ? new Response(png, { headers: { "content-type": "image/png", "cache-control": "no-store" } }) : new Response(null, { status: 404 });
    }
    if (route === "input" && req.method === "POST") {
      const events = (await req.json().catch(() => [])) as Record<string, unknown>[];
      if (Array.isArray(events) && events.length > 0 && this.rendered) {
        await engine.control.input(events.map((e) => ({ t: 0, ...e })), this.engineId).catch((error) => console.error(`[preview] ${this.name}: input failed:`, error));
        this.active();
      }
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }

  hold() {
    this.holds++;
  }

  release() {
    this.holds = Math.max(0, this.holds - 1);
    this.closeIfIdle();
  }

  private closeIfIdle() {
    if (this.disposed || this.holds > 0) return;
    const since = Math.max(this.lastPoll, this.createdAt);
    if (Date.now() - since >= IDLE_CLOSE_MS) this.close();
  }

  close() {
    if (this.disposed) return;
    this.dispose();
    this.onClosed();
  }

  private dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.idleTimer);
    for (const w of this.watchers.splice(0)) w.close();
    for (const t of [this.rebuildTimer, this.resizeTimer, this.loopTimer]) if (t) clearTimeout(t);
    this.wake();
    this.acked(Number.MAX_SAFE_INTEGER);
    try { this.root.unmount(); } catch (error) { console.error(`[preview] ${this.name}: unmount failed:`, error); }
    this.loader.retireAll();
    this.loader.dispose();
    this.renderer.destroy();
    rmSync(this.shotPath, { force: true });
    console.error(`[preview] ${this.name}: closed`);
  }
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // Shown only as a page of its own: no other page can frame it and drive it.
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

const previews = new Map<string, Promise<Preview>>();

export async function disposeDraftPreviews(): Promise<void> {
  const running = [...previews.values()];
  previews.clear();
  for (const opening of running) {
    try {
      const preview = await opening;
      preview.close();
    } catch {}
  }
}

const stellaAppDir = (): string | null => {
  const context = mainContext();
  return (context?.state.stellaAppDir as string | undefined) ?? (context?.config.stellaAppDir as string | undefined) ?? null;
};

const previewFor = (name: string, appDir: string): Promise<Preview> => {
  let opening = previews.get(name);
  if (opening) return opening;
  opening = (async () => {
    if (!isDraftName(name)) throw new Error(`"${name}" is not a valid draft name.`);
    const branch = `${DRAFT_REF_PREFIX}${name}`;
    const worktree = (await listWorktrees(appDir)).find((tree) => tree.branch === branch);
    if (!worktree) throw new Error(`No draft named "${name}" is in progress (no worktree on draft/${name}).`);
    const deps = await prepareDraftDependencies({ draftRoot: worktree.path, appRoot: appDir });
    console.error(`[preview] ${name}: dependencies ${deps.mode} in ${deps.ms} ms`);
    const preview: Preview = new Preview(name, worktree.path, () => { if (previews.get(name) === opening) previews.delete(name); });
    return preview;
  })();
  previews.set(name, opening);
  opening.catch(() => { if (previews.get(name) === opening) previews.delete(name); });
  return opening;
};

const openPreviewAt = async (url: string): Promise<Preview | null> => {
  let name: string;
  try { name = new URL(url).hostname; } catch { return null; }
  return (await previews.get(name)?.catch(() => null)) ?? null;
};

const unavailable = async (req: Request, name: string, error: unknown): Promise<Response> => {
  const url = new URL(req.url);
  const message = errorText(error).split("\n")[0]!;
  if (!url.pathname.startsWith(API_PATH)) return new Response(previewPage(name), { headers: PAGE_HEADERS });
  if (req.headers.get(API_HEADER) !== "1") return new Response(null, { status: 403 });
  if (url.pathname.slice(API_PATH.length) !== "next") return new Response(null, { status: 404 });
  const seen = Number(url.searchParams.get("seen") ?? 0);
  if (seen > 0) await Bun.sleep(MISSING_POLL_MS);
  return Response.json({ seq: seen + 1, png: 0, width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height, elements: [], error: message, building: false }, { headers: { "cache-control": "no-store" } });
};

serveInBrowser(SCHEME, {
  async fetch(req) {
    let name = "";
    try { name = new URL(req.url).hostname; } catch {}
    const appDir = stellaAppDir();
    if (!appDir) return await unavailable(req, name, new Error("Stella previews are available only when Stella runs from source."));
    try {
      return await (await previewFor(name, appDir)).serve(req);
    } catch (error) {
      return await unavailable(req, name, error);
    }
  },
  async beforeCapture(contents) {
    await (await openPreviewAt(contents.getURL()))?.fresh();
  },
});

const closePagesShowing = (name: string) => {
  for (const contents of WebContents.getAllWebContents()) {
    let url: URL;
    try { url = new URL(contents.getURL()); } catch { continue; }
    if (url.protocol !== `${SCHEME}:` || url.hostname !== name) continue;
    console.error(`[preview] ${name}: closing the page that showed it (${contents.id})`);
    contents.close();
  }
};

const previewUrl = (name: string) => `${SCHEME}://${name}/`;

export const openDraftPreview = async (options: {
  name: string;
  stellaAppDir: string;
  offscreen?: boolean;
}): Promise<DraftPreview> => {
  const preview = await previewFor(options.name, options.stellaAppDir);
  preview.hold();
  const view = new WebContentsView({ webPreferences: { partition: `stella-preview-${options.name}`, offscreen: options.offscreen } });
  let released = false;
  return {
    view,
    url: previewUrl(options.name),
    dispose: () => {
      if (released) return;
      released = true;
      preview.release();
    },
  };
};
