import { noteReadiness } from "@/shell/last-frame";

export type CloudReadinessOutcome = "hit" | "miss" | "success" | "unavailable";

const reported = new Set<string>();
const traced = new Set<string>();

export const cloudReadinessNow = (): number =>
  typeof performance === "undefined" ? 0 : performance.now();

export const reportCloudReadiness = (
  phase: string,
  options: { startedAt?: number; outcome?: CloudReadinessOutcome } = {},
): void => {
  if (reported.has(phase)) return;
  // The phone's dev trace (STELLA_TRACE=1, mobile-rune js/trace.ts) keeps each phase as a launch mark.
  const trace = (globalThis as { __stellaTrace?: { mark(name: string): void } }).__stellaTrace;
  if (trace && !traced.has(phase)) {
    traced.add(phase);
    trace.mark(phase);
  }
  noteReadiness(phase, options.outcome);
  const elapsedMs = cloudReadinessNow();
  const startedAt = options.startedAt;
  const durationMs =
    typeof startedAt === "number" && Number.isFinite(startedAt)
      ? Math.max(0, elapsedMs - startedAt)
      : undefined;
  if (typeof window === "undefined") return;
  const api = window.desktop?.system;
  if (typeof api?.reportTiming !== "function") return;
  reported.add(phase);
  const generation = globalThis.stella?.commitGeneration?.();
  api.reportTiming({
    phase,
    elapsedMs,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
    ...(generation === undefined ? {} : { generation }),
  });
};
