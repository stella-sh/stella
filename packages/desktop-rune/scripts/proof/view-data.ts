#!/usr/bin/env bun
// Fills the proof View's data object from harness runs: one platform's medians per metric for each arm (one column
// each, the first is the reference) plus each arm's parity walk, merged into <proof>/view-data.json and written
// between the `// DATA:start` / `// DATA:end` markers of the View source.
//   bun view-data.ts --platform linux|macos|windows --series <dir>[,<dir>…]
//     --arm "<id>|<column name>|<run label>[+<run label>…]"  (repeat, in column order; first = reference)
//     [--parity "<id>=<parity-x.json>"] (repeat) [--machine "<one line>"] [--view <file.view.tsx>] [--data <json>]
// e.g. --arm "today|Today|baseline+baseline-repeat" --arm "hermes|Hermes|hermes" --arm "jsc|JSC|jsc"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadRuns, M, stats } from "./metrics";

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const all = (n: string) => args.flatMap((a, i) => (a === n && args[i + 1] ? [args[i + 1]!] : []));
const PROOF = path.resolve(import.meta.dir, "..");
const platform = flag("--platform") ?? "linux";
const dataFile = path.resolve(flag("--data") ?? path.join(PROOF, "view-data.json"));
const viewFile = path.resolve(flag("--view") ?? path.join(PROOF, "sub100mb-architecture-proof.view.tsx"));
const runs = loadRuns((flag("--series") ?? "").split(",").filter(Boolean));
const arms = all("--arm").map((s) => { const [id, name, labels] = s.split("|"); return { id: id!, name: name ?? id!, labels: (labels ?? id!).split("+") }; });
if (!arms.length) throw new Error("give at least one --arm");
const armRuns = (a: (typeof arms)[number]) => runs.filter((r) => a.labels.includes(r.j.label));
const metrics: Record<string, any> = {};
for (const m of M) {
  const byArm: Record<string, any> = {};
  for (const a of arms) { const s = stats(armRuns(a).map((r) => m.get(r.j)).filter((x): x is number => typeof x === "number" && Number.isFinite(x))); if (s) byArm[a.id] = s; }
  if (Object.keys(byArm).length) metrics[m.key] = { label: m.label, group: m.group, unit: m.unit, byArm };
}
const STEP_LABELS: Record<string, string> = { hot_swap: "UI self-modification hot swap", dormant_input: "Click and type into a dormant window", staged_update: "Restart update, first boot compiles nothing", capture_stop_after_vm_death: "Capture stops after the Host VM dies", chat_stand_in: "Chat turn, stand-in AI", view_inline: "Stella View inline", view_panel: "Stella View in the panel", settings: "Settings", files: "Files", music: "Music", restart_state_kept: "Restart keeps the chat", chat_real_local: "Real turn, local (Claude Code, Haiku)", chat_real_cloud: "Real turn, cloud (Stella model)" };
const walks = Object.fromEntries(all("--parity").map((s) => { const i = s.indexOf("="); const f = s.slice(i + 1); return [s.slice(0, i), existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")).steps as { id: string; pass: boolean | null }[]) : []]; }));
const ids = [...new Set(Object.values(walks).flat().map((s) => s.id))];
const parity = ids.map((id) => ({ id, label: STEP_LABELS[id] ?? id, byArm: Object.fromEntries(Object.entries(walks).map(([arm, steps]) => [arm, ((s) => (s ? (s.pass === null ? "n/a" : s.pass) : null))(steps.find((s) => s.id === id))])) }));
const stateOf = (s: any) => !s ? null : [s.window ? String(s.window).toLowerCase() : null, s.hostHibernated ? "hibernated" : null, s.worker === "asleep" ? "worker asleep" : null].filter(Boolean).join(" + ") || "awake";
const seen: Record<string, Record<string, string[]>> = {};
for (const a of arms) for (const r of armRuns(a)) for (const [prefix, phases] of [["si_", r.j.memory_signed_in?.phases], ["", r.j.memory?.phases]] as const) {
  for (const [ph, sample] of Object.entries((phases ?? {}) as Record<string, any>)) { const st = stateOf(sample?.state); if (st) ((seen[prefix + ph] ??= {})[a.id] ??= []).push(st); }
}
const states = Object.fromEntries(Object.entries(seen).map(([ph, byArm]) => [ph, Object.fromEntries(Object.entries(byArm).map(([id, list]) => {
  const n = new Map<string, number>();
  for (const s of list) n.set(s, (n.get(s) ?? 0) + 1);
  const [top, c] = [...n].sort((x, y) => y[1] - x[1])[0]!;
  return [id, c === list.length ? top : `${top} (${c} of ${list.length})`];
}))]));const mach = runs[0]?.j.machine;
const data = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, "utf8")) : {};
data.platforms ??= {};
data.generatedAt = new Date().toISOString();
data.platforms[platform] = {
  machine: flag("--machine") ?? (mach ? `${mach.host} · ${mach.cpuModel ?? ""} · ${mach.memGB} GB` : platform),
  arms: arms.map((a) => ({ id: a.id, name: a.name, runs: armRuns(a).length, memoryRuns: armRuns(a).filter((r) => r.j.memory).length, timingRuns: armRuns(a).filter((r) => r.j.launch || r.j.frames).length, heads: [...new Set(armRuns(a).map((r) => String(r.j.head ?? "").slice(0, 10)))] })),
  metrics,
  ...(Object.keys(states).length ? { states } : {}),
  ...(parity.length ? { parity } : {}),
};
writeFileSync(dataFile, JSON.stringify(data, null, 1));
if (existsSync(viewFile)) {
  const src = readFileSync(viewFile, "utf8");
  const start = src.indexOf("// DATA:start"), end = src.indexOf("// DATA:end");
  if (start < 0 || end < 0) throw new Error("no DATA markers in the View");
  writeFileSync(`${viewFile}.tmp`, `${src.slice(0, start)}// DATA:start\nconst DATA: ProofData = ${JSON.stringify(data)};\n${src.slice(end)}`);
  renameSync(`${viewFile}.tmp`, viewFile);
}
console.log(`${platform}: ${Object.keys(metrics).length} metrics; ${arms.map((a) => `${a.id} ${armRuns(a).length} runs`).join(", ")}${parity.length ? `; parity ${parity.length} steps` : ""} → ${dataFile}`);