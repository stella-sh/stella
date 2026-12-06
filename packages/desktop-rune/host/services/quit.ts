import { app } from "../platform/app";
import { stopAllChromium } from "../platform/chromium";
import { mainContext } from "./main-context";
import { lifelineVault } from "../kernel/platform-vault";

const SIGNAL_QUIT_DEADLINE_MS = 8_000;
const RUNTIME_EXIT_TIMEOUT_MS = 3_000;

type Runner = { stop(options: { shutdownRuntime?: boolean; quit?: boolean; exitTimeoutMs?: number }): Promise<void> };

export function installQuitHandling() {
  const state = mainContext()?.state as { processRuntime?: { registerCleanup(phase: string, key: string, run: () => Promise<void>): void }; stellaHostRunner?: Runner | null } | undefined;
  state?.processRuntime?.registerCleanup("before-quit", "rune-runtime-quit", async () => {
    const { isRelaunching } = require("../../main/launcher-client.ts") as { isRelaunching(): boolean };
    if (isRelaunching()) return;
    await state.stellaHostRunner?.stop({ shutdownRuntime: true, quit: true, exitTimeoutMs: RUNTIME_EXIT_TIMEOUT_MS });
  });

  app.on("will-quit", () => stopAllChromium());

  let signalled = false;
  const quitNow = () => {
    if (signalled) return;
    signalled = true;
    setTimeout(() => process.exit(0), SIGNAL_QUIT_DEADLINE_MS).unref();
    const engineExit = app.hooks.exit;
    app.hooks.exit = (code) => {
      engineExit(code);
      process.exit(code);
    };
    app.quit();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, quitNow);
  const lifeline = process.env.STELLA_RUNE_LIFELINE;
  if (lifeline && process.platform !== "win32") lifelineVault.watch(lifeline, quitNow);
}
