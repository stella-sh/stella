// BrowserWindow / BaseWindow / View / WebContentsView over the engine's <window> elements.
// Each window is an entry in `hostWindows`; the host root renders one <window id> per visible
// entry (an app window mounts the Stella UI for its mode, a web window an engine <webview>), and
// the engine's window events come back here as Electron events.

import { EventEmitter } from "node:events";
import { WebContents, contentsKindOf, type ContentsKind } from "./web-contents";
import type { Session } from "./session";
import { engine, onEngine, warnOnce, type EngineBounds } from "./engine";
import { primaryDisplaySync } from "./screen";
import { app, type PreventableEvent } from "./app";
import { attachHostScopeToEmitter, runAsKernel } from "../kernel/host-scope";

export type Rectangle = { x: number; y: number; width: number; height: number };

export type WindowSnapshot = {
  id: string;
  /** The `<window id>` to render: "main" for the app window bound to the engine's launch window. */
  engineId: string;
  contentsId: number;
  kind: ContentsKind;
  mode: string | null;
  url: string;
  title: string;
  visible: boolean;
  /** Its next show takes the focus (`show`), or leaves it where it is (`showInactive`). */
  activate: boolean;
  focusable: boolean;
  alwaysOnTop: boolean;
  opacity: number;
  ignoreMouseEvents: boolean;
  forwardMouseEvents: boolean;
  bounds: Rectangle;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  resizable: boolean;
  frameless: boolean;
  transparent: boolean;
  backgroundColor?: string;
  skipTaskbar: boolean;
  windowKind: "main" | "panel" | "overlay";
  fullscreen: boolean;
  reloadToken: number;
  /** The page's zoom factor (`webContents.setZoomFactor`). */
  zoom: number;
  parentId: string | null;
  /** The window whose page opened this one with window.open, and the name it gave. */
  openerId: string | null;
  frameName: string | null;
  modal: boolean;
  views: Array<{ contentsId: number; url: string; bounds: Rectangle; visible: boolean; browser: boolean }>;
  /** The window's own page is a Chromium page (a popup from the in-app browser): drawn from its frames. */
  browser: boolean;
  /** Renders offscreen or has never loaded anything (a drawable host): there is nothing to show. */
  drawsNothing: boolean;
};

type Listener = () => void;

const sameRect = (a: Rectangle, b: Rectangle) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const sameViews = (a: WindowSnapshot["views"], b: WindowSnapshot["views"]) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.contentsId !== y.contentsId ||
      x.url !== y.url ||
      x.visible !== y.visible ||
      x.browser !== y.browser ||
      !sameRect(x.bounds, y.bounds)
    ) return false;
  }
  return true;
};

const sameWindowSnapshot = (a: WindowSnapshot, b: WindowSnapshot) =>
  a.id === b.id &&
  a.engineId === b.engineId &&
  a.contentsId === b.contentsId &&
  a.kind === b.kind &&
  a.mode === b.mode &&
  a.url === b.url &&
  a.title === b.title &&
  a.visible === b.visible &&
  a.focusable === b.focusable &&
  a.alwaysOnTop === b.alwaysOnTop &&
  a.activate === b.activate &&
  a.opacity === b.opacity &&
  a.ignoreMouseEvents === b.ignoreMouseEvents &&
  a.forwardMouseEvents === b.forwardMouseEvents &&
  sameRect(a.bounds, b.bounds) &&
  a.minWidth === b.minWidth &&
  a.minHeight === b.minHeight &&
  a.maxWidth === b.maxWidth &&
  a.maxHeight === b.maxHeight &&
  a.resizable === b.resizable &&
  a.frameless === b.frameless &&
  a.transparent === b.transparent &&
  a.backgroundColor === b.backgroundColor &&
  a.skipTaskbar === b.skipTaskbar &&
  a.windowKind === b.windowKind &&
  a.fullscreen === b.fullscreen &&
  a.reloadToken === b.reloadToken &&
  a.zoom === b.zoom &&
  a.parentId === b.parentId &&
  a.openerId === b.openerId &&
  a.frameName === b.frameName &&
  a.modal === b.modal &&
  a.browser === b.browser &&
  a.drawsNothing === b.drawsNothing &&
  sameViews(a.views, b.views);

