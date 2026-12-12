// Stella's native screen-share publisher (packages/native/screen-share): on Windows (Isocast's capture and
// encoders) it lists screens and windows for Stella's own picker; on Linux the desktop portal's own dialog is the
// picker (Wayland lets no app list windows). Either way it sends the chosen screen or window
// to the call's second SFU session (`social.callScreen`) over its own WebRTC connection, signalled
// through the controller (`social.callSignal`, leg "screen"). JSON lines over the helper's stdio.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { release } from "node:os";
import readline from "node:readline";
import type { SocialCallSignal, SocialCallSignalResult } from "@stella/contracts/backend/social-calls";
import { mainContext } from "../services/main-context";

export type ScreenSource = {
  id: string;
  kind: "screen" | "window";
  /** A screen's label, or a window's title. */
  name: string;
  /** The app a window belongs to. */
  app: string | null;
  w: number;
  h: number;
  /** A small JPEG (`data:` URL); null for minimized windows and ones that wouldn't draw. */
  thumb: string | null;
};

export type ScreenSources = { screens: ScreenSource[]; windows: ScreenSource[] };

export type ScreenShareEvent =
  | { t: "state"; state: "live" | "ended"; reason: string; encoder?: string; w?: number; h?: number; connectMs?: number; record?: boolean }
  | { t: "stats"; fps: number; kbps: number; encodeMs: number; captureToSendMs: number; targetKbps: number; estimateKbps: number }
  /** The share's sound could not start; the picture goes on without it. */
  | { t: "audio"; ok: false; reason: string }
  | { t: "log"; level: "debug" | "warn" | "error"; text: string }
  | ScreenRecordEvent
  /** Whether the portal gave a grant the next system share will reuse without its picker. */
  | { t: "remembered"; on: boolean };

/**
 * Recording the share's own outgoing stream to a file. `saved`/`failed` come once per recording; `reason` says why it
 * ended ("stopped", "share_ended", "disk_full"); `repaired` marks a file finished after the helper died mid-recording.
 */
export type ScreenRecordEvent = {
  t: "record";
  state: "recording" | "saved" | "failed";
  path?: string;
  reason?: string;
  detail?: string;
  seconds?: number;
  bytes?: number;
  audio?: boolean;
  droppedFrames?: number;
  gaps?: number;
  repaired?: boolean;
};

/**
 * How this computer can share a screen in a call: "native" through the helper (Stella's own picker on Windows, the
 * system's portal dialog on Linux), "page" through the call page's getDisplayMedia (macOS, and Windows without
 * the helper), "none" where nothing can (Linux without the helper, the portal or PipeWire: no Share button).
 */
export type ScreenShareSupport = {
  mode: "native" | "page" | "none";
  picker: "own" | "system";
  /** The share can carry its sound. */
  audio: boolean;
  /** A native share that can't start falls back to the call page's getDisplayMedia (Windows only). */
  fallback: boolean;
  reason?: string;
};

export type ScreenShareStart = {
  source: string;
  audio: boolean;
  tracks: { screen: string; screenAudio: string };
  /** Ask the portal's picker again instead of reusing the remembered grant (which may silently share the same thing). */
  fresh?: boolean;
};

type Raw = Record<string, unknown>;

const BINARY = "stella-screen-share";
const CAPS_TIMEOUT_MS = 4_000;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "number" ? value : 0);

const binaryPath = (): string | null => {
  const configured = process.env.STELLA_SCREEN_SHARE_BIN?.trim();
  if (configured) return existsSync(configured) ? configured : null;
  const resolve = mainContext()?.services.resolveNativeHelperPath as ((baseName: string) => string | null) | undefined;
  return resolve?.(BINARY) ?? null;
};

/** One helper process at a time, started when the picker opens and ended when the share does. */
export class ScreenPublisher {
  private child: ChildProcessWithoutNullStreams | null = null;
  private waiting = new Map<string, Array<(message: Raw) => void>>();
  private listeners = new Set<(event: ScreenShareEvent) => void>();
  private signal: ((signal: SocialCallSignal) => Promise<SocialCallSignalResult>) | null = null;
  private sharing = false;
  private statsLogged = 0;

  private supportCheck: Promise<ScreenShareSupport> | null = null;
  /** The portal's restore token from this app session's last Linux share: the next one needs no second permission. */
  private restoreToken: string | null = null;

  /** The helper can share here (Windows or Linux, installed and able). */
  available(): boolean {
    return (process.platform === "win32" || process.platform === "linux") && binaryPath() !== null;
  }

  /** How this computer shares a screen, asked of the helper once per app session (again after `refresh`). */
  support(refresh = false): Promise<ScreenShareSupport> {
    if (!this.supportCheck || refresh) this.supportCheck = this.checkSupport();
    return this.supportCheck;
  }

