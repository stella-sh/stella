import { readFileSync, writeFileSync } from "node:fs";
import { drawsMenus } from "./services/drawn-menus";
import {
  blob,
  command,
  commitCtx,
  currentGeneration,
  drawnPopup,
  flushFrame,
  framesHeld,
  freeBlob,
  holdFrames,
  holdFramesUntil,
  ID_BASE,
  joinTask,
  lastHeldAt,
  listen,
  now,
  onEngineEvent,
  ops,
  opsPending,
  releaseFrames,
  request,
  setElementDispatch,
  stats,
  type Appearance,
  type Display,
  type ElementEvent,
  type EngineEvent,
  type InputHookEvent,
  type InputHookType,
  type MenuItem,
  type MenuSheet,
  type Mods,
  type Rect,
  type SelectionRect,
  type WindowEventKind,
} from "./kernel/bridge-io";

export {
  blob,
  command,
  commitCtx,
  currentGeneration,
  flushFrame,
  framesHeld,
  freeBlob,
  holdFrames,
  holdFramesUntil,
  ID_BASE,
  joinTask,
  lastHeldAt,
  listen,
  now,
  onEngineEvent,
  ops,
  opsPending,
  releaseFrames,
  request,
  setElementDispatch,
  stats,
  type Appearance,
  type Display,
  type ElementEvent,
  type EngineEvent,
  type InputHookEvent,
  type InputHookType,
  type MenuItem,
  type MenuSheet,
  type Mods,
  type Rect,
  type SelectionRect,
  type WindowEventKind,
};

export type FileFilter = { name: string; extensions: string[] };
export type DialogOptions = { title?: string; defaultPath?: string; filters?: FileFilter[]; window?: string };
export type ClipboardRead = { text: string; html: string | null; files: string[]; image: string | null; formats: string[] };
/** Where a window sits among other apps' windows: the nearest visible window of another app above it (a Windows HWND or macOS window number, null when it is in front or unknown), whether it is on the current virtual desktop / Space, and whether it is in native full screen. Null fields: this system can't tell. */
export type WindowStacking = { above: string | null; onActiveDesktop: boolean | null; fullscreen: boolean | null };
export type WindowBounds = { x: number; y: number; width: number; height: number; scaleFactor: number; maximized: boolean; minimized: boolean; fullScreen: boolean };
export type ElementInfo = { key: string | null; path: string; role: string; label: string | null; text: string | null; rect: [number, number, number, number]; opacity: number; focused: boolean; focusable: boolean; inert: boolean; exiting: boolean; fill: string; textColor: string | null };
export type FrameShot = { path: string; width: number; height: number; scale: number };
export type FrameRecording = { dir: string; frames: number; asked: number; fps: number; errors: string[] };
export type CaptureSource = { id: string; name: string; display_id: string; thumbnail: string | null };
export type CaptureStart = {
  id: string; sourceId: string; width: number; height: number; fps: number; file: string; framesDir: string;
  frameIntervalMs: number; frameEdge: number; jpegQuality: number; microphone: boolean;
};

export type InputEvent = Record<string, unknown> & { type?: string; t?: number };

