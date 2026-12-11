// WebContents for Rune. An "app" contents (Stella's renderer origin) is a React tree in this
// process: the services' events reach its UI through `uiEvents`, executeJavaScript runs in the host realm. Web content
// in a window is an engine <webview>. Web content in a WebContentsView or an offscreen window (the
// in-app browser's tabs, page snapshots, media probes) is a page in the on-demand Chromium, with
// the real DevTools protocol behind webContents.debugger.

import { EventEmitter } from "node:events";
import { UiEventListeners } from "./ui-events";
import { defaultSession, fetchProtocolIn, frameOf, sessionFor, type Session } from "./session";
import { warnOnce } from "./engine";
import type { WindowOpenHandler } from "./browser-window";
import { ChromiumPage, toStandIn, type PageKey, type PagePointer, type PageWheel, type ScreencastFrame } from "./chromium-page";
import { chromiumTargetFor } from "./chromium-profiles";
import { nativeImage } from "./native-image";
import { attachHostScopeToEmitter, runAsKernel } from "../kernel/host-scope";

export const APP_SCHEME = "stella-app:";
const BROWSER_SCHEMES = new Set(["http", "https", "file", "about", "data", "blob", "chrome", "devtools", "javascript"]);

export type ContentsKind = "app" | "web";

export const contentsKindOf = (url: string): ContentsKind => (url.startsWith(APP_SCHEME) ? "app" : "web");

export type WebContentsHost = {
  onNavigate?(contents: WebContents, url: string): void;
  onPopup?(opener: WebContents, targetId: string, url: string): void;
  onReload?(contents: WebContents): void;
  onFocus?(contents: WebContents): void;
  onZoom?(contents: WebContents): void;
  evaluateWeb?(contents: WebContents, code: string): Promise<unknown>;
};

const all = new Map<number, WebContents>();

/**
 * A custom scheme every page of the on-demand browser loads, whatever its session: an agent's tab
 * can open it, navigate to it and reload it like any web address (the draft preview's
 * `stella-preview:`). `beforeCapture` runs before a page showing it is captured.
 */
export type BrowserScheme = {
  fetch(request: Request, contents: WebContents): Response | null | Promise<Response | null>;
  beforeCapture?(contents: WebContents): Promise<void> | void;
};
const browserSchemes = new Map<string, BrowserScheme>();

/** Serves `scheme` in every browser page from now on; returns the undo. */
export function serveInBrowser(scheme: string, server: BrowserScheme) {
  const key = scheme.toLowerCase();
  browserSchemes.set(key, server);
  return () => { if (browserSchemes.get(key) === server) browserSchemes.delete(key); };
}

const schemeOf = (url: string) => {
  const i = url.indexOf(":");
  return i > 0 ? url.slice(0, i).toLowerCase() : "";
};

const zoomOrigin = (url: string) => {
  try { return new URL(url).host || null; } catch { return null; }
};
let nextId = 1;

type DebuggerSession = Awaited<ReturnType<ChromiumPage["attachDebugger"]>>;

