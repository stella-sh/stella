import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type RunSink = { name: string; module: number };
type SinkRecord = RunSink & { pids?: number[] };

const recordFile = (runDir: string) => path.join(runDir, "sink.json");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

export function readRunSink(runDir: string): SinkRecord | null {
  try {
    const record = JSON.parse(readFileSync(recordFile(runDir), "utf8"));
    return typeof record?.name === "string" && Number.isFinite(record?.module) ? record : null;
  } catch {
    return null;
  }
}

function loaded(sink: RunSink): boolean | null {
  const r = spawnSync("pactl", ["list", "short", "modules"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  return (r.stdout ?? "").split("\n").map((line) => line.split("\t")).some(([id, name, argv]) =>
    Number(id) === sink.module && name === "module-null-sink" && (argv ?? "").split(/\s+/).includes(`sink_name=${sink.name}`));
}

export function openRunSink(runDir: string, runName: string): RunSink | string {
  const name = `stella_verify_${runName.replace(/[^A-Za-z0-9_]/g, "_")}_${randomBytes(4).toString("hex")}`;
  const r = spawnSync("pactl", ["load-module", "module-null-sink", `sink_name=${name}`, `sink_properties=device.description=Stella-verify-${name}`], { encoding: "utf8" });
  const module = Number(r.stdout?.trim());
  if (r.status !== 0 || !Number.isFinite(module)) return `pactl load-module module-null-sink: ${(r.stderr || r.error?.message || "").trim()}`;
  const sink = { name, module };
  try {
    writeFileSync(recordFile(runDir), JSON.stringify(sink));
  } catch (error) {
    if (loaded(sink)) spawnSync("pactl", ["unload-module", String(module)]);
    return `could not record the sink: ${(error as Error).message}`;
  }
  return sink;
}

export function noteSinkSurvivors(runDir: string, pids: number[]) {
  const record = readRunSink(runDir);
  if (record) writeFileSync(recordFile(runDir), JSON.stringify({ ...record, pids }));
}

export function releaseRunSink(runDir: string, fallback?: RunSink): boolean {
  const record: SinkRecord | null = readRunSink(runDir) ?? (fallback ? { ...fallback } : null);
  if (!record) return true;
  if (record.pids?.some(alive)) return false;
  let state = loaded(record);
  if (state) {
    spawnSync("pactl", ["unload-module", String(record.module)]);
    state = loaded(record);
  }
  if (state !== false) return false;
  if (existsSync(recordFile(runDir))) rmSync(recordFile(runDir), { force: true });
  return true;
}
