import { EventEmitter } from "./events";
import { Buffer } from "./buffer";
import { N, nodeError, sinkRouter } from "./natives";
import { Readable, Writable } from "./stream";
import { fileURLToPath } from "./url";
import type { SpawnOptions, StdioSpec } from "../native";

const routes = sinkRouter();
let sinkSet = false;
type Opts = { cwd?: string | URL; env?: Record<string, string | undefined>; stdio?: string | Array<string | number | null | undefined>; detached?: boolean; windowsHide?: boolean; shell?: boolean | string; input?: string | Uint8Array; encoding?: string; timeout?: number; maxBuffer?: number; killSignal?: string; windowsVerbatimArguments?: boolean; argv0?: string; signal?: AbortSignal };

const workerEnv = (): Record<string, string | undefined> | undefined => (N.worker.isWorker && N.worker.env ? (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env : undefined);
const envList = (env?: Record<string, string | undefined>) => (env ? Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`) : undefined);
const slot = (s: string | number | null | undefined, fallback: StdioSpec): StdioSpec => (s === null || s === undefined ? fallback : s === "overlapped" ? "pipe" : (s as StdioSpec));
function stdioOf(stdio: Opts["stdio"]): { slots: [StdioSpec, StdioSpec, StdioSpec]; ipc: boolean } {
  if (typeof stdio === "string") return { slots: [stdio as StdioSpec, stdio as StdioSpec, stdio as StdioSpec], ipc: false };
  const s = stdio ?? [];
  return { slots: [slot(s[0], "pipe"), slot(s[1], "pipe"), slot(s[2], "pipe")], ipc: s.includes("ipc") };
}
function command(file: string, args: string[], o: Opts): { file: string; args: string[]; verbatim?: boolean } {
  if (!o.shell) return { file, args };
  const line = [file, ...args].join(" ");
  if (N.core.info.platform === "win32") {
    const shell = typeof o.shell === "string" ? o.shell : ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.ComSpec ?? "cmd.exe");
    // As Node: cmd.exe gets /d /s /c "line" verbatim (its own quoting rules); any other shell gets -c line.
    return /^(?:.*\\)?cmd(?:\.exe)?$/i.test(shell) ? { file: shell, args: ["/d", "/s", "/c", `"${line}"`], verbatim: true } : { file: shell, args: ["-c", line] };
  }
  return { file: typeof o.shell === "string" ? o.shell : "/bin/sh", args: ["-c", line] };
}
function nativeOptions(file: string, args: string[], o: Opts): SpawnOptions {
  const c = command(file, args, o);
  const { slots, ipc } = stdioOf(o.stdio);
  return { file: c.file, args: c.args, cwd: o.cwd === undefined ? undefined : String(o.cwd instanceof URL ? fileURLToPath(o.cwd) : o.cwd), env: envList(o.env ?? workerEnv()), stdio: slots, ipc, detached: o.detached, windowsHide: o.windowsHide, windowsVerbatimArguments: c.verbatim || o.windowsVerbatimArguments, argv0: o.argv0 };
}

export class ChildProcess extends EventEmitter {
  pid: number | undefined;
  spawnError: unknown = undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  connected = false;
  stdin: Writable | null = null;
  stdout: Readable | null = null;
  stderr: Readable | null = null;
  stdio: Array<Readable | Writable | null> = [];
  /** @internal */ handle = 0;
  kill(signal: string | number = "SIGTERM") { if (!this.handle || this.exitCode !== null) return false; this.killed = N.proc.kill(this.handle, signal); return this.killed; }
  send(message: unknown, cb?: (e: Error | null) => void) { N.proc.sendIpc(this.handle, JSON.stringify(message)); cb?.(null); return true; }
  disconnect() { this.connected = false; this.emit("disconnect"); }
  ref() { return this; }
  unref() { return this; }
}

export function spawn(file: string, argsOrOpts?: readonly string[] | Opts, maybeOpts?: Opts): ChildProcess {
  if (!sinkSet) { N.proc.setSink(routes.sink); sinkSet = true; }
  const args = Array.isArray(argsOrOpts) ? [...argsOrOpts] : [];
  const o = (Array.isArray(argsOrOpts) ? maybeOpts : argsOrOpts) ?? {};
  const child = new ChildProcess();
  const options = nativeOptions(file, args, o as Opts);
  let started: { handle: number; pid: number };
  try { started = N.proc.spawn(options); }
  catch (error) { child.spawnError = error; queueMicrotask(() => child.emit("error", error)); return child; }
  child.handle = started.handle;
  child.pid = started.pid;
  child.connected = !!options.ipc;
  if (options.stdio[0] === "pipe") child.stdin = new Writable({ write: (chunk, _e, cb) => void N.proc.writeStdin(started.handle, typeof chunk === "string" ? chunk : chunk).then(() => cb(), cb), final: (cb) => { N.proc.closeStdin(started.handle); cb(); } });
  if (options.stdio[1] === "pipe") child.stdout = new Readable({ read() {} });
  if (options.stdio[2] === "pipe") child.stderr = new Readable({ read() {} });
  child.stdio = [child.stdin, child.stdout, child.stderr];
  queueMicrotask(() => child.emit("spawn"));
  routes.on(started.handle, (kind, a, b) => {
    if (kind === "stdout") child.stdout?.push(Buffer.from(a as ArrayBuffer));
    else if (kind === "stderr") child.stderr?.push(Buffer.from(a as ArrayBuffer));
    else if (kind === "message") child.emit("message", JSON.parse(a as string));
    else if (kind === "exit") {
      routes.off(started.handle);
      child.exitCode = (a as number | null) ?? null;
      child.signalCode = (b as string | null) ?? null;
      child.stdout?.push(null);
      child.stderr?.push(null);
      if (child.connected) { child.connected = false; child.emit("disconnect"); }
      child.emit("exit", child.exitCode, child.signalCode);
      queueMicrotask(() => child.emit("close", child.exitCode, child.signalCode));
    }
  });
  (o as Opts).signal?.addEventListener("abort", () => child.kill((o as Opts).killSignal ?? "SIGTERM"), { once: true });
  return child;
}

type ExecCb = (error: (Error & { code?: number | string; killed?: boolean; signal?: string | null; stdout?: unknown; stderr?: unknown }) | null, stdout: any, stderr: any) => void;
export function execFile(file: string, argsOrOpts?: readonly string[] | Opts | ExecCb, optsOrCb?: Opts | ExecCb, maybeCb?: ExecCb): ChildProcess {
  const args = Array.isArray(argsOrOpts) ? argsOrOpts : [];
  const rest = [argsOrOpts, optsOrCb, maybeCb].filter((x) => x !== undefined && !Array.isArray(x));
  const cb = rest.find((x) => typeof x === "function") as ExecCb | undefined;
  const o = (rest.find((x) => typeof x === "object") ?? {}) as Opts;
  const child = spawn(file, args, { ...o, stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout?.on("data", (c: Buffer) => out.push(c));
  child.stderr?.on("data", (c: Buffer) => err.push(c));
  const timer = o.timeout ? setTimeout(() => child.kill((o as Opts).killSignal ?? "SIGTERM"), o.timeout) : null;
  const enc = o.encoding === "buffer" ? null : o.encoding ?? "utf8";
  const text = (b: Buffer[]) => (enc ? Buffer.concat(b).toString(enc) : Buffer.concat(b));
  child.on("error", (e: Error) => { if (timer) clearTimeout(timer); cb?.(e, text(out), text(err)); });
  child.on("close", (code: number | null, signal: string | null) => {
    if (timer) clearTimeout(timer);
    const stdout = text(out), stderr = text(err);
    if (code === 0) return cb?.(null, stdout, stderr);
    const e = Object.assign(new Error(`Command failed: ${[file, ...args].join(" ")}\n${stderr}`), { code: code ?? undefined, killed: child.killed, signal, cmd: [file, ...args].join(" "), stdout, stderr });
    cb?.(e, stdout, stderr);
  });
  if (o.input !== undefined) child.stdin?.end(o.input); else child.stdin?.end();
  return child;
}
export const exec = (cmd: string, optsOrCb?: Opts | ExecCb, cb?: ExecCb) =>
  execFile(cmd, [], { ...(typeof optsOrCb === "object" ? optsOrCb : {}), shell: true }, typeof optsOrCb === "function" ? optsOrCb : cb);
(execFile as unknown as Record<symbol, unknown>)[Symbol.for("nodejs.util.promisify.custom")] = (file: string, args?: string[], o?: Opts) =>
  new Promise((resolve, reject) => execFile(file, args ?? [], o ?? {}, (e, stdout, stderr) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr }))));
(exec as unknown as Record<symbol, unknown>)[Symbol.for("nodejs.util.promisify.custom")] = (cmd: string, o?: Opts) =>
  new Promise((resolve, reject) => exec(cmd, o ?? {}, (e, stdout, stderr) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr }))));

export function spawnSync(file: string, argsOrOpts?: readonly string[] | Opts, maybeOpts?: Opts) {
  const args = Array.isArray(argsOrOpts) ? [...argsOrOpts] : [];
  const o = ((Array.isArray(argsOrOpts) ? maybeOpts : argsOrOpts) ?? {}) as Opts;
  const r = N.proc.spawnSync({ ...nativeOptions(file, args, o), input: o.input, timeoutMs: o.timeout, maxBuffer: o.maxBuffer, killSignal: o.killSignal });
  const enc = o.encoding && o.encoding !== "buffer" ? o.encoding : null;
  const text = (b: ArrayBuffer | null) => (b === null ? null : enc ? Buffer.from(b).toString(enc) : Buffer.from(b));
  const stdout = text(r.stdout), stderr = text(r.stderr);
  return { pid: r.pid, status: r.status, signal: r.signal, stdout, stderr, output: [null, stdout, stderr], error: r.error ? Object.assign(new Error(r.error.message), r.error) : undefined };
}
export function execFileSync(file: string, argsOrOpts?: readonly string[] | Opts, maybeOpts?: Opts): any {
  const o = ((Array.isArray(argsOrOpts) ? maybeOpts : argsOrOpts) ?? {}) as Opts;
  const r = spawnSync(file, argsOrOpts, { stdio: ["pipe", "pipe", "inherit"], ...maybeOpts, ...(Array.isArray(argsOrOpts) ? {} : o) });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Object.assign(new Error(`Command failed: ${file}`), { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr });
  return r.stdout;
}
export const execSync = (cmd: string, o: Opts = {}) => execFileSync(cmd, [], { ...o, shell: true });
export const fork = (modulePath: string, args: string[] = [], o: Opts & { execPath?: string; execArgv?: string[] } = {}) =>
  spawn(o.execPath ?? (globalThis as { __stellaBunPath?: string }).__stellaBunPath ?? (() => { throw nodeError("ENOENT", "spawn", "bun", "no Bun executable for fork"); })(), [...(o.execArgv ?? []), modulePath, ...args], { ...o, stdio: ["pipe", "pipe", "pipe", "ipc"] });
export default { ChildProcess, spawn, spawnSync, execFile, execFileSync, exec, execSync, fork };