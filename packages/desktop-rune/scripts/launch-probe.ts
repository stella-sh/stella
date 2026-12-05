// Where the host's main thread goes during a launch: event-loop stalls and a JSC sampling profile.
// Preloaded into the host through BUN_OPTIONS (session.ts passes it on); other Bun processes ignore it.
//
//   BUN_OPTIONS="--preload $PWD/scripts/launch-probe.ts" bun scripts/session.ts start --keep-data ...
//   bun scripts/launch-probe.ts <run dir> [from ms] [to ms]    # report: stalls, then the hottest stacks in the window
//
// Writes launch-probe.json in the session's run folder (`session.ts dir`) LAUNCH_PROBE_MS after the host starts.
// Times are ms since the host process started (performance.now()), as the boot marks (STELLA_RUNE_BOOT_TRACE=1).

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const LAUNCH_PROBE_MS = 1500;
const STALL_MS = 12;
type Sample = { at: number; frames: string[] };

if ((process.argv[1] ?? "").endsWith("host/main.tsx")) {
  // `samplingProfilerStackTraces` is in bun:jsc but not its typings.
  type Trace = { timestamp: number; frames: { name: string; sourceURL: string; line: number }[] };
  const jsc = require("bun:jsc") as { startSamplingProfiler(): void; samplingProfilerStackTraces(): { traces: Trace[] } };
  const startedAt = performance.now();
  jsc.startSamplingProfiler();
  const stalls: [number, number][] = [];
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    if (now - last > STALL_MS) stalls.push([Math.round(last), Math.round(now)]);
    last = now;
  }, 2);
  setTimeout(() => {
    clearInterval(ticker);
    const { traces } = jsc.samplingProfilerStackTraces();
    const first = traces[0]?.timestamp ?? 0;
    const samples: Sample[] = traces.map((t) => ({
      at: Math.round((startedAt + (t.timestamp - first) * 1000) * 10) / 10,
      frames: t.frames.slice(0, 16).map((f) => `${f.name || "(anonymous)"}@${String(f.sourceURL).split("/").slice(-2).join("/")}:${f.line > 1e9 ? "" : f.line}`),
    }));
    writeFileSync(path.join(path.dirname(process.env.HOME ?? "."), "launch-probe.json"), JSON.stringify({ stalls, samples }));
  }, LAUNCH_PROBE_MS).unref();
} else if (import.meta.main) {
  const [dir, from = "0", to = String(LAUNCH_PROBE_MS)] = process.argv.slice(2);
  const { stalls, samples } = JSON.parse(readFileSync(path.join(dir ?? ".", "launch-probe.json"), "utf8")) as { stalls: [number, number][]; samples: Sample[] };
  console.log("stalls:", stalls.map(([a, b]) => `${a}→${b} (${b - a} ms)`).join(", "));
  const window = samples.filter((s) => s.at >= Number(from) && s.at <= Number(to));
  const own = (s: Sample) => s.frames.filter((f) => !/@(undefined|internal|node):|@\[native/.test(f));
  const tally = (key: (s: Sample) => string[]) => {
    const counts = new Map<string, number>();
    for (const s of window) for (const k of new Set(key(s))) counts.set(k, (counts.get(k) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 25);
  };
  console.log(`\n${window.length} samples in ${from}–${to} ms (≈1 ms each). Innermost own frames:`);
  for (const [k, n] of tally((s) => [own(s).slice(0, 3).join(" < ") || s.frames[0] || "?"])) console.log(String(n).padStart(4), k);
  console.log("\nInclusive:");
  for (const [k, n] of tally((s) => s.frames)) console.log(String(n).padStart(4), k);
}