  private async checkSupport(): Promise<ScreenShareSupport> {
    const platform = process.platform;
    if (platform === "darwin") {
      // WKWebView's getDisplayMedia (the system's own picker) is denied outright while the app answers camera and
      // microphone requests itself, as the engine does, before WebKit's fix (bug 274896) reached macOS 14.6 (Darwin 23.6).
      const [major = 0, minor = 0] = release().split(".").map(Number);
      if (major < 23 || (major === 23 && minor < 6)) return { mode: "none", picker: "system", audio: false, fallback: false, reason: "Screen sharing needs macOS 14.6 or later." };
      // WebKit's getDisplayMedia sends no sound.
      return { mode: "page", picker: "system", audio: false, fallback: false };
    }
    if (platform !== "win32" && platform !== "linux") return { mode: "none", picker: "system", audio: false, fallback: false, reason: `No screen sharing on ${platform}.` };
    const windows = platform === "win32";
    // Windows always has the WebView2 page as a fallback; Linux's call page is headless Chromium, whose
    // getDisplayMedia can't show a picker (it hangs or sends screen 0 unasked), so Linux shares natively or not at all.
    const none = (reason: string): ScreenShareSupport =>
      windows ? { mode: "page", picker: "system", audio: true, fallback: false, reason } : { mode: "none", picker: "system", audio: false, fallback: false, reason };
    if (!binaryPath()) return none("The screen-share helper isn't installed.");
    const idle = !this.child;
    const reply = await this.request({ t: "caps" }, "caps", CAPS_TIMEOUT_MS).catch(() => null);
    if (idle && !this.sharing) this.close();
    // An older Windows helper has no `caps`: it shares with its own picker.
    if (!reply || reply.t !== "caps") return windows ? { mode: "native", picker: "own", audio: true, fallback: true } : none("The screen-share helper didn't answer.");
    if (reply.share !== true) return none(text(reply.reason) || "Screen sharing isn't available here.");
    return { mode: "native", picker: reply.picker === "own" ? "own" : "system", audio: reply.audio === true, fallback: windows };
  }

  onEvent(listener: (event: ScreenShareEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Whether UDP reaches the SFU's network; the publisher has no TCP or TURN fallback. */
  async probe(): Promise<boolean> {
    const reply = await this.request({ t: "probe" }, "probe", 5_000).catch(() => null);
    return reply?.udp === true;
  }

  async sources(): Promise<ScreenSources> {
    const reply = await this.request({ t: "sources" }, "sources", 10_000);
    const thumb = (b64: unknown) => (typeof b64 === "string" && b64 ? `data:image/jpeg;base64,${b64}` : null);
    const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => typeof item === "object" && item !== null) : []);
    const source = (raw: Raw, kind: ScreenSource["kind"]): ScreenSource => ({
      id: text(raw.id),
      kind,
      name: text(kind === "screen" ? raw.name : raw.title),
      app: kind === "window" ? text(raw.app) || null : null,
      w: number(raw.w),
      h: number(raw.h),
      thumb: thumb(raw.thumb),
    });
    return {
      screens: list(reply.screens).map((s) => source(s, "screen")),
      windows: list(reply.windows).map((w) => source(w, "window")),
    };
  }

  /** Start sending `source`; events report `live` (publish the track names) or `ended`. */
  start(options: ScreenShareStart, signal: (signal: SocialCallSignal) => Promise<SocialCallSignalResult>) {
    const child = this.ensure();
    this.signal = signal;
    this.sharing = true;
    if (options.fresh && this.restoreToken) {
      this.restoreToken = null;
      this.emit({ t: "remembered", on: false });
    }
    this.write(child, {
      t: "start",
      source: options.source,
      audio: options.audio,
      fps: 30,
      maxHeight: 1080,
      tracks: options.tracks,
      ...(options.source === "system" && this.restoreToken ? { restoreToken: this.restoreToken } : {}),
    });
  }

  stop() {
    if (!this.child) return;
    this.write(this.child, { t: "stop" });
  }

  // ── Recording (its own block: the share's packets saved to Videos/Stella by the helper) ──
  private recording: { child: ChildProcessWithoutNullStreams; path: string | null } | null = null;

  /** Save what the live share sends to `name` (an .mp4 file name) in the Videos folder's Stella folder. */
  record(name: string) {
    const child = this.child;
    if (!child || !this.sharing) return this.emit({ t: "record", state: "failed", reason: "failed", detail: "Nothing is being shared." });
    this.recording = { child, path: null };
    this.write(child, { t: "record", name });
  }

  stopRecord() {
    if (this.child) this.write(this.child, { t: "stopRecord" });
  }

  private recorded(child: ChildProcessWithoutNullStreams, event: ScreenRecordEvent) {
    if (event.state === "recording" && this.recording?.child === child) this.recording.path = event.path ?? null;
    if (event.state !== "recording" && this.recording?.child === child) this.recording = null;
    this.emit(event);
  }

