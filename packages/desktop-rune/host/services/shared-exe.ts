import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import path from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { hostRunsInEngine } from "../../../node-shared/shared/engine-native";
import { bunExecutable } from "../../../node-shared/shared/bun-executable";
import { isPrebuiltReleaseDir } from "../../../node-shared/shared/prebuilt-release";

type SharedExe = { readonly exePath: string; readonly stamp: string; readonly fresh: boolean };

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const DIR = path.join(REPO_ROOT, "packages", "desktop", "dist", "runtime-aot");

export const sharedExe = (): SharedExe | null => {
  const value = (globalThis as Record<string, unknown>).__stellaSharedExe as SharedExe | undefined;
  return value && typeof value.exePath === "string" && typeof value.stamp === "string" ? value : null;
};

const plainName = (exePath: string) => path.basename(exePath).replace(/\.exe$/i, "");

export function holdSharedExe(): void {
  const exe = sharedExe();
  if (!exe) return;
  const marker = path.join(DIR, `.held-${path.basename(exe.exePath)}-${process.pid}`);
  try { writeFileSync(marker, ""); } catch {}
  void import("../../../node-shared/shared/shared-exe").then((shared) => shared.heldRuntimeAotExecutables(DIR)).catch(() => {});
  process.once("exit", (code) => {
    try { rmSync(marker, { force: true }); } catch {}
    if (code === 0 && !started) {
      const tried = path.join(DIR, `.host-try-${plainName(exe.exePath)}`);
      try { if (readFileSync(tried, "utf8").trim() === String(process.ppid)) rmSync(tried, { force: true }); } catch {}
    }
  });
}

let started = false;

export function sharedExeStarted(): void {
  started = true;
  const exe = sharedExe();
  if (exe) rmSync(path.join(DIR, `.host-try-${plainName(exe.exePath)}`), { force: true });
}

const markStale = (exe: SharedExe) => {
  try { writeFileSync(path.join(DIR, `.host-stale-${plainName(exe.exePath)}`), ""); } catch {}
};

/** Bridge fds the engine hands the host (host/ELEMENTS.md) and the launcher's channel on 3: they survive `execve`. */
const INHERITED_FDS = [3, 4, 5];
/** `ioctl(fd, FIONCLEX)` clears close-on-exec (not `fcntl`: variadic, which FFI can't call on Apple silicon). */
const FIONCLEX = process.platform === "darwin" ? 0x20006602 : 0x5450;

function execve(file: string, argv: string[], env: Record<string, string | undefined>): string {
  const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ioctl: { args: [FFIType.i32, FFIType.u64], returns: FFIType.i32 },
  });
  for (const fd of INHERITED_FDS) libc.symbols.ioctl(fd, FIONCLEX);
  const keep: Buffer[] = [];
  const cString = (value: string) => {
    const buffer = Buffer.from(`${value}\0`, "utf8");
    keep.push(buffer);
    return buffer;
  };
  const array = (values: string[]) => {
    const pointers = new BigUint64Array(values.length + 1);
    values.forEach((value, i) => (pointers[i] = BigInt(ptr(cString(value)))));
    return pointers;
  };
  const entries = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const result = libc.symbols.execve(ptr(cString(file)), ptr(array(argv)), ptr(array(entries.map(([key, value]) => `${key}=${value}`))));
  libc.close();
  return `execve returned ${result}`;
}

export async function leaveSharedExe(why: string): Promise<void> {
  const exe = sharedExe();
  const named = process.env.STELLA_BUN_PATH || "bun";
  const bun = path.isAbsolute(named) ? named : (Bun.which(named) ?? named);
  if (!exe) return;
  markStale(exe);
  if (!path.isAbsolute(bun) || !existsSync(bun) || path.resolve(bun) === path.resolve(exe.exePath)) {
    console.error(`[host] ${why}, and there is no Bun to continue on (${named}): staying on ${path.basename(exe.exePath)}`);
    return;
  }
  console.error(`[host] continuing on Bun: ${why}`);
  sharedExeStarted();
  const argv = [bun, ...process.argv.slice(1)];
  if (process.platform !== "win32") {
    let failure: string;
    try {
      failure = execve(bun, argv, process.env);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    console.error(`[host] could not continue on Bun (${failure}); staying on ${path.basename(exe.exePath)}`);
    return;
  }
  const child = spawn(bun, argv.slice(1), { stdio: "inherit", env: process.env, windowsHide: true });
  const spawned = await new Promise<boolean>((resolve) => {
    child.once("spawn", () => resolve(true));
    child.once("error", (error) => {
      console.error(`[host] could not start Bun (${error.message}); staying on ${path.basename(exe.exePath)}`);
      resolve(false);
    });
  });
  if (!spawned) return;
  if (child.pid) bindToThisProcess(child.pid);
  const code = await new Promise<number>((resolve) => child.once("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0))));
  process.exit(code);
}

function bindToThisProcess(pid: number): void {
  try {
    const kernel32 = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const job = kernel32.symbols.CreateJobObjectW(null, null);
    if (!job) throw new Error("CreateJobObjectW failed");
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 bytes on 64-bit Windows); LimitFlags at 16.
    const info = new Uint8Array(144);
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x1000;
    new DataView(info.buffer).setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, true);
    const JobObjectExtendedLimitInformation = 9;
    if (!kernel32.symbols.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr(info), info.byteLength)) throw new Error("SetInformationJobObject failed");
    const PROCESS_SET_QUOTA = 0x0100;
    const PROCESS_TERMINATE = 0x0001;
    const handle = kernel32.symbols.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
    if (!handle) throw new Error("OpenProcess failed");
    const assigned = kernel32.symbols.AssignProcessToJobObject(job, handle);
    kernel32.symbols.CloseHandle(handle);
    if (!assigned) throw new Error("AssignProcessToJobObject failed");
    // The job handle stays open for this process's life: closing it (this process ending) ends Bun.
  } catch (error) {
    console.error(`[host] Bun's host won't end with this process: ${error instanceof Error ? error.message : String(error)}`);
  }
}


