// The call page's host side: where the page runs (a WebView element in the main window on Windows
// and macOS; headless Chromium on Linux, whose stage arrives as screencast frames) and the message
// pipe to it. The call controller (ui/features/calls/call-controller.ts) drives it.

import { blob, freeBlob } from "../bridge";
import { app, type PreventableEvent } from "../platform/app";
import { buildCallPage } from "./build";
import type { FromCallPage, ToCallPage } from "./protocol";

export const CALL_PAGE_ELEMENT = "stella-call-page";
export const CALL_PAGE_SCHEME = "stella-call";
export const CALL_PAGE_URL = `${CALL_PAGE_SCHEME}://page/index.html`;

export type CallPageHostKind = "webview" | "chromium";

type ChromiumHost = import("./chromium-call").ChromiumCallHost;

export type CallStageSize = { w: number; h: number; scale: number; visible: boolean };

export const callPageHostKind = (): CallPageHostKind =>
  (process.env.STELLA_RUNE_CALL_HOST ?? (process.platform === "linux" ? "chromium" : "webview")) === "chromium" ? "chromium" : "webview";

/** How long a quit waits for the call's leave to reach the backend. */
const QUIT_LEAVE_WAIT_MS = 1_500;
const QUIT_HOLD = Symbol.for("stella.calls.quitHold");

