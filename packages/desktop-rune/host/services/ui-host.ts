import { blob, freeBlob } from "../bridge";
import { BrowserWindow, hostWindows, openWindowFrom, type WindowSnapshot } from "../platform/browser-window";
import { engine } from "../platform/engine";
import { screen } from "../platform/screen";
import { hostDialogs, type HostDialogRequest } from "../platform/native";
import { defaultSession, fetchProtocolIn, frameOf } from "../platform/session";
import { WebContents } from "../platform/web-contents";
import type { PageKey, PagePointer, PageWheel } from "../platform/chromium-page";
import { desktopApiFor, type DesktopApi } from "./desktop-api";
import { mediaPage, voicePage, type MediaPage } from "../media/media-page";
import { callPage, type CallPage } from "../calls/call-page";
import { screenPublisher, type ScreenPublisher } from "../calls/screen-publisher";
import type { P2pApi } from "@stella/contracts/p2p";
import { p2pApi } from "./p2p";
import { localOwnerApi, type LocalOwnerApi } from "./local-owner";
import { scheduleHostShrink } from "./memory-trim";
import { engineNative, type EngineNative } from "@stella/node-shared/shared/engine-native";
import { canPlayAudioStream, playAudioStream, type AudioStreamPlayback } from "../platform/audio-player";
import { disposeFileUploads, spoolFile, uploadFile, type FileUpload, type FileUploadRequest } from "./file-upload";

export type ImagePreview = { dataUrl: string; width: number; height: number };

export type HostMessageBox = Omit<HostDialogRequest, "resolve">;

export type WebviewRequest = { rid: number; scheme: string; url: string; method: string; headers: Record<string, string>; body?: string | null };

export type UiHost = {
  media: MediaPage;
  voice: MediaPage;
  /** The call page (ui/features/calls/call-controller.ts drives it). */
  calls: CallPage;
  /** Windows' native screen share (Isocast capture), driven by the call controller. */
  screenShare: ScreenPublisher;
  canPlayAudioStream(): boolean;
  playAudioStream(options: { volume: number; deviceId: string | null; format?: string }): AudioStreamPlayback | null;
  imagePreview(file: string, maxEdge: number): Promise<ImagePreview | null>;
  /** Files sent to signed URLs from a worker thread (Messages attachments). */
  uploads: {
    file(request: FileUploadRequest, onProgress?: (sent: number) => void): FileUpload;
    spool(dataUrl: string, path: string): Promise<{ bytes: number }>;
  };
  windows: { subscribe(listener: () => void): () => void; snapshot(): WindowSnapshot[] };
  apiFor(windowId: string): DesktopApi | null;
  p2p: P2pApi;
  localOwner: LocalOwnerApi;
  onFocusChange(windowId: string, listener: (focused: boolean) => void): () => void;
  isFocused(windowId: string): boolean;
  open(openerId: string, url: string, frameName?: string, features?: string): string | null;
  mounted(engineId: string): void;
  unmounted(engineId: string): void;
  dialogs: {
    subscribe(listener: () => void): () => void;
    pending(): HostMessageBox[];
    answer(id: number, response: number, checkboxChecked?: boolean): void;
  };
  web: {
    elementId(contentsId: number): string;
    schemes(contentsId?: number): string[];
    request(contentsId: number | undefined, request: WebviewRequest): void;
    /** A navigation the page made; only one the engine marks `mainFrame` counts (WKWebView asks for iframes too and can't say which). */
    navigated(contentsId: number, url: string, mainFrame?: boolean): void;
    titled(contentsId: number, title: string): void;
    loaded(contentsId: number, phase: string, url?: string, kept?: boolean): void;
    message(contentsId: number, data: unknown): void;
  };
  browser: {
    frames(contentsId: number, listener: (src: string) => void, maxSize?: { width: number; height: number }): () => void;
    input(contentsId: number, event: Record<string, unknown>): void;
    surface(contentsId: number, event: { pointer: PagePointer } | { wheel: PageWheel } | { key: PageKey }): void;
    insertText(contentsId: number, text: string): void;
    focus(contentsId: number): void;
  };
};

const FRAME_INTERVAL_MS = 1000 / 60;

const PREVIEW_CONCURRENCY = 2;
let previewsRunning = 0;
const previewsWaiting: Array<() => void> = [];

