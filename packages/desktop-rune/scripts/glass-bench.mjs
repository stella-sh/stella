// Desktop Rune glass bench: drives a running test copy (scripts/session.ts start --name <run>)
// through one scripted session (at rest, scrolling a long chat, the glass popovers, typing, a
// reply) and records per scenario: frame pacing, the engine's own CPU time, the work asked of the
// GPU and how each frame drew (the engine's recStart/recStop), CPU and wakeups per process role,
// and memory. The work asked of the GPU reads the same on every machine; the real GPU's load and
// power come from a sampler per system (below). On macOS Rune draws with its own Metal backend,
// which wgpu-hal's work counters don't see: the work asked of the GPU and the texture memory read
// 0 there (RUNE_GPU_BACKEND=wgpu counts them), and the engine's own GPU time (the driver's
// accounting, per process) stands in.
// Usage: RUN=<session name> OUT=<file.json> [ONLY=a,b] [GPU=1] [NO_STREAM=1] bun glass-bench.mjs
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const RUN = process.env.RUN ?? "dp-work";
const OUT = process.env.OUT ?? path.join(os.tmpdir(), `glass-bench-${RUN}.json`);
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
// Where session.ts keeps its runs (scripts/run-dirs.ts).
const TEMP = process.platform === "linux" && existsSync("/var/tmp") ? "/var/tmp" : "/tmp";
const RUNS = process.env.STELLA_RUNE_RUNS_DIR?.trim() || (process.platform === "win32" ? path.join(process.env.ProgramData || "C:\ProgramData", "stella-test-copies", os.userInfo().username) : path.join(TEMP, `srr-${process.getuid?.() ?? "u"}`));
const RUN_DIR = path.join(RUNS, `sr-${RUN}`);
const run = JSON.parse(readFileSync(path.join(RUN_DIR, "run.json"), "utf8"));
const base = `http://127.0.0.1:${run.ctlPort}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => (await fetch(base + p)).json();
const post = async (p, body) => (await fetch(base + p, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })).json();
const req = (cmd, extra = {}) => post("/control/request", { cmd, ...extra });
const input = (events) => post("/control/input", { events });
const elements = () => get("/control/elements");
const find = async (pred) => (await elements()).find((e) => !e.exiting && pred(e));
const waitFor = async (pred, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const e = await find(pred).catch(() => undefined); if (e) return e; await sleep(40); } throw new Error("timed out waiting for element"); };
const centre = (e) => ({ x: e.rect[0] + e.rect[2] / 2, y: e.rect[1] + e.rect[3] / 2 });
const tapKey = async (key) => { const e = await waitFor((e) => e.key === key); await input([{ type: "tap", ...centre(e) }]); return e; };
const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

// ---------------------------------------------------------------- the app's processes, per system
// Every process under the engine: { pid, cmd, cpuMs, wakes, pss, anon } (MB; null where a system doesn't say).
const roleOf = (c) => {
  c = c.replaceAll("\\", "/");
  if (c.includes("runtime/worker/entry") || c.includes("runtime-bytecode")) return "runtime";
  if (/stella-engine(\.exe)?/.test(c) && !c.startsWith("bwrap")) return "engine";
  if (/WebKit(Web|Network|GPU)Process|msedgewebview2|com\.apple\.WebKit/.test(c)) return "webview";
  if (/^bun(\.exe)?$/i.test(path.posix.basename(c.match(/^"([^"]+)"/)?.[1] ?? c.split(" ")[0] ?? ""))) return "host";
  return "other";
};
const under = (all, root) => { const out = []; const walk = (pid) => { const p = all.get(pid); if (!p || out.includes(p)) return; out.push(p); for (const q of all.values()) if (q.ppid === pid) walk(q.pid); }; walk(root); return out; };

const CLK_TCK = process.platform === "linux" ? Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout) || 100 : 100;
const linux = {
  list(withMemory) {
    const children = (pid) => { const out = []; try { for (const t of readdirSync(`/proc/${pid}/task`)) out.push(...readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)); } catch {} return out; };
    const tree = (pid) => [pid, ...children(pid).flatMap(tree)];
    return tree(run.pids.engine).map((pid) => {
      let cmd = ""; try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch {}
      // CPU time of the whole process from its own stat line (user + system ticks): that keeps the time of
      // threads that have exited, where a sum over the live threads loses it (a pool that retires during a
      // scenario made the process look cheaper by all the pool had ever used). Voluntary context switches
      // (wakeups) are summed over the live threads.
      let ms = 0, wakes = 0;
      try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); const f = stat.slice(stat.lastIndexOf(")") + 2).split(" "); ms = (Number(f[11]) + Number(f[12])) * 1000 / CLK_TCK; } catch {}
      try { for (const t of readdirSync(`/proc/${pid}/task`)) { wakes += Number(/voluntary_ctxt_switches:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/task/${t}/status`, "utf8"))?.[1] ?? 0); } } catch {}
      let pss = null, anon = null;
      if (withMemory) { try { const s = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"); pss = Number(/^Pss:\s+(\d+)/m.exec(s)?.[1] ?? 0) / 1024; anon = Number(/^Pss_Anon:\s+(\d+)/m.exec(s)?.[1] ?? 0) / 1024; } catch {} }
      return { pid, cmd, cpuMs: ms, wakes, pss, anon };
    });
  },
};
// macOS: the tree from `ps`, then each process's own counters from proc_pid_rusage (libproc; no
// sudo for our own processes): CPU time (mach ticks), interrupt + package-idle wakeups (Activity
// Monitor's "Idle Wake Ups" is the latter) and phys_footprint (Activity Monitor's "Memory"). `ps`
// time (10 ms steps) and RSS stand in if libproc fails.
const darwinUsage = await (async () => {
  if (process.platform !== "darwin" || typeof Bun === "undefined") return null;
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", { proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 }, mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 } });
    const tb = new Uint32Array(2); lib.symbols.mach_timebase_info(ptr(tb));
    const tick = tb[0] / tb[1] / 1e6; // ms per mach tick
    const buf = new BigUint64Array(48); // rusage_info_v4 is 37 u64s after the 16-byte uuid
    return (pid) => {
      if (lib.symbols.proc_pid_rusage(pid, 4 /* RUSAGE_INFO_V4 */, ptr(buf)) !== 0) return null;
      const g = (i) => Number(buf[i]);
      return { cpuMs: (g(2) + g(3)) * tick, idleWakes: g(4), wakes: g(4) + g(5), footprint: g(9) / 1048576, resident: g(8) / 1048576 };
    };
  } catch { return null; }
})();
// GPU time each process used, as the GPU driver accounts it (Activity Monitor's "GPU Time"): the
// AGX user clients' accumulatedGPUTime (ns), summed per pid. `ioreg` reads it without sudo in ~20 ms.
const darwinGpuMs = () => {
  if (process.platform !== "darwin") return null;
  const out = spawnSync("ioreg", ["-r", "-w0", "-c", "AGXDeviceUserClient", "-k", "AppUsage", "-k", "IOUserClientCreator"], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout ?? "";
  const by = new Map();
  for (const block of out.split("+-o ")) {
    const pid = Number(/"IOUserClientCreator" = "pid (\d+),/.exec(block)?.[1]); if (!pid) continue;
    let ns = 0; for (const m of block.matchAll(/"accumulatedGPUTime"=(\d+)/g)) ns += Number(m[1]);
    by.set(pid, (by.get(pid) ?? 0) + ns / 1e6);
  }
  return by;
};
const windowServerGpuMs = () => { const pid = Number(spawnSync("pgrep", ["-x", "WindowServer"], { encoding: "utf8" }).stdout.trim().split("\n")[0]); const g = darwinGpuMs(); return pid && g ? (g.get(pid) ?? 0) : null; };
const mac = {
  list() {
    const all = new Map();
    for (const line of spawnSync("ps", ["-axo", "pid=,ppid=,time=,rss=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const [days, clock] = m[3].includes("-") ? m[3].split("-") : ["0", m[3]];
      const secs = clock.split(":").map(Number).reduce((a, x) => a * 60 + x, 0) + Number(days) * 86400;
      all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[5], cpuMs: secs * 1000, wakes: null, pss: Number(m[4]) / 1024, anon: null });
    }
    // `command` doesn't quote an executable path with spaces (".../Application Support/.../bun"):
    // quote it from `comm` so roleOf reads the executable.
    for (const line of spawnSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line); const p = m && all.get(Number(m[1]));
      if (p && m[2].includes(" ") && p.cmd.startsWith(m[2])) p.cmd = `"${m[2]}"${p.cmd.slice(m[2].length)}`;
    }
    const gpu = darwinGpuMs();
    return under(all, run.pids.engine).map((p) => {
      const u = darwinUsage?.(p.pid);
      if (gpu) p.gpuMs = gpu.get(p.pid) ?? 0;
      // pss carries phys_footprint here (what the system charges the process), anon stays null.
      return u ? { ...p, cpuMs: u.cpuMs, wakes: u.wakes, idleWakes: u.idleWakes, pss: u.footprint, rss: u.resident } : p;
    });
  },
};
const win = {
  // Kernel and user time are in 100 ns; working set and private bytes in bytes. Wakeups aren't listed.
  list() {
    const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime,WorkingSetSize,PrivatePageCount,CommandLine,Name | ConvertTo-Json -Compress";
    const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout;
    const all = new Map();
    for (const p of JSON.parse(out || "[]")) all.set(p.ProcessId, { pid: p.ProcessId, ppid: p.ParentProcessId, cmd: p.CommandLine ?? p.Name ?? "", cpuMs: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 1e4, wakes: null, pss: Number(p.WorkingSetSize) / 1048576, anon: Number(p.PrivatePageCount) / 1048576 });
    return under(all, run.pids.engine);
  },
};
const system = process.platform === "linux" ? linux : process.platform === "darwin" ? mac : win;
const procs = (withMemory = false) => system.list(withMemory).map((p) => ({ ...p, role: roleOf(p.cmd) }));
const pidRoles = new Map(); // the Windows GPU sampler attributes GPU time by pid
// Counters per process, so a process that comes or goes during a scenario doesn't move its
// role's total (a child that exits takes its time with it; one that starts counts from zero).
// `at` is the middle of the reading (on Windows a reading takes a second or so of its own).
const snapshot = () => { const t0 = Date.now(); const out = new Map(); for (const p of procs()) { pidRoles.set(p.pid, p.role); out.set(p.pid, { role: p.role, cpu: p.cpuMs, wakes: p.wakes, idleWakes: p.idleWakes ?? null, gpuMs: p.gpuMs ?? null }); } if (process.platform === "darwin") out.set("windowserver", { role: "windowserver", cpu: 0, wakes: null, idleWakes: null, gpuMs: windowServerGpuMs() }); out.at = (t0 + Date.now()) / 2; return out; };
const memory = () => { const out = {}; for (const p of procs(true)) { const o = (out[p.role] ??= { pss: 0, anon: null, rss: null }); o.pss += p.pss ?? 0; if (p.anon != null) o.anon = (o.anon ?? 0) + p.anon; if (p.rss != null) o.rss = (o.rss ?? 0) + p.rss; } for (const k in out) { out[k].pss = r2(out[k].pss); out[k].anon = r2(out[k].anon); out[k].rss = r2(out[k].rss); } return out; };

// ---------------------------------------------------------------- the real GPU, sampled 5 times a second (GPU=1)
// Each system's sampler pushes [time, load %, watts or null, memory MB or null, CPU watts, SoC
// watts, system watts] (the last three null where a system doesn't say). Linux reads the NVIDIA
// card. macOS reads macmon (`brew install macmon`; no sudo): GPU active residency, GPU / CPU / whole
// SoC power (all_power: CPU + GPU + ANE + RAM) and the system's power (sys_power, from the SMC).
// Windows goes here (the GPU Engine counters and the battery).
let gpuSamples = [];
let sampler = null;
if (process.env.GPU === "1" && process.platform === "linux") {
  sampler = spawn("nvidia-smi", ["--query-gpu=utilization.gpu,power.draw,memory.used", "--format=csv,noheader,nounits", "-lms", "200"], { stdio: ["ignore", "pipe", "ignore"] });
  sampler.stdout.on("data", (d) => { for (const l of String(d).split("\n")) { const f = l.split(",").map((x) => Number(x)); if (f.length === 3 && Number.isFinite(f[0])) gpuSamples.push([Date.now(), ...f]); } });
}
if (process.env.GPU === "1" && process.platform === "darwin") {
  const bin = ["/opt/homebrew/bin/macmon", "/usr/local/bin/macmon"].find((p) => existsSync(p)) ?? "macmon";
  sampler = spawn(bin, ["pipe", "-i", "200"], { stdio: ["ignore", "pipe", "ignore"] });
  sampler.on("error", (e) => console.error(`macmon: ${e.message} (brew install macmon)`));
  let rest = "";
  sampler.stdout.on("data", (d) => {
    const lines = (rest + d).split("\n"); rest = lines.pop() ?? "";
    for (const l of lines) { try { const j = JSON.parse(l); gpuSamples.push([Date.now(), j.gpu_active_ratio * 100, j.gpu_power, null, j.cpu_power, j.all_power, j.sys_power ?? null]); } catch {} }
  });
}
const gpuOverSamples = (t0, t1) => {
  // A sample covers the 200 ms before it lands, so take those that end inside the scenario.
  const s = gpuSamples.filter((x) => x[0] > t0 + 150 && x[0] <= t1 + 50); if (!s.length) return undefined;
  const avg = (i) => { const v = s.map((x) => x[i]).filter((x) => x != null); return v.length ? r2(v.reduce((a, x) => a + x, 0) / v.length) : null; };
  return { util_pct: avg(1), watts: avg(2), ...(s[0].length > 4 ? { cpu_watts: avg(4), soc_watts: avg(5), sys_watts: avg(6) } : {}), n: s.length };
};
// Windows: one long-lived PowerShell reads the GPU Engine counters (per process, engine and engine
// type), RAPL package power (\Energy Meter, mW) and the battery about once a second, and prints a
// JSON line per sample: { t, g: [[pid, engine, engine type, %]…] (non-zero only), e: { instance: mW },
// b: [on AC, discharge mW, mWh left] }. Instances are expanded again every sample, so processes that
// start later are counted too.
let winSamples = [];
const WIN_SAMPLER = String.raw`$ErrorActionPreference = 'SilentlyContinue'
$paths = @('\GPU Engine(*)\Utilization Percentage', '\Energy Meter(*)\Power')
while ($true) {
  $s = Get-Counter -Counter $paths -SampleInterval 1 -MaxSamples 1
  $g = @(); $e = @{}
  foreach ($c in $s.CounterSamples) {
    if ($c.Path -like '*\energy meter(*') { $e[$c.InstanceName] = [math]::Round($c.CookedValue, 1) }
    elseif ($c.CookedValue -gt 0.01 -and $c.InstanceName -match '^pid_(\d+)_.*_eng_(\d+)_engtype_(.*)$') { $g += ,@([int]$matches[1], [int]$matches[2], $matches[3], [math]::Round($c.CookedValue, 2)) }
  }
  $b = Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1
  [Console]::Out.WriteLine((@{ t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); g = $g; e = $e; b = @($b.PowerOnline, $b.DischargeRate, $b.RemainingCapacity) } | ConvertTo-Json -Compress -Depth 4))
}`;
if (process.env.GPU === "1" && process.platform === "win32") {
  sampler = spawn("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WIN_SAMPLER, "utf16le").toString("base64")], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let buf = "";
  sampler.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      try { const x = JSON.parse(line); x.g = !x.g ? [] : Array.isArray(x.g[0]) ? x.g : [x.g]; winSamples.push(x); } catch {}
    }
  });
}
// A sample covers the second before its time stamp: keep those at least mostly inside the scenario.
const winGpuOver = (t0, t1) => {
  const s = winSamples.filter((x) => Math.min(x.t, t1) - Math.max(x.t - 1000, t0) >= 600);
  if (!s.length) return undefined;
  const avg = (f) => { const v = s.map(f).filter((x) => x != null && Number.isFinite(x)); return v.length ? r2(v.reduce((a, x) => a + x, 0) / v.length) : null; };
  const role = (pid) => pidRoles.get(pid) ?? "machine";
  const byType = (x, want) => { const o = {}; for (const [pid, , type, v] of x.g) if (want(pid)) o[(type || "other").toLowerCase()] = (o[(type || "other").toLowerCase()] ?? 0) + v; return o; };
  const types = new Set(s.flatMap((x) => x.g.map((g) => (g[2] || "other").toLowerCase())));
  const typeAvg = (want) => { const o = {}; for (const t of types) { const a = avg((x) => byType(x, want)[t] ?? 0); if (a) o[t] = a; } return o; };
  // Task Manager's GPU %: the busiest engine, every process on it summed.
  const busiest = (x) => { const per = {}; for (const [, eng, , v] of x.g) per[eng] = (per[eng] ?? 0) + v; return Math.max(0, ...Object.values(per)); };
  const onAc = s.every((x) => x.b?.[0] === true);
  return {
    util_pct: avg((x) => byType(x, (p) => role(p) === "engine")["3d"] ?? 0),
    engine_by_type: typeAvg((p) => role(p) === "engine"),
    app_by_type: typeAvg((p) => role(p) !== "machine"),
    total_3d_pct: avg((x) => byType(x, () => true)["3d"] ?? 0),
    busiest_engine_pct: avg(busiest),
    pkg_watts: avg((x) => (x.e?.rapl_package0_pkg ?? NaN) / 1000),
    cores_watts: avg((x) => (x.e?.rapl_package0_pp0 ?? NaN) / 1000),
    watts: onAc ? null : avg((x) => (x.b?.[1] ?? NaN) / 1000),
    on_ac: onAc, battery_mwh: s.at(-1)?.b?.[2] ?? null, n: s.length,
  };
};
const gpuOver = (t0, t1) => process.platform === "win32" ? winGpuOver(t0, t1) : gpuOverSamples(t0, t1);
const vramOfEngine = () => {
  if (process.env.GPU !== "1" || process.platform !== "linux") return undefined;
  try { const out = spawnSync("nvidia-smi", ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"], { encoding: "utf8" }).stdout; const pids = new Set(procs().map((p) => p.pid)); let mb = 0; for (const l of out.split("\n")) { const [pid, m] = l.split(",").map((x) => Number(x)); if (pids.has(pid)) mb += m; } return mb; } catch { return undefined; }
};

// ---------------------------------------------------------------- recording one scenario
const results = { at: new Date().toISOString(), run: RUN, engine: run.engine, system: process.platform, load: os.loadavg().map((x) => Math.round(x * 100) / 100).join(" "), scenarios: {} };
async function scenario(name, during, { gpuLog = false } = {}) {
  if (ONLY && ![...ONLY].some((o) => name === o || name.startsWith(o + ":") || name.startsWith(o + "_"))) return;
  const stats0 = await get("/stats").catch(() => ({}));
  const before = snapshot();
  await req("recStart", { label: name, gpuLog });
  const t0 = Date.now();
  let extra;
  try { extra = await during(); } catch (e) { extra = { error: String(e) }; }
  const t1 = Date.now();
  // Each frame's update and encode time, so a run on an engine without the summary's sums still has them.
  const rec = await req("recStop", { frames: true });
  const list = Array.isArray(rec.frame_list) ? rec.frame_list : []; delete rec.frame_list;
  const phase = (i) => r2(list.reduce((t, f) => t + (f[i] ?? 0), 0));
  const after = snapshot();
  const stats1 = await get("/stats").catch(() => ({}));
  const secs = (t1 - t0) / 1000;
  const procsOut = {};
  // CPU per role over the time between the two readings.
  const span = before.at && after.at ? Math.max(0.001, (after.at - before.at) / 1000) : secs;
  const sum = {};
  for (const [pid, a] of after) {
    const b = before.get(pid);
    const o = (sum[a.role] ??= { cpu: 0, wakes: a.wakes == null ? null : 0, idleWakes: a.idleWakes == null ? null : 0, gpuMs: a.gpuMs == null ? null : 0 });
    const d = (k) => (a[k] ?? 0) - (b && b.role === a.role ? (b[k] ?? 0) : 0);
    o.cpu += d("cpu"); if (o.wakes != null && a.wakes != null) o.wakes += d("wakes"); if (o.idleWakes != null) o.idleWakes += d("idleWakes"); if (o.gpuMs != null && a.gpuMs != null) o.gpuMs += d("gpuMs");
  }
  for (const [k, o] of Object.entries(sum)) {
    procsOut[k] = { cpu_ms: r2(o.cpu), cpu_pct: r2(o.cpu / 10 / span), wakes_per_s: o.wakes == null ? null : r2(o.wakes / span),
      ...(o.idleWakes != null ? { idle_wakes_per_s: r2(o.idleWakes / span) } : {}), ...(o.gpuMs != null ? { gpu_ms: r2(o.gpuMs), gpu_pct: r2(o.gpuMs / 10 / span) } : {}) };
  }
  if (procsOut.windowserver) { delete procsOut.windowserver.cpu_ms; delete procsOut.windowserver.cpu_pct; delete procsOut.windowserver.wakes_per_s; }
  // The engine's own reading of its CPU time over the recording is exact on every system.
  if (rec.process_cpu_ms != null) { const ms = rec.process_cpu_ms; const span = Math.max(secs, 0.001); procsOut.engine = { ...(procsOut.engine ?? {}), cpu_ms: r2(ms), cpu_pct: r2(ms / 10 / span) }; }
  const log = rec.gpu_log; delete rec.gpu_log;
  const frames = Math.max(1, rec.frames ?? 0);
  results.scenarios[name] = {
    secs: r2(secs), frames: rec.frames, fps: r2(rec.fps), interval_p50: r2(rec.interval_p50_ms), interval_p95: r2(rec.interval_p95_ms), interval_p99: r2(rec.interval_p99_ms), interval_max: r2(rec.interval_max_ms), over_1_5_frames: rec.over_8_3ms,
    update_sum: phase(1), encode_sum: phase(2), update_p50: r2(rec.update_p50_ms), encode_p50: r2(rec.encode_p50_ms), frame_cpu_p50: r2(rec.frame_cpu_p50_ms), frame_cpu_p95: r2(rec.frame_cpu_p95_ms), frame_cpu_sum: r2(rec.frame_cpu_sum_ms),
    gpu: rec.gpu, real_gpu: gpuOver(t0, t1), procs: procsOut,
    engine_cpu_ms_per_frame: r2((procsOut.engine?.cpu_ms ?? 0) / frames),
    react_commits: (stats1.renders ?? 0) - (stats0.renders ?? 0),
    ...(log ? { gpu_log: log } : {}), ...(extra && typeof extra === "object" ? { extra } : {}),
  };
  const s = results.scenarios[name];
  console.error(`[${name}] ${s.frames} frames ${s.fps} fps, engine ${procsOut.engine?.cpu_pct}% (${s.engine_cpu_ms_per_frame} ms/frame), host ${procsOut.host?.cpu_pct}%, passes/frame ${r2(rec.gpu?.per_frame?.passes)}, copy ${r2(rec.gpu?.per_frame?.copy_mpx)} Mpx/frame, load+clear ${r2((rec.gpu?.per_frame?.load_mpx ?? 0) + (rec.gpu?.per_frame?.clear_mpx ?? 0))} Mpx/frame, submits/frame ${r2(rec.gpu?.per_frame?.submits)}${s.real_gpu ? `, GPU ${s.real_gpu.util_pct}% ${s.real_gpu.watts} W${s.real_gpu.soc_watts != null ? `, CPU ${s.real_gpu.cpu_watts} W, SoC ${s.real_gpu.soc_watts} W, system ${s.real_gpu.sys_watts} W` : ""}` : ""}${s.real_gpu?.total_3d_pct != null ? ` (engine ${JSON.stringify(s.real_gpu.engine_by_type)}, machine 3D ${s.real_gpu.total_3d_pct}%, busiest ${s.real_gpu.busiest_engine_pct}%, package ${s.real_gpu.pkg_watts} W${s.real_gpu.on_ac ? ", on AC" : ""})` : ""}, drew ${JSON.stringify(rec.gpu?.drew ?? {})}`);
}

const chatScroll = async () => (await find((e) => /^chat-scroll/.test(e.key ?? "")))?.key;
const PROMPT = "Write a detailed markdown guide (about 700 words) to brewing pour-over coffee: an intro paragraph, a table of 6 grind sizes, three fenced code blocks of pseudo-code timers, bulleted tips and a numbered recipe. Answer directly in the chat, with no tools and no files.";

async function popover(name, key) {
  // A build without this control (the composer's activity row and the top bar's schedule button belong to the
  // Liquid Glass dock) has nothing to open: say so rather than record a wait for it as a scenario.
  if (!(await find((e) => e.key === key).catch(() => undefined))) { results.skipped = [...(results.skipped ?? []), name]; console.log(`[${name}] skipped: no ${key} in this build`); return; }
  await scenario(`${name}_open`, async () => { await tapKey(key); await sleep(1200); });
  await scenario(`${name}_rest`, async () => { await sleep(4000); });
  await scenario(`${name}_close`, async () => { await input([{ type: "key", name: "Escape" }]); await sleep(1200); });
  await sleep(400);
}

try {
  await sleep(1500);
  const scroll = await chatScroll();
  // Launch work (entrances, a reply still landing) is over once under 8 frames draw in a second.
  const launchQuiet = Date.now();
  for (let i = 0; i < 40; i++) { await req("recStart", { label: "settle" }); await sleep(1000); const r = await req("recStop"); if ((r.frames ?? 0) < 8) break; }
  results.settled_after_ms = Date.now() - launchQuiet;
  // 1. At rest: the app as it sits open (the composer's caret blinks when its window has focus).
  await scenario("idle", async () => { await sleep(10000); });
  // One frame's passes and copies, listed (a caret blink or a forced redraw).
  await scenario("frame_list", async () => { await sleep(2500); }, { gpuLog: true });
  // 2. Scrolling the long chat under the glass bars.
  if (scroll) {
    await req("scrollTo", { target: scroll, y: "end", spring: 0 });
    await sleep(600);
    for (const n of [1, 2]) {
      await scenario(`scroll:${n}`, async () => { await req("scrollRun", { target: scroll, speed: 2400, dur: 3.5 }); await sleep(4000); });
      await req("scrollTo", { target: scroll, y: "end", spring: 0 });
      await sleep(800);
    }
  }
  // 3. The big glass popovers: opening (the morph), at rest, closing.
  await popover("models", "work-models-button");
  await popover("account", "shell-settings-menu-trigger");
  await popover("activity", "composer-activity-row");
  await popover("schedule", "topbar-schedule-button");
  // 4. Typing in the composer.
  await scenario("typing", async () => {
    const box = await waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""));
    await input([{ type: "tap", ...centre(box) }]);
    for (let i = 0; i < 40; i++) { await input([{ type: "type", text: "abcdefghij"[i % 10] }]); await sleep(80); }
  });
  await input([{ type: "key", name: "a", cmd: true }, { type: "key", name: "Backspace" }]);
  await input([{ type: "key", name: "a", ctrl: true }, { type: "key", name: "Backspace" }]);
  await sleep(500);
  // 5. A streaming reply.
  if (!process.env.NO_STREAM) await scenario("stream", async () => {
    const box = await waitFor((e) => e.role === "textbox" && /^composer-input/.test(e.key ?? ""));
    if (scroll) { await req("scrollTo", { target: scroll, y: "end", spring: 0 }); await sleep(300); }
    await input([{ type: "tap", ...centre(box) }]);
    await input([{ type: "paste", text: PROMPT }]);
    await sleep(200);
    const t0 = Date.now();
    await input([{ type: "key", name: "Enter" }]);
    // The reply has begun once a new assistant row is on screen (the model can think for a while
    // first), and ended once React has committed nothing for 4 s after that.
    const rows = async () => (await elements()).filter((e) => /^chat-row:assistant/.test(e.key ?? "")).map((e) => e.key);
    const had = new Set(await rows());
    let began = 0;
    while (!began && Date.now() - t0 < 90000) { await sleep(200); if ((await rows()).some((k) => !had.has(k))) began = Date.now(); }
    let last = (await get("/stats")).renders ?? 0; let quietSince = Date.now(); let grew = 0;
    while (Date.now() - t0 < 180000) {
      await sleep(250);
      const n = (await get("/stats")).renders ?? 0;
      if (n !== last) { grew += n - last; last = n; quietSince = Date.now(); }
      if (began && Date.now() - quietSince > 4000) break;
    }
    return { wait_ms: began ? began - t0 : null, stream_ms: began ? Date.now() - began - 4000 : null, commits: grew };
  });
  await sleep(1500);
  // 6. Memory once everything has been opened.
  if (!ONLY || ONLY.has("memory")) {
    results.memory = { procs: memory(), gpu: await req("gpuMemory"), vram_mb: vramOfEngine() };
    const m = results.memory;
    console.error(`[memory] engine ${m.procs.engine?.pss} MB, host ${m.procs.host?.pss} MB, runtime ${m.procs.runtime?.pss} MB, textures ${r2(m.gpu.texture_mb)} MB, buffers ${r2(m.gpu.buffer_mb)} MB${m.vram_mb != null ? `, VRAM ${m.vram_mb} MB` : ""}`);
  }
  // A window nobody touches gives back what its frames no longer use (Rune's rest, or its
  // left-alone trim while a mark keeps turning): the same reading 13 s later.
  if (!ONLY || ONLY.has("memory")) {
    await sleep(13000);
    results.memory_left_alone = { procs: memory(), gpu: await req("gpuMemory"), vram_mb: vramOfEngine() };
    const m = results.memory_left_alone;
    console.error(`[memory, left alone 13 s] engine ${m.procs.engine?.pss} MB, textures ${r2(m.gpu.texture_mb)} MB, buffers ${r2(m.gpu.buffer_mb)} MB${m.vram_mb != null ? `, engine VRAM ${m.vram_mb} MB` : ""}`);
  }
} finally {
  if (sampler) sampler.kill();
  writeFileSync(OUT, JSON.stringify(results, null, 1));
  console.error(`wrote ${OUT}`);
}