class HostWindows {
  private readonly byId = new Map<string, BrowserWindow>();
  private readonly listeners = new Set<Listener>();
  private cached: WindowSnapshot[] | null = null;

  private mainId: string | null = null;
  private readonly mountedIds = new Set<string>();
  private readonly deferred = new Map<string, Map<string, () => void>>();

  add(win: BrowserWindow) { this.byId.set(win.hostId, win); this.changed(); }
  remove(win: BrowserWindow) {
    this.byId.delete(win.hostId);
    this.deferred.delete(win.engineId);
    this.mountedIds.delete(win.engineId);
    if (this.mainId === win.hostId) this.mainId = null;
    this.changed();
  }
  get(id: string) { return this.byId.get(id === "main" && this.mainId ? this.mainId : id) ?? null; }

  /** Binds `win` to the native window the engine opened at launch (`<window id="main">`). */
  bindMain(win: BrowserWindow) {
    this.mainId = win.hostId;
    this.mounted("main");
    this.changed();
  }
  isMain(win: BrowserWindow) { return this.mainId === win.hostId; }

  /** The UI reports a `<window>` it mounted; window commands issued before then run now. */
  mounted(engineId: string) {
    this.mountedIds.add(engineId);
    const calls = this.deferred.get(engineId);
    this.deferred.delete(engineId);
    for (const run of calls?.values() ?? []) run();
  }
  unmounted(engineId: string) { this.mountedIds.delete(engineId); }

  /** Runs `run` now when the window's element exists, else once it mounts (latest call per name). */
  whenMounted(engineId: string, name: string, run: () => void) {
    if (this.mountedIds.has(engineId)) return run();
    let calls = this.deferred.get(engineId);
    if (!calls) this.deferred.set(engineId, (calls = new Map()));
    calls.set(name, run);
  }
  all() { return [...this.byId.values()]; }

  changed() {
    this.cached = null;
    for (const l of [...this.listeners]) l();
  }

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  listenerCount() { return this.listeners.size; }

  private readonly kept = new Map<string, WindowSnapshot>();
  private list: WindowSnapshot[] = [];

  /** Stable between changes, for useSyncExternalStore. A window whose snapshot didn't change keeps
   *  its object (and the list its array), so resizing one window re-renders only what reads it. */
  snapshot = (): WindowSnapshot[] => {
    if (this.cached) return this.cached;
    const next = this.all().map((w) => {
      const fresh = w.snapshot();
      const kept = this.kept.get(fresh.id);
      if (kept && sameWindowSnapshot(kept, fresh)) return kept;
      this.kept.set(fresh.id, fresh);
      return fresh;
    });
    for (const id of this.kept.keys()) if (!this.byId.has(id)) this.kept.delete(id);
    const same = next.length === this.list.length && next.every((s, i) => s === this.list[i]);
    this.cached = this.list = same ? this.list : next;
    return this.cached;
  };
}

export const hostWindows = new HostWindows();

let nextWindow = 1;
const viewChanged = () => hostWindows.changed();