async function imagePreview(file: string, maxEdge: number): Promise<ImagePreview | null> {
  if (previewsRunning < PREVIEW_CONCURRENCY) previewsRunning += 1;
  else await new Promise<void>((resolve) => previewsWaiting.push(resolve));
  try {
    return await decodePreview(file, maxEdge);
  } finally {
    const next = previewsWaiting.shift();
    if (next) next();
    else previewsRunning -= 1;
  }
}

async function decodePreview(file: string, maxEdge: number): Promise<ImagePreview | null> {
  try {
    const image = engineNative()?.image;
    const preview = image ? await previewOnEngine(image, file, maxEdge) : await previewOnBun(file, maxEdge);
    if (preview) scheduleHostShrink();
    return preview;
  } catch {
    return null;
  }
}

const previewScale = (width: number, height: number, maxEdge: number) => Math.min(1, maxEdge / Math.max(width, height, 1));
const opaquePreview = (file: string) => /\.jpe?g$/i.test(file);

async function previewOnEngine(image: EngineNative["image"], file: string, maxEdge: number): Promise<ImagePreview | null> {
  const info = image.probe(file);
  if (!info) return null;
  const turned = info.orientation >= 5 && info.orientation <= 8;
  const width = turned ? info.height : info.width;
  const height = turned ? info.width : info.height;
  if (!(width > 0 && height > 0)) return null;
  const scale = previewScale(width, height, maxEdge);
  const resize = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), fit: "fill" as const };
  const opaque = opaquePreview(file);
  const bytes = await image.transformAsync(file, { resize }, opaque ? { format: "jpeg", quality: 80 } : { format: "webp" });
  return { dataUrl: `data:image/${opaque ? "jpeg" : "webp"};base64,${Buffer.from(bytes).toString("base64")}`, width, height };
}

async function previewOnBun(file: string, maxEdge: number): Promise<ImagePreview | null> {
  const bytes = await Bun.file(file).bytes();
  const img = new Bun.Image(bytes);
  const { width, height } = await img.metadata();
  if (!(width > 0 && height > 0)) return null;
  const scale = previewScale(width, height, maxEdge);
  const preview = scale < 1 ? img.resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))) : img;
  const dataUrl = await (opaquePreview(file) ? preview.jpeg({ quality: 80 }) : preview.webp()).dataurl();
  return { dataUrl, width, height };
}
const STANDARD_SCHEMES = new Set(["http", "https", "file", "data", "blob", "about", "javascript", "ws", "wss"]);

const contentsById = (id: number) => {
  for (const win of BrowserWindow.getAllWindows()) if (win.webContents.id === id) return win.webContents;
  return WebContents.fromId(id);
};

const rendererSession = () => {
  const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && win.webContents.kind === "app");
  return (windows.find((win) => win.webContents.id === hostWindows.snapshot().find((w) => w.engineId === "main")?.contentsId) ?? windows[0])?.webContents.session;
};

// A surface's layout and input are in logical points. Only Chromium's backing
// pixels follow the owning window (not necessarily the primary display).
function followSurfaceScale(contents: WebContents) {
  const win = BrowserWindow.fromWebContents(contents);
  if (!win) return () => {};
  let revision = 0;
  let zoom = win.webContents.zoomFactor;
  let scale = 1;
  const apply = () => contents.setSurfaceScale(scale * zoom);
  const refresh = () => {
    const request = ++revision;
    // Wayland can report output density without exposing a window's global
    // placement. In that case getBounds rejects even for a visible window.
    const update = (factor?: number) => {
      if (revision !== request) return;
      scale = factor && factor > 0 ? factor : screen.getDisplayMatching(win.getBounds()).scaleFactor;
      apply();
    };
    void engine()?.window.getBounds(win.engineId).then(({ scaleFactor }) => update(scaleFactor), () => update());
  };
  const unsubscribe = hostWindows.subscribe(() => {
    if (zoom === win.webContents.zoomFactor) return;
    zoom = win.webContents.zoomFactor;
    apply();
  });
  const changes = ["display-added", "display-removed", "display-metrics-changed"] as const;
  for (const event of changes) screen.on(event, refresh);
  win.on("move", refresh);
  win.on("resize", refresh);
  refresh();
  return () => {
    revision++;
    unsubscribe();
    for (const event of changes) screen.off(event, refresh);
    win.off("move", refresh);
    win.off("resize", refresh);
    contents.setSurfaceScale(1);
  };
}

