import { app, type PreventableEvent } from "../platform/app";
import { fenceGitWrites, gitWritesInFlight, liftGitWriteFence, settleGitWrites } from "@stella/node-shared/app-source/git.js";
import { stopAllChromium } from "../platform/chromium";
import { mainContext } from "./main-context";
import { lifelineVault } from "../kernel/platform-vault";

const SIGNAL_QUIT_DEADLINE_MS = 8_000;
const RUNTIME_EXIT_TIMEOUT_MS = 3_000;
const GIT_WRITE_GRACE_MS = 2_500;
const GIT_WRITE_STOP_MS = 1_000;
const QUIT_GIT_HOLD = Symbol.for("stella.quit.gitWriteHold");

/**
 * A git killed mid ref write leaves its lock file, and every later write to that ref fails (an install quitting for
 * an update restart while it deleted `refs/stella/incoming` never saw another version). So once a quit begins no new
 * git write starts, and the quit waits for the ones in flight: up to GIT_WRITE_GRACE_MS, then SIGTERM, which git
 * catches to remove its own locks. A quit that someone else prevents lifts the fence again. Hold state is on
 * globalThis because every host generation installs this listener.
 */
const holdQuitForGitWrites = (event: PreventableEvent) => {
  const g = globalThis as Record<symbol, unknown>;
  fenceGitWrites();
  const afterQuitTry = () =>
    setImmediate(() => {
      if (app.isQuitting()) return;
      g[QUIT_GIT_HOLD] = undefined;
      liftGitWriteFence();
    });
  if (g[QUIT_GIT_HOLD] === "done" || gitWritesInFlight() === 0) {
    afterQuitTry();
    return;
  }
  event.preventDefault();
  if (g[QUIT_GIT_HOLD] === "waiting") return;
  g[QUIT_GIT_HOLD] = "waiting";
  const started = Date.now();
  void settleGitWrites(GIT_WRITE_GRACE_MS, GIT_WRITE_STOP_MS)
    .then(({ waited, stopped, left }) => {
      console.log(`[quit] waited ${Date.now() - started} ms for ${waited} git write(s) to finish${stopped ? `, stopped ${stopped}` : ""}${left ? `, ${left} still running` : ""}`);
    })
    .catch((error: unknown) => console.error("[quit] waiting for git writes failed", error))
    .finally(() => {
      g[QUIT_GIT_HOLD] = "done";
      app.quit();
      afterQuitTry();
    });
};

type Runner = { stop(options: { shutdownRuntime?: boolean; quit?: boolean; exitTimeoutMs?: number }): Promise<void> };

export function installQuitHandling() {
  const state = mainContext()?.state as { processRuntime?: { registerCleanup(phase: string, key: string, run: () => Promise<void>): void }; stellaHostRunner?: Runner | null } | undefined;
  state?.processRuntime?.registerCleanup("before-quit", "rune-runtime-quit", async () => {
    const { isRelaunching } = require("../../main/launcher-client.ts") as { isRelaunching(): boolean };
    if (isRelaunching()) return;
    await state.stellaHostRunner?.stop({ shutdownRuntime: true, quit: true, exitTimeoutMs: RUNTIME_EXIT_TIMEOUT_MS });
  });

  app.on("before-quit", holdQuitForGitWrites);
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
