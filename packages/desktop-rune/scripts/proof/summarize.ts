#!/usr/bin/env bun
// Summary of a proof series: per arm median [min..max] (n) of every metric, the paired median Δ% (B vs A per
// ABBA pair) and wins, written as summary.json, summary.md and view-data.json (the `data` object the proof View
// reads; regenerate the View's DATA from it).
//   bun summarize.ts <series dir> [<series dir> …] [--out <dir>]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const OUT = path.resolve(outIdx >= 0 ? args[outIdx + 1]! : args[0]!);
const dirs = args.filter((a, i) => !a.startsWith("--") && i !== outIdx + 1 || outIdx < 0 && !a.startsWith("--")).map((d) => path.resolve(d));
type Run = { file: string; pair: number; side: "A" | "B"; j: any };
const runs: Run[] = [];
for (const d of new Set(dirs)) for (const sub of ["memory", "timing", "parity", "."]) {
  const dir = path.join(d, sub);
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) {
    const m = /^run-\d+-p(\d+)-([AB])\.json$/.exec(f);
    if (!m) continue;
    try { runs.push({ file: path.join(dir, f), pair: Number(m[1]), side: m[2] as "A" | "B", j: JSON.parse(readFileSync(path.join(dir, f), "utf8")) }); } catch {}
  }
}
const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const med = (v: number[]) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

type Metric = { group: string; key: string; label: string; unit: string; better: "lower" | "higher"; get: (j: any) => number | null | undefined };
const M: Metric[] = [];
const memPhase = (src: "memory" | "memory_signed_in", phase: string, label: string) => {
  const ph = (j: any) => j?.[src]?.phases?.[phase];
  M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.total`, label: `${label}: whole app`, unit: "MB", better: "lower", get: (j) => ph(j)?.total });
  for (const role of ["engine", "host", "runtime"]) M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.${role}`, label: `${label}: ${role}`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); return p ? (p.byRole?.[role]?.total ?? 0) : null; } });
  M.push({ group: "memory", key: `${src === "memory" ? "" : "si_"}${phase}.other`, label: `${label}: helpers`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); if (!p) return null; return Object.entries(p.byRole ?? {}).filter(([k]) => !["engine", "host", "runtime"].includes(k)).reduce((s, [, v]: any) => s + v.total, 0); } });
  for (const [k, l] of [["pss", "Pss"], ["swapPss", "SwapPss"], ["privDirty", "private dirty"], ["privClean", "private clean"], ["anon", "Pss anon"], ["file", "Pss file"], ["footprint", "phys_footprint"], ["privWs", "private working set"], ["privBytes", "private bytes"]] as const) {
    M.push({ group: "memory-detail", key: `${src === "memory" ? "" : "si_"}${phase}.${k}`, label: `${label}: ${l}`, unit: "MB", better: "lower", get: (j) => { const p = ph(j); if (!p) return null; const v = Object.values(p.byRole ?? {}).map((x: any) => x[k]).filter((x) => x != null); return v.length ? v.reduce((a: number, b: number) => a + b, 0) : null; } });
  }
};
memPhase("memory_signed_in", "idle_visible", "Idle, signed in, window visible");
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
t("hotswap", "hotswap.elementMs", "UI self-modification: file write → element committed", (j) => j.hotswap?.median?.elementMs);
t("hotswap", "hotswap.first", "UI self-modification: first swap after launch", (j) => j.hotswap?.first?.frameMs);
for (const [s, l] of [["scroll10k_1", "10k-message chat scroll"], ["stream", "Reply rendering"], ["models_open", "Models popover open (glass morph)"], ["models_close", "Models popover close"], ["account_open", "Settings popover open"], ["view_tick", "View tick, 500 rows"]] as const) {
  t("frames", `${s}.interval_p50`, `${l}: frame interval p50`, (j) => j.frames?.[s]?.interval_p50);
  t("frames", `${s}.interval_p95`, `${l}: frame interval p95`, (j) => j.frames?.[s]?.interval_p95);
  t("frames", `${s}.interval_max`, `${l}: frame interval max`, (j) => j.frames?.[s]?.interval_max);
  t("frames", `${s}.missed_vsyncs`, `${l}: missed vsyncs`, (j) => j.frames?.[s]?.missed_vsyncs, "");
  t("frames", `${s}.frame_cpu_p95`, `${l}: frame CPU p95`, (j) => j.frames?.[s]?.frame_cpu_p95);
}

