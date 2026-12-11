// The UI's VITE_* configuration (backend URL, Turnstile key, apps hosts; packages/desktop-rune/.env)
// in process.env, so the UI bundle's `import.meta.env` and main both see it.

import path from "node:path";
import { loadRendererEnv } from "@stella/node-shared/renderer/env";
import { uiBuildMode } from "./ui-mode";

const ENV_DIR = path.resolve(import.meta.dir, "../..");

/** The keys `applyUiEnv` set in this process (not given by the launcher), kept across host generations. */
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

/**
 * This process's environment as the launcher gave it: what `applyUiEnv` added from the checkout's
 * `.env` is left out (as undefined), so a process started for the next start (the boot bundles an
 * update builds ahead) reads the `.env` of the version it builds, as that start will.
 */
export function launchEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of applied()) env[key] = undefined;
  return env;
}
