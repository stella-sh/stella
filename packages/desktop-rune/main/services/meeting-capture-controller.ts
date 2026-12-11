import { spawn, type ChildProcess, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { systemPreferences } from "../../host/platform/index.ts";
import { resolveNativeHelperPath } from "../native-helper-path.js";
import { pidIsAlive, terminateOwnedProcess } from "./process-identity.js";
import { hasMacPermission, requestMacPermission } from "../utils/macos-permissions.js";

const STARTUP_TIMEOUT_MS = 4_000;
const STARTUP_POLL_MS = 25;
const STARTUP_POLL_MAX_MS = 400;
const DEFAULT_SEGMENT_SECONDS = 30;

export type MeetingStartResult = {
  ok: boolean;
  sessionId?: string;
  dir?: string;
  segmentSeconds?: number;
  system?: boolean;
  mic?: boolean;
  startedAtMs?: number;
  reason?: string;
};

export type MeetingStopResult = {
  ok: boolean;
  sessionId?: string;
  dir?: string;
  durationMs?: number;
  systemSegments?: number;
  micSegments?: number;
  reason?: string;
};

export type MeetingStatus = {
  available: boolean;
  running: boolean;
  recording: boolean;
  paused: boolean;
  sessionId: string | null;
  startedAtMs: number | null;
  segmentSeconds: number;
  screenPermission: boolean;
  micPermission: boolean;
};

const CHILD_EXIT_GRACE_MS = 500;

export class MeetingCaptureController {
  private child: ChildProcess | null = null;
  private binPath: string | null = null;

  constructor(private readonly stellaDataDir: string) {}

  private resolveBin(): string | null {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      return null;
    }
    if (this.binPath) return this.binPath;
    const found = resolveNativeHelperPath("meeting_capture");
    if (found) this.binPath = found;
    return found;
  }

  private async runCommand(args: string[]): Promise<string | null> {
    const bin = this.resolveBin();
    if (!bin) return null;
    return await new Promise<string | null>((resolve) => {
      execFile(
        bin,
        [...args, "--root", this.stellaDataDir],
        { timeout: 10_000, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          resolve(stdout.toString().trim());
        },
      );
    });
  }

  private parseJson(raw: string | null): Record<string, unknown> | null {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async waitForDaemonReady(timeoutMs = STARTUP_TIMEOUT_MS): Promise<boolean> {
    const startedAt = performance.now();
    let pollMs = STARTUP_POLL_MS;
    while (performance.now() - startedAt < timeoutMs) {
      if ((await this.runCommand(["ping"])) === "pong") {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      pollMs = Math.min(pollMs * 2, STARTUP_POLL_MAX_MS);
    }
    return false;
  }

  private async ensureDaemon(): Promise<{ ok: boolean; reason?: string }> {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      return { ok: false, reason: "unsupported-platform" };
    }
    const bin = this.resolveBin();
    if (!bin) {
      return { ok: false, reason: "binary-missing" };
    }
    if ((await this.runCommand(["ping"])) === "pong") {
      return { ok: true };
    }

    try {
      await fs.mkdir(path.join(this.stellaDataDir, "meetings"), { recursive: true });
    } catch {}

    const child = spawn(bin, ["daemon", "--root", this.stellaDataDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, STELLA_PARENT_PID: String(process.pid) },
    });
    this.child = child;
    let spawnErrorMessage: string | null = null;
    child.on("error", (error) => {
      spawnErrorMessage = error.message;
      this.child = null;
    });
    child.unref();
    child.on("exit", () => {
      this.child = null;
    });

    if (!(await this.waitForDaemonReady())) {
      const pid = child.pid;
      if (this.child === child) this.child = null;
      if (pid !== undefined && child.exitCode === null && child.signalCode === null && pidIsAlive(pid)) {
        await terminateOwnedProcess(
          pid,
          () => child.exitCode === null && child.signalCode === null && pidIsAlive(pid),
          CHILD_EXIT_GRACE_MS,
          "meeting capture helper timed out during startup",
        );
      }
      return { ok: false, reason: spawnErrorMessage ?? "startup-timeout" };
    }
    return { ok: true };
  }

  private getMicPermission(): boolean {
    if (process.platform !== "darwin") return true;
    try {
      return systemPreferences.getMediaAccessStatus("microphone") === "granted";
    } catch {
      return false;
    }
  }

  async start(options?: {
    sessionId?: string;
    segmentSeconds?: number;
  }): Promise<MeetingStartResult> {
    const daemon = await this.ensureDaemon();
    if (!daemon.ok) {
      return { ok: false, reason: daemon.reason ?? "daemon-failed" };
    }

    // System audio needs Screen Recording; without it the helper records the microphone alone.
    if (!hasMacPermission("screen", false)) {
      await requestMacPermission("screen").catch(() => undefined);
    }

    if (process.platform === "darwin" && !this.getMicPermission()) {
      try {
        await systemPreferences.askForMediaAccess("microphone");
      } catch {}
    }

    const segmentSeconds = Math.max(
      1,
      Math.floor(options?.segmentSeconds ?? DEFAULT_SEGMENT_SECONDS),
    );
    const args = ["start", "--segment-seconds", String(segmentSeconds)];
    if (options?.sessionId) {
      args.push("--session-id", options.sessionId);
    }
    const parsed = this.parseJson(await this.runCommand(args));
    if (!parsed) {
      return { ok: false, reason: "start-failed" };
    }
    if (parsed.ok !== true) {
      return { ok: false, reason: String(parsed.error ?? "start-failed") };
    }
    return {
      ok: true,
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
      dir: typeof parsed.dir === "string" ? parsed.dir : undefined,
      segmentSeconds:
        typeof parsed.segmentSeconds === "number" ? parsed.segmentSeconds : segmentSeconds,
      system: parsed.system === true,
      mic: parsed.mic === true,
      startedAtMs:
        typeof parsed.startedAtMs === "number" ? parsed.startedAtMs : undefined,
    };
  }

  async probe(): Promise<{ recording: boolean; sessionId: string | null } | null> {
    const parsed = this.parseJson(await this.runCommand(["status"]));
    if (!parsed || parsed.running !== true) return null;
    return {
      recording: parsed.recording === true,
      sessionId: typeof parsed.sessionId === "string" && parsed.sessionId.length > 0 ? parsed.sessionId : null,
    };
  }

  async pause(): Promise<boolean> {
    const parsed = this.parseJson(await this.runCommand(["pause"]));
    return parsed?.ok === true;
  }

  async resume(): Promise<boolean> {
    const parsed = this.parseJson(await this.runCommand(["resume"]));
    return parsed?.ok === true;
  }

  async stop(): Promise<MeetingStopResult> {
    const parsed = this.parseJson(await this.runCommand(["stop"]));
    if (!parsed) {
      return { ok: false, reason: "stop-failed" };
    }
    if (parsed.ok !== true) {
      return { ok: false, reason: String(parsed.error ?? "stop-failed") };
    }
    return {
      ok: true,
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
      dir: typeof parsed.dir === "string" ? parsed.dir : undefined,
      durationMs: typeof parsed.durationMs === "number" ? parsed.durationMs : undefined,
      systemSegments:
        typeof parsed.systemSegments === "number" ? parsed.systemSegments : undefined,
      micSegments:
        typeof parsed.micSegments === "number" ? parsed.micSegments : undefined,
    };
  }

  async status(): Promise<MeetingStatus> {
    const bin = this.resolveBin();
    const micPermission = this.getMicPermission();
    const screenPermission =
      process.platform === "darwin" ? hasMacPermission("screen", false) : true;
    if (!bin) {
      return {
        available: false,
        running: false,
        recording: false,
        paused: false,
        sessionId: null,
        startedAtMs: null,
        segmentSeconds: DEFAULT_SEGMENT_SECONDS,
        screenPermission,
        micPermission,
      };
    }
    const parsed = this.parseJson(await this.runCommand(["status"]));
    if (!parsed) {
      return {
        available: true,
        running: false,
        recording: false,
        paused: false,
        sessionId: null,
        startedAtMs: null,
        segmentSeconds: DEFAULT_SEGMENT_SECONDS,
        screenPermission,
        micPermission,
      };
    }
    const sessionId =
      typeof parsed.sessionId === "string" && parsed.sessionId.length > 0
        ? parsed.sessionId
        : null;
    return {
      available: true,
      running: parsed.running === true,
      recording: parsed.recording === true,
      paused: parsed.paused === true,
      sessionId,
      startedAtMs:
        typeof parsed.startedAtMs === "number" && parsed.startedAtMs > 0
          ? parsed.startedAtMs
          : null,
      segmentSeconds:
        typeof parsed.segmentSeconds === "number"
          ? parsed.segmentSeconds
          : DEFAULT_SEGMENT_SECONDS,
      screenPermission:
        typeof parsed.screenPermission === "boolean"
          ? parsed.screenPermission
          : screenPermission,
      micPermission,
    };
  }

  async shutdown(): Promise<void> {
    await this.runCommand(["shutdown"]);
    const child = this.child;
    this.child = null;
    const pid = child?.pid;
    if (!child || pid === undefined) return;
    const exited = () =>
      child.exitCode !== null || child.signalCode !== null || !pidIsAlive(pid);
    await terminateOwnedProcess(
      pid,
      () => !exited(),
      CHILD_EXIT_GRACE_MS,
      "meeting capture helper did not exit after shutdown",
    );
  }
}