export function engineApi(request: <T = void>(cmd: string, args?: Record<string, unknown>) => Promise<T>, command: (v: Record<string, unknown>) => void) {
  const win = <T = void>(id: string, cmd: string, args: Record<string, unknown> = {}) => request<T>(`window.${cmd}`, { ...args, window: id });

  return {
    request, command, blob, freeBlob,
    window: {
      focus: (id: string) => win(id, "focus"),
      /** Shows, restores and focuses with an activation token another process forwarded (Wayland `XDG_ACTIVATION_TOKEN`, X11 `DESKTOP_STARTUP_ID`), so the compositor grants the focus; like `focus` elsewhere. */
      activate: (id: string, token: string) => win(id, "activate", { token }),
      show: (id: string) => win(id, "show"),
      hide: (id: string) => win(id, "hide"),
      close: (id: string) => win(id, "close"),
      minimize: (id: string) => win(id, "minimize"),
      restore: (id: string) => win(id, "restore"),
      maximize: (id: string) => win(id, "maximize"),
      unmaximize: (id: string) => win(id, "unmaximize"),
      toggleMaximize: (id: string) => win(id, "toggleMaximize"),
      setFullScreen: (id: string, on: boolean) => win(id, "setFullScreen", { on }),
      center: (id: string) => win(id, "center"),
      setTitle: (id: string, title: string) => win(id, "setTitle", { title }),
      setAlwaysOnTop: (id: string, on: boolean) => win(id, "setAlwaysOnTop", { on }),
      setBounds: (id: string, b: Partial<Rect>) => win(id, "setBounds", b),
      getBounds: (id: string) => win<WindowBounds>(id, "getBounds"),
      isMaximized: async (id: string) => (await win<WindowBounds>(id, "getBounds")).maximized,
      isFocused: (id: string) => request<boolean>("window.isFocused", { window: id }),
      stacking: (id: string) => win<WindowStacking>(id, "stacking"),
    },
    clipboard: {
      read: (window?: string) => request<ClipboardRead>("clipboard.read", { window }),
      readText: async () => (await request<ClipboardRead>("clipboard.read")).text,
      readHTML: async () => (await request<ClipboardRead>("clipboard.read")).html ?? "",
      readFiles: async () => (await request<ClipboardRead>("clipboard.read")).files,
      availableFormats: async () => (await request<ClipboardRead>("clipboard.read")).formats,
      readImage: async (): Promise<Uint8Array | null> => {
        const { image } = await request<ClipboardRead>("clipboard.read");
        return image ? new Uint8Array(await Bun.file(image).arrayBuffer()) : null;
      },
      writeText: (text: string) => request("clipboard.writeText", { text }),
      writeHTML: (html: string, text = "") => request("clipboard.writeHTML", { html, text }),
      writeImage: (png: Uint8Array) => { const id = blob(png); return request("clipboard.writeImage", { blob: id }).finally(() => freeBlob(id)); },
    },
    dialog: {
      openFile: (o: DialogOptions & { multi?: boolean; directory?: boolean; source?: "camera" | "photos" | "files" } = {}) =>
        DIALOGS_ANSWERED ? Promise.resolve(queuedDialogAnswer()) : request<string[] | null>("dialog.openFile", o),
      openFolder: (o: DialogOptions = {}) => (DIALOGS_ANSWERED ? Promise.resolve(queuedDialogAnswer()) : request<string[] | null>("dialog.openFolder", o)),
      saveFile: (o: DialogOptions = {}) => (DIALOGS_ANSWERED ? Promise.resolve(queuedDialogAnswer()?.[0] ?? null) : request<string | null>("dialog.saveFile", o)),
    },
    notify: (n: { id: string; title: string; body?: string; icon?: string; silent?: boolean; urgency?: string; actions?: { id: string; label: string }[] }) => request("notify", n),
    app: {
      /** The app badge: macOS shows `label` on the Dock icon ("3", "99+"; null or "" clears it); Windows shows the count over the main window's taskbar button. Resolves false where nothing shows it (Linux). */
      setBadge: (label: string | null, count?: number, description?: string) => request<boolean>("app.setBadge", { label: label ?? "", count, description }),
      setAppUserModelId: (id: string) => request("app.setAppUserModelId", { id }),
    },
    power: {
      block: (id: number, display: boolean, reason: string) => request<boolean>("power.block", { id, display, reason }),
      unblock: (id: number) => request<boolean>("power.unblock", { id }),
    },
    menu: {
      popup: (items: MenuItem[], at: { window?: string; x?: number; y?: number; anchor?: string; sheet?: MenuSheet; rect?: [number, number, number, number] }) =>
        drawsMenus ? drawnPopup(items, at) : request<string | null>("menu.popup", { items, window: at.window, x: at.x, y: at.y, target: at.anchor, ...(at.sheet ? { sheet: at.sheet } : {}), ...(at.rect ? { rect: at.rect } : {}) }),
      setApplicationMenu: (items: MenuItem[] | null) => request("menu.setApplicationMenu", { items: items ?? [] }),
    },
    tray: {
      create: (t: { id?: string; title?: string; icon: string | Uint8Array; tooltip?: string; template?: boolean; menu?: MenuItem[] | null }) => {
        const b = typeof t.icon === "string" ? undefined : blob(t.icon);
        const p = request<string>("tray.create", { ...t, menu: t.menu ?? [], icon: typeof t.icon === "string" ? t.icon : undefined, blob: b });
        return b ? p.finally(() => freeBlob(b)) : p;
      },
      setMenu: (id: string, menu: MenuItem[] | null) => request("tray.setMenu", { id, menu: menu ?? [] }),
      setTooltip: (id: string, tooltip: string) => request("tray.setTooltip", { id, tooltip }),
      setIcon: (id: string, icon: string | Uint8Array) => {
        const b = typeof icon === "string" ? undefined : blob(icon);
        const p = request("tray.setIcon", { id, icon: typeof icon === "string" ? icon : undefined, blob: b });
        return b ? p.finally(() => freeBlob(b)) : p;
      },
      destroy: (id: string) => request("tray.destroy", { id }),
    },
    shortcut: {
      register: (accelerator: string) => request<boolean>("shortcut.register", { accelerator }),
      unregister: (accelerator: string) => request("shortcut.unregister", { accelerator }),
      unregisterAll: () => request("shortcut.unregisterAll"),
    },
    screen: {
      displays: () => request<Display[]>("screen.displays"),
      primary: async () => {
        const all = await request<Display[]>("screen.displays");
        const d = all.find((x) => x.primary) ?? all[0];
        if (!d) throw new Error("no displays");
        return d;
      },
      cursorPoint: () => request<{ x: number; y: number }>("screen.cursorPoint"),
    },
    appearance: { get: () => request<Appearance>("appearance.get") },
    reduceMotion: (pref: "system" | "on" | "off") => request("motion.reduce", { pref }),
    /** The interface language (BCP 47) and its direction: Han text takes that language's fonts, native menus its direction. */
    locale: (tag: string, dir: "ltr" | "rtl") => request("locale.set", { tag, dir }),
    sinceInput: () => request<number | null>("input.last"),
    capture: {
      sources: (o: { types: string[]; thumbnailSize?: { width: number; height: number } }) => request<CaptureSource[]>("capture.sources", o),
      start: (o: CaptureStart) => request<{ startedAt: number; microphone: boolean; width: number; height: number }>("capture.start", o),
      stop: (id: string) => request<{ file: string | null; mimeType?: string; frames: number; pcm: string | null; pcmStartAt: number | null; pcmRate: number }>("capture.stop", { id }),
    },
    audio: {
      play: (o: { id: string; volume: number; device: string | null } & ({ path: string } | { stream: true; format?: string })) =>
        request<{ device: string | null; sampleRate?: number; channels?: number; duration: number | null }>("audio.play", o),
      feed: (o: { id: string; blob?: number; end?: boolean }) => request<{ ok: boolean }>("audio.feed", o),
      control: (o: { id: string; op: string; value?: unknown }) => request<{ playing: boolean }>("audio.control", o),
      devices: () => request<Array<{ deviceId: string; kind: "audioinput" | "audiooutput"; label: string; groupId: string }>>("audio.devices"),
    },
    mic: {
      start: (gen: number) => command({ cmd: "mic.start", gen }),
      stop: (gen: number) => command({ cmd: "mic.stop", gen }),
      prepare: () => command({ cmd: "mic.prepare" }),
    },
    wake: {
      start: (o: { gen: number; stage1: string; stage2: string; testMic?: string }) => command({ cmd: "wake.start", ...o }),
      stop: (gen: number) => command({ cmd: "wake.stop", gen }),
    },
    dictation: {
      status: () => request<{ supported: boolean; loaded: boolean; modelPath?: string | null; activeSession?: boolean; sessionGen?: number | null }>("dictation.status"),
      load: (path: string, vadPath?: string) => request<{ loaded: true; path: string; tier: string; threads: number; loadMs: number }>("dictation.load", { path, vadPath }),
      unload: () => request<{ loaded: false }>("dictation.unload"),
      start: (gen: number, language: string) => request<{ started: true; gen: number }>("dictation.start", { gen, language }),
      push: (gen: number, pcm: string) => command({ cmd: "dictation.push", gen, pcm }),
      preview: (gen: number) => request<{ text: string }>("dictation.preview", { gen }),
      pushAcked: (gen: number, pcm: string) => request<{ gen: number }>("dictation.push", { gen, pcm }),
      finish: (gen: number) => request<{ gen: number; text: string; words: Array<{ word: string; startS: number; endS: number }> }>("dictation.finish", { gen }),
      cancel: (gen: number) => request<{ cancelled: boolean; gen: number }>("dictation.cancel", { gen }),
      transcribePcm: (pcm: string, language: string) => request<{ text: string; words: Array<{ word: string; startS: number; endS: number }>; audioS: number; decodeMs: number }>("dictation.transcribe", { pcm, language }),
      transcribe: (wavPath: string, language: string) => request<{ text: string; words: Array<{ word: string; startS: number; endS: number }>; audioS: number; decodeMs: number }>("dictation.transcribe", { wavPath, language }),
    },
    location: (timeoutMs?: number) => request<{ latitude: number; longitude: number; accuracy: number; source: string }>("location.get", timeoutMs ? { timeoutMs } : {}),
    views: {
      start: (o: { id: string; prelude?: string; program: string; input: unknown; sliceMs?: number; heapBytes?: number; preludeBytes?: number; maxProgramBytes?: number; nativeRaf?: boolean; visible?: boolean }) => request<{ gen: number }>("views.start", o),
      prelude: (o: { key: string; text: string; probe?: string; cacheDir?: string }) => request<null>("views.prelude", o),
      deliver: (id: string, messages: unknown[]) => command({ cmd: "views.deliver", id, messages }),
      stop: (id: string) => command({ cmd: "views.stop", id }),
      pause: (id: string) => request<boolean>("views.pause", { id }),
      resume: (id: string) => request<boolean>("views.resume", { id }),
      visible: (id: string, visible: boolean) => command({ cmd: "views.visible", id, visible }),
      bindCanvas: (id: string, cid: number, binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean }) =>
        command({ cmd: "views.bindCanvas", id, cid, ...binding }),
      unbindCanvas: (id: string, cid: number) => command({ cmd: "views.unbindCanvas", id, cid }),
      frame: () => command({ cmd: "views.frame" }),
    },
    inputHook: {
      start: () => request<{ started: boolean }>("inputhook.start"),
      stop: () => request<{ stopped: boolean }>("inputhook.stop"),
    },
    shell: {
      openExternal: (url: string, options?: { inApp?: boolean }) => request("shell.openExternal", { url, ...options }),
      openPath: (path: string) => request("shell.openPath", { path }).then(() => "", (e: Error) => e.message),
      showItemInFolder: (path: string) => request("shell.showItemInFolder", { path }),
      openPathsWith: (application: string, paths: string[]) => request("shell.openPathsWith", { application, paths }).then(() => null, (e: Error) => e.message),
      chooseAppFor: (path: string) => request("shell.chooseAppFor", { path }).then(() => null, (e: Error) => e.message),
      appsFor: (path: string) => request<Array<{ name: string; path: string; default: boolean }>>("shell.appsFor", { path }),
    },
    fonts: (f: { files: string[]; sans?: string; mono?: string }) => request<{ loaded: number; errors: string[] }>("fonts", f),
    background: (color: string, window?: string) => request("bg", { color, window }),
    colorMotion: (dur: number) => request("colorMotion", { dur }),
    scroll: {
      to: (target: string, y: number | "end", o: { x?: number; animate?: boolean; spring?: number; ease?: number } = {}) => request("scrollTo", { target, y, ...o }),
      intoView: (target: string) => request("scrollIntoView", { target }),
      page: (target: string, pages: number) => request("scrollPage", { target, pages }),
      stop: (target: string) => request("stopScroll", { target }),
      follow: (target: string, o: { ease: number }) => request("scrollFollow", { target, ...o }),
      toKey: (target: string, key: string, at = 0) => request("scrollKeyTo", { target, key, at }),
      keepOnScreen: (key: string) => request("keepOnScreen", { target: key, key }),
      state: (target: string) => request<{ y: number; maxY: number; viewport: number } | null>("scrollState", { target }),
    },
    selection: {
      get: (window?: string) => request<{ text: string; rect?: SelectionRect } | null>("selection.get", { window }),
      copy: async (window?: string) => {
        const s = await request<{ text: string } | null>("selection.get", { window });
        if (!s) return false;
        await request("clipboard.writeText", { text: s.text, window });
        return true;
      },
      lookUp: (window?: string) => request<boolean>("selection.lookUp", { window }),
    },
    focus: (target: string, ring = false) => request("focus", { target, ring }),
    blur: (window?: string) => request("blur", { window }),
    input: {
      get: (target: string) => request<{ value: string; start: number; end: number }>("input.get", { target }),
      set: (target: string, value: string, sel?: { start: number; end: number }) => request("input.set", { target, value, ...sel }),
      select: (target: string, start: number, end: number) => request("input.select", { target, start, end }),
      paste: (target: string, text: string) => request<{ value: string; start: number; end: number } | null>("input.paste", { target, text }),
    },
    media: {
      play: (target: string) => request("media.play", { target }),
      pause: (target: string) => request("media.pause", { target }),
      seek: (target: string, time: number) => request("media.seek", { target, time }),
      state: (target: string) =>
        request<{ time: number; duration: number | null; playing: boolean; buffered: [number, number][]; error: string | null }>("media.state", { target }),
      probe: (path: string, poster?: { width: number; height: number; out: string }) =>
        request<{ duration: number; size: { width: number; height: number } | null; poster: string | null }>("media.probe", { path, poster }),
      analyze: (path: string, hz = 30) =>
        request<{ hz: number; duration: number; level: number[]; low: number[]; high: number[] }>("media.analyze", { path, hz }),
      /** Reads an audio file with Rune's own decoders (MP3, M4A/AAC, Ogg Vorbis/Opus, WebM, FLAC, WAV, AIFF; up to 64 MB): its length, `peaks` loudness slices (the loudest 1), and with `wav` a 16-bit WAV copy written there, for a player that can't read the file itself. */
      audio: (path: string, options: { peaks?: number; wav?: string } = {}) =>
        request<{ duration: number; rate: number; channels: number; peaks?: number[]; wav?: string }>("media.audio", { path, ...options }),
    },
    runepage: {
      post: (target: string, session: string, message: string) => request("runepage.post", { target, session, message }),
    },
    pdf: {
      load: (target: string, name: string, bytes: Uint8Array) => {
        const b = blob(bytes);
        return request("pdf.load", { target, name, blob: b }).finally(() => freeBlob(b));
      },
      unlock: (target: string, password: string) => request("pdf.unlock", { target, password }),
      /** Opens the file again where it was, after it changed. */
      reload: (target: string) => request("pdf.reload", { target }),
      goto: (target: string, page: number) => request("pdf.goto", { target, page }),
      zoom: (target: string, to: "in" | "out" | "width" | "page" | number) => request("pdf.zoom", { target, to }),
      search: (target: string, query: string) => request("pdf.search", { target, query }),
      next: (target: string) => request("pdf.next", { target }),
      previous: (target: string) => request("pdf.previous", { target }),
      copy: (target: string) => request("pdf.copy", { target }),
      text: (target: string) => request<{ text: string | null }>("pdf.text", { target }),
      state: (target: string) => request<{ page: number; pages: number; zoom: number; scroll: [number, number]; tiles: number }>("pdf.state", { target }),
    },
    htmlpage: {
      /** Sends `data` (JSON) to the page's `window.__stellaBridge.receive`; held until the page opens and sets it. */
      post: (target: string, data: unknown) => request("htmlpage.post", { target, data }),
      /** Answers the page's `pageRequest` `rid` (a load on one of its `protocols`); a status outside 2xx fails the load. */
      /** `save`: the file a pinned game's storage lives in (an absolute path). */
      respond: (target: string, rid: number, r: { status?: number; headers?: Record<string, string>; body?: string | Uint8Array; save?: string }) => {
        const b = r.body instanceof Uint8Array ? blob(r.body) : undefined;
        const p = request("htmlpage.respond", { target, req: rid, status: r.status, save: r.save, body: typeof r.body === "string" ? r.body : undefined, blob: b });
        return b ? p.finally(() => freeBlob(b)) : p;
      },
    },
    webview: {
      post: (target: string, data: unknown, origin?: string) => request("webview.post", { target, data, origin }),
      eval: (target: string, js: string) => request("webview.eval", { target, js }),
      load: (target: string, url: string) => request("webview.load", { target, url }),
      loadHtml: (target: string, html: string) => request("webview.loadHtml", { target, html }),
      reload: (target: string) => request("webview.reload", { target }),
      back: (target: string) => request("webview.back", { target }),
      forward: (target: string) => request("webview.forward", { target }),
      focus: (target: string) => request("webview.focus", { target }),
      blur: (target: string) => request("webview.blur", { target }),
      zoom: (target: string, factor: number) => request("webview.zoom", { target, factor }),
      /**
       * Tests only: makes a page's host fail as the isolation is proven against. `killPage` ends
       * the page's web process (every OS); on Linux `abort`, `hang` and `protocolError` fail the
       * web host itself. `pid` returns the host's process id (Linux), the page's WebContent process
       * (macOS), or WebView2's browser process with every renderer it runs in `pages` (Windows:
       * all of the environment's renderers, not only this page's).
       */
      debugHost: (target: string, what: "killPage" | "abort" | "hang" | "protocolError" | "clipStorm" | "touchOn" | "touchTap" | "touchSwipe" | "touchCancel" | "colorPick" | "pid") => request<{ pid?: number | null; pages?: number[] } | null>("webview.debugHost", { target, what }),
      colorScheme: (dark: boolean) => request("webview.colorScheme", { dark }),
      /**
       * Where pages keep storage, cookies and cache (WebView2 only). Named once per process: the
       * engine starts no WebView2 (not even its hidden warm-up) before this, and refuses another
       * folder afterwards. `prewarm: false` leaves WebView2 down until the first page.
       */
      dataDir: (dir: string, options?: { prewarm?: boolean }) => request("webview.dataDir", { dir, prewarm: options?.prewarm ?? true }),
      url: (target: string) => request<string | null>("webview.url", { target }),
      state: (target: string) =>
        request<{ rect: number[]; shown: boolean; covered: boolean; covering: { node: number; rect: number[] }[]; fits: boolean; clip: { node: number; rect: number[] | null } | null }>("webview.state", { target }),
      respond: (rid: number, r: { status?: number; headers?: Record<string, string>; body?: string | Uint8Array }) => {
        const b = r.body instanceof Uint8Array ? blob(r.body) : undefined;
        const p = request("webview.respond", { req: rid, status: r.status, headers: r.headers, body: typeof r.body === "string" ? r.body : undefined, blob: b });
        return b ? p.finally(() => freeBlob(b)) : p;
      },
    },
    control: {
      input: (events: InputEvent[], window?: string) => request("control.input", { events, window }),
      elements: (window?: string, key?: string) => request<ElementInfo[]>("control.elements", { window, key }),
      screenshot: (path: string, window?: string) => request<FrameShot>("control.screenshot", { path, window }),
      record: (dir: string, o: { fps?: number; seconds?: number; window?: string } = {}) => request<FrameRecording>("control.record", { dir, ...o }),
    },
    quit: () => command({ cmd: "quit" }),
  };
}

/**
 * A test copy on macOS or Windows (session.ts `desktop file-dialog <path>…`) answers open and save dialogs from this
 * queue file instead of showing the system's, as Linux copies do through their stand-in portal: each entry is the
 * paths the next dialog returns, and with none queued the dialog is cancelled. Never set outside a test copy.
 */
const VERIFY_FILE_DIALOG = process.env.STELLA_VERIFY_FILE_DIALOG?.trim() || "";
/** A copy that opens nothing outside itself shows no system dialog either, also when started without a queue. */
const DIALOGS_ANSWERED = VERIFY_FILE_DIALOG !== "" || (process.platform !== "linux" && process.env.STELLA_RUNE_EXTERNAL_OPEN === "log");

function queuedDialogAnswer(): string[] | null {
  try {
    const queue = JSON.parse(readFileSync(VERIFY_FILE_DIALOG, "utf8")) as unknown;
    if (!Array.isArray(queue) || !queue.length) return null;
    writeFileSync(VERIFY_FILE_DIALOG, JSON.stringify(queue.slice(1)));
    const next = queue[0];
    return Array.isArray(next) && next.length ? next.filter((p): p is string => typeof p === "string") : null;
  } catch {
    return null;
  }
}

export const engine = engineApi(request, command);
