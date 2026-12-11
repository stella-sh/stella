export const RUNTIME_SLEEP_ENV = "STELLA_RUNTIME_SLEEP";
export const RUNTIME_SLEEP_AFTER_ENV = "STELLA_RUNTIME_SLEEP_AFTER_MS";
const DEFAULT_SLEEP_AFTER_MS = 30_000;

export const runtimeSleepEnabled = (env: NodeJS.ProcessEnv): boolean =>
  env[RUNTIME_SLEEP_ENV]?.trim() !== "0";

export const runtimeSleepAfterMs = (env: NodeJS.ProcessEnv): number => {
  const parsed = Number.parseInt(env[RUNTIME_SLEEP_AFTER_ENV]?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_SLEEP_AFTER_MS;
};