function streamFrames(contentsId: number, listener: (src: string) => void, maxSize?: { width: number; height: number }) {
  const contents = WebContents.fromId(contentsId);
  if (!contents?.isBrowserBacked) return () => {};
  let latest: Uint8Array | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPush = 0;
  let current = 0;
  let stopped = false;
  const push = () => {
    timer = null;
    if (stopped || !latest) return;
    const previous = current;
    current = blob(latest);
    latest = null;
    lastPush = performance.now();
    listener(`blob:${current}`);
    if (previous) freeBlob(previous);
  };
  const stopScale = followSurfaceScale(contents);
  const stop = contents.streamFrames((frame) => {
    latest = frame.jpeg;
    if (timer) return;
    timer = setTimeout(push, Math.max(0, FRAME_INTERVAL_MS - (performance.now() - lastPush)));
  }, maxSize);
  return () => {
    stopped = true;
    stop();
    stopScale();
    if (timer) clearTimeout(timer);
    if (current) freeBlob(current);
  };
}

const elementId = (contentsId: number) => `web-${contentsId}`;

const pendingEvals = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
let nextEval = 1;
const VIEW_WAIT_MS = 30_000;
const viewWaiters = new Map<number, Set<() => void>>();

function viewAppeared(contentsId: number) {
  const waiters = viewWaiters.get(contentsId);
  if (!waiters) return;
  viewWaiters.delete(contentsId);
  for (const wake of waiters) wake();
}

function nextViewEvent(contentsId: number): Promise<void> {
  return new Promise((resolve) => {
    const waiters = viewWaiters.get(contentsId) ?? new Set();
    viewWaiters.set(contentsId, waiters);
    const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(); };
    const timer = setTimeout(wake, VIEW_WAIT_MS);
    waiters.add(wake);
  });
}

export function disposeUiHost(): void {
  disposeFileUploads();
  WebContents.host.evaluateWeb = undefined;
  for (const waiter of pendingEvals.values()) {
    waiter.reject(new Error("Host generation swapped."));
  }
  pendingEvals.clear();
  for (const waiters of viewWaiters.values()) {
    for (const wake of waiters) wake();
  }
  viewWaiters.clear();
}