class Debugger extends EventEmitter {
  private session: Promise<DebuggerSession> | null = null;
  constructor(private readonly contents: WebContents) { super(); this.setMaxListeners(0); attachHostScopeToEmitter(this); }
  attach(_protocolVersion?: string) {
    if (this.session) throw new Error("Another debugger is already attached to this target.");
    if (!this.contents.isBrowserBacked) {
      warnOnce("debugger", `webContents.debugger needs a Chromium page; ${this.contents.getURL() || "this page"} is not one`);
      throw new Error("The DevTools protocol is available only for pages in the on-demand Chromium browser.");
    }
    const session = this.contents.chromiumPage().then((page) => page.attachDebugger(
      (method, params, sessionId) => this.emit("message", { preventDefault() {} }, method, params, sessionId),
      (reason) => {
        if (this.session !== session) return;
        this.session = null;
        this.emit("detach", { preventDefault() {} }, reason);
      },
    ));
    session.catch((error) => {
      if (this.session !== session) return;
      this.session = null;
      this.emit("detach", { preventDefault() {} }, `target closed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.session = session;
  }
  isAttached() { return this.session !== null; }
  detach() {
    const session = this.session;
    if (!session) throw new Error("No debugger is attached.");
    this.session = null;
    void session.then((s) => s.detach(), () => {});
  }
  async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any> {
    if (!this.session) throw new Error("No target available");
    if (method === "Page.captureScreenshot") await this.contents.prepareCapture();
    // An agent navigating to one of the host's schemes reaches it at its stand-in, as a load does.
    if (method === "Page.navigate" && typeof params?.url === "string") params = { ...params, url: await this.contents.standInFor(params.url) };
    return await (await this.session).send(method, params, sessionId);
  }
}

class NavigationHistory {
  private readonly entries: string[] = [];
  private index = -1;
  push(url: string) { this.entries.splice(this.index + 1); this.entries.push(url); this.index = this.entries.length - 1; }
  canGoBack() { return this.index > 0; }
  canGoForward() { return this.index < this.entries.length - 1; }
  goBack() { return this.canGoBack() ? this.entries[--this.index] : null; }
  goForward() { return this.canGoForward() ? this.entries[++this.index] : null; }
  length() { return this.entries.length; }
  clear() { this.entries.length = 0; this.index = -1; }
  replace(entries: string[], index: number) { this.entries.splice(0, this.entries.length, ...entries); this.index = index; }
}

/**
 * Electron's events, plus `page-loaded`: a page itself finished loading (the engine's WebView or
 * Chromium said so; a load that failed may count). A WebView-backed `loadURL` reports
 * `did-finish-load` as soon as it commits the URL, before the page has reached its server.
 */
export class WebContents extends EventEmitter {
  static host: WebContentsHost = {};

  readonly id = nextId++;
  readonly session: Session;
  /** What the services send this contents' UI (ui-events.ts). */
  readonly uiEvents = new UiEventListeners();
  readonly debugger: Debugger;
  readonly navigationHistory = new NavigationHistory();
  readonly mainFrame: { url: string; origin: string; routingId: number; processId: number; frameTreeNodeId: number; executeJavaScript: (code: string) => Promise<unknown>; isDestroyed: () => boolean; frames: unknown[]; framesInSubtree: unknown[] };
  owner: { id: number } | null = null;
  audioMuted = false;
  private zoom = 0;
  private userAgent = "";
  backgroundThrottling = true;
  private url = "";
  private title = "";
  private loading = false;
  private destroyed = false;
  private focused = false;
  private windowOpenHandler: WindowOpenHandler | null = null;
  private devToolsOpen = false;
  private readonly browser: boolean;
  private readonly offscreen: boolean;
  private readonly adoptTarget: string | undefined;
  private page: Promise<ChromiumPage> | null = null;
  private livePage: ChromiumPage | null = null;
  private userAgentSet = false;
  private viewport: { width: number; height: number } | null = null;
  private appStandIn = false;
  /** Runs before the page is captured. */
  beforeCapture: (() => Promise<void>) | null = null;

  /**
   * `browser`: web pages load in the on-demand Chromium (a WebContentsView, an offscreen window, a
   * popup a Chromium page opened). `adoptTarget` binds the contents to a page Chromium already has.
   */
  constructor(options: { partition?: string; session?: Session; offscreen?: boolean; browser?: boolean; adoptTarget?: string } = {}) {
    super();
    this.offscreen = options.offscreen ?? false;
    this.browser = options.browser ?? this.offscreen;
    this.adoptTarget = options.adoptTarget;
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
    this.session = options.session ?? sessionFor(options.partition);
    this.debugger = new Debugger(this);
    const self = this;
    this.mainFrame = {
      get url() { return self.url; },
      get origin() { try { return new URL(self.url).origin; } catch { return ""; } },
      routingId: this.id,
      processId: process.pid,
      frameTreeNodeId: this.id,
      executeJavaScript: (code: string) => this.executeJavaScript(code),
      isDestroyed: () => this.destroyed,
      frames: [],
      framesInSubtree: [],
    };
    all.set(this.id, this);
  }

  get kind(): ContentsKind { return this.appStandIn ? "web" : contentsKindOf(this.url); }

  /**
   * Carries a Stella page's identity (its `stella-app:` URL, so its IPC is the app's) without
   * showing anything, and is never the app to the host (a reload doesn't swap the UI): the draft
   * preview's renderer, whose window the engine draws.
   */
  actsAsAppRenderer(url: string) {
    if (this.browser) throw new Error("A browser page can't stand in for the app's renderer.");
    this.appStandIn = true;
    this.url = url;
  }

  /** Brings what the page shows up to date before it is captured (an agent's screenshot). */
  async prepareCapture() {
    await this.beforeCapture?.().catch(() => {});
    await Promise.resolve(browserSchemes.get(schemeOf(this.url))?.beforeCapture?.(this)).catch(() => {});
  }

  /** `url` as the page loads it: a scheme the host serves goes to its stand-in, which the page serves from then on. */
  async standInFor(url: string) {
    const server = this.schemeServer();
    if (!server.schemes.includes(schemeOf(url))) return url;
    const page = await this.chromiumPage();
    if (!page.servesScheme(schemeOf(url))) await page.serveSchemes(server);
    return toStandIn(url, server.schemes);
  }

  /** Its web pages are Chromium pages: debugger, capturePage and input are the real ones. */
  get isBrowserBacked() { return this.browser && this.kind === "web"; }

  /** The Chromium page behind this contents, opened on first use. */
  chromiumPage(): Promise<ChromiumPage> {
    if (this.destroyed) return Promise.reject(new Error("WebContents was destroyed"));
    if (this.page) return this.page;
    const opening = (async () => {
      const target = await chromiumTargetFor(this.session);
      const initialViewport = this.viewport ? { ...this.viewport } : undefined;
      const page = await ChromiumPage.open({
        ...target,
        targetId: this.adoptTarget,
        viewport: initialViewport,
        userAgent: () => (this.userAgentSet ? this.userAgent : this.session.getUserAgent()),
      });
      if (this.destroyed) {
        void page.close();
        throw new Error("WebContents was destroyed");
      }
      this.bindPage(page);
      // Apply any viewport or UA changes that arrived while the page was opening.
      const latestUa = this.userAgentSet ? this.userAgent : this.session.getUserAgent();
      const followUps: Promise<unknown>[] = [];
      if (this.viewport && (this.viewport.width !== page.size.width || this.viewport.height !== page.size.height)) {
        followUps.push(page.setViewport(this.viewport.width, this.viewport.height).catch(() => {}));
      }
      followUps.push(page.setUserAgent(latestUa).catch(() => {}));
      await Promise.all(followUps);
      return page;
    })();
    this.page = opening;
    opening.catch((error) => {
      if (this.page === opening) this.page = null;
      console.error(`[chromium] page for contents ${this.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return opening;
  }

  private bindPage(page: ChromiumPage) {
    this.livePage = page;
    runAsKernel(() => {
      page.on("loadStart", () => {
        if (this.loading) return;
        this.loading = true;
        this.emit("did-start-loading");
      });
      page.on("requestedNavigation", (url: string, prevent: () => void) => {
        let prevented = false;
        const event = { url, isMainFrame: true, isSameDocument: false, frame: this.mainFrame, preventDefault() { prevented = true; }, get defaultPrevented() { return prevented; } };
        this.emit("will-navigate", event, url);
        if (prevented) prevent();
        else this.emit("did-start-navigation", event, url, false, true);
      });
      page.on("navigated", (url: string, sameDocument: boolean, status: number) => {
        this.url = url;
        if (sameDocument) this.emit("did-navigate-in-page", { url, isMainFrame: true }, url, true, process.pid, this.id);
        else this.emit("did-navigate", { url }, url, status, "OK");
        WebContents.host.onNavigate?.(this, url);
        void page.history().then((h) => {
          this.navigationHistory.replace(h.entries.map((e) => e.url), h.currentIndex);
        }, () => {});
      });
      page.on("domReady", () => this.emit("dom-ready"));
      page.on("loaded", () => {
        this.emit("did-frame-finish-load", {}, true, process.pid, this.id);
        this.emit("did-finish-load");
        this.emit("page-loaded");
      });
      page.on("loadStop", () => {
        if (!this.loading) return;
        this.loading = false;
        this.emit("did-stop-loading");
      });
      page.on("loadFailed", (code: number, description: string, url: string) => {
        this.emit("did-fail-load", { preventDefault() {} }, code, description, url, true, process.pid, this.id);
      });
      page.on("title", (title: string) => { if (title && title !== this.title) this.setTitle(title); });
      page.on("crashed", () => this.emit("render-process-gone", { preventDefault() {} }, { reason: "crashed", exitCode: 0 }));
      page.on("popup", (targetId: string, url: string) => WebContents.host.onPopup?.(this, targetId, url));
      page.on("closed", () => {
        if (this.livePage !== page) return;
        this.livePage = null;
        this.page = null;
        if (this.loading) { this.loading = false; this.emit("did-stop-loading"); }
        if (!this.destroyed) this.emit("render-process-gone", { preventDefault() {} }, { reason: "killed", exitCode: 0 });
      });
    });
  }

  /** Sizes the page's viewport (CSS px), as a WebContentsView's bounds or an offscreen window's size would. */
  setPageSize(width: number, height: number) {
    if (width < 1 || height < 1) return;
    this.viewport = { width: Math.round(width), height: Math.round(height) };
    void this.livePage?.setViewport(this.viewport.width, this.viewport.height).catch(() => {});
  }

  /** Input from the UI's surface for this page (CSS px). */
  surfaceInput(event: { pointer: PagePointer } | { wheel: PageWheel } | { key: PageKey }) {
    const page = this.livePage;
    if (!page) return;
    const sent = "pointer" in event ? page.pointer(event.pointer) : "wheel" in event ? page.wheel(event.wheel) : page.key(event.key);
    sent.catch(() => {});
    if ("pointer" in event && event.pointer.kind === "down") this.focus();
  }

  /** Streams the page's frames (JPEG) while the UI shows it; returns the stop. */
  streamFrames(listener: (frame: ScreencastFrame) => void, maxSize?: { width: number; height: number }) {
    let stopped = false;
    let started: ChromiumPage | null = null;
    void this.chromiumPage().then(async (page) => {
      if (stopped) return;
      started = page;
      await page.startScreencast(listener, maxSize);
    }).catch(() => {});
    return () => {
      stopped = true;
      void started?.stopScreencast();
    };
  }

  static getAllWebContents() { return [...all.values()].filter((c) => !c.destroyed); }
  static fromId(id: number) { return all.get(id) ?? null; }
  static getFocusedWebContents() { return [...all.values()].find((c) => c.focused && !c.destroyed) ?? null; }

  getURL() { return this.url; }
  getTitle() { return this.title; }
  setTitle(title: string) { this.title = title; this.emit("page-title-updated", { preventDefault() {} }, title, true); }
  isLoading() { return this.loading; }
  isLoadingMainFrame() { return this.loading; }
  isDestroyed() { return this.destroyed; }
  isFocused() { return this.focused; }
  isOffscreen() { return this.offscreen; }
  setAudioMuted(muted: boolean) { this.audioMuted = muted; }
  getOSProcessId() { return this.livePage?.proc.child.pid ?? process.pid; }
  getType() { return "window"; }
  getUserAgent() { return this.userAgentSet ? this.userAgent : this.session.getUserAgent(); }
  setUserAgent(ua: string) {
    this.userAgent = ua;
    this.userAgentSet = true;
    void this.livePage?.setUserAgent(ua).catch(() => {});
  }
  // Chromium keeps one zoom level per host: every page of this one's origin takes it.
  get zoomLevel() { return this.zoom; }
  set zoomLevel(level: number) {
    if (!Number.isFinite(level)) return;
    const origin = zoomOrigin(this.url);
    for (const contents of all.values()) {
      if (contents !== this && (origin === null || zoomOrigin(contents.url) !== origin)) continue;
      if (contents.zoom === level) continue;
      contents.zoom = level;
      WebContents.host.onZoom?.(contents);
    }
  }
  get zoomFactor() { return 1.2 ** this.zoom; }
  set zoomFactor(factor: number) { if (factor > 0) this.zoomLevel = Math.log(factor) / Math.log(1.2); }
  setZoomFactor(f: number) { this.zoomFactor = f; }
  setWindowOpenHandler(handler: WindowOpenHandler) { this.windowOpenHandler = handler; }
  getWindowOpenHandler() { return this.windowOpenHandler; }
  openDevTools() { this.devToolsOpen = true; warnOnce("devtools", "DevTools: inspect the host with `bun --inspect` (STELLA_RUNE_INSPECT=1)"); }
  toggleDevTools() { this.devToolsOpen = !this.devToolsOpen; }
  async insertText(text: string) {
    if (this.isBrowserBacked) await (await this.chromiumPage()).insertText(text);
  }
  sendInputEvent(event: unknown) {
    if (!this.isBrowserBacked) return void this.emit("rune-input-event", event);
    void this.chromiumPage().then((page) => page.input(event as Parameters<ChromiumPage["input"]>[0])).catch(() => {});
  }
  print(_opts?: unknown, cb?: (ok: boolean, reason: string) => void) { cb?.(false, "Printing is not available."); }
  printToPDF(): Promise<Buffer> { return Promise.reject(new Error("printToPDF needs the on-demand Chromium browser.")); }
  savePage() { return Promise.reject(new Error("savePage is not available.")); }
  async capturePage(rect?: { x: number; y: number; width: number; height: number }) {
    if (!this.isBrowserBacked) {
      warnOnce("capturePage", "webContents.capturePage needs a Chromium page; this contents is not one");
      throw new Error("capturePage is available only for pages in the on-demand Chromium browser.");
    }
    const usable = rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
    await this.prepareCapture();
    return nativeImage.createFromBuffer(await (await this.chromiumPage()).capture(usable));
  }

  focus() {
    this.focused = true;
    if (this.livePage) void this.livePage.focus();
    WebContents.host.onFocus?.(this);
    this.emit("focus");
  }

  markFocused(focused: boolean) {
    if (this.focused === focused) return;
    this.focused = focused;
    this.emit(focused ? "focus" : "blur");
  }

  async executeJavaScript(code: string, _userGesture?: boolean): Promise<unknown> {
    if (this.destroyed) throw new Error("WebContents was destroyed");
    if (this.kind === "app") return await (0, eval)(code);
    if (this.isBrowserBacked) return await (await this.chromiumPage()).evaluate(code, _userGesture ?? true);
    if (WebContents.host.evaluateWeb) return await WebContents.host.evaluateWeb(this, code);
    throw new Error(`executeJavaScript on ${this.url || "about:blank"} needs a WebView or the on-demand Chromium browser.`);
  }


  async loadURL(url: string, _options?: unknown): Promise<void> {
    if (this.destroyed) throw new Error("WebContents was destroyed");
    if (this.browser && contentsKindOf(String(url)) === "web") return await this.loadInChromium(String(url));
    this.url = String(url);
    this.loading = true;
    this.navigationHistory.push(this.url);
    this.emit("did-start-loading");
    this.emit("did-start-navigation", { url: this.url, isMainFrame: true, isSameDocument: false, frame: this.mainFrame, preventDefault() {} }, this.url, false, true);
    // The navigation commits before the new page runs anything, as in Electron:
    // the UI starts as soon as the host sees the URL, so a later `did-navigate`
    // would read as the page leaving and close what it already opened.
    this.emit("did-navigate", { url: this.url }, this.url, 200, "OK");
    WebContents.host.onNavigate?.(this, this.url);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (this.destroyed) return;
    this.finishLoad();
  }

  private schemeServer() {
    const schemes = [...new Set([...this.session.protocol.handlers.keys(), ...defaultSession().protocol.handlers.keys(), ...browserSchemes.keys()])].filter((s) => !BROWSER_SCHEMES.has(s));
    return {
      schemes,
      fetch: async (request: Request) => {
        const scheme = schemeOf(request.url);
        if (!this.session.protocol.handlers.has(scheme)) {
          const server = browserSchemes.get(scheme);
          if (server) return await server.fetch(request, this);
        }
        return await fetchProtocolIn(this.session, request, frameOf(this.url));
      },
    };
  }

  private async loadInChromium(url: string) {
    const page = await this.chromiumPage();
    const scheme = url.slice(0, Math.max(0, url.indexOf(":"))).toLowerCase();
    if (!BROWSER_SCHEMES.has(scheme) && !page.servesScheme(scheme)) {
      const server = this.schemeServer();
      if (server.schemes.includes(scheme)) await page.serveSchemes(server);
    }
    const event = { url, isMainFrame: true, isSameDocument: false, frame: this.mainFrame, preventDefault() {} };
    this.emit("did-start-navigation", event, url, false, true);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        page.off("loaded", done);
        page.off("loadStop", done);
        page.off("loadFailed", failed);
        page.off("closed", gone);
      };
      const done = () => { cleanup(); resolve(); };
      const failed = (code: number, description: string, failedUrl: string) => {
        cleanup();
        reject(Object.assign(new Error(`${description} (${code}) loading '${failedUrl}'`), { code: description, errno: code, url: failedUrl }));
      };
      const gone = () => { cleanup(); reject(new Error(`The page closed while loading '${url}'`)); };
      page.on("loaded", done);
      page.on("loadStop", done);
      page.on("loadFailed", failed);
      page.on("closed", gone);
      page.navigate(url).then((r) => { if (r.sameDocument) done(); }, (error) => { cleanup(); reject(error); });
    });
  }

  loadFile(file: string, options?: { query?: Record<string, string>; hash?: string; search?: string }) {
    const url = new URL(`file://${file.startsWith("/") ? "" : "/"}${file.replaceAll("\\", "/")}`);
    for (const [k, v] of Object.entries(options?.query ?? {})) url.searchParams.set(k, v);
    if (options?.search) url.search = options.search;
    if (options?.hash) url.hash = options.hash;
    return this.loadURL(url.toString());
  }

  /** The page navigated on its own (a link, a redirect): record it without loading it again. */
  markNavigated(url: string) {
    if (this.destroyed || url === this.url) return;
    let prevented = false;
    const event = { url, isMainFrame: true, frame: this.mainFrame, preventDefault() { prevented = true; }, get defaultPrevented() { return prevented; } };
    this.emit("will-navigate", event, url);
    if (!prevented && !this.destroyed) this.emit("will-redirect", event, url, false, true);
    if (prevented || this.destroyed) return;
    this.url = url;
    this.navigationHistory.push(url);
    this.emit("did-navigate", { url }, url, 200, "OK");
  }

  /** The page's own load finished (web contents), at `url`; a WebView's first, blank document reports none. */
  markLoaded(url?: string) {
    if (this.destroyed) return;
    this.emit("did-finish-load");
    if (url && url !== "about:blank") this.emit("page-loaded");
  }

  private finishLoad() {
    this.loading = false;
    this.emit("dom-ready");
    this.emit("did-frame-finish-load", {}, true);
    this.emit("did-finish-load");
    this.emit("did-stop-loading");
  }

  reload() {
    if (this.destroyed) return;
    if (this.livePage) return void this.livePage.reload().catch(() => {});
    this.loading = true;
    this.emit("did-start-loading");
    this.emit("did-navigate", { url: this.url }, this.url, 200, "OK");
    WebContents.host.onReload?.(this);
    setTimeout(() => { if (!this.destroyed) this.finishLoad(); }, 0);
  }

  reloadIgnoringCache() {
    if (this.livePage) return void this.livePage.reload(true).catch(() => {});
    this.reload();
  }
  stop() {
    if (this.livePage) return void this.livePage.stop().catch(() => {});
    this.loading = false;
    this.emit("did-stop-loading");
  }
  canGoBack() { return this.navigationHistory.canGoBack(); }
  canGoForward() { return this.navigationHistory.canGoForward(); }
  goBack() { if (this.livePage) return void this.livePage.go(-1).catch(() => {}); const url = this.navigationHistory.goBack(); if (url) { this.url = url; WebContents.host.onNavigate?.(this, url); } }
  goForward() { if (this.livePage) return void this.livePage.go(1).catch(() => {}); const url = this.navigationHistory.goForward(); if (url) { this.url = url; WebContents.host.onNavigate?.(this, url); } }
  clearHistory() { this.navigationHistory.clear(); }

  close() { this.destroy(); }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.debugger.isAttached()) {
      try { this.debugger.detach(); } catch {}
    }
    const page = this.livePage;
    this.livePage = null;
    this.page = null;
    if (page) void page.close();
    this.uiEvents.clear();
    all.delete(this.id);
    this.emit("destroyed");
    this.removeAllListeners();
  }
}

export const webContents = {
  getAllWebContents: () => WebContents.getAllWebContents(),
  getFocusedWebContents: () => WebContents.getFocusedWebContents(),
  fromId: (id: number) => WebContents.fromId(id),
  create: (options?: { partition?: string; session?: Session }) => new WebContents({ ...options, browser: true }),
};
