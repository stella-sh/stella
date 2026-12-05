import path from "node:path";

import {
  pruneCompileCache,
  stellaNodeCompileCacheDir,
  tmpNodeCompileCacheDir,
} from "@stella/node-shared/shared/compile-cache.js";
import { forkDelayed, type WorkerTimerHandle } from "../../worker/effect-runtime.js";

const FIRST_PRUNE_DELAY_MS = 2 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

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
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = forkDelayed(delayMs, () => {
      timer = null;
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
    } catch (error) {
      log("upkeep.compile_cache_prune_failed", { message: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
    }
  };
  schedule(FIRST_PRUNE_DELAY_MS);
  return () => {
    stopped = true;
    timer?.cancel();
    timer = null;
  };
};