export function createUiHost(): UiHost {
  let dialogCache: HostMessageBox[] | null = null;
  const dialogListeners = new Set<() => void>();
  const dialogsChanged = () => {
    dialogCache = null;
    for (const listener of [...dialogListeners]) listener();
  };
  const onRequest = () => dialogsChanged();

  WebContents.host.onNavigate = () => hostWindows.changed();
  WebContents.host.evaluateWeb = async (contents, code) => {
    const e = engine();
    if (!e) throw new Error("No engine to run page scripts in.");
    const id = `e${nextEval++}`;
    const wrapped = `(async () => { let m; try { m = { __runeEval: ${JSON.stringify(id)}, ok: true, value: await (0, eval)(${JSON.stringify(code)}) }; } catch (error) { m = { __runeEval: ${JSON.stringify(id)}, ok: false, error: String(error && error.message || error) }; } const send = () => window.ipc.postMessage(JSON.stringify({ data: m, targetOrigin: "*" })); try { send(); } catch (_) { m.value = null; send(); } })();`;
    const result = new Promise<unknown>((resolve, reject) => pendingEvals.set(id, { resolve, reject }));
    const deadline = Date.now() + VIEW_WAIT_MS;
    for (;;) {
      try {
        await e.webview.eval(elementId(contents.id), wrapped);
        return await result;
      } catch (error) {
        const missing = (error as Error).message === "no such webview";
        if (!missing || contents.isDestroyed() || Date.now() >= deadline) {
          pendingEvals.delete(id);
          throw error;
        }
        await nextViewEvent(contents.id);
      }
    }
  };

  return {
    media: mediaPage,
    voice: voicePage,
    calls: callPage,
    screenShare: screenPublisher,
    canPlayAudioStream,
    playAudioStream,
    imagePreview,
    uploads: { file: uploadFile, spool: spoolFile },
    windows: { subscribe: hostWindows.subscribe, snapshot: hostWindows.snapshot },
    apiFor(windowId) {
      const win = hostWindows.get(windowId);
      return win ? desktopApiFor(win.webContents) : null;
    },
    p2p: p2pApi(),
    localOwner: localOwnerApi(),
    onFocusChange(windowId, listener) {
      const win = hostWindows.get(windowId);
      if (!win) return () => {};
      const focus = () => listener(true);
      const blur = () => listener(false);
      win.on("focus", focus);
      win.on("blur", blur);
      return () => {
        win.off("focus", focus);
        win.off("blur", blur);
      };
    },
    isFocused: (windowId) => hostWindows.get(windowId)?.isFocused() ?? false,
    open(openerId, url, frameName = "", features = "") {
      const opener = hostWindows.get(openerId);
      return opener ? openWindowFrom(opener, url, frameName, features)?.hostId ?? null : null;
    },
    mounted: (id) => hostWindows.mounted(id),
    unmounted: (id) => hostWindows.unmounted(id),
    dialogs: {
      subscribe(listener) {
        if (dialogListeners.size === 0) {
          hostDialogs.on("request", onRequest);
          hostDialogs.on("resolved", onRequest);
        }
        dialogListeners.add(listener);
        return () => {
          dialogListeners.delete(listener);
          if (dialogListeners.size === 0) {
            hostDialogs.off("request", onRequest);
            hostDialogs.off("resolved", onRequest);
          }
        };
      },
      pending() {
        dialogCache ??= [...hostDialogs.pending.values()].map(({ resolve: _resolve, ...view }) => view);
        return dialogCache;
      },
      answer(id, response, checkboxChecked = false) {
        hostDialogs.pending.get(id)?.resolve({ response, checkboxChecked });
      },
    },
    web: {
      elementId,
      schemes(contentsId) {
        const contents = contentsId === undefined ? undefined : contentsById(contentsId);
        const schemes = new Set<string>();
        for (const session of [contents?.session ?? rendererSession(), defaultSession()]) {
          for (const scheme of session?.protocol.handlers.keys() ?? []) if (!STANDARD_SCHEMES.has(scheme)) schemes.add(scheme);
        }
        return [...schemes];
      },
      request(contentsId, req) {
        const e = engine();
        if (!e) return;
        const respond = (status: number, headers: Record<string, string>, body: string | Uint8Array) => void e.webview.respond(req.rid, { status, headers, body }).catch(() => {});
        const contents = contentsId === undefined ? undefined : contentsById(contentsId);
        const session = contentsId === undefined ? rendererSession() ?? defaultSession() : contents?.session;
        if (!session) return respond(404, {}, "");
        const hasBody = req.body !== undefined && req.method !== "GET" && req.method !== "HEAD";
        // A WebView without contents of its own is a canvas page (agent-made HTML): an opaque origin, never the app's.
        const frame = contents ? frameOf(contents.getURL()) : frameOf(null);
        fetchProtocolIn(session, new Request(req.url, { method: req.method, headers: req.headers, body: hasBody ? req.body ?? undefined : undefined }), frame)
          .then(async (response) => {
            if (!response) return respond(404, { "content-type": "text/plain" }, "Not found");
            const headers: Record<string, string> = {};
            response.headers.forEach((value, key) => { headers[key] = value; });
            respond(response.status, headers, new Uint8Array(await response.arrayBuffer()));
          })
          .catch((error) => respond(500, { "content-type": "text/plain" }, String(error)));
      },
      navigated(contentsId, url, mainFrame) {
        if (mainFrame === true) contentsById(contentsId)?.markNavigated(url);
      },
      titled(contentsId, title) {
        contentsById(contentsId)?.setTitle(title);
        hostWindows.changed();
      },
      loaded(contentsId, phase, url, kept) {
        viewAppeared(contentsId);
        if (kept) return;
        if (phase === "started" && url) contentsById(contentsId)?.markNavigated(url);
        if (phase === "finished") contentsById(contentsId)?.markLoaded(url);
      },
      message(_contentsId, data) {
        let parsed: unknown = data;
        if (typeof data === "string") { try { parsed = JSON.parse(data); } catch {} }
        const m = parsed as { __runeEval?: string; ok?: boolean; value?: unknown; error?: string } | null;
        if (!m?.__runeEval) return;
        const waiter = pendingEvals.get(m.__runeEval);
        pendingEvals.delete(m.__runeEval);
        if (m.ok) waiter?.resolve(m.value);
        else waiter?.reject(new Error(m.error ?? "Script failed"));
      },
    },
    browser: {
      frames: streamFrames,
      input(contentsId, event) { WebContents.fromId(contentsId)?.sendInputEvent(event); },
      surface(contentsId, event) { WebContents.fromId(contentsId)?.surfaceInput(event); },
      insertText(contentsId, text) { void WebContents.fromId(contentsId)?.insertText(text).catch(() => {}); },
      focus(contentsId) { WebContents.fromId(contentsId)?.focus(); },
    },
  };
}
