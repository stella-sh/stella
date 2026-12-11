import path from "node:path";
import { loadRendererEnv } from "../../../node-shared/renderer/env";
import { uiBuildMode } from "./ui-mode";

const ENV_DIR = path.resolve(import.meta.dir, "../..");

const APPLIED = Symbol.for("stella.rune.uiEnvApplied");
const applied = (): Set<string> => ((globalThis as Record<symbol, unknown>)[APPLIED] ??= new Set<string>()) as Set<string>;

export function applyUiEnv() {
  const env = loadRendererEnv(ENV_DIR, uiBuildMode());
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("VITE_") && process.env[key] === undefined) {
      process.env[key] = String(value);
      applied().add(key);
    }
  }
  if (process.env.VITE_TURNSTILE_SITE_KEY === undefined) {
    process.env.VITE_TURNSTILE_SITE_KEY = "";
    applied().add("VITE_TURNSTILE_SITE_KEY");
  }
}

export function launchEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of applied()) env[key] = undefined;
  return env;
}
