// Shared pieces of the sub-100 MB proof harness: the app's process tree, per-process memory on Linux/macOS/Windows,
// session.ts driving, the control port and the engine's metrics stream.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLATFORM = process.platform;
export const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
export const r2 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const pct = (v: number[], p: number) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.round((s.length - 1) * p / 100))]! : null; };
export const median = (v: (number | null | undefined)[]) => pct(v.filter((x): x is number => x != null), 50);

export const runsRoot = () => {
  if (process.env.STELLA_RUNE_RUNS_DIR?.trim()) return process.env.STELLA_RUNE_RUNS_DIR.trim();
  if (PLATFORM === "win32") return path.join(process.env.ProgramData || "C:\\ProgramData", "stella-test-copies", os.userInfo().username);
  const temp = PLATFORM === "linux" && existsSync("/var/tmp") ? "/var/tmp" : "/tmp";
  return path.join(temp, `srr-${process.getuid?.() ?? "u"}`);
};
export const runDir = (name: string) => path.join(runsRoot(), `sr-${name}`);
export type RunRecord = { ctlPort: number; pids: Record<string, number>; dataDir: string; homeDir: string; runDir: string; engine?: unknown; account?: { email?: string } | null };
export const readRun = (name: string): RunRecord => JSON.parse(readFileSync(path.join(runDir(name), "run.json"), "utf8"));

// ---------------------------------------------------------------- roles
// host: the UI/host JS process (Bun on main.tsx, or the shared AOT exe with STELLA_AOT_ROLE=host). In Hermes mode the
// host runs inside the engine, so there is no host process and its memory is counted in `engine`.
export type Role = "engine" | "host" | "runtime" | "host-child" | "webview" | "chromium" | "helper" | "jail";
const environRole = (pid: number) => { try { return /(?:^|\0)STELLA_AOT_ROLE=(\w+)/.exec(readFileSync(`/proc/${pid}/environ`, "utf8"))?.[1] ?? null; } catch { return null; } };
export const roleOf = (cmd: string, pid?: number): Role => {
  const c = cmd.replaceAll("\\", "/");
  const exe = c.match(/^"([^"]+)"/)?.[1] ?? c.split(" ")[0] ?? "";
  const base = path.posix.basename(exe).toLowerCase();
  if (base === "bwrap" || base === "sandbox-exec") return "jail";
  if (/stella-engine(\.exe)?$/.test(base)) return "engine";
  if (/WebKit(Web|Network|GPU)Process|msedgewebview2|com\.apple\.WebKit/.test(c)) return "webview";
  if (/chrom(e|ium)|Chromium/.test(base) || /--type=(renderer|gpu-process|utility|zygote)/.test(c)) return "chromium";
  if (/host\/services\/(ui-build-child|host-swap-child)/.test(c)) return "host-child";
  if (/runtime\/worker\/entry|runtime-bytecode\/entry|--listen unix/.test(c)) return "runtime";
  if (/^worker-[0-9a-f]{16}(\.exe)?$/.test(base)) {
    const r = pid != null && PLATFORM === "linux" ? environRole(pid) : null;
    if (r === "host") return "host";
    return /--listen/.test(c) || r === "worker" ? "runtime" : "host";
  }
  if (/host\/main\.tsx/.test(c)) return "host";
  if (/^bun(\.exe)?$/.test(base)) return "host";
  return "helper";
};

// ---------------------------------------------------------------- memory per process
// Linux: smaps_rollup (Pss, SwapPss, Private_Clean/Dirty, Pss_Anon/Pss_File/Pss_Shmem, Rss).
// macOS: proc_pid_rusage phys_footprint (Activity Monitor's Memory) + resident.
// Windows: private working set (Win32_PerfRawData_PerfProc_Process.WorkingSetPrivate) + private bytes (PrivateBytes).
export type Mem = { pss?: number; swapPss?: number; privClean?: number; privDirty?: number; anon?: number; anonWithSwap?: number; file?: number; shmem?: number; rss?: number; footprint?: number; privWs?: number; privBytes?: number; ws?: number; total: number };
export type Proc = { pid: number; ppid?: number; cmd: string; role: Role; cpuMs?: number; mem?: Mem };

