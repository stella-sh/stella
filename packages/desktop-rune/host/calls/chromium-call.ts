// The call page in its own headless Chromium on Linux, where WebKitGTK has no WebRTC. The page is
// served at a private https origin through request interception (a secure context, granted the
// microphone, camera and screen); its bridge (`__stellaBridge`) reaches the host through a CDP
// binding, and the stage reaches the window as a screencast of JPEG frames, with clicks sent back
// as mouse events. Chromium runs only while the call does and takes its temporary profile with it.

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChromiumProcess, ensureChromium, type CdpMessage } from "../platform/chromium";
import { callPageHtml } from "./build";
import type { ToCallPage } from "./protocol";

const ORIGIN = "https://stella-call.localhost";
const PAGE_PATH = "/index.html";
const BINDING = "__stellaCallPost";
const BRIDGE_SCRIPT = `(() => {
  if (window.__stellaBridge) return;
  const post = (data) => window.${BINDING}(JSON.stringify(data));
  window.__stellaBridge = { post, receive(data, origin) { window.dispatchEvent(new MessageEvent("message", { data, origin: origin ?? "stella://host" })); } };
})();`;
const JPEG_QUALITY = 70;
/**
 * The stage renders and streams at 1× (a 2× stage would software-encode four times the pixels per frame with
 * --disable-gpu), at most about 30 fps: Chromium sends the next frame only once this one is acked, so the ack waits
 * out the rest of the frame's budget and the frames in between are never encoded.
 */
const SCREENCAST_SCALE = 1;
const SCREENCAST_FRAME_MS = 33;

const testMediaArgs = (): string[] => {
  const args = new Set<string>();
  const mic = process.env.RUNE_TEST_MIC?.trim();
  if (mic && mic !== "real") {
    args.add("--use-fake-device-for-media-stream");
    if (mic !== "silence") args.add(`--use-file-for-fake-audio-capture=${mic}`);
  }
  if (process.env.RUNE_TEST_CAMERA?.trim() === "fake") {
    args.add("--use-fake-device-for-media-stream");
    args.add("--use-fake-ui-for-media-stream");
    args.add("--auto-select-desktop-capture-source=Entire screen");
  }
  return [...args];
};

const CHROMIUM_ARGS = [
  "--autoplay-policy=no-user-gesture-required",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-extensions",
  "--disable-component-extensions-with-background-pages",
  "--disable-default-apps",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-component-update",
  "--no-pings",
  "--no-service-autorun",
  "--disable-site-isolation-trials",
  "--renderer-process-limit=1",
  "--disable-gpu",
];

const UNSANDBOXED = new Set<string>();
const NO_USABLE_SANDBOX = /No usable sandbox|apparmor-userns-restrictions|SUID sandbox|try using --no-sandbox/;

export type ChromiumCallCallbacks = {
  /** The built call page: its script, or a whole HTML document. */
  source(): Promise<string>;
  message(data: unknown): void;
  failed(error: string): void;
  relaunching?(): void;
};

export type CallStage = { w: number; h: number; scale: number; visible: boolean };

export type ChromiumCallStats = {
  pid: number | undefined;
  stage: string;
  launchMs: number | null;
  pageMs: number | null;
  frames: number;
  screencast: boolean;
};

type FrameListener = (jpegBase64: string, w: number, h: number) => void;

/** Width and height from a JPEG's start-of-frame segment. */
const jpegSize = (base64: string): { w: number; h: number } | null => {
  const bytes = Buffer.from(base64.slice(0, 8192), "base64");
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: bytes.readUInt16BE(i + 5), w: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  return null;
};

export class ChromiumCallHost {
  private proc: ChromiumProcess | null = null;
  private sessionId: string | null = null;
  private stopped = false;
  private readonly startedAt = performance.now();
  private launchedAt: number | null = null;
  private pageAt: number | null = null;
  private status = "starting";
  private launching = false;
  private lastStderr = "";
  private stageWanted: CallStage | null = null;
  private stageApplied = "";
  private screencasting = false;
  private frames = 0;
  private lastFrameAt = 0;
  private stageChain: Promise<void> = Promise.resolve();
  private readonly frameListeners = new Set<FrameListener>();

  constructor(private readonly callbacks: ChromiumCallCallbacks) {}

  start() {
    void this.run();
  }

