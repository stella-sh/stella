import { EventEmitter } from "./events";
import { Buffer } from "./buffer";
import { N, nodeError, sinkRouter } from "./natives";
import { Readable, Writable } from "./stream";
import { Socket, ensureNetSink } from "./net";
import { fileURLToPath } from "./url";
import type { SpawnOptions, StdioSpec } from "../native";

const routes = sinkRouter();
let sinkSet = false;
type Opts = { cwd?: string | URL; env?: Record<string, string | undefined>; stdio?: string | Array<string | number | null | undefined>; detached?: boolean; windowsHide?: boolean; shell?: boolean | string; input?: string | Uint8Array; encoding?: string; timeout?: number; maxBuffer?: number; killSignal?: string; windowsVerbatimArguments?: boolean; argv0?: string; signal?: AbortSignal };

const workerEnv = (): Record<string, string | undefined> | undefined => (N.worker.isWorker && N.worker.env ? (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env : undefined);
const envList = (env?: Record<string, string | undefined>) => (env ? Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`) : undefined);
const slot = (s: string | number | null | undefined, fallback: StdioSpec): StdioSpec => (s === null || s === undefined ? fallback : s === "overlapped" ? "pipe" : (s as StdioSpec));
function stdioOf(stdio: Opts["stdio"]): SpawnOptions["stdio"] {
  if (typeof stdio === "string") return [stdio as StdioSpec, stdio as StdioSpec, stdio as StdioSpec];
  const s = stdio ?? [];
  const ipcAt = s.flatMap((v, i) => (v === "ipc" ? [i] : []));
  if (ipcAt.length > 1) throw Object.assign(new Error("Child process can have only one IPC pipe"), { code: "ERR_IPC_ONE_PIPE" });
  if (ipcAt[0] !== undefined && ipcAt[0] < 3) throw Object.assign(new TypeError(`The Hermes host opens the IPC channel on descriptor 3 or later, not ${ipcAt[0]}`), { code: "ERR_INVALID_ARG_VALUE" });
  return [slot(s[0], "pipe"), slot(s[1], "pipe"), slot(s[2], "pipe"), ...s.slice(3).map((v) => (v === "ipc" ? "ipc" : slot(v, "ignore")))];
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
const MAX_BUFFER = 1024 * 1024;
/** Node refuses NUL inside any string it would hand to the OS, before spawning. */
function withoutNul(value: unknown, name: string) {
  if (typeof value === "string" && value.includes("\u0000")) throw Object.assign(new TypeError(`The argument '${name}' must be a string without null bytes. Received ${JSON.stringify(value)}`), { code: "ERR_INVALID_ARG_VALUE" });
}
function validate(file: string, args: string[], o: Opts) {
  withoutNul(file, "file");
  args.forEach((a, i) => withoutNul(a, `args[${i}]`));
  withoutNul(o.argv0, "options.argv0");
  if (typeof o.cwd === "string") withoutNul(o.cwd, "options.cwd");
  if (typeof o.shell === "string") withoutNul(o.shell, "options.shell");
  for (const [k, v] of Object.entries(o.env ?? {})) { withoutNul(k, `options.env['${k}']`); if (v !== undefined) withoutNul(String(v), `options.env['${k}']`); }
}
function nativeOptions(file: string, args: string[], o: Opts): SpawnOptions {
  validate(file, args, o);
  const c = command(file, args, o);
  return { file: c.file, args: c.args, cwd: o.cwd === undefined ? undefined : String(o.cwd instanceof URL ? fileURLToPath(o.cwd) : o.cwd), env: envList(o.env ?? workerEnv()), stdio: stdioOf(o.stdio), detached: o.detached, windowsHide: o.windowsHide, windowsVerbatimArguments: c.verbatim || o.windowsVerbatimArguments, argv0: o.argv0 };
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
  disconnect() {
    if (!this.connected) return;
    this.connected = false;
    N.proc.disconnect(this.handle);
    queueMicrotask(() => this.emit("disconnect"));
  }
  ref() { return this; }
  unref() { return this; }
}

export function spawn(file: string, argsOrOpts?: readonly string[] | Opts, maybeOpts?: Opts): ChildProcess {
  if (!sinkSet) { N.proc.setSink(routes.sink); sinkSet = true; }
  const args = Array.isArray(argsOrOpts) ? [...argsOrOpts] : [];
  const o = (Array.isArray(argsOrOpts) ? maybeOpts : argsOrOpts) ?? {};
  const child = new ChildProcess();
  const options = nativeOptions(file, args, o as Opts);
  let started: { handle: number; pid: number; extra: Array<number | null> };
  if (options.stdio.length > 3) ensureNetSink();
  try { started = N.proc.spawn(options); }
  catch (error) { child.spawnError = error; queueMicrotask(() => child.emit("error", error)); return child; }
  child.handle = started.handle;
  child.pid = started.pid;
  child.connected = options.stdio.includes("ipc");
  if (options.stdio[0] === "pipe") child.stdin = new Writable({ write: (chunk, _e, cb) => void N.proc.writeStdin(started.handle, typeof chunk === "string" ? chunk : chunk).then(() => cb(), cb), final: (cb) => { N.proc.closeStdin(started.handle); cb(); } });
  const output = (fd: 1 | 2) => new Readable({ read() { N.proc.resume(started.handle, fd); }, destroy(error, cb) { N.proc.resume(started.handle, fd); cb(error); } });
  if (options.stdio[1] === "pipe") child.stdout = output(1);
  if (options.stdio[2] === "pipe") child.stderr = output(2);
  child.stdio = [child.stdin, child.stdout, child.stderr, ...started.extra.map((h) => (h === null ? null : new Socket().attach(h)))];
  queueMicrotask(() => child.emit("spawn"));
  routes.on(started.handle, (kind, a, b) => {
    if (kind === "stdout" || kind === "stderr") {
      const stream = kind === "stdout" ? child.stdout : child.stderr;
      if (stream && !stream.destroyed && !stream.push(Buffer.from(a as ArrayBuffer))) N.proc.pause(started.handle, kind === "stdout" ? 1 : 2);
    } else if (kind === "end") (a === "stdout" ? child.stdout : child.stderr)?.push(null);
    else if (kind === "message") child.emit("message", JSON.parse(a as string));
    else if (kind === "disconnect") { if (child.connected) { child.connected = false; child.emit("disconnect"); } }
    else if (kind === "exit") {
      child.exitCode = (a as number | null) ?? null;
      child.signalCode = (b as string | null) ?? null;
      child.emit("exit", child.exitCode, child.signalCode);
    } else if (kind === "close") {
      routes.off(started.handle);
      if (child.connected) { child.connected = false; child.emit("disconnect"); }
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
  const maxBuffer = o.maxBuffer ?? MAX_BUFFER;
  let overflow: (RangeError & { code: string }) | null = null;
  let killed = false;
  const kill = () => { killed = true; child.kill((o as Opts).killSignal ?? "SIGTERM"); };
  const collect = (name: "stdout" | "stderr", into: Buffer[]) => {
    let length = 0;
    return (c: Buffer) => {
      if (overflow) return;
      length += c.length;
      if (length <= maxBuffer) { into.push(c); return; }
      into.push(c.subarray(0, maxBuffer - (length - c.length)));
      overflow = Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      child.stdout?.destroy();
      child.stderr?.destroy();
      kill();
    };
  };
  child.stdout?.on("data", collect("stdout", out));
  child.stderr?.on("data", collect("stderr", err));
  const timer = o.timeout ? setTimeout(kill, o.timeout) : null;
  const enc = o.encoding === "buffer" ? null : o.encoding ?? "utf8";
  const text = (b: Buffer[]) => (enc ? Buffer.concat(b).toString(enc) : Buffer.concat(b));
  child.on("error", (e: Error) => { if (timer) clearTimeout(timer); cb?.(e, text(out), text(err)); });
  child.on("close", (code: number | null, signal: string | null) => {
    if (timer) clearTimeout(timer);
    const stdout = text(out), stderr = text(err);
    if (overflow) return cb?.(Object.assign(overflow, { cmd: [file, ...args].join(" ") }), stdout, stderr);
    if (code === 0 && signal === null) return cb?.(null, stdout, stderr);
    const e = Object.assign(new Error(`Command failed: ${[file, ...args].join(" ")}\n${stderr}`), { code: code ?? undefined, killed: child.killed || killed, signal, cmd: [file, ...args].join(" "), stdout, stderr });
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
  const r = N.proc.spawnSync({ ...nativeOptions(file, args, o), input: o.input, timeoutMs: o.timeout, maxBuffer: o.maxBuffer ?? MAX_BUFFER, killSignal: o.killSignal });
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