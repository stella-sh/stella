// Stella's native screen-share publisher on Windows (packages/native/screen-share, on Isocast's
// capture and encoders): lists screens and windows for Stella's own picker, and sends one of them
// to the call's second SFU session (`social.callScreen`) over its own WebRTC connection, signalled
// through the controller (`social.callSignal`, leg "screen"). JSON lines over the helper's stdio.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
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
  | { t: "state"; state: "live" | "ended"; reason: string; encoder?: string; w?: number; h?: number; connectMs?: number }
  | { t: "stats"; fps: number; kbps: number; encodeMs: number; captureToSendMs: number; targetKbps: number; estimateKbps: number }
  /** The share's sound could not start; the picture goes on without it. */
  | { t: "audio"; ok: false; reason: string }
  | { t: "log"; level: "debug" | "warn" | "error"; text: string };

export type ScreenShareStart = {
  source: string;
  audio: boolean;
  tracks: { screen: string; screenAudio: string };
};

type Raw = Record<string, unknown>;

const BINARY = "stella-screen-share";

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

  /** Windows with the helper installed. */
  available(): boolean {
    return process.platform === "win32" && binaryPath() !== null;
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
    this.write(child, {
      t: "start",
      source: options.source,
      audio: options.audio,
      fps: 30,
      maxHeight: 1080,
      tracks: options.tracks,
    });
  }

  stop() {
    if (!this.child) return;
    this.write(this.child, { t: "stop" });
  }

  /** The helper is no longer needed (picker closed without a share, or the share ended). */
  close() {
    const child = this.child;
    this.child = null;
    this.sharing = false;
    this.signal = null;
    if (!child) return;
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 3_000);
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
    child.on("exit", (code) => this.exited(child, `The screen-share helper exited (${code}).`));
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
    const resolvers = this.waiting.get(text(message.t));
    if (resolvers?.length) {
      resolvers.shift()!(message);
      return;
    }
    if (message.t === "state" && message.state === "ended") this.sharing = false;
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