const html = (script: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="dark light"><title>Stella call</title></head><body><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;

/** One call page at a time; it lives while a call is going on (or being joined). */
export class CallPage {
  readonly kind = callPageHostKind();
  readonly elementId = CALL_PAGE_ELEMENT;
  readonly url = CALL_PAGE_URL;
  readonly scheme = CALL_PAGE_SCHEME;
  private stage: CallStageSize | null = null;
  private source: Promise<string> | null = null;
  private listeners = new Set<(message: FromCallPage) => void>();
  private frameListeners = new Set<(jpeg: string, w: number, h: number) => void>();
  private chromium: ChromiumHost | null = null;
  private mounted = false;
  private ready = false;
  private queue: ToCallPage[] = [];
  private changed = new Set<() => void>();
  private post: ((message: ToCallPage) => Promise<void>) | null = null;
  private opened = 0;

  subscribe(listener: () => void) {
    this.changed.add(listener);
    return () => this.changed.delete(listener);
  }

  /** Whether the WebView element should be in the tree (webview host only). */
  wanted() {
    return this.kind === "webview" && this.mounted;
  }

  onMessage(listener: (message: FromCallPage) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onFrame(listener: (jpeg: string, w: number, h: number) => void) {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Linux: each screencast frame as an image source (`blob:N`) for a `<surface>`; the previous frame's blob is freed. */
  frames(listener: (src: string) => void) {
    let current = 0;
    const off = this.onFrame((jpeg) => {
      const previous = current;
      current = blob(Buffer.from(jpeg, "base64"));
      listener(`blob:${current}`);
      if (previous) freeBlob(previous);
    });
    return () => {
      off();
      if (current) freeBlob(current);
      current = 0;
    };
  }

  /** Linux: the stage's size in window points, the display scale and whether it shows; kept for a host that starts later. */
  setStage(stage: CallStageSize) {
    this.stage = stage;
    this.chromium?.setStage(stage);
  }

  /** Linux: a click on the stage, in points from its top left. */
  click(x: number, y: number) {
    void this.chromium?.click(x, y);
  }

  /**
   * The app is quitting (the UI's way to the host's before-quit). A listener that returns a promise (a leave on its way to
   * the backend) holds the quit until it settles or QUIT_LEAVE_WAIT_MS passes, then quits again; before-quit is
   * synchronous and the process exits in the same tick, so without the hold the leave would die with it.
   */
  onQuit(listener: () => Promise<unknown> | void) {
    const g = globalThis as { [QUIT_HOLD]?: "waiting" | "done" };
    const handler = (event: PreventableEvent) => {
      if (g[QUIT_HOLD] === "waiting") {
        event.preventDefault();
        return;
      }
      if (g[QUIT_HOLD] === "done") return;
      const pending = listener();
      if (!pending) return;
      event.preventDefault();
      g[QUIT_HOLD] = "waiting";
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, QUIT_LEAVE_WAIT_MS);
      });
      void Promise.race([pending.catch(() => undefined), deadline]).finally(() => {
        clearTimeout(timer);
        console.log(`[calls] left the call on quit (${Date.now() - started} ms)`);
        g[QUIT_HOLD] = "done";
        app.quit();
        // Someone else held this quit: a later one starts over.
        setImmediate(() => {
          if (!app.isQuitting()) g[QUIT_HOLD] = undefined;
        });
      });
    };
    app.on("before-quit", handler);
    return () => {
      app.off("before-quit", handler);
    };
  }

  script() {
    this.source ??= buildCallPage().catch((error: Error) => {
      this.source = null;
      throw error;
    });
    return this.source;
  }

  open(postToWebview: (message: ToCallPage) => Promise<void>) {
    if (this.mounted) return;
    this.mounted = true;
    this.ready = false;
    this.opened++;
    const opened = this.opened;
    if (this.kind === "chromium") {
      void import("./chromium-call").then(({ ChromiumCallHost }) => {
        if (!this.mounted || this.opened !== opened) return;
        const host: ChromiumHost = new ChromiumCallHost({
          source: () => this.script().then(html),
          message: (data: unknown) => this.receive(data),
          failed: (error: string) => this.receive({ t: "connection", state: "failed", detail: error }),
        });
        host.onFrame((jpeg, w, h) => {
          for (const listener of this.frameListeners) listener(jpeg, w, h);
        });
        this.chromium = host;
        this.post = (message) => host.post(message);
        host.start();
        if (this.stage) host.setStage(this.stage);
      }).catch((error: Error) => {
        if (this.mounted && this.opened === opened) this.receive({ t: "connection", state: "failed", detail: `The call page's host didn't load: ${error.message}` });
      });
    } else {
      this.post = postToWebview;
    }
    this.emitChanged();
  }

  close() {
    if (!this.mounted) return;
    this.mounted = false;
    this.ready = false;
    this.queue = [];
    this.chromium?.stop();
    this.chromium = null;
    this.post = null;
    this.emitChanged();
  }

  /**
   * The page's host is gone (Chromium exited or crashed, the WebView was lost): open a fresh one. The queued state
   * (`prefs`, `people`, `layout`) waits for the new page's `hello`; the caller sends `connect` again.
   */
  restart(postToWebview: (message: ToCallPage) => Promise<void>) {
    this.close();
    this.open(postToWebview);
  }

  get isOpen() {
    return this.mounted;
  }

  /** Counts opens: a WebView element keyed on it is a new one after a restart, and the UI re-sends its layout. 0 while closed. */
  get epoch() {
    return this.mounted ? this.opened : 0;
  }

  get chromiumHost() {
    return this.chromium;
  }

  send(message: ToCallPage) {
    if (!this.mounted) return;
    if (!this.ready || !this.post) {
      // Only the newest of each state message matters; commands keep their order.
      if (message.t === "people" || message.t === "prefs" || message.t === "layout") this.queue = this.queue.filter((m) => m.t !== message.t);
      this.queue.push(message);
      return;
    }
    void this.post(message).catch((error: Error) => console.error("[calls] post failed:", error.message));
  }

  /** The WebView's request for the page itself. */
  request(url: string): Promise<{ status: number; body: string }> {
    if (!url.startsWith(CALL_PAGE_URL)) return Promise.resolve({ status: 404, body: "Not found" });
    return this.script().then(
      (script) => ({ status: 200, body: html(script) }),
      (error: Error) => ({ status: 500, body: error.message }),
    );
  }

  receive(data: unknown) {
    let message = data as FromCallPage | null;
    if (typeof data === "string") {
      try {
        message = JSON.parse(data) as FromCallPage;
      } catch {
        return;
      }
    }
    if (!message || typeof message !== "object" || !("t" in message)) return;
    if (message.t === "hello") {
      this.ready = true;
      const queued = this.queue;
      this.queue = [];
      for (const m of queued) this.send(m);
    }
    if (message.t === "log") {
      console.error(`[call-page] ${message.level}: ${message.text}`);
    }
    for (const listener of this.listeners) listener(message);
  }

  /** The page's WebView went away (crash, window closed). Reported as `failed`, which only ever means the page's host is gone. */
  lost(reason: string) {
    if (!this.mounted) return;
    this.ready = false;
    this.receive({ t: "connection", state: "failed", detail: reason });
  }

  private emitChanged() {
    for (const listener of this.changed) listener();
  }
}

export const callPage = new CallPage();