export function noteSharedExeStale(): void {
  if (!sourceStamp) return;
  try {
    const record = JSON.parse(readFileSync(path.join(DIR, "current.json"), "utf8")) as { file?: unknown; stamp?: unknown; host?: unknown };
    if (!record.host || typeof record.file !== "string" || typeof record.stamp !== "string") return;
    if (sourceStamp(REPO_ROOT) !== record.stamp) writeFileSync(path.join(DIR, `.host-stale-${plainName(record.file)}`), "");
  } catch {
    // No build, or none to judge: the executable's own check stays.
  }
}

let sourceStamp: ((root: string) => string) | null = null;

const BUILD_SETTLE_MS = 20_000;
let buildTimer: ReturnType<typeof setTimeout> | null = null;
let building = false;

export function requestSharedExeBuild(reason: string): void {
  if (process.env.STELLA_RUNTIME_AOT === "0" || process.env.STELLA_RUNTIME_BYTECODE === "0" || process.env.STELLA_AOT_HOST === "0" || hostRunsInEngine()) return;
  // A release slot is immutable: it runs the builds it shipped with.
  if (isPrebuiltReleaseDir(REPO_ROOT)) return;
  if (buildTimer) clearTimeout(buildTimer);
  buildTimer = setTimeout(() => {
    buildTimer = null;
    runSharedExeBuild(reason).catch((error) => console.error(`[host] one executable not built for ${reason}: ${error instanceof Error ? error.message : String(error)}`));
  }, BUILD_SETTLE_MS);
  buildTimer.unref();
}

async function runSharedExeBuild(reason: string): Promise<void> {
  if (building) return requestSharedExeBuild(reason);
  const script = path.join(REPO_ROOT, "packages", "runtime", "scripts", "build-worker-aot.mjs");
  const bun = bunExecutable();
  if (!existsSync(script) || !existsSync(bun)) return;
  const hydration = await import("../../../node-shared/integrations/app-hydration");
  await hydration.waitForAppHydration().catch(() => undefined);
  const [{ currentHostBootFiles, hostPartCurrent, readSharedExeRecord }, stamps] = await Promise.all([
    import("../../../node-shared/shared/shared-exe"),
    import("../../../node-shared/shared/runtime-source-stamp"),
  ]);
  sourceStamp = stamps.computeRuntimeSourceStamp;
  if (!currentHostBootFiles(REPO_ROOT) || hostPartCurrent(REPO_ROOT, readSharedExeRecord(REPO_ROOT))) return;
  building = true;
  const startedAt = Date.now();
  try {
    const child = spawn(bun, [script], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, STELLA_BUN_PATH: bun }, windowsHide: true });
    try { if (child.pid) setPriority(child.pid, 10); } catch {}
    let err = "";
    child.stderr?.on("data", (chunk) => { if (err.length < 4000) err += chunk; });
    let out = "";
    child.stdout?.on("data", (chunk) => { out = (out + chunk).slice(-2000); });
    const code = await new Promise<number | null>((resolve) => {
      child.once("close", (exitCode) => resolve(exitCode));
      child.once("error", () => resolve(null));
    });
    const now = readSharedExeRecord(REPO_ROOT);
    const skipped = /not built: (\S+)/.exec(out)?.[1];
    const outcome =
      code !== 0 ? `not built (exit ${code})${err ? `: ${err.trim().slice(-400)}` : ""}`
      : hostPartCurrent(REPO_ROOT, now) ? `built (${now?.file})`
      : skipped === "busy" ? "left to the build in progress"
      : `skipped (${skipped ?? "nothing to build"})`;
    console.error(`[host] one executable ${outcome} for ${reason} in ${Date.now() - startedAt} ms`);
  } finally {
    building = false;
  }
}

