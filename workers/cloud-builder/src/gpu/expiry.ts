import { GPU_GUARDS } from "./settings.js";

export type GuestExpiry = { host: string; capability: string; until: number };
export const heartbeatHost = (env: Cloudflare.Env) => {
  const config = env as Cloudflare.Env & { GPU_HEARTBEAT_URL?: string };
  const endpoint = new URL(config.GPU_HEARTBEAT_URL || config.STELLA_AUTH_URL || config.CLOUD_BUILDER_PUBLIC_URL || "");
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port) {
    throw new Error("Expected a secure GPU heartbeat origin");
  }
  return endpoint.hostname;
};

// The other Worker owns its own alarm, provider access and durable state. It
// needs only the attempt identity and deadline; no task, account or SSH key.
export async function guardExpiry(
  env: Cloudflare.Env,
  payload: { attempt: string; provider: "vast" | "runpod"; instanceId?: string; until: number } | { attempt: string },
) {
  const expiry = (env as Cloudflare.Env & { GPU_EXPIRY?: Fetcher }).GPU_EXPIRY;
  if (!expiry) throw new Error("Missing independent GPU expiry service");
  const response = await expiry.fetch("until" in payload ? "https://gpu-expiry/arm" : "https://gpu-expiry/close", {
    method: "POST",
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(GPU_GUARDS.expiryTimeoutMs),
  });
  if (response.status !== 204) throw new Error("GPU expiry service did not acknowledge the deadline");
}