const linuxMem = (pid: number): Mem | undefined => {
  try {
    const t = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const g = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(t)?.[1] ?? 0) / 1024;
    const m = { pss: g("Pss"), swapPss: g("SwapPss"), privClean: g("Private_Clean"), privDirty: g("Private_Dirty"), anon: g("Pss_Anon"), file: g("Pss_File"), shmem: g("Pss_Shmem"), rss: g("Rss") };
    return { ...m, anonWithSwap: m.anon + m.swapPss, total: m.pss + m.swapPss };
  } catch { return undefined; }
};
const CLK_TCK = PLATFORM === "linux" ? Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout) || 100 : 100;
const linuxCpu = (pid: number) => { try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" "); return (Number(f[11]) + Number(f[12])) * 1000 / CLK_TCK; } catch { return undefined; } };
const linuxChildren = (pid: number): number[] => { const out: number[] = []; try { for (const t of readdirSync(`/proc/${pid}/task`)) { const c = readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim(); if (c) for (const x of c.split(/\s+/)) { const n = Number(x); out.push(n, ...linuxChildren(n)); } } } catch {} return out; };
const linuxCmd = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { return ""; } };

const darwinUsage = await (async () => {
  if (PLATFORM !== "darwin") return null;
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", { proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 }, mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 } });
    const tb = new Uint32Array(2); lib.symbols.mach_timebase_info(ptr(tb));
    const tick = tb[0]! / tb[1]! / 1e6;
    const buf = new BigUint64Array(48);
    return (pid: number) => {
      if (lib.symbols.proc_pid_rusage(pid, 4, ptr(buf)) !== 0) return null;
      const g = (i: number) => Number(buf[i]);
      return { cpuMs: (g(2) + g(3)) * tick, footprint: g(9) / 1048576, resident: g(8) / 1048576 };
    };
  } catch { return null; }
})();

const under = <P extends { pid: number; ppid?: number }>(all: Map<number, P>, root: number) => { const out: P[] = []; const seen = new Set<number>(); const walk = (pid: number) => { const p = all.get(pid); if (!p || seen.has(pid)) return; seen.add(pid); out.push(p); for (const q of all.values()) if (q.ppid === pid) walk(q.pid); }; walk(root); return out; };

export const appProcs = (rootPid: number, withMemory = true): Proc[] => {
  if (PLATFORM === "linux") {
    return [rootPid, ...linuxChildren(rootPid)].map((pid) => { const cmd = linuxCmd(pid); return { pid, cmd, role: roleOf(cmd, pid), cpuMs: linuxCpu(pid), mem: withMemory ? linuxMem(pid) : undefined }; }).filter((p) => p.cmd);
  }
  if (PLATFORM === "darwin") {
    const all = new Map<number, Proc>();
    for (const line of spawnSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (!m) continue;
      all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[4]!, role: "helper" });
    }
    for (const line of spawnSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line); const p = m && all.get(Number(m[1]));
      if (p && m![2]!.includes(" ") && p.cmd.startsWith(m![2]!)) p.cmd = `"${m![2]}"${p.cmd.slice(m![2]!.length)}`;
    }
    return under(all, rootPid).map((p) => { const u = darwinUsage?.(p.pid); return { ...p, role: roleOf(p.cmd), cpuMs: u?.cpuMs, mem: withMemory && u ? { footprint: u.footprint, rss: u.resident, total: u.footprint } : undefined }; });
  }
  const ps = "$w=@{}; Get-CimInstance Win32_PerfRawData_PerfProc_Process | % { $w[[int]$_.IDProcess]=@($_.WorkingSetPrivate,$_.PrivateBytes) }; Get-CimInstance Win32_Process | % { $x=$w[[int]$_.ProcessId]; [pscustomobject]@{ p=$_.ProcessId; pp=$_.ParentProcessId; c=($_.CommandLine ?? $_.Name); k=$_.KernelModeTime; u=$_.UserModeTime; ws=$_.WorkingSetSize; pws=$(if($x){$x[0]}else{$null}); pb=$(if($x){$x[1]}else{$_.PrivatePageCount}) } } | ConvertTo-Json -Compress";
  const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps.replace("($_.CommandLine ?? $_.Name)", "$(if($_.CommandLine){$_.CommandLine}else{$_.Name})")], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout;
  const all = new Map<number, Proc>();
  for (const p of JSON.parse(out || "[]")) {
    const privWs = p.pws == null ? undefined : Number(p.pws) / 1048576, privBytes = Number(p.pb) / 1048576;
    all.set(p.p, { pid: p.p, ppid: p.pp, cmd: p.c ?? "", role: roleOf(p.c ?? ""), cpuMs: (Number(p.k) + Number(p.u)) / 1e4, mem: withMemory ? { privWs, privBytes, ws: Number(p.ws) / 1048576, total: privWs ?? privBytes } : undefined });
  }
  return under(all, rootPid);
};