  /** The helper died with a recording open: a fresh helper finishes the file up to its last complete fragment. */
  private repairAfter(child: ChildProcessWithoutNullStreams) {
    const open = this.recording;
    if (!open || open.child !== child) return;
    this.recording = null;
    const path = open.path;
    if (!path) return this.emit({ t: "record", state: "failed", reason: "failed", detail: "The screen-share helper stopped before the recording began." });
    const helper = binaryPath();
    if (!helper) return this.emit({ t: "record", state: "failed", reason: "failed", path });
    const fixer = spawn(helper, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let answered = false;
    readline.createInterface({ input: fixer.stdout }).on("line", (line) => {
      let reply: Raw;
      try {
        reply = JSON.parse(line) as Raw;
      } catch {
        return;
      }
      if (reply.t !== "repaired" || answered) return;
      answered = true;
      fixer.stdin.end();
      if (reply.ok === true) this.emit({ t: "record", state: "saved", reason: "helper_stopped", repaired: true, path, seconds: number(reply.seconds), bytes: number(reply.bytes) });
      else this.emit({ t: "record", state: "failed", reason: "failed", path, detail: text(reply.error) });
    });
    fixer.on("exit", () => {
      if (!answered) this.emit({ t: "record", state: "failed", reason: "failed", path });
    });
    fixer.stdin.write(`${JSON.stringify({ t: "repairRecording", path })}\n`);
  }

  /** The helper is no longer needed (picker closed without a share, or the share ended). */
  close() {
    const child = this.child;
    this.child = null;
    this.sharing = false;
    this.signal = null;
    if (!child) return;
    child.stdin.end();
    // A recording still being written finishes its file on the way out; give a slow disk time.
    const kill = setTimeout(() => child.kill(), this.recording?.child === child ? 30_000 : 3_000);
    kill.unref?.();
    child.once("exit", () => clearTimeout(kill));
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null) return this.child;
    const path = binaryPath();
    if (!path) throw new Error("The screen-share helper isn't installed.");
    const child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    readline.createInterface({ input: child.stdout }).on("line", (line) => this.receive(child, line));
    readline.createInterface({ input: child.stderr }).on("line", (line) => console.error(`[screen-share] ${line}`));
    child.on("error", (error) => this.exited(child, error.message));
    child.on("exit", (code) => {
      this.exited(child, `The screen-share helper exited (${code}).`);
      this.repairAfter(child);
    });
    return child;
  }

  private exited(child: ChildProcessWithoutNullStreams, reason: string) {
    if (this.child !== child) return;
    this.child = null;
    for (const [, resolvers] of this.waiting) for (const resolve of resolvers) resolve({ t: "error", reason });
    this.waiting.clear();
    if (this.sharing) {
      this.sharing = false;
      this.emit({ t: "state", state: "ended", reason });
    }
  }

  private receive(child: ChildProcessWithoutNullStreams, line: string) {
    let message: Raw;
    try {
      message = JSON.parse(line) as Raw;
    } catch {
      return;
    }
    if (message.t === "signal") {
      const relay = this.signal;
      if (!relay) return this.write(child, { t: "signalRet", id: message.id, ok: false, error: "No share is starting." });
      relay(message.signal as SocialCallSignal).then(
        (value) => this.write(child, { t: "signalRet", id: message.id, ok: true, value }),
        (error: Error) => this.write(child, { t: "signalRet", id: message.id, ok: false, error: error.message }),
      );
      return;
    }
    if (message.t === "restoreToken") {
      this.restoreToken = text(message.token) || null;
      this.emit({ t: "remembered", on: this.restoreToken !== null });
      return;
    }
    const resolvers = this.waiting.get(text(message.t));
    if (resolvers?.length) {
      resolvers.shift()!(message);
      return;
    }
    if (message.t === "state" && message.state === "ended") this.sharing = false;
    if (message.t === "record") return this.recorded(child, message as unknown as ScreenRecordEvent);
    if (message.t === "state" || message.t === "stats" || message.t === "audio" || message.t === "log") this.emit(message as ScreenShareEvent);
  }

  private emit(event: ScreenShareEvent) {
    if (event.t === "log") (event.level === "debug" ? console.log : console.error)(`[screen-share] ${event.text}`);
    if (event.t === "state") console.error(`[screen-share] ${event.state}: ${JSON.stringify(event)}`);
    if (event.t === "stats" && Date.now() - this.statsLogged >= 30_000) {
      this.statsLogged = Date.now();
      console.log(`[screen-share] stats: ${JSON.stringify(event)}`);
    }
    for (const listener of this.listeners) listener(event);
  }

  private request(message: Raw, reply: string, timeoutMs: number): Promise<Raw> {
    const child = this.ensure();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.waiting.get(reply);
        const index = list?.indexOf(done) ?? -1;
        if (list && index >= 0) list.splice(index, 1);
        reject(new Error(`The screen-share helper didn't answer ${message.t}.`));
      }, timeoutMs);
      const done = (value: Raw) => {
        clearTimeout(timer);
        if (value.t === "error") reject(new Error(text(value.reason)));
        else resolve(value);
      };
      const list = this.waiting.get(reply) ?? [];
      list.push(done);
      this.waiting.set(reply, list);
      this.write(child, message);
    });
  }

  private write(child: ChildProcessWithoutNullStreams, message: Raw) {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

export const screenPublisher = new ScreenPublisher();