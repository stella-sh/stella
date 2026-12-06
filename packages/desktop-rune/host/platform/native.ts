import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { engine, onEngine, viaEngine, warnOnce, type EngineApi, type EngineMenuItem } from "./engine";
import { request } from "../bridge";
import { portalShortcut } from "./portal-shortcut-ids";
import { NativeImage, nativeImage } from "./native-image";
import { app } from "./app";
import { engineKeep, engineKept, engineVmGeneration } from "@stella/node-shared/shared/engine-native";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";
import type { BrowserWindow } from "./browser-window";
import {
  hostDialogs,
  nativeTheme,
  powerBlockerVault,
  powerMonitor,
  shortcutVault,
  trayVault,
  type HostDialogRequest,
  type MessageBoxOptions,
} from "../kernel/platform-vault";

export { hostDialogs, nativeTheme, powerMonitor, type HostDialogRequest, type MessageBoxOptions };

const externalOpensLogged = () => process.env.STELLA_RUNE_EXTERNAL_OPEN === "log";

const openWithSystem = (target: string): Promise<string> =>
  new Promise((resolve) => {
    const [cmd, args] = process.platform === "darwin" ? ["open", [target]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", target]]
      : ["xdg-open", [target]];
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", (error) => resolve(error.message));
    child.on("spawn", () => { child.unref(); resolve(""); });
  });

export const shell = {
  async openExternal(url: string, _options?: unknown): Promise<void> {
    if (externalOpensLogged()) { console.error(`[shell] openExternal (logged, not opened): ${url}`); return; }
    await viaEngine("shell.openExternal", (e) => e.shell?.openExternal(url), async () => {
      const error = await openWithSystem(url);
      if (error) throw new Error(error);
    });
  },
  async openPath(target: string): Promise<string> {
    if (externalOpensLogged()) { console.error(`[shell] openPath (logged, not opened): ${target}`); return ""; }
    return await viaEngine("shell.openPath", (e) => e.shell?.openPath(target), () => openWithSystem(target));
  },
  showItemInFolder(target: string) {
    if (externalOpensLogged()) { console.error(`[shell] showItemInFolder (logged): ${target}`); return; }
    void viaEngine("shell.showItemInFolder", (e) => e.shell?.showItemInFolder(target), () => openWithSystem(path.dirname(target)).then(() => {}));
  },
};

const splitWindowArg = <T>(a: unknown, b?: T): [BrowserWindow | null, T] =>
  b === undefined ? [null, a as T] : [a as BrowserWindow | null, b];

type FileFilter = { name: string; extensions: string[] };
type OpenOptions = { title?: string; defaultPath?: string; filters?: FileFilter[]; properties?: string[] };

export const dialog = {
  async showOpenDialog(a: unknown, b?: OpenOptions) {
    const [, opts] = splitWindowArg<OpenOptions>(a, b);
    const props = opts.properties ?? [];
    const paths = await viaEngine("dialog.openFile", (e) => e.dialog.openFile({
      title: opts.title, defaultPath: opts.defaultPath, filters: opts.filters,
      multi: props.includes("multiSelections"), directory: props.includes("openDirectory"),
    }), () => { warnOnce("dialog-open", "dialog.showOpenDialog cancelled: no engine, or the engine call failed"); return null; });
    return { canceled: !paths || paths.length === 0, filePaths: paths ?? [], bookmarks: [] };
  },
  showOpenDialogSync(): string[] | undefined { warnOnce("dialog-open-sync", "showOpenDialogSync is not available; use showOpenDialog"); return undefined; },
  async showSaveDialog(a: unknown, b?: { title?: string; defaultPath?: string; filters?: FileFilter[] }) {
    const [, opts] = splitWindowArg<{ title?: string; defaultPath?: string; filters?: FileFilter[] }>(a, b);
    const filePath = await viaEngine("dialog.saveFile", (e) => e.dialog.saveFile(opts), () => { warnOnce("dialog-save", "dialog.showSaveDialog cancelled: no engine, or the engine call failed"); return null; });
    return { canceled: !filePath, filePath: filePath ?? "", bookmark: undefined };
  },
  showSaveDialogSync(): string | undefined { warnOnce("dialog-save-sync", "showSaveDialogSync is not available; use showSaveDialog"); return undefined; },
  async showMessageBox(a: unknown, b?: HostDialogRequest["options"]) {
    const [win, opts] = splitWindowArg<HostDialogRequest["options"]>(a, b);
    return await hostDialogs.request("message", (win as { hostId?: string } | null)?.hostId ?? null, opts);
  },
  showErrorBox(title: string, content: string) {
    void hostDialogs.request("error", null, { title, message: title, detail: content, buttons: ["OK"] });
  },
};

let clipboardText = "";
let clipboardHtml = "";
let clipboardImage: Uint8Array | null = null;
let clipboardFormats: string[] = [];

let clipboardRefreshing = false;

const refreshClipboard = () => {
  const e = engine();
  if (!e || clipboardRefreshing) return;
  clipboardRefreshing = true;
  void e.clipboard
    .read()
    .then((c) => {
      clipboardText = c.text;
      clipboardHtml = c.html ?? "";
      clipboardFormats = c.formats;
    })
    .catch(() => {})
    .finally(() => {
      clipboardRefreshing = false;
    });
};

export const clipboard = {
  readText(_type?: string) { refreshClipboard(); return clipboardText; },
  writeText(text: string, _type?: string) {
    clipboardText = String(text);
    clipboardHtml = "";
    clipboardImage = null;
    void viaEngine("clipboard.writeText", (e) => e.clipboard.writeText(clipboardText), () => {});
  },
  readHTML() { const e = engine(); if (e) void e.clipboard.readHTML().then((h) => { clipboardHtml = h; }).catch(() => {}); return clipboardHtml; },
  writeHTML(html: string) { clipboardHtml = html; void viaEngine("clipboard.writeHTML", (e) => e.clipboard.writeHTML(html, clipboardText), () => {}); },
  readImage(_type?: string) {
    const e = engine();
    if (e) void e.clipboard.readImage().then((png) => { clipboardImage = png; }).catch(() => {});
    return clipboardImage ? nativeImage.createFromBuffer(clipboardImage) : nativeImage.createEmpty();
  },
  writeImage(image: NativeImage) {
    const png = new Uint8Array(image.toPNG());
    clipboardImage = png;
    void viaEngine("clipboard.writeImage", (e) => e.clipboard.writeImage(png), () => {});
  },
  write(data: ClipboardItem[] | { text?: string; html?: string; image?: NativeImage; rtf?: string; bookmark?: string }) {
    if (Array.isArray(data)) {
      void writeClipboardItems(data);
      return;
    }
    if (data.image) clipboard.writeImage(data.image);
    else if (data.text !== undefined) clipboard.writeText(data.text);
    if (data.html !== undefined) clipboard.writeHTML(data.html);
  },
  clear() { clipboard.writeText(""); },
  availableFormats() { refreshClipboard(); return clipboardFormats.length ? clipboardFormats : clipboardText ? ["text/plain"] : []; },
  has(format: string) { return clipboard.availableFormats().includes(format); },
  read(format: string) { return format.startsWith("text/") ? clipboardText : ""; },
};

export class ClipboardItem {
  readonly types: string[];
  constructor(readonly items: Record<string, Blob | string | Promise<Blob | string>>) { this.types = Object.keys(items); }
  async getType(type: string): Promise<Blob> {
    const value = await this.items[type];
    return typeof value === "string" ? new Blob([value], { type }) : value!;
  }
  static supports(type: string) { return ["text/plain", "text/html", "image/png"].includes(type); }
}

const writeClipboardItems = async (items: ClipboardItem[]) => {
  for (const item of items) {
    if (item.types.includes("image/png")) {
      clipboard.writeImage(nativeImage.createFromBuffer(new Uint8Array(await (await item.getType("image/png")).arrayBuffer())));
      return;
    }
    if (item.types.includes("text/plain")) clipboard.writeText(await (await item.getType("text/plain")).text());
    if (item.types.includes("text/html")) clipboard.writeHTML(await (await item.getType("text/html")).text());
    return;
  }
};

const blockerChild = (type: string, reason: string): ChildProcess | null => {
  const cmd = process.platform === "darwin"
    ? ["caffeinate", type === "prevent-display-sleep" ? "-d" : "-i", "-w", String(process.pid)]
    : process.platform === "linux"
      ? ["systemd-inhibit", `--what=${type === "prevent-display-sleep" ? "idle:sleep" : "sleep"}`, "--who=Stella", `--why=${reason}`, "--mode=block",
        "sh", "-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 5; done`]
      : null;
  if (!cmd) return null;
  const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  return child;
};

// The OS holds the block against the engine where it can (a Windows power request, as Chromium
// takes; a logind inhibitor on Linux), so it ends with Stella even when Stella crashes. macOS's
// `caffeinate -w` watches this process itself.
export const powerSaveBlocker = {
  start(type: "prevent-app-suspension" | "prevent-display-sleep") {
    const id = powerBlockerVault.nextId++;
    const reason = "Stella is working";
    if (process.platform !== "win32" && process.platform !== "linux") {
      powerBlockerVault.blockers.set(id, { type, child: blockerChild(type, reason), engine: false });
      return id;
    }
    const entry = { type, child: null as ChildProcess | null, engine: true };
    powerBlockerVault.blockers.set(id, entry);
    void viaEngine("power.block", (e) => e.power.block(id, type === "prevent-display-sleep", reason), () => false).then((held) => {
      if (held || powerBlockerVault.blockers.get(id) !== entry) return;
      entry.engine = false;
      if (process.platform === "linux") entry.child = blockerChild(type, reason);
      else console.error("[powerSaveBlocker] Windows refused to hold the computer awake");
    });
    return id;
  },
  stop(id: number) { return powerBlockerVault.stop(id); },
  isStarted(id: number) { return powerBlockerVault.blockers.has(id); },
  lease(name: string, type: "prevent-app-suspension" | "prevent-display-sleep", held: boolean) {
    const id = powerBlockerVault.leases.get(name);
    const current = id !== undefined && powerBlockerVault.blockers.get(id)?.type === type ? id : undefined;
    if (id !== undefined && current === undefined) powerBlockerVault.stop(id);
    if (!held) {
      if (current !== undefined) powerBlockerVault.stop(current);
      return;
    }
    if (current === undefined) powerBlockerVault.leases.set(name, this.start(type));
  },
};

export const globalShortcut = {
  register(accelerator: string, callback: () => void): boolean {
    const named = process.platform === "linux" ? portalShortcut(accelerator) : null;
    const registered = (e: EngineApi) => (named ? request<boolean>("shortcut.register", { accelerator, ...named }) : e.shortcut.register(accelerator));
    return shortcutVault.register(accelerator, callback, () => viaEngine("shortcut.register", registered, () => true));
  },
  registerAll(accelerators: string[], callback: () => void) { for (const a of accelerators) globalShortcut.register(a, callback); },
  isRegistered(accelerator: string) { return shortcutVault.isRegistered(accelerator); },
  unregister(accelerator: string) {
    shortcutVault.unregister(accelerator, () => {
      void viaEngine("shortcut.unregister", (e) => e.shortcut.unregister(accelerator), () => {});
    });
  },
  unregisterAll() {
    shortcutVault.unregisterAll(() => {
      void viaEngine("shortcut.unregisterAll", (e) => e.shortcut.unregisterAll(), () => {});
    });
  },
};

type MenuItemOptions = {
  id?: string;
  label?: string;
  sublabel?: string;
  role?: string;
  type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  accelerator?: string;
  enabled?: boolean;
  visible?: boolean;
  checked?: boolean;
  submenu?: MenuItemOptions[] | Menu;
  click?: (item: MenuItem, win: BrowserWindow | null, event: unknown) => void;
  icon?: unknown;
  toolTip?: string;
};

let nextMenuItem = 1;

export class MenuItem {
  readonly id: string;
  label: string;
  sublabel: string;
  role?: string;
  type: NonNullable<MenuItemOptions["type"]>;
  accelerator?: string;
  enabled: boolean;
  visible: boolean;
  checked: boolean;
  submenu: Menu | null;
  click: (event?: unknown, win?: BrowserWindow | null) => void;
  toolTip: string;
  constructor(options: MenuItemOptions) {
    this.id = options.id ?? `mi${nextMenuItem++}`;
    const role = options.role ? roles[options.role.toLowerCase() as RoleId] : undefined;
    this.label = options.label ?? role?.label() ?? "";
    this.sublabel = options.sublabel ?? "";
    this.role = options.role;
    const submenu = options.submenu ?? role?.submenu?.();
    this.submenu = submenu instanceof Menu ? submenu : submenu ? Menu.buildFromTemplate(submenu) : null;
    this.type = options.type ?? (this.submenu ? "submenu" : "normal");
    this.accelerator = options.accelerator ?? role?.accelerator;
    this.enabled = options.enabled ?? true;
    this.visible = options.visible ?? true;
    this.checked = options.checked ?? false;
    this.toolTip = options.toolTip ?? "";
    this.click = (event?: unknown, win?: BrowserWindow | null) => {
      if (this.type === "checkbox") this.checked = !this.checked;
      if (options.click) options.click(this, win ?? null, event ?? {});
      else if (this.role) runRole(this.role, win ?? null);
    };
  }
  toEngine(): EngineMenuItem {
    return {
      id: this.id,
      label: this.label,
      accelerator: this.accelerator,
      enabled: this.enabled && roles[this.role?.toLowerCase() as RoleId]?.available !== false,
      visible: this.visible,
      checked: this.checked,
      type: this.type === "radio" ? "checkbox" : this.type,
      role: this.role?.toLowerCase(),
      submenu: this.submenu?.items.map((i) => i.toEngine()),
    };
  }
}

const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";

type RoleId =
  | "about" | "close" | "copy" | "cut" | "delete" | "forcereload" | "front" | "help" | "hide" | "hideothers"
  | "minimize" | "paste" | "pasteandmatchstyle" | "quit" | "redo" | "reload" | "resetzoom" | "selectall"
  | "services" | "recentdocuments" | "clearrecentdocuments" | "showsubstitutions" | "togglesmartquotes"
  | "togglesmartdashes" | "toggletextreplacement" | "startspeaking" | "stopspeaking" | "toggledevtools"
  | "togglefullscreen" | "undo" | "unhide" | "window" | "zoom" | "zoomin" | "zoomout" | "togglespellchecker"
  | "appmenu" | "filemenu" | "editmenu" | "viewmenu" | "windowmenu" | "sharemenu";

type Role = {
  label(): string;
  accelerator?: string;
  submenu?(): MenuItemOptions[];
  run?(win: BrowserWindow | null): void;
  available?: boolean;
};

const fixed = (label: string) => () => label;
const sep: MenuItemOptions = { type: "separator" };
const zoomBy = (win: BrowserWindow | null, step: number) => { if (win) win.webContents.zoomLevel = step === 0 ? 0 : win.webContents.zoomLevel + step; };

// Electron 44's roles (lib/browser/api/menu-item-roles.ts): labels, accelerators and default submenus.
const roles: Record<RoleId, Role> = {
  about: { label: () => (isLinux ? "About" : `About ${app.getName()}`) },
  close: { label: fixed(isMac ? "Close Window" : "Close"), accelerator: "CommandOrControl+W", run: (w) => w?.close() },
  copy: { label: fixed("Copy"), accelerator: "CommandOrControl+C" },
  cut: { label: fixed("Cut"), accelerator: "CommandOrControl+X" },
  delete: { label: fixed("Delete") },
  forcereload: { label: fixed("Force Reload"), accelerator: "Shift+CmdOrCtrl+R", run: (w) => w?.webContents.reloadIgnoringCache() },
  front: { label: fixed("Bring All to Front") },
  help: { label: fixed("Help") },
  hide: { label: () => `Hide ${app.getName()}`, accelerator: "Command+H" },
  hideothers: { label: fixed("Hide Others"), accelerator: "Command+Alt+H" },
  minimize: { label: fixed("Minimize"), accelerator: "CommandOrControl+M", run: (w) => w?.minimize() },
  paste: { label: fixed("Paste"), accelerator: "CommandOrControl+V" },
  pasteandmatchstyle: { label: fixed("Paste and Match Style"), accelerator: isMac ? "Cmd+Option+Shift+V" : "Shift+CommandOrControl+V" },
  quit: { label: () => (isMac ? `Quit ${app.getName()}` : isWindows ? "Exit" : "Quit"), accelerator: isWindows ? undefined : "CommandOrControl+Q", run: () => app.quit() },
  redo: { label: fixed("Redo"), accelerator: isWindows ? "Control+Y" : "Shift+CommandOrControl+Z" },
  reload: { label: fixed("Reload"), accelerator: "CmdOrCtrl+R", run: (w) => w?.webContents.reload() },
  resetzoom: { label: fixed("Actual Size"), accelerator: "CommandOrControl+0", run: (w) => zoomBy(w, 0) },
  selectall: { label: fixed("Select All"), accelerator: "CommandOrControl+A" },
  services: { label: fixed("Services") },
  recentdocuments: { label: fixed("Open Recent") },
  clearrecentdocuments: { label: fixed("Clear Menu") },
  showsubstitutions: { label: fixed("Show Substitutions") },
  togglesmartquotes: { label: fixed("Smart Quotes") },
  togglesmartdashes: { label: fixed("Smart Dashes") },
  toggletextreplacement: { label: fixed("Text Replacement") },
  startspeaking: { label: fixed("Start Speaking") },
  stopspeaking: { label: fixed("Stop Speaking") },
  toggledevtools: { label: fixed("Toggle Developer Tools"), accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I", available: false },
  togglefullscreen: { label: fixed("Toggle Full Screen"), accelerator: isMac ? "Control+Command+F" : "F11", run: (w) => w?.setFullScreen(!w.isFullScreen()) },
  undo: { label: fixed("Undo"), accelerator: "CommandOrControl+Z" },
  unhide: { label: fixed("Show All") },
  window: { label: fixed("Window") },
  zoom: { label: fixed("Zoom") },
  zoomin: { label: fixed("Zoom In"), accelerator: "CommandOrControl+Plus", run: (w) => zoomBy(w, 0.5) },
  zoomout: { label: fixed("Zoom Out"), accelerator: "CommandOrControl+-", run: (w) => zoomBy(w, -0.5) },
  togglespellchecker: { label: fixed("Check Spelling While Typing") },
  appmenu: {
    label: () => app.getName(),
    submenu: () => [{ role: "about" }, sep, { role: "services" }, sep, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, sep, { role: "quit" }],
  },
  filemenu: { label: fixed("File"), submenu: () => [isMac ? { role: "close" } : { role: "quit" }] },
  editmenu: {
    label: fixed("Edit"),
    submenu: () => [
      { role: "undo" }, { role: "redo" }, sep, { role: "cut" }, { role: "copy" }, { role: "paste" },
      ...(isMac
        ? [
            { role: "pasteAndMatchStyle" }, { role: "delete" }, { role: "selectAll" }, sep,
            { label: "Substitutions", submenu: [{ role: "showSubstitutions" }, sep, { role: "toggleSmartQuotes" }, { role: "toggleSmartDashes" }, { role: "toggleTextReplacement" }] },
            { label: "Speech", submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }] },
          ]
        : [{ role: "delete" }, sep, { role: "selectAll" }]),
    ],
  },
  viewmenu: {
    label: fixed("View"),
    submenu: () => [
      { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" }, sep,
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, sep, { role: "togglefullscreen" },
    ],
  },
  windowmenu: {
    label: fixed("Window"),
    submenu: () => [{ role: "minimize" }, { role: "zoom" }, ...(isMac ? [sep, { role: "front" }] : [{ role: "close" }])],
  },
  sharemenu: { label: fixed("Share"), submenu: () => [] },
};

const runRole = (role: string, win: BrowserWindow | null) => roles[role.toLowerCase() as RoleId]?.run?.(win);

let applicationMenuWasSet = false;

// Electron's lib/browser/default-menu.ts, installed at will-finish-launching.
const setDefaultApplicationMenu = () => {
  if (applicationMenuWasSet) return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
};
app.once("will-finish-launching", setDefaultApplicationMenu);

export class Menu extends EventEmitter {
  static applicationMenu: Menu | null = null;
  readonly items: MenuItem[] = [];
  static buildFromTemplate(template: Array<MenuItemOptions | MenuItem>) {
    const menu = new Menu();
    for (const entry of template) menu.append(entry instanceof MenuItem ? entry : new MenuItem(entry));
    return menu;
  }
  static setApplicationMenu(menu: Menu | null) {
    applicationMenuWasSet = true;
    Menu.applicationMenu = menu;
    app.applicationMenu = menu;
    void viaEngine("menu.setApplicationMenu", (e) => e.menu.setApplicationMenu(menu ? menu.items.map((i) => i.toEngine()) : null), () => {});
  }
  append(item: MenuItem) { this.items.push(item); }
  insert(pos: number, item: MenuItem) { this.items.splice(pos, 0, item); }
  getMenuItemById(id: string): MenuItem | null {
    for (const item of this.items) {
      if (item.id === id) return item;
      const found = item.submenu?.getMenuItemById(id);
      if (found) return found;
    }
    return null;
  }
  popup(options: { window?: BrowserWindow; x?: number; y?: number; callback?: () => void } = {}) {
    const win = options.window ?? null;
    this.emit("menu-will-show", {});
    void viaEngine("menu.popup", (e) => e.menu.popup(this.items.map((i) => i.toEngine()), { window: win?.hostId, x: options.x, y: options.y }), () => {
      warnOnce("menu-popup", "Menu.popup dismissed: no engine, or the engine call failed");
      return null;
    }).then((picked) => {
      if (picked) this.getMenuItemById(picked)?.click({}, win);
      this.emit("menu-will-close", {});
      options.callback?.();
    });
  }
}

onEngine("menu", (event) => {
  const item = Menu.applicationMenu?.getMenuItemById(event.id);
  if (!item) return;
  void import("./browser-window").then(({ BrowserWindow }) => item.click({}, BrowserWindow.getFocusedWindow()));
});

export class Tray extends EventEmitter {
  private engineId: Promise<string | null>;
  private menu: Menu | null = null;
  private destroyed = false;
  private tooltip = "";
  constructor(image: NativeImage | string, _guid?: string) {
    super();
    const icon = typeof image === "string" ? image : new Uint8Array(image.toPNG());
    const onEvent = (kind: string, item?: string) => this.handleEngineEvent(kind, item);
    const reclaimed = trayVault.claimPending(onEvent);
    if (reclaimed) {
      this.engineId = reclaimed;
      this.setImage(image);
    } else {
      this.engineId = viaEngine("tray.create", (e) => e.tray.create({ icon }), () => {
        warnOnce("tray", "Tray not shown: no engine, or the engine call failed");
        return null as unknown as string;
      }).then((id) => id ?? null);
      trayVault.register(this.engineId, onEvent);
    }
  }
  private withId(name: string, fn: (id: string) => Promise<void> | undefined) {
    void this.engineId.then((id) => { if (id && !this.destroyed) void viaEngine(name, () => fn(id), () => {}); });
  }
  handleEngineEvent(kind: string, item?: string) {
    if (kind === "menu" && item) { this.menu?.getMenuItemById(item)?.click({}, null); return; }
    this.emit(kind, {}, this.getBounds());
  }
  setContextMenu(menu: Menu | null) {
    this.menu = menu;
    this.withId("tray.setMenu", (id) => engine()?.tray.setMenu(id, menu ? menu.items.map((i) => i.toEngine()) : null));
  }
  setToolTip(tooltip: string) { this.tooltip = tooltip; this.withId("tray.setTooltip", (id) => engine()?.tray.setTooltip(id, tooltip)); }
  setImage(image: NativeImage | string) {
    const icon = typeof image === "string" ? image : new Uint8Array(image.toPNG());
    this.withId("tray.setIcon", (id) => engine()?.tray.setIcon(id, icon));
  }
  getBounds() { return { x: 0, y: 0, width: 0, height: 0 }; }
  isDestroyed() { return this.destroyed; }
  destroy() {
    if (this.destroyed) return;
    trayVault.remove(this.engineId);
    this.withId("tray.destroy", (id) => engine()?.tray.destroy(id));
    this.destroyed = true;
  }
}

const notifications = new Map<string, Notification>();
let nextNotification = 1;
const NOTIFICATION_RUN_KEY = "notification-run";
const notificationRun = (() => {
  const kept = engineKept(NOTIFICATION_RUN_KEY);
  if (kept) return kept;
  const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
  engineKeep(NOTIFICATION_RUN_KEY, run);
  return run;
})();

export class Notification extends EventEmitter {
  static isSupported() { return true; }
  readonly id = `n${notificationRun}.${engineVmGeneration()}.${nextNotification++}`;
  title: string;
  subtitle: string;
  body: string;
  silent: boolean;
  urgency: string;
  icon?: string;
  constructor(options: { title?: string; subtitle?: string; body?: string; silent?: boolean; urgency?: string; icon?: string | NativeImage } = {}) {
    super();
    this.title = options.title ?? "";
    this.subtitle = options.subtitle ?? "";
    this.body = options.body ?? "";
    this.silent = options.silent ?? false;
    this.urgency = options.urgency ?? "normal";
    this.icon = typeof options.icon === "string" ? options.icon : undefined;
  }
  shownAt = 0;
  show() {
    this.shownAt = Date.now();
    notifications.set(this.id, this);
    void viaEngine("notify", (e) => e.notify({ id: this.id, title: this.title, body: this.body, icon: this.icon, silent: this.silent, urgency: this.urgency }), () => {
      console.error(`[notification] ${this.title}: ${this.body}`);
    }).then(() => this.emit("show", {}));
  }
  close() {
    notifications.delete(this.id);
    this.emit("close", {});
  }
  handleEngineEvent(action: "click" | "close") {
    if (action === "close") notifications.delete(this.id);
    this.emit(action, {});
  }
}

const CLICK_HOLD_MS = 10 * 60_000;
registerHibernateHold({
  key: "notifications",
  blocker: () => {
    const now = Date.now();
    for (const n of notifications.values()) if (n.listenerCount("click") > 0 && now - n.shownAt < CLICK_HOLD_MS) return "notification awaiting click";
    return null;
  },
});

onEngine("notification", (event) => {
  const n = notifications.get(event.id);
  if (n) {
    n.handleEngineEvent(event.action);
    return;
  }
  if (event.action === "click") app.emit("activate", {}, true);
});