export const ROLES_COUNTED: Role[] = ["engine", "host", "runtime", "host-child", "webview", "chromium", "helper"];
const MEM_KEYS = ["pss", "swapPss", "privClean", "privDirty", "anon", "anonWithSwap", "file", "shmem", "rss", "footprint", "privWs", "privBytes", "ws", "total"] as const;
export type MemSample = { tag: string; at: number; total: number; byRole: Record<string, Mem & { n: number; pids: number[] }>; procs: { pid: number; role: Role; cmd: string; mem?: Mem }[]; gpu?: unknown };
export const sampleMemory = (rootPid: number, tag: string): MemSample => {
  const procs = appProcs(rootPid, true).filter((p) => p.role !== "jail");
  const byRole: MemSample["byRole"] = {};
  for (const p of procs) {
    if (!p.mem) continue;
    const e = (byRole[p.role] ??= { total: 0, n: 0, pids: [] });
    e.n++; e.pids.push(p.pid);
    for (const k of MEM_KEYS) { const v = p.mem[k]; if (v != null) (e as unknown as Record<string, number>)[k] = ((e as unknown as Record<string, number>)[k] ?? 0) + v; }
  }
  for (const e of Object.values(byRole)) for (const k of MEM_KEYS) { const v = (e as unknown as Record<string, number>)[k]; if (v != null) (e as unknown as Record<string, number>)[k] = r1(v)!; }
  const total = r1(Object.values(byRole).reduce((s, e) => s + e.total, 0))!;
  return { tag, at: Date.now(), total, byRole, procs: procs.map((p) => ({ pid: p.pid, role: p.role, cmd: p.cmd.slice(0, 200), mem: p.mem })) };
};
export const cpuByRole = (rootPid: number) => { const out: Record<string, number> = {}; for (const p of appProcs(rootPid, false)) if (p.role !== "jail") out[`${p.role}:${p.pid}`] = p.cpuMs ?? 0; return out; };
export const cpuDelta = (a: Record<string, number>, b: Record<string, number>, ms: number) => { const out: Record<string, number> = {}; for (const [k, v] of Object.entries(b)) { const role = k.split(":")[0]!; out[role] = (out[role] ?? 0) + (v - (a[k] ?? 0)); } return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, r2(v / ms * 100)])); };

// ---------------------------------------------------------------- the control port
export const activity = { at: Date.now() };
export const control = (name: string) => {
  const rec = readRun(name);
  const base = `http://127.0.0.1:${rec.ctlPort}`;
  const get = async <T = any>(p: string, ms = 60_000): Promise<T> => (await fetch(base + p, { signal: AbortSignal.timeout(ms) })).json() as Promise<T>;
  const post = async <T = any>(p: string, body: unknown, ms = 60_000): Promise<T> => (await fetch(base + p, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(ms) })).json() as Promise<T>;
  type El = { key: string | null; role: string; label: string | null; text: string | null; rect: [number, number, number, number]; opacity?: number; exiting: boolean };
  const elements = (all = false) => get<El[]>(`/control/elements${all ? "?all=1" : ""}`);
  const find = async (pred: (e: El) => boolean) => (await elements()).find((e) => !e.exiting && pred(e));
  const waitFor = async (pred: (e: El) => boolean, ms = 15_000, every = 40) => { const end = Date.now() + ms; while (Date.now() < end) { const e = await find(pred).catch(() => undefined); if (e) return e; await sleep(every); } return undefined; };
  const centre = (e: El) => ({ x: e.rect[0] + e.rect[2] / 2, y: e.rect[1] + e.rect[3] / 2 });
  const input = (events: unknown[]) => { activity.at = Date.now(); return post("/control/input", { events }); };
  const tap = async (e: El) => input([{ type: "tap", ...centre(e) }]);
  const req = (cmd: string, extra: Record<string, unknown> = {}) => { if (!/^rec(Start|Stop)$/.test(cmd)) activity.at = Date.now(); return post<any>("/control/request", { cmd, ...extra }); };
  const evalHost = async (body: string, ms = 120_000) => { activity.at = Date.now(); const r = await post<{ ok: boolean; value: any; error?: string }>("/eval", body, ms); if (!r.ok) throw new Error(r.error); return r.value; };
  return { rec, base, get, post, elements, find, waitFor, centre, input, tap, req, evalHost };
};
export type Control = ReturnType<typeof control>;

