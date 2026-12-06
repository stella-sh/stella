import { constants, openSync } from "node:fs";
import { Socket } from "node:net";
import { hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import { app } from "../platform/app";
import { stopAllChromium } from "../platform/chromium";
import { mainContext } from "./main-context";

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
  if (lifeline && process.platform !== "win32" && !watchingLifeline) {
    watchingLifeline = true;
    void watchLifeline(lifeline, quitNow);
  }
}

let watchingLifeline = false;

async function watchLifeline(file: string, quit: () => void) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (hostRunsInEngine()) {
      const pipe = new Socket({ fd, allowHalfOpen: true });
      await new Promise<void>((resolve) => {
        pipe.once("end", resolve);
        pipe.once("close", resolve);
        pipe.once("error", () => resolve());
        pipe.resume();
      });
    } else {
      for await (const _ of Bun.file(fd).stream()) {
        // The warden never writes: anything here is only waited past.
      }
    }
  } catch (error) {
    console.error(`[quit] the run's lifeline (${file}) failed: ${(error as Error).message}`);
  }
  console.error("[quit] the run's warden is gone (its task, terminal or stop ended it): quitting");
  quit();
}
