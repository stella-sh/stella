// utilityProcess (a Bun child with a parentPort), systemPreferences (macOS media and
// accessibility permissions), and desktopCapturer (the engine's capture sources).

import { EventEmitter } from "node:events";
import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { rmSync } from "node:fs";
import { engine, warnOnce } from "./engine";
import { nativeImage } from "./native-image";
import { accessibilityTrusted, mediaAccessStatus } from "./macos-media";

const PARENT_PORT_PRELOAD = path.join(import.meta.dir, "utility-child.ts");

class UtilityProcess extends EventEmitter {
  readonly child: ChildProcess;
  constructor(modulePath: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; stdio?: unknown; serviceName?: string; execArgv?: string[] } = {}) {
    super();
    this.child = fork(modulePath, args, {
      env: options.env ?? process.env,
      cwd: options.cwd,
      execArgv: ["--preload", PARENT_PORT_PRELOAD, ...(options.execArgv ?? [])],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child.stdout?.on("data", (d: Buffer) => process.stderr.write(d));
    this.child.stderr?.on("data", (d: Buffer) => process.stderr.write(d));
    this.child.on("spawn", () => this.emit("spawn"));
    this.child.on("message", (message: unknown) => this.emit("message", message));
    this.child.on("exit", (code) => this.emit("exit", code ?? 0));
    this.child.on("error", (error) => this.emit("error", "FatalError", String(error)));
  }
  get pid() { return this.child.pid; }
  get stdout() { return this.child.stdout; }
  get stderr() { return this.child.stderr; }
  postMessage(message: unknown) { if (this.child.connected) this.child.send(message as never); }
  kill() { return this.child.kill(); }
}

export const utilityProcess = {
  fork: (modulePath: string, args: string[] = [], options?: ConstructorParameters<typeof UtilityProcess>[2]) => new UtilityProcess(modulePath, args, options),
};

class SystemPreferences extends EventEmitter {
  getMediaAccessStatus(type: string) { return mediaAccessStatus(type); }
  async askForMediaAccess(type: string) { return mediaAccessStatus(type) === "granted"; }
  isTrustedAccessibilityClient(prompt: boolean) { return accessibilityTrusted(prompt); }
}

export const systemPreferences = new SystemPreferences();

type DesktopCapturerSource = { id: string; name: string; thumbnail: ReturnType<typeof nativeImage.createEmpty>; display_id: string; appIcon: null };

export const desktopCapturer = {
  async getSources(options: { types?: string[]; thumbnailSize?: { width: number; height: number } } = {}): Promise<DesktopCapturerSource[]> {
    const e = engine();
    if (!e) {
      warnOnce("desktopCapturer", "desktopCapturer.getSources needs the engine");
      return [];
    }
    const thumbnailSize = options.thumbnailSize ?? { width: 150, height: 150 };
    const sources = await e.capture.sources({ types: options.types ?? ["screen"], thumbnailSize });
    return sources.map((source) => {
      const thumbnail = source.thumbnail ? nativeImage.createFromPath(source.thumbnail) : nativeImage.createEmpty();
      if (source.thumbnail) rmSync(source.thumbnail, { force: true });
      return { id: source.id, name: source.name, display_id: source.display_id, thumbnail, appIcon: null };
    });
  },
};

