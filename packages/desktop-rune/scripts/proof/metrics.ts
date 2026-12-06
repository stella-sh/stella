// What the proof reports, read from one run JSON (run.ts): memory per phase and process role, launch, hot swap,
// frame pacing. summarize.ts and view-data.ts both read these.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type Run = { file: string; pair: number; side: string; j: any };
export const loadRuns = (dirs: string[]): Run[] => {
  const runs: Run[] = [];
  for (const d of new Set(dirs.map((x) => path.resolve(x)))) for (const sub of ["memory", "timing", "."]) {
    const dir = path.join(d, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const m = /^run-\d+-p(\d+)-([A-Z])\.json$/.exec(f);
      if (!m) continue;
      try { runs.push({ file: path.join(dir, f), pair: Number(m[1]), side: m[2]!, j: JSON.parse(readFileSync(path.join(dir, f), "utf8")) }); } catch {}
    }
  }
  return runs;
};
export const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
export const med = (v: number[]) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
export const stats = (v: number[]) => (v.length ? { median: r1(med(v)), min: r1(Math.min(...v)), max: r1(Math.max(...v)), n: v.length } : null);
export type Metric = { group: string; key: string; label: string; unit: string; better: "lower" | "higher"; get: (j: any) => number | null | undefined };
export const M: Metric[] = [];
const memPhase = (src: "memory" | "memory_signed_in", phase: string, label: string) => {
  const ph = (j: any) => j?.[src]?.phases?.[phase];
  M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.total`, label: `${label}: whole app`, unit: "MB", better: "lower", get: (j) => ph(j)?.total });
  for (const role of ["engine", "host", "runtime"]) M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.${role}`, label: `${label}: ${role}`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); return p ? (p.byRole?.[role]?.total ?? 0) : null; } });
  M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.other`, label: `${label}: helpers`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); if (!p) return null; return Object.entries(p.byRole ?? {}).filter(([k]) => !["engine", "host", "runtime"].includes(k)).reduce((s, [, v]: any) => s + v.total, 0); } });
  for (const [k, l] of [["pss", "Pss"], ["swapPss", "SwapPss"], ["privDirty", "private dirty"], ["privClean", "private clean"], ["anon", "Pss anon"], ["anonWithSwap", "anon incl. swapped"], ["file", "Pss file"], ["footprint", "phys_footprint"], ["privWs", "private working set"], ["privBytes", "private bytes"]] as const) {
    M.push({ group: "memory-detail", key: `${src === "memory" ? "" : "si_"}${phase}.${k}`, label: `${label}: ${l}`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); if (!p) return null; const v = Object.values(p.byRole ?? {}).map((x: any) => x[k]).filter((x) => x != null); return v.length ? v.reduce((a: number, b: number) => a + b, 0) : null; } });
  }
  M.push({ group: "memory-detail", key: `${src === "memory" ? "" : "si_"}${phase}.idleS`, label: `${label}: idle before the sample`, unit: "s", better: "lower", get: (j) => { const p = ph(j); return Array.isArray(p) ? null : p?.idleS ?? null; } });
};
memPhase("memory_signed_in", "idle_visible", "Idle, signed in, window visible");
memPhase("memory_signed_in", "boot_peak", "Boot peak, first 25 s");
memPhase("memory_signed_in", "idle_settled", "Idle, signed in, visible, settled (landed / frozen)");
memPhase("memory_signed_in", "deep_60s", "Deep idle, Host hibernated +60 s");
memPhase("memory_signed_in", "deep_300s", "Deep idle, Host hibernated +300 s");
memPhase("memory_signed_in", "hidden_60s", "Idle, signed in, window closed 60 s");
memPhase("memory", "idle_visible", "Idle, window visible");
memPhase("memory", "active", "Active workload (peak)");
memPhase("memory", "post_burst", "After the workload, settled");
memPhase("memory", "hidden_60s", "Window closed 60 s");
memPhase("memory", "hidden_330s", "Window closed 5.5 min");
const t = (group: string, key: string, label: string, get: (j: any) => any, unit = "ms", better: "lower" | "higher" = "lower") => M.push({ group, key, label, unit, better, get });
t("launch", "cold.firstContentFrame", "Cold launch: process start → first content frame", (j) => j.launch?.cold?.median?.firstContentFrame);
t("launch", "cold.uiReady", "Cold launch: → UI ready (composer drawn)", (j) => j.launch?.cold?.median?.uiReady);
t("launch", "cold.keyAccepted", "Cold launch: → composer echoes a key", (j) => j.launch?.cold?.median?.keyAccepted);
t("launch", "warm.firstFrame", "Warm launch: closed window → first frame", (j) => j.launch?.warm?.median?.firstFrame);
t("hotswap", "hotswap.frameMs", "UI self-modification: file write → engine frame", (j) => j.hotswap?.median?.frameMs);
t("load", "load.timing", "CPU load (1 min) at the start of the timed windows, median", (j) => { const v = (j.benchLoads ?? []).map((x: any) => x.load1).sort((p: number, q: number) => p - q); return v.length ? v[v.length >> 1] : undefined; }, "");
t("hostswap", "hostswap.swapMs", "Host swap (new VM generation)", (j) => j.hostSwap?.median?.swapMs);
const woken = (j: any) => ((j.wake?.runs ?? []) as any[]).filter((r) => r?.before?.hostHibernated && r.replyMs != null);
const mid = (xs: number[]) => { const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? (v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2) : null; };
t("wake", "wake.replyMs", "Wake: send → reply drawn, first wake", (j) => woken(j)[0]?.replyMs ?? j.wake?.median?.replyMs);
t("wake", "wake.laterReplyMs", "Wake: send → reply drawn, later wakes", (j) => mid(woken(j).slice(1).map((r) => r.replyMs)));
t("wake", "wake.takeoverMs", "Wake: UI takes over its windows", (j) => mid(woken(j).map((r) => r.takeoverMs)) ?? j.wake?.median?.takeoverMs);
t("wake", "wake.workerBackMs", "Wake: Runtime worker back", (j) => mid(woken(j).map((r) => r.workerBackMs)) ?? j.wake?.median?.workerBackMs);
t("launch", "cold.graphMisses", "Boot-graph snapshot misses before launch", (j) => j.launch?.cold?.runs?.reduce((s: number, r: any) => s + (r.graph?.misses ?? 0), 0), "");
t("hotswap", "hotswap.firstFrameMs", "UI self-modification: first after launch", (j) => j.hotswap?.first?.frameMs);
t("hotswap", "hotswap.elementMs", "UI self-modification: file write → element committed", (j) => j.hotswap?.median?.elementMs);
t("hotswap", "hotswap.first", "UI self-modification: first swap after launch", (j) => j.hotswap?.first?.frameMs);
for (const [s, l] of [["scroll10k_1", "10k-message chat scroll"], ["stream", "Reply rendering"], ["models_open", "Models popover open (glass morph)"], ["models_close", "Models popover close"], ["account_open", "Settings popover open"], ["view_tick", "View tick, 500 rows"]] as const) {
  t("frames", `${s}.interval_p50`, `${l}: frame interval p50`, (j) => j.frames?.[s]?.interval_p50);
  t("frames", `${s}.interval_p95`, `${l}: frame interval p95`, (j) => j.frames?.[s]?.interval_p95);
  t("frames", `${s}.interval_max`, `${l}: frame interval max`, (j) => j.frames?.[s]?.interval_max);
  t("frames", `${s}.missed_vsyncs`, `${l}: missed vsyncs`, (j) => j.frames?.[s]?.missed_vsyncs, "");
  t("frames", `${s}.dropped`, `${l}: dropped frames at its own cadence`, (j) => j.frames?.[s]?.dropped, "");
  t("frames", `${s}.frame_cpu_p95`, `${l}: frame CPU p95`, (j) => j.frames?.[s]?.frame_cpu_p95);
}

