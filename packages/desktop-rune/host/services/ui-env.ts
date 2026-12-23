import path from "node:path";
import { loadRendererEnv } from "../../../node-shared/renderer/env";
import { SERVER_ENV, SERVER_ENV_GLOBAL } from "../vite-compat";
import { uiBuildMode } from "./ui-mode";

const ENV_DIR = path.resolve(import.meta.dir, "../..");

const APPLIED = Symbol.for("stella.rune.uiEnvApplied");
const applied = (): Set<string> => ((globalThis as Record<symbol, unknown>)[APPLIED] ??= new Set<string>()) as Set<string>;

const onOwnServer = () => Boolean(process.env.STELLA_LAUNCHER_SERVER_ID?.trim());

export function applyUiEnv() {
  const env = loadRendererEnv(ENV_DIR, uiBuildMode());
  for (const [key, value] of Object.entries(env)) {
    // This build's addresses are Stella's cloud's; someone's own server names its own, or none (self-host-service.ts).
    if (onOwnServer() && SERVER_ENV.includes(key)) continue;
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

/** For the interface about to start: the server's addresses as they are now. On Stella's cloud a missing address leaves
 * the built one, but whether it is someone's own server always goes by this start; on someone's own server a missing one
 * is none, never the cloud's. */
export function publishServerEnv(): void {
  const set = SERVER_ENV.map((key) => [key, process.env[key]] as const).filter(([key, value]) => value || onOwnServer() || key === "VITE_STELLA_SELF_HOSTED");
  (globalThis as Record<string, unknown>)[SERVER_ENV_GLOBAL] = Object.fromEntries(set);
}

export function launchEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of applied()) env[key] = undefined;
  return env;
}