const labels = [...new Set(runs.map((r) => r.j.label))];
const sideOf = (label: string) => runs.find((r) => r.j.label === label)?.side;
const summary = M.map((m) => {
  const byArm: Record<string, any> = {};
  for (const l of labels) {
    const v = runs.filter((r) => r.j.label === l).map((r) => m.get(r.j)).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (v.length) byArm[l] = { median: r1(med(v)), min: r1(Math.min(...v)), max: r1(Math.max(...v)), n: v.length };
  }
  let paired: any = null;
  if (labels.length === 2) {
    const [la, lb] = sideOf(labels[0]!) === "A" ? labels : [labels[1]!, labels[0]!];
    const d: number[] = []; let wins = 0;
    for (const p of new Set(runs.map((r) => r.pair))) {
      const val = (l: string) => runs.filter((r) => r.pair === p && r.j.label === l).map((r) => m.get(r.j)).find((x) => typeof x === "number" && Number.isFinite(x));
      const va = val(la!), vb = val(lb!);
      if (typeof va === "number" && typeof vb === "number" && va !== 0) { d.push((vb - va) / Math.abs(va) * 100); if (m.better === "lower" ? vb < va : vb > va) wins++; }
    }
    if (d.length) paired = { a: la, b: lb, deltaPct: r1(med(d)), wins, pairs: d.length };
  }
  return { group: m.group, key: m.key, label: m.label, unit: m.unit, better: m.better, byArm, paired };
}).filter((s) => Object.keys(s.byArm).length);

const machines = [...new Map(runs.map((r) => [`${r.j.machine?.host}`, r.j.machine])).values()];
const exe = runs.map((r) => ({ run: path.basename(r.file), label: r.j.label, memory: r.j.memory?.exe?.host + "/" + r.j.memory?.exe?.runtime, timing: r.j.timing_exe ? r.j.timing_exe.host + "/" + r.j.timing_exe.runtime : undefined, errors: r.j.errors }));
const out = { generatedAt: new Date().toISOString(), dirs: [...new Set(dirs)], labels, runs: runs.length, machines, exe, metrics: summary };
writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(out, null, 1));
const fmt = (x: any, u: string) => x ? `${x.median}${u ? " " + u : ""} [${x.min}..${x.max}] n${x.n}` : "";
const lines = [`# Proof summary (${out.generatedAt})`, "", `Runs: ${runs.length} · arms: ${labels.join(", ")} · machine: ${machines.map((m: any) => `${m?.host} ${m?.platform} ${m?.cpuModel ?? ""}`).join("; ")}`, ""];
for (const g of [...new Set(summary.map((s) => s.group))]) {
  lines.push(`## ${g}`, "", `| metric | ${labels.join(" | ")} | paired Δ (wins) |`, `|---|${labels.map(() => "---:").join("|")}|---:|`);
  for (const s of summary.filter((x) => x.group === g)) lines.push(`| ${s.label} | ${labels.map((l) => fmt(s.byArm[l], s.unit)).join(" | ")} | ${s.paired ? `${s.paired.deltaPct}% (${s.paired.wins}/${s.paired.pairs})` : ""} |`);
  lines.push("");
}
writeFileSync(path.join(OUT, "summary.md"), lines.join("\n"));
const viewData = { generatedAt: out.generatedAt, machine: machines[0] ?? null, labels, metrics: Object.fromEntries(summary.map((s) => [s.key, { label: s.label, group: s.group, unit: s.unit, byArm: Object.fromEntries(Object.entries(s.byArm).map(([k, v]: any) => [k, v.median])) }])) };
writeFileSync(path.join(OUT, "view-data.json"), JSON.stringify(viewData, null, 1));
console.log(lines.join("\n"));