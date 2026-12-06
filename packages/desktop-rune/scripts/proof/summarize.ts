#!/usr/bin/env bun
// Summary of a proof series: per arm median [min..max] (n) of every metric and, for each arm against the first
// (arm A), the paired median Δ% within each block with wins, written as summary.json and summary.md (view-data.ts fills the proof View).
//   bun summarize.ts <series dir> [<series dir> …] [--out <dir>]
import { writeFileSync } from "node:fs";
import { loadRuns, M, med, r1 } from "./metrics";
import path from "node:path";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const OUT = path.resolve(outIdx >= 0 ? args[outIdx + 1]! : args[0]!);
const dirs = args.filter((a, i) => !a.startsWith("--") && i !== outIdx + 1 || outIdx < 0 && !a.startsWith("--")).map((d) => path.resolve(d));
const runs = loadRuns(dirs);
const labels = [...new Set(runs.map((r) => r.j.label))].sort((x, y) => (runs.find((r) => r.j.label === x)!.side).localeCompare(runs.find((r) => r.j.label === y)!.side));
const summary = M.map((m) => {
  const byArm: Record<string, any> = {};
  for (const l of labels) {
    const v = runs.filter((r) => r.j.label === l).map((r) => m.get(r.j)).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (v.length) byArm[l] = { median: r1(med(v)), min: r1(Math.min(...v)), max: r1(Math.max(...v)), n: v.length };
  }
  const ref = labels[0]!;
  const paired: any[] = [];
  for (const other of labels.slice(1)) {
    const d: number[] = []; let wins = 0;
    for (const p of new Set(runs.map((r) => r.pair))) {
      const val = (l: string) => runs.filter((r) => r.pair === p && r.j.label === l).map((r) => m.get(r.j)).find((x) => typeof x === "number" && Number.isFinite(x));
      const va = val(ref), vb = val(other);
      if (typeof va === "number" && typeof vb === "number" && va !== 0) { d.push((vb - va) / Math.abs(va) * 100); if (m.better === "lower" ? vb < va : vb > va) wins++; }
    }
    if (d.length) paired.push({ ref, arm: other, deltaPct: r1(med(d)), wins, blocks: d.length });
  }
  return { group: m.group, key: m.key, label: m.label, unit: m.unit, better: m.better, byArm, paired };
}).filter((s) => Object.keys(s.byArm).length);

const machines = [...new Map(runs.map((r) => [`${r.j.machine?.host}`, r.j.machine])).values()];
const exe = runs.map((r) => ({ run: path.basename(r.file), label: r.j.label, memory: r.j.memory?.exe?.host + "/" + r.j.memory?.exe?.runtime, timing: r.j.timing_exe ? r.j.timing_exe.host + "/" + r.j.timing_exe.runtime : undefined, errors: r.j.errors }));
const samplesOf = (j: any): any[] => [j.memory_signed_in?.phases, j.memory?.phases].flatMap((ph) => (ph ? Object.values(ph).flatMap((v: any) => (Array.isArray(v) ? v : [v])) : [])).filter((x: any) => x?.byRole);
const conditions = runs.filter((r) => r.j.memory).map((r) => {
  const ss = samplesOf(r.j);
  const swap = Math.max(0, ...ss.map((x: any) => Object.values(x.byRole).reduce((t: number, e: any) => t + (e.swapPss ?? 0), 0)));
  const avail = ss.map((x: any) => x.machine?.availGB).filter((x: any) => typeof x === "number");
  const phaseStates = Object.fromEntries([...Object.entries(r.j.memory_signed_in?.phases ?? {}).map(([k, v]: [string, any]) => [`si_${k}`, v]), ...Object.entries(r.j.memory?.phases ?? {})].filter(([, v]: [string, any]) => v?.state).map(([k, v]: [string, any]) => [k, [v.state.window ?? "-", v.state.hostHibernated ? "hibernated" : "", v.state.worker === "asleep" ? "worker asleep" : ""].filter(Boolean).join("+")]));
  return { run: path.basename(r.file), label: r.j.label, appSwapMaxMB: r1(swap), phaseStates, machineAvailMinGB: avail.length ? Math.min(...avail) : (r.j.machine?.availGB ?? null), incomplete: r.j.memory?.incomplete };
});
const out = { generatedAt: new Date().toISOString(), dirs: [...new Set(dirs)], labels, runs: runs.length, machines, exe, conditions, metrics: summary };
writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(out, null, 1));
const fmt = (x: any, u: string) => x ? `${x.median}${u ? " " + u : ""} [${x.min}..${x.max}] n${x.n}` : "";
const lines = [`# Proof summary (${out.generatedAt})`, "", `Runs: ${runs.length} · arms: ${labels.join(", ")} · machine: ${machines.map((m: any) => `${m?.host} ${m?.platform} ${m?.cpuModel ?? ""}`).join("; ")}`, ""];
for (const g of [...new Set(summary.map((s) => s.group))]) {
  lines.push(`## ${g}`, "", `| metric | ${labels.join(" | ")} | paired Δ vs ${labels[0]} (wins/blocks) |`, `|---|${labels.map(() => "---:").join("|")}|---:|`);
  for (const s of summary.filter((x) => x.group === g)) lines.push(`| ${s.label} | ${labels.map((l) => fmt(s.byArm[l], s.unit)).join(" | ")} | ${s.paired.map((x: any) => `${x.arm}: ${x.deltaPct}% (${x.wins}/${x.blocks})`).join("; ")} |`);
  lines.push("");
}
if (conditions.length) {
  lines.push("## conditions", "", "| run | arm | app swapped, max | machine free, min | workload | states reached |", "|---|---|---:|---:|---|---|");
  for (const c of conditions) lines.push(`| ${c.run} | ${c.label} | ${c.appSwapMaxMB} MB | ${c.machineAvailMinGB ?? "–"} GB | ${c.incomplete?.length ? "incomplete: " + c.incomplete.join(", ") : "complete"} | ${Object.entries(c.phaseStates).map(([k, v]) => `${k}: ${v}`).join("; ")} |`);
  lines.push("");
}
writeFileSync(path.join(OUT, "summary.md"), lines.join("\n"));
console.log(lines.join("\n"));