// ---------------------------------------------------------------- the engine's metrics.jsonl
export const metricsFile = (name: string) => path.join(runDir(name), "metrics.jsonl");
export const readMetrics = (name: string): Record<string, any>[] => { const f = metricsFile(name); if (!existsSync(f)) return []; return readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); };

// ---------------------------------------------------------------- session.ts
export type Arm = { label: string; checkout: string; engine: string; env?: Record<string, string>; prepare?: boolean };
export const sessionEnv = (arm: Arm, extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !/^(STELLA_BUN_PATH|STELLA_RUNE_ROOT|STELLA_RUNE_BRIDGE_(IN|OUT)_FD|SWARM_BENCH_LEASE)$/.test(k)) env[k] = v;
  return { ...env, STELLA_RUNE_UI_MODE: "production", ...arm.env, ...extra };
};
// session.ts deletes a run's folder on stop: its logs are kept first under PROOF_LOGS (run.ts / parity.ts set it beside their output).
const keepLogs = (name: string) => {
  const dir = process.env.PROOF_LOGS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(11, 19).replaceAll(":", "");
  for (const f of ["host.log", "metrics.jsonl"]) { try { copyFileSync(path.join(runDir(name), f), path.join(dir, `${name}-${stamp}-${f}`)); } catch {} }
  try { const data = readRun(name).dataDir; if (data && existsSync(path.join(data, "logs"))) cpSync(path.join(data, "logs"), path.join(dir, `${name}-${stamp}-data-logs`), { recursive: true }); } catch {}
};
export const session = (arm: Arm, name: string, args: string[], { allowFail = false, env = {} as Record<string, string>, timeoutMs = 600_000 } = {}) => {
  if (args[0] === "stop" || args[0] === "restart") keepLogs(name);
  const r = spawnSync("bun", [path.join(arm.checkout, "packages/desktop-rune/scripts/session.ts"), ...args, "--name", name], { cwd: arm.checkout, env: sessionEnv(arm, env), encoding: "utf8", maxBuffer: 64 << 20, timeout: timeoutMs });
  if (r.status !== 0 && !allowFail) throw new Error(`session ${args[0]} (${arm.label}) exit ${r.status}: ${(r.stderr || "").slice(-1500)}\n${(r.stdout || "").slice(-500)}`);
  return r.stdout ?? "";
};
export const engineArgs = (arm: Arm) => (arm.engine === "pinned" ? [] : ["--engine", arm.engine]);
export const gitHead = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
export const machine = () => ({ host: os.hostname(), platform: PLATFORM, arch: process.arch, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memGB: r1(os.totalmem() / 2 ** 30), load: os.loadavg().map((x) => r2(x)), availGB: PLATFORM === "linux" ? r1(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 2 ** 20) : r1(os.freemem() / 2 ** 30) });
export const pressure = () => {
  if (PLATFORM !== "linux") return { availGB: r1(os.freemem() / 2 ** 30) };
  const mi = readFileSync("/proc/meminfo", "utf8");
  const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(mi)?.[1] ?? 0);
  const psi = (() => { try { return readFileSync("/proc/pressure/memory", "utf8"); } catch { return ""; } })();
  const avg = (kind: string) => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(psi)?.[1] ?? NaN);
  return { availGB: r1(kb("MemAvailable") / 2 ** 20), swapUsedGB: r1((kb("SwapTotal") - kb("SwapFree")) / 2 ** 20), psiSome10: avg("some"), psiFull10: avg("full") };
};
export const exeIdentity = (p: string) => { try { return { path: p, real: path.resolve(readlinkSync(p)) }; } catch { return { path: p }; } };
// macOS/Windows: the platform brief's command that makes another app frontmost and moves the pointer off the copy's window
// (Rune freezes and the Host hibernates only for an unfocused window with the pointer outside).
export const awayElsewhere = () => { const cmd = process.env.PROOF_AWAY_CMD; if (!cmd) return false; const r = spawnSync(cmd, { shell: true, stdio: "ignore", timeout: 30_000 }); activity.at = Date.now(); return r.status === 0; };
