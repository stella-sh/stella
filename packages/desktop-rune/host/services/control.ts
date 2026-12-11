// A loopback control port for scripted checks of a running host (the Rune counterpart of the
// verify harness's CDP Runtime.evaluate): POST /eval runs an async function body with `api`
// (the main window's desktop API), `windows`, `platform` (also as `electron`), `main` and `events`
// (the service→UI events, main/api/events.ts) in scope and returns its JSON result.

import { readFileSync } from "node:fs";
import { mainContext } from "./main-context";
import { hostWindows } from "../platform/browser-window";
import * as platform from "../platform/index.ts";
import type { DesktopApi } from "./desktop-api";
import * as events from "../../main/api/events.ts";

export type ControlContext = { api: DesktopApi; port?: number; extra?: Record<string, unknown> };

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<unknown>;

/** On-demand Linux PSS/SwapPss/Private attribution from /proc/self/smaps_rollup (never polled). */
function readLinuxMemoryAttribution(): {
  pss_mb: number;
  swap_pss_mb: number;
  pss_plus_swap_mb: number;
  private_mb: number;
} | null {
  if (process.platform !== "linux") return null;
  let text: string;
  try {
    text = readFileSync("/proc/self/smaps_rollup", "utf8");
  } catch {
    return null;
  }
  const kb = (label: string) => {
    const match = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(text);
    return match ? Number(match[1]) : 0;
  };
  const pssKb = kb("Pss");
  const swapPssKb = kb("SwapPss");
  const privateKb = kb("Private_Clean") + kb("Private_Dirty");
  return {
    pss_mb: pssKb / 1024,
    swap_pss_mb: swapPssKb / 1024,
    pss_plus_swap_mb: (pssKb + swapPssKb) / 1024,
    private_mb: privateKb / 1024,
  };
}

/** Answers the control routes; null for any other path. */
export async function handleControl(req: Request, context: ControlContext): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === "/health") return Response.json({ ok: true, pid: process.pid });
  if (url.pathname === "/memory") {
    const m = process.memoryUsage();
    const ru = process.resourceUsage();
    const linux = readLinuxMemoryAttribution();
    return Response.json({
      rss_mb: m.rss / 1048576,
      heap_used_mb: m.heapUsed / 1048576,
      heap_total_mb: m.heapTotal / 1048576,
      external_mb: m.external / 1048576,
      ...(linux ?? {}),
      cpu_user_ms: ru.userCPUTime / 1000,
      cpu_system_ms: ru.systemCPUTime / 1000,
      cpu_total_ms: (ru.userCPUTime + ru.systemCPUTime) / 1000,
    });
  }
  if (url.pathname === "/windows") return Response.json(hostWindows.snapshot());
  if (url.pathname === "/eval" && req.method === "POST") {
    const body = await req.text();
    try {
      // `electron` names the platform too: scripts that drive builds from before the platform was
      // renamed (session.ts, perf.ts, CI probes) use that name, and it works on every version.
      const fn = new AsyncFunction("api", "windows", "platform", "extra", "main", "electron", "events", body);
      const value = await fn(context.api, hostWindows, platform, (context.extra ??= {}), mainContext(), platform, events);
      return Response.json({ ok: true, value: value ?? null });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error) }, { status: 500 });
    }
  }
  return null;
}

export function startControlServer(context: ControlContext) {
  if (!context.port) return null;
  const server = Bun.serve({
    port: context.port,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    async fetch(req) {
      return (await handleControl(req, context)) ?? new Response("not found", { status: 404 });
    },
  });
  console.error(`[host] control on 127.0.0.1:${server.port}`);
  return server;
}
