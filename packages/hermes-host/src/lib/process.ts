import { EventEmitter } from "./events";
import { N, macrotask, utf8 } from "./natives";
import { nextTick } from "./timers";

const info = N.core.info;
const env: Record<string, string> = {};
const workerEnv = N.worker.isWorker ? N.worker.env : undefined;
for (const line of workerEnv ?? N.core.env()) { const at = line.indexOf("="); if (at > 0) env[line.slice(0, at)] = line.slice(at + 1); }
const envProxy = workerEnv ? env : new Proxy(env, {
  set(target, key, value) { if (typeof key === "string") { target[key] = String(value); N.core.setEnv(key, String(value)); } return true; },
  deleteProperty(target, key) { if (typeof key === "string") { delete target[key]; N.core.setEnv(key, null); } return true; },
});

class StdStream extends EventEmitter {
  readonly isTTY = false;
  readonly writable = true;
  constructor(readonly fd: 1 | 2) { super(); }
  write(chunk: string | Uint8Array, encodingOrCb?: unknown, cb?: () => void) {
    N.core.writeStd(this.fd, typeof chunk === "string" ? chunk : chunk);
    const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
    if (typeof done === "function") nextTick(done as () => void);
    return true;
  }
  end() { return this; }
}
const SIGNALS = new Set(["SIGINT", "SIGTERM", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGBREAK", "SIGQUIT", "SIGWINCH"]);
const watched = new Set<string>();

class Process extends EventEmitter {
  readonly env = envProxy;
  readonly platform = info.platform;
  readonly arch = info.arch;
  readonly pid = info.pid;
  readonly ppid = info.ppid;
  readonly execPath = info.execPath;
  readonly argv = info.argv;
  readonly execArgv = info.execArgv;
  readonly versions = info.versions;
  readonly version = info.versions.node ? `v${info.versions.node}` : "v24.0.0";
  readonly release = { name: "stella-hermes" };
  readonly stdout = new StdStream(1);
  readonly stderr = new StdStream(2);
  readonly stdin = new EventEmitter();
  readonly type = "host";
  exitCode: number | undefined;
  title = "stella";
  readonly hrtime = Object.assign((prev?: [number, number]): [number, number] => {
    const [s, ns] = N.core.hrtime();
    if (!prev) return [s, ns];
    let ds = s - prev[0], dns = ns - prev[1];
    if (dns < 0) { ds -= 1; dns += 1e9; }
    return [ds, dns];
  }, { bigint: () => { const [s, ns] = N.core.hrtime(); return BigInt(s) * 1000000000n + BigInt(ns); } });
  readonly nextTick = nextTick;
  constructor() {
    super();
    this.on("newListener", (name: string | symbol) => {
      if (typeof name !== "string" || !SIGNALS.has(name) || watched.has(name)) return;
      watched.add(name);
      N.core.watchSignals([...watched], (signal) => macrotask(() => this.emit(signal, signal)));
    });
  }
  cwd() { return N.core.cwd(); }
  chdir(dir: string) { N.core.chdir(dir); }
  uptime() { return N.core.now() / 1000; }
  readonly memoryUsage = Object.assign(() => N.core.memoryUsage(), { rss: () => N.core.memoryUsage().rss });
  cpuUsage(prev?: { user: number; system: number }) { const [user, system] = N.core.cpuUsage(); return prev ? { user: user - prev.user, system: system - prev.system } : { user, system }; }
  resourceUsage() { return N.core.resourceUsage(); }
  kill(pid: number, signal: string | number = "SIGTERM") { N.core.kill(pid, signal); return true; }
  exit(code?: number): never {
    const final = code ?? this.exitCode ?? 0;
    this.emit("exit", final);
    return N.core.exit(final);
  }
  abort(): never { return N.core.exit(134); }
  getuid() { return info.uid; }
  geteuid() { return info.uid; }
  getgid() { return info.gid; }
  emitWarning(warning: string | Error) { N.core.writeStd(2, utf8(`Warning: ${warning instanceof Error ? warning.message : warning}\n`)); }
  binding(): never { throw new Error("process.binding is not available"); }
}
export const process = new Process();
// As in Node, Windows has no POSIX ids: code tells the platforms apart by `typeof process.getuid === "function"` (the
// runtime auth key's owner/mode check, which a Windows file never passes, so the key could never be made).
if (info.platform === "win32") for (const name of ["getuid", "geteuid", "getgid"]) Object.defineProperty(process, name, { value: undefined, configurable: true, writable: true });
export default process;