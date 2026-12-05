#!/usr/bin/env bun
// Fills the proof View's data object from harness runs: one platform's "before" (and, once it exists, "after")
// medians per metric plus its parity walk, merged into <proof>/view-data.json and written between the
// `// DATA:start` / `// DATA:end` markers of the View source.
//   bun view-data.ts --platform linux|macos|windows --before <dir>[,<dir>] [--before-labels a,b]
//                    [--after <dir>[,<dir>]] [--after-labels x] [--parity-before <parity-x.json>] [--parity-after <…>]
//                    [--machine "<one line>"] [--view <file.view.tsx>] [--data <view-data.json>]
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadRuns, M, stats } from "./metrics";

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const PROOF = path.resolve(import.meta.dir, "..");
const platform = flag("--platform") ?? "linux";
const dataFile = path.resolve(flag("--data") ?? path.join(PROOF, "view-data.json"));
const viewFile = path.resolve(flag("--view") ?? path.join(PROOF, "sub100mb-architecture-proof.view.tsx"));
const list = (s?: string) => (s ? s.split(",").filter(Boolean) : []);
const arm = (dirs: string[], labels: string[]) => { const runs = loadRuns(dirs); return labels.length ? runs.filter((r) => labels.includes(r.j.label)) : runs; };
const before = arm(list(flag("--before")), list(flag("--before-labels")));
const after = arm(list(flag("--after")), list(flag("--after-labels")));
const values = (runs: typeof before, get: (j: any) => any) => runs.map((r) => get(r.j)).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
const metrics: Record<string, any> = {};
for (const m of M) {
  const b = stats(values(before, m.get));
  const a = stats(values(after, m.get));
  if (!b && !a) continue;
  metrics[m.key] = { label: m.label, group: m.group, unit: m.unit, before: b, ...(a ? { after: a } : {}) };
}
const STEP_LABELS: Record<string, string> = { hot_swap: "UI self-modification hot swap", chat_stand_in: "Chat turn, stand-in AI", view_inline: "Stella View inline", view_panel: "Stella View in the panel", settings: "Settings", files: "Files", music: "Music", restart_state_kept: "Restart keeps the chat", chat_real_local: "Real turn, local (Claude Code, Haiku)", chat_real_cloud: "Real turn, cloud (Stella model)" };
const parityOf = (f?: string) => (f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).steps as { id: string; pass: boolean; note: string }[] : null);
const pb = parityOf(flag("--parity-before")), pa = parityOf(flag("--parity-after"));
const parity = pb || pa ? [...new Set([...(pb ?? []), ...(pa ?? [])].map((s) => s.id))].map((id) => ({ id, label: STEP_LABELS[id] ?? id, before: pb?.find((s) => s.id === id)?.pass ?? null, ...(pa ? { after: pa.find((s) => s.id === id)?.pass ?? null } : {}) })) : undefined;
const mach = before[0]?.j.machine ?? after[0]?.j.machine;
const data = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, "utf8")) : { platforms: {} };
data.platforms ??= {};
data.generatedAt = new Date().toISOString();
data.platforms[platform] = {
  machine: flag("--machine") ?? (mach ? `${mach.host} · ${mach.cpuModel ?? ""} · ${mach.memGB} GB` : platform),
  runs: { before: before.length, ...(after.length ? { after: after.length } : {}) },
  heads: { before: [...new Set(before.map((r) => r.j.head?.slice(0, 10)))], ...(after.length ? { after: [...new Set(after.map((r) => r.j.head?.slice(0, 10)))] } : {}) },
  metrics,
  ...(parity ? { parity } : {}),
};
writeFileSync(dataFile, JSON.stringify(data, null, 1));
if (existsSync(viewFile)) {
  const src = readFileSync(viewFile, "utf8");
  const start = src.indexOf("// DATA:start"), end = src.indexOf("// DATA:end");
  if (start < 0 || end < 0) throw new Error("no DATA markers in the View");
  const next = `${src.slice(0, start)}// DATA:start\nconst DATA: ProofData = ${JSON.stringify(data)};\n${src.slice(end)}`;
  writeFileSync(`${viewFile}.tmp`, next);
  renameSync(`${viewFile}.tmp`, viewFile);
}
console.log(`${platform}: ${Object.keys(metrics).length} metrics, before ${before.length} runs, after ${after.length} runs${parity ? `, parity ${parity.length} steps` : ""} → ${dataFile}`);