const modeOf = (url: string): string | null => {
  if (contentsKindOf(url) !== "app") return null;
  try {
    const u = new URL(url);
    const page = u.pathname.replace(/^\//, "");
    return u.searchParams.get("window") ?? (page.startsWith("overlay") ? "overlay" : page.startsWith("companion") ? "companion" : "full");
  } catch {
    return null;
  }
};

export class View extends EventEmitter {
  readonly children: View[] = [];
  protected bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  protected visible = true;
  protected backgroundColor = "#00000000";
  constructor(_options?: unknown) { super(); attachHostScopeToEmitter(this); }
  addChildView(view: View, index?: number) {
    const at = this.children.indexOf(view);
    if (at >= 0) this.children.splice(at, 1);
    if (index === undefined) this.children.push(view); else this.children.splice(index, 0, view);
    viewChanged();
  }
  removeChildView(view: View) {
    const at = this.children.indexOf(view);
    if (at >= 0) this.children.splice(at, 1);
    viewChanged();
  }
  setBounds(bounds: Rectangle) { this.bounds = { ...bounds }; this.emit("bounds-changed"); viewChanged(); }
  getBounds() { return { ...this.bounds }; }
  setVisible(visible: boolean) { this.visible = visible; viewChanged(); }
  getVisible() { return this.visible; }
}

/** What a window's or view's page is: its session (by partition name or object), and whether it renders offscreen. */
export type WebPreferences = { partition?: string; session?: Session; offscreen?: boolean };

export class WebContentsView extends View {
  readonly webContents: WebContents;
  constructor(options: { webPreferences?: WebPreferences } = {}) {
    super(options);
    this.webContents = new WebContents({
      partition: options.webPreferences?.partition,
      session: options.webPreferences?.session,
      offscreen: Boolean(options.webPreferences?.offscreen),
      browser: true,
    });
    this.webContents.owner = this as unknown as { id: number };
    runAsKernel(() => {
      this.webContents.on("did-start-loading", () => viewChanged());
      this.on("bounds-changed", () => this.webContents.setPageSize(this.bounds.width, this.bounds.height));
    });
  }
}

/** The options a window honours; there are no others. */
export type WindowOptions = {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  show?: boolean;
  frame?: boolean;
  transparent?: boolean;
  backgroundColor?: string;
  alwaysOnTop?: boolean;
  focusable?: boolean;
  resizable?: boolean;
  skipTaskbar?: boolean;
  title?: string;
  parent?: BrowserWindow;
  modal?: boolean;
  type?: string;
  fullscreen?: boolean;
  opacity?: number;
  webPreferences?: WebPreferences;
  /** A page Chromium already opened (a popup) that this window shows. */
  adoptTarget?: string;
};

const preventable = (sender: unknown): PreventableEvent & { sender: unknown } => {
  const e = { defaultPrevented: false, sender, preventDefault() { e.defaultPrevented = true; } };
  return e;
};

export class BaseWindow extends EventEmitter {
  static getAllWindows() { return BrowserWindow.getAllWindows(); }
  static getFocusedWindow() { return BrowserWindow.getFocusedWindow(); }
  static fromId(id: number) { return BrowserWindow.fromId(id); }
}

export class BrowserWindow extends BaseWindow {
  readonly id = nextWindow++;
  readonly hostId = `w${this.id}`;
  opener: { window: BrowserWindow; frameName: string } | null = null;
  get engineId() { return hostWindows.isMain(this) ? "main" : this.hostId; }
  readonly webContents: WebContents;
  readonly contentView = new View();
  private readonly options: WindowOptions;
  private state: {
    title: string;
    visible: boolean;
    activate: boolean;
    focused: boolean;
    focusable: boolean;
    alwaysOnTop: boolean;
    opacity: number;
    ignoreMouseEvents: boolean;
    forwardMouseEvents: boolean;
    bounds: Rectangle;
    resizable: boolean;
    minimized: boolean;
    maximized: boolean;
    fullscreen: boolean;
    skipTaskbar: boolean;
    reloadToken: number;
    minSize: [number, number];
    maxSize: [number, number];
    contentProtection: boolean;
    menuBarVisible: boolean;
    representedFilename: string;
    documentEdited: boolean;
  };
  private destroyed = false;
  private parent: BrowserWindow | null;
  private readonly shownOnce: { value: boolean } = { value: false };

  static getAllWindows(): BrowserWindow[] {
    return hostWindows.all().filter((w) => !w.isDestroyed());
  }
  static getFocusedWindow(): BrowserWindow | null {
    return BrowserWindow.getAllWindows().find((w) => w.isFocused()) ?? null;
  }
  static fromId(id: number): BrowserWindow | null {
    return BrowserWindow.getAllWindows().find((w) => w.id === id) ?? null;
  }
  static fromWebContents(contents: WebContents): BrowserWindow | null {
    return BrowserWindow.getAllWindows().find((w) => w.webContents === contents || w.hasView(contents)) ?? null;
  }

  constructor(options: WindowOptions = {}) {
    super();
    this.setMaxListeners(0);
    attachHostScopeToEmitter(this);
    this.options = options;
    const offscreen = Boolean(options.webPreferences?.offscreen);
    this.webContents = new WebContents({
      partition: options.webPreferences?.partition,
      session: options.webPreferences?.session,
      offscreen,
      browser: offscreen || options.adoptTarget !== undefined,
      adoptTarget: options.adoptTarget,
    });
    this.webContents.owner = this;
    this.parent = options.parent ?? null;
    const work = primaryDisplaySync().workArea;
    const width = options.width ?? 800;
    const height = options.height ?? 600;
    this.state = {
      title: options.title ?? "Stella",
      visible: false,
      focused: false,
      focusable: options.focusable ?? true,
      alwaysOnTop: options.alwaysOnTop ?? false,
      opacity: options.opacity ?? 1,
      ignoreMouseEvents: false,
      forwardMouseEvents: false,
      bounds: {
        x: options.x ?? Math.round(work.x + (work.width - width) / 2),
        y: options.y ?? Math.round(work.y + (work.height - height) / 2),
        width,
        height,
      },
      resizable: options.resizable ?? true,
      minimized: false,
      activate: true,
      maximized: false,
      fullscreen: options.fullscreen ?? false,
      skipTaskbar: options.skipTaskbar ?? false,
      reloadToken: 0,
      minSize: [options.minWidth ?? 0, options.minHeight ?? 0],
      maxSize: [options.maxWidth ?? 0, options.maxHeight ?? 0],
      contentProtection: false,
      menuBarVisible: false,
      representedFilename: "",
      documentEdited: false,
    };
    runAsKernel(() => {
      this.webContents.on("did-start-loading", () => hostWindows.changed());
      this.webContents.on("did-finish-load", () => {
        if (!this.shownOnce.value) {
          this.shownOnce.value = true;
          this.emit("ready-to-show");
        }
      });
      this.webContents.on("page-title-updated", (_e: unknown, title: string) => { this.state.title = title; hostWindows.changed(); });
      if (this.webContents.isOffscreen() || options.adoptTarget) {
        this.webContents.setPageSize(width, height);
        this.on("resize", () => this.webContents.setPageSize(this.state.bounds.width, this.state.bounds.height));
      }
    });
    hostWindows.add(this);
    app.emit("web-contents-created", {}, this.webContents);
    app.emit("browser-window-created", {}, this);
    if (options.show !== false) this.show();
  }

  snapshot(): WindowSnapshot {
    const url = this.webContents.getURL();
    const mode = modeOf(url);
    const o = this.options;
    const views: WindowSnapshot["views"] = [];
    const walk = (view: View) => {
      for (const child of view.children) {
        if (child instanceof WebContentsView && !child.webContents.isDestroyed()) {
          views.push({ contentsId: child.webContents.id, url: child.webContents.getURL(), bounds: child.getBounds(), visible: child.getVisible(), browser: child.webContents.isBrowserBacked });
        }
        walk(child);
      }
    };
    walk(this.contentView);
    return {
      id: this.hostId,
      engineId: this.engineId,
      contentsId: this.webContents.id,
      kind: this.opener && (url === "about:blank" || url === "") ? this.opener.window.snapshot().kind : contentsKindOf(url),
      mode,
      url,
      title: this.state.title,
      visible: this.state.visible,
      focusable: this.state.focusable,
      alwaysOnTop: this.state.alwaysOnTop,
      activate: this.state.activate,
      opacity: this.state.opacity,
      ignoreMouseEvents: this.state.ignoreMouseEvents,
      forwardMouseEvents: this.state.forwardMouseEvents,
      bounds: { ...this.state.bounds },
      minWidth: this.state.minSize[0] || undefined,
      minHeight: this.state.minSize[1] || undefined,
      maxWidth: this.state.maxSize[0] || undefined,
      maxHeight: this.state.maxSize[1] || undefined,
      resizable: this.state.resizable,
      frameless: o.frame === false,
      transparent: o.transparent === true,
      backgroundColor: o.backgroundColor,
      skipTaskbar: this.state.skipTaskbar,
      windowKind: mode === "overlay" ? "overlay" : mode === "companion" || mode === "companion-panel" || o.type === "panel" ? "panel" : "main",
      fullscreen: this.state.fullscreen,
      reloadToken: this.state.reloadToken,
      zoom: this.webContents.zoomFactor,
      parentId: this.parent?.hostId ?? null,
      openerId: this.opener?.window.hostId ?? null,
      frameName: this.opener?.frameName ?? null,
      modal: o.modal === true,
      views,
      browser: this.webContents.isBrowserBacked,
      drawsNothing: this.webContents.isOffscreen() || (url === "" && !this.opener),
    };
  }

  hasView(contents: WebContents): boolean {
    const walk = (view: View): boolean => view.children.some((c) => (c instanceof WebContentsView && c.webContents === contents) || walk(c));
    return walk(this.contentView);
  }

  private set(patch: Partial<BrowserWindow["state"]>) {
    let changed = false;
    for (const key of Object.keys(patch) as (keyof BrowserWindow["state"])[]) {
      const next = patch[key];
      const prev = this.state[key];
      if (key === "bounds") {
        if (!sameRect(prev as Rectangle, next as Rectangle)) {
          this.state.bounds = next as Rectangle;
          changed = true;
        }
      } else if (prev !== next) {
        (this.state as Record<string, unknown>)[key] = next;
        changed = true;
      }
    }
    if (changed) hostWindows.changed();
  }

  private engineCall(name: string, call: (e: NonNullable<ReturnType<typeof engine>>, id: string) => Promise<unknown>) {
    const e = engine();
    if (!e) return;
    hostWindows.whenMounted(this.engineId, name, () => {
      call(e, this.engineId).catch((error) => warnOnce(`window-${name}`, `engine.window.${name} failed: ${error instanceof Error ? error.message : String(error)}`));
    });
  }

  handleEngineEvent(kind: string, bounds?: EngineBounds, size?: { w?: number; h?: number }) {
    let snapshotDirty = false;
    if (bounds && !sameRect(this.state.bounds, bounds)) {
      this.state.bounds = { ...bounds };
      snapshotDirty = true;
    }
    if (size?.w !== undefined && size.h !== undefined && (this.state.bounds.width !== size.w || this.state.bounds.height !== size.h)) {
      this.state.bounds = { ...this.state.bounds, width: size.w, height: size.h };
      snapshotDirty = true;
    }
    switch (kind) {
      case "close-requested": this.close(); return;
      case "closed": this.destroy(); return;
      case "focus": this.state.focused = true; this.webContents.markFocused(true); this.emit("focus"); break;
      case "blur": this.state.focused = false; this.webContents.markFocused(false); this.emit("blur"); break;
      case "resize": this.emit("resize"); this.emit("resized"); break;
      case "move": this.emit("move"); this.emit("moved"); break;
      case "maximize": if (!this.state.maximized) { this.state.maximized = true; this.emit("maximize"); } break;
      case "unmaximize": if (this.state.maximized) { this.state.maximized = false; this.emit("unmaximize"); } break;
      case "minimize": if (!this.state.minimized) { this.state.minimized = true; this.emit("minimize"); } break;
      case "restore": if (this.state.minimized) { this.state.minimized = false; this.emit("restore"); } break;
      case "enter-full-screen": if (!this.state.fullscreen) { this.state.fullscreen = true; snapshotDirty = true; } this.emit("enter-full-screen"); break;
      case "leave-full-screen": if (this.state.fullscreen) { this.state.fullscreen = false; snapshotDirty = true; } this.emit("leave-full-screen"); break;
      case "show": if (!this.state.visible) { this.state.visible = true; snapshotDirty = true; } this.emit("show"); break;
      case "hide": if (this.state.visible) { this.state.visible = false; snapshotDirty = true; } this.emit("hide"); break;
    }
    if (snapshotDirty) hostWindows.changed();
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.state.visible && !this.state.minimized; }
  isFocused() { return this.state.focused; }
  isMinimized() { return this.state.minimized; }
  isMaximized() { return this.state.maximized; }
  isFullScreen() { return this.state.fullscreen; }
  getTitle() { return this.state.title; }
  getBounds(): Rectangle { return { ...this.state.bounds }; }
  getContentBounds(): Rectangle { return { ...this.state.bounds }; }
  getSize(): [number, number] { return [this.state.bounds.width, this.state.bounds.height]; }
  getContentSize(): [number, number] { return [this.state.bounds.width, this.state.bounds.height]; }

  setTitle(title: string) { this.set({ title }); }
  setOpacity(opacity: number) { this.set({ opacity }); }
  setAlwaysOnTop(on: boolean) { this.set({ alwaysOnTop: on }); }
  setFocusable(on: boolean) { this.set({ focusable: on }); }
  setResizable(on: boolean) { this.set({ resizable: on }); }
  setSkipTaskbar(on: boolean) { this.set({ skipTaskbar: on }); }
  setIgnoreMouseEvents(ignore: boolean, opts?: { forward?: boolean }) { this.set({ ignoreMouseEvents: ignore, forwardMouseEvents: ignore && opts?.forward === true }); }
  setContentProtection(on: boolean) { this.set({ contentProtection: on }); }
  setOverlayIcon(overlay: unknown, description = "") {
    const count = Number(/^\d+/.exec(description)?.[0] ?? (overlay ? 1 : 0));
    app.showBadge(count > 0 ? String(count) : "", count, description);
  }
  capturePage() { return this.webContents.capturePage(); }
  loadURL(url: string, options?: unknown) { return this.webContents.loadURL(url, options); }
  loadFile(file: string, options?: { query?: Record<string, string>; hash?: string; search?: string }) { return this.webContents.loadFile(file, options); }
  reload() { this.webContents.reload(); }

  setBounds(bounds: Partial<Rectangle>, _animate?: boolean) {
    this.set({ bounds: { ...this.state.bounds, ...bounds } });
    this.engineCall("setBounds", (e, id) => e.window.setBounds(id, bounds));
    this.emit("resize");
    this.emit("move");
  }
  setSize(width: number, height: number) { this.setBounds({ width, height }); }
  setPosition(x: number, y: number) { this.setBounds({ x, y }); }
  center() { this.engineCall("center", (e, id) => e.window.center(id)); }

  show() {
    if (this.destroyed) return;
    const wasVisible = this.state.visible;
    this.set({ visible: true, minimized: false, activate: true });
    this.engineCall("show", (e, id) => e.window.show(id));
    if (this.state.focusable) this.focus();
    if (!wasVisible) this.emit("show");
  }
  showInactive() {
    if (this.destroyed) return;
    const wasVisible = this.state.visible;
    this.set({ visible: true, minimized: false, activate: false });
    if (!wasVisible) this.emit("show");
  }
  hide() {
    if (this.destroyed || !this.state.visible) return;
    this.set({ visible: false, focused: false });
    this.engineCall("hide", (e, id) => e.window.hide(id));
    this.emit("hide");
  }
  /**
   * `activationToken`: one another process forwarded (a later launch's `XDG_ACTIVATION_TOKEN` on
   * Wayland, `DESKTOP_STARTUP_ID` on X11), which lets the compositor grant the focus. Not Electron API.
   */
  focus(options?: { activationToken?: string }) {
    if (this.destroyed || !this.state.focusable) return;
    // Focus is the window manager's to grant (Hyprland, GNOME and macOS may refuse it): only the engine's focus event marks it.
    const token = options?.activationToken;
    if (token) {
      // An engine without `window.activate` refuses it: plain focus then.
      this.engineCall("activate", (e, id) => e.window.activate(id, token).catch(() => e.window.focus(id)));
      return;
    }
    this.engineCall("focus", (e, id) => e.window.focus(id));
  }
  blur() { if (this.state.focused) this.handleEngineEvent("blur"); }
  moveTop() { this.focus(); }
  minimize() { this.set({ minimized: true }); this.engineCall("minimize", (e, id) => e.window.minimize(id)); this.emit("minimize"); }
  restore() {
    const was = this.state.minimized;
    this.set({ visible: true, minimized: false });
    this.engineCall("restore", (e, id) => e.window.restore(id));
    if (was) this.emit("restore");
  }
  maximize() { this.set({ maximized: true }); this.engineCall("maximize", (e, id) => e.window.maximize(id)); this.emit("maximize"); }
  unmaximize() { this.set({ maximized: false }); this.engineCall("unmaximize", (e, id) => e.window.unmaximize(id)); this.emit("unmaximize"); }
  setFullScreen(on: boolean) { this.set({ fullscreen: on }); this.engineCall("setFullScreen", (e, id) => e.window.setFullScreen(id, on)); this.emit(on ? "enter-full-screen" : "leave-full-screen"); }

  bumpReload() { this.set({ reloadToken: this.state.reloadToken + 1 }); }

  close() {
    if (this.destroyed) return;
    const event = preventable(this);
    this.emit("close", event);
    if (event.defaultPrevented) return;
    this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.state.visible = false;
    hostWindows.remove(this);
    this.emit("closed");
    this.webContents.destroy();
    this.removeAllListeners();
    queueMicrotask(() => {
      if (BrowserWindow.getAllWindows().length === 0) windowsAllClosed();
    });
  }
}

let windowsAllClosed: () => void = () => {};

export function onWindowsAllClosed(handler: () => void) {
  windowsAllClosed = handler;
}

/** What a page's window.open asks for, passed to the opener's window-open handler. */
export type WindowOpenDetails = {
  url: string;
  frameName: string;
  features: string;
  disposition: "foreground-tab" | "new-window";
  referrer: { url: string; policy: string };
  postBody: undefined;
};
/** The window-open handler's answer: an allowed window opens with these options. */
export type WindowOpenResponse = { action: "allow" | "deny"; overrideBrowserWindowOptions?: WindowOptions };
export type WindowOpenHandler = (details: WindowOpenDetails) => WindowOpenResponse;

/**
 * window.open from a page: main's window-open handler decides, as in Electron. An allowed window
 * becomes a BrowserWindow whose opener is `openerWindow` ("did-create-window" fires on the opener).
 */
/** A page in the on-demand Chromium opened a window; main's handler on the opener decides, as in Electron. */
export function openChromiumPopup(opener: WebContents, targetId: string, url: string) {
  const handler = opener.getWindowOpenHandler();
  const details: WindowOpenDetails = { url, frameName: "", features: "", disposition: "foreground-tab", referrer: { url: opener.getURL(), policy: "strict-origin-when-cross-origin" }, postBody: undefined };
  const decision: WindowOpenResponse = handler ? handler(details) ?? { action: "deny" } : { action: "allow" };
  if (decision.action !== "allow") {
    void opener.chromiumPage().then((page) => page.proc.send("Target.closeTarget", { targetId })).catch(() => {});
    return null;
  }
  const options = decision.overrideBrowserWindowOptions ?? {};
  const win = new BrowserWindow({ ...options, webPreferences: { session: opener.session, ...options.webPreferences }, adoptTarget: targetId });
  const openerWindow = BrowserWindow.fromWebContents(opener);
  if (openerWindow) win.opener = { window: openerWindow, frameName: "" };
  opener.emit("did-create-window", win, { url, frameName: "", options, disposition: "foreground-tab" });
  void win.webContents.chromiumPage();
  hostWindows.changed();
  return win;
}

/** window.open's `left,top,width,height` features as window options, under the open handler's overrides (as in Electron). */
function featureOptions(features: string): Record<string, number> {
  const keys: Record<string, string> = { left: "x", top: "y", width: "width", height: "height" };
  const options: Record<string, number> = {};
  for (const part of features.split(",")) {
    const [key, value] = part.split("=").map((s) => s.trim());
    const option = key ? keys[key] : undefined;
    const n = Number(value);
    if (option && value && Number.isFinite(n)) options[option] = Math.round(n);
  }
  return options;
}

export function openWindowFrom(openerWindow: BrowserWindow, url: string, frameName = "", features = ""): BrowserWindow | null {
  const opener = openerWindow.webContents;
  const handler = opener.getWindowOpenHandler();
  const details: WindowOpenDetails = { url, frameName, features, disposition: "new-window", referrer: { url: opener.getURL(), policy: "default" }, postBody: undefined };
  const decision: WindowOpenResponse = handler ? handler(details) ?? { action: "deny" } : { action: "allow" };
  if (decision.action !== "allow") return null;
  const win = new BrowserWindow({ ...featureOptions(features), ...(decision.overrideBrowserWindowOptions ?? {}) });
  win.opener = { window: openerWindow, frameName };
  opener.emit("did-create-window", win, { url, frameName, options: decision.overrideBrowserWindowOptions ?? {}, disposition: "new-window" });
  void win.webContents.loadURL(url || "about:blank");
  hostWindows.changed();
  return win;
}

runAsKernel(() => {
  onEngine("window", (event) => {
    hostWindows.get(event.id)?.handleEngineEvent(event.kind, event.bounds, event);
  });
});

WebContents.host.onPopup = (opener, targetId, url) => { openChromiumPopup(opener, targetId, url); };
WebContents.host.onReload = (contents) => {
  const owner = BrowserWindow.getAllWindows().find((w) => w.webContents === contents);
  owner?.bumpReload();
};
WebContents.host.onZoom = () => hostWindows.changed();
WebContents.host.onFocus = (contents) => {
  BrowserWindow.getAllWindows().find((w) => w.webContents === contents)?.focus();
};