  /**
   * Chromium refuses to start where the kernel blocks its sandbox (Ubuntu 23.10+ AppArmor without a
   * profile for that binary); the page then runs unsandboxed, as Playwright's Chromium does.
   */
  private async run() {
    let binary: string;
    try {
      binary = await ensureChromium();
    } catch (error) {
      if (!this.stopped) this.fail(error as Error);
      return;
    }
    if (this.stopped) return;
    try {
      await this.launch(binary, UNSANDBOXED.has(binary) ? ["--no-sandbox"] : []);
    } catch (error) {
      if (this.stopped) return;
      if (UNSANDBOXED.has(binary) || !NO_USABLE_SANDBOX.test(this.lastStderr)) return this.fail(error as Error);
      console.error("[calls] Chromium has no usable sandbox here; starting it with --no-sandbox");
      UNSANDBOXED.add(binary);
      this.callbacks.relaunching?.();
      try {
        await this.launch(binary, ["--no-sandbox"]);
      } catch (retryError) {
        if (!this.stopped) this.fail(retryError as Error);
      }
    }
  }

  private fail(error: Error) {
    this.callbacks.failed(`Chromium call page: ${error?.message ?? String(error)}`);
    this.stop();
  }

  private async launch(binary: string, extraArgs: string[]) {
    if (this.stopped) return;
    this.status = "starting";
    this.launching = true;
    const profileDir = mkdtempSync(path.join(os.tmpdir(), "stella-call-"));
    const proc = new ChromiumProcess(profileDir, binary, (exit) => {
      rmSync(profileDir, { recursive: true, force: true });
      if (this.stopped) return;
      this.lastStderr = proc.stderrTail();
      console.error(`[calls] chromium (${binary}) exited ${exit} at stage ${this.status}; stderr:\n${this.lastStderr}`);
      if (!this.launching) this.callbacks.failed(`Chromium call page exited (${exit})`);
    }, [...CHROMIUM_ARGS, ...testMediaArgs(), ...extraArgs]);
    this.proc = proc;
    const killOnExit = () => {
      if (!proc.exited) proc.child.kill("SIGKILL");
      rmSync(profileDir, { recursive: true, force: true });
    };
    process.once("exit", killOnExit);
    proc.once("exit", () => process.off("exit", killOnExit));
    this.status = "connecting";
    const [, { targetInfos }] = await Promise.all([
      proc
        .send("Browser.grantPermissions", { origin: ORIGIN, permissions: ["audioCapture", "videoCapture", "displayCapture"] })
        .catch(() => proc.send("Browser.grantPermissions", { origin: ORIGIN, permissions: ["audioCapture", "videoCapture"] })),
      proc.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets"),
    ]);
    if (this.stopped) return;
    this.status = "attaching";
    const targetId = targetInfos.find((t) => t.type === "page")?.targetId
      ?? (await proc.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId;
    if (this.stopped) return;
    const { sessionId } = await proc.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    if (this.stopped) return;
    this.sessionId = sessionId;
    proc.onSession(sessionId, (m) => this.onEvent(m));
    this.launchedAt = performance.now();
    await Promise.all([
      proc.send("Runtime.enable", {}, sessionId),
      proc.send("Page.enable", {}, sessionId),
      proc.send("Inspector.enable", {}, sessionId),
      proc.send("Runtime.addBinding", { name: BINDING }, sessionId),
      proc.send("Page.addScriptToEvaluateOnNewDocument", { source: BRIDGE_SCRIPT }, sessionId),
      proc.send("Fetch.enable", { patterns: [{ urlPattern: `${ORIGIN}/*`, requestStage: "Request" }] }, sessionId),
    ]);
    if (this.stopped) return;
    this.stageApplied = "";
    this.stageChain = this.stageChain.then(() => this.applyStage()).catch(() => {});
    await this.stageChain;
    this.status = "navigating";
    await proc.send("Page.navigate", { url: `${ORIGIN}${PAGE_PATH}` }, sessionId);
    this.launching = false;
  }

  private onEvent(m: CdpMessage) {
    const params = m.params ?? {};
    switch (m.method) {
      case "Runtime.bindingCalled":
        if (params.name !== BINDING) return;
        if (this.pageAt === null) {
          this.pageAt = performance.now();
          this.status = "running";
        }
        try {
          this.callbacks.message(JSON.parse(String(params.payload)));
        } catch {}
        return;
      case "Page.screencastFrame": {
        const proc = this.proc;
        const target = this.sessionId;
        if (proc && target) {
          const now = performance.now();
          const wait = Math.max(0, this.lastFrameAt + SCREENCAST_FRAME_MS - now);
          this.lastFrameAt = now + wait;
          const ack = () => void proc.send("Page.screencastFrameAck", { sessionId: params.sessionId }, target).catch(() => {});
          if (wait > 0) setTimeout(ack, wait);
          else ack();
        }
        if (!this.screencasting) return;
        const data = String(params.data ?? "");
        const size = jpegSize(data);
        if (!size) return;
        this.frames++;
        for (const listener of this.frameListeners) listener(data, size.w, size.h);
        return;
      }
      case "Runtime.exceptionThrown":
        console.error("[calls] chromium page exception:", (params.exceptionDetails as { exception?: { description?: string }; text?: string })?.exception?.description ?? (params.exceptionDetails as { text?: string })?.text);
        return;
      case "Runtime.consoleAPICalled":
        if (params.type === "error" || params.type === "warning") console.error(`[calls] chromium page ${params.type}:`, ((params.args as { value?: unknown; description?: string }[]) ?? []).map((a) => a.value ?? a.description).join(" "));
        return;
      case "Fetch.requestPaused":
        if (this.status === "navigating") this.status = "loading";
        return void this.serve(String(params.requestId), String((params.request as { url?: string })?.url ?? ""));
      case "Inspector.targetCrashed":
        if (!this.stopped) this.callbacks.failed("Chromium call page crashed");
        return;
    }
  }

  private async serve(requestId: string, url: string) {
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (!proc || !sessionId) return;
    const fulfill = (status: number, contentType: string, body: string) =>
      proc.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: [{ name: "Content-Type", value: contentType }, { name: "Cache-Control", value: "no-store" }],
        body: Buffer.from(body, "utf8").toString("base64"),
      }, sessionId).catch(() => {});
    if (new URL(url).pathname !== PAGE_PATH) return fulfill(404, "text/plain", "Not found");
    try {
      const source = await this.callbacks.source();
      await fulfill(200, "text/html; charset=utf-8", /^\s*<!doctype/i.test(source) ? source : callPageHtml(source));
    } catch (error) {
      await fulfill(500, "text/plain", (error as Error).message);
    }
  }

  /** Messages carry a user gesture: `getDisplayMedia` needs one. */
  post(message: ToCallPage): Promise<void> {
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (!proc || !sessionId || this.stopped) return Promise.reject(new Error("The call page is not running."));
    return proc
      .send<{ exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
        "Runtime.evaluate",
        { expression: `window.__stellaBridge.receive(${JSON.stringify(message)})`, silent: true, userGesture: true },
        sessionId,
      )
      .then((res) => {
        if (res?.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Call page evaluation failed");
        }
      });
  }

  /** The stage's size in window points, the display scale, and whether it is on screen (frames flow only then). */
  setStage(stage: CallStage) {
    this.stageWanted = {
      w: Math.max(1, Math.round(stage.w)),
      h: Math.max(1, Math.round(stage.h)),
      scale: Math.min(stage.scale > 0 ? stage.scale : 1, SCREENCAST_SCALE),
      visible: stage.visible,
    };
    this.stageChain = this.stageChain.then(() => this.applyStage()).catch((error) => console.error("[calls] stage:", (error as Error).message));
  }

  private async applyStage() {
    const proc = this.proc;
    const sessionId = this.sessionId;
    const stage = this.stageWanted;
    if (!proc || !sessionId || !stage) return;
    const key = JSON.stringify(stage);
    if (key === this.stageApplied) return;
    const previous = this.stageApplied ? (JSON.parse(this.stageApplied) as CallStage) : null;
    this.stageApplied = key;
    if (!previous || previous.w !== stage.w || previous.h !== stage.h || previous.scale !== stage.scale) {
      await proc.send("Emulation.setDeviceMetricsOverride", { width: stage.w, height: stage.h, deviceScaleFactor: stage.scale, mobile: false }, sessionId);
    }
    if (this.screencasting) {
      this.screencasting = false;
      await proc.send("Page.stopScreencast", {}, sessionId).catch(() => {});
    }
    if (!stage.visible) return;
    await proc.send("Page.startScreencast", {
      format: "jpeg",
      quality: JPEG_QUALITY,
      maxWidth: Math.round(stage.w * stage.scale),
      maxHeight: Math.round(stage.h * stage.scale),
      everyNthFrame: 1,
    }, sessionId);
    this.screencasting = true;
  }

  onFrame(listener: FrameListener) {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** A click at a point on the stage, in window points from its top left. */
  async click(x: number, y: number) {
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (!proc || !sessionId) return;
    const base = { x, y, button: "left", clickCount: 1 };
    await proc.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    await proc.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base }, sessionId);
    await proc.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base }, sessionId);
  }

  async evaluate(expression: string): Promise<unknown> {
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (!proc || !sessionId) throw new Error("The call page is not running.");
    const { result, exceptionDetails } = await proc.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text ?? "evaluation failed");
    return result?.value;
  }

  stats(): ChromiumCallStats {
    return {
      pid: this.proc?.child.pid,
      stage: this.status,
      launchMs: this.launchedAt === null ? null : this.launchedAt - this.startedAt,
      pageMs: this.pageAt === null ? null : this.pageAt - this.startedAt,
      frames: this.frames,
      screencast: this.screencasting,
    };
  }

  stderrTail() {
    return this.proc?.stderrTail() ?? "";
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.screencasting = false;
    this.frameListeners.clear();
    this.proc?.stop();
    this.proc = null;
    this.sessionId = null;
  }
}