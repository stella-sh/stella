import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  pruneCompileCache,
  stellaNodeCompileCacheDir,
  tmpNodeCompileCacheDir,
} from "@stella/node-shared/shared/compile-cache.js";
import { forkDelayed, type WorkerTimerHandle } from "../../worker/effect-runtime.js";
import { registerSleepHold } from "../shared/sleep-holds.js";

const FIRST_PRUNE_DELAY_MS = 2 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
const LAST_PRUNE_FILE = "node-compile-cache.pruned-at";

const readLastPrune = (file: string): number | null => {
  try {
    const value = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isFinite(value) && value <= Date.now() ? value : null;
  } catch {
    return null;
  }
};

const cacheDirs = (env: NodeJS.ProcessEnv): string[] => {
  const transpiler = env.BUN_RUNTIME_TRANSPILER_CACHE_PATH?.trim();
  const dirs = [
    stellaNodeCompileCacheDir(env),
    tmpNodeCompileCacheDir(),
    ...(transpiler && path.isAbsolute(transpiler) ? [transpiler] : []),
  ];
  return dirs.filter((dir, index) => dirs.indexOf(dir) === index);
};

export const startCompileCacheUpkeep = (
  log: (event: string, data?: Record<string, unknown>) => void,
  env: NodeJS.ProcessEnv = process.env,
): (() => void) => {
  let running = false;
  let stopped = false;
  let timer: WorkerTimerHandle | null = null;
  const stampFile = path.join(path.dirname(stellaNodeCompileCacheDir(env)), LAST_PRUNE_FILE);
  const lastPrune = readLastPrune(stampFile);
  let dueAt = lastPrune === null ? Date.now() : lastPrune + PRUNE_EVERY_MS;
  let triedBeforeSleep = false;
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = forkDelayed(delayMs, () => {
      timer = null;
      const early = dueAt - Date.now();
      if (early > 0) {
        schedule(early);
        return;
      }
      void prune().finally(() => schedule(PRUNE_EVERY_MS));
    });
  };
  const prune = async () => {
    if (running || stopped) return;
    running = true;
    try {
      for (const dir of cacheDirs(env)) {
        if (stopped) break;
        const result = await pruneCompileCache(dir);
        if (result.removedFiles > 0) log("upkeep.compile_cache_pruned", { ...result });
      }
      if (!stopped) {
        dueAt = Date.now() + PRUNE_EVERY_MS;
        try {
          writeFileSync(stampFile, String(Date.now()));
        } catch {
        }
      }
    } catch (error) {
      log("upkeep.compile_cache_prune_failed", { message: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
    }
  };
  schedule(Math.max(FIRST_PRUNE_DELAY_MS, dueAt - Date.now()));
  const releaseSleepHold = registerSleepHold({
    key: "compile-cache-upkeep",
    blocker: (purpose) => {
      if (running) return "upkeep";
      if (purpose === "update") return null;
      if (triedBeforeSleep || stopped || Date.now() < dueAt) return null;
      triedBeforeSleep = true;
      void prune();
      return "upkeep";
    },
  });
  return () => {
    stopped = true;
    releaseSleepHold();
    timer?.cancel();
    timer = null;
  };
};
