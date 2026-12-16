import { releasingStub } from "../rpc-release.js";

// Use dedicated provider accounts per environment. Leave unset until launch.
export const settings = (env: Cloudflare.Env) => {
  const {
    GPU_RUNPOD_KEY: runpod,
    GPU_VAST_KEY: vast,
    GPU_CALLBACK_URL: origin,
    GPU_REMINDER_SECONDS,
  } = env as Cloudflare.Env & {
    GPU_RUNPOD_KEY?: string;
    GPU_VAST_KEY?: string;
    GPU_CALLBACK_URL?: string;
    GPU_REMINDER_SECONDS?: string;
  };
  if ((!runpod && !vast) || !origin) return null;
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const interval = Number(GPU_REMINDER_SECONDS);
  const reminderMs = Number.isSafeInteger(interval) && interval >= 30 ? interval * 1000 : GPU_GUARDS.reminderMs;
  return { runpod, vast, callback: `${url.origin}/api/gpu/exchange`, reminderMs };
};

export const fleet = (env: Cloudflare.Env) => releasingStub(env.GPU_FLEET.getByName("gpu-fleet"));
export const GPU_GUARDS = {
  list: { count: 30, windowMs: 60_000 },
  rent: { count: 12, windowMs: 10 * 60_000 },
  quoteMs: 300_000,
  bootMs: 240_000,
  maxReplacements: 2,
  meterMs: 15_000,
  reminderMs: 4 * 60 * 60_000,
  retentionMs: 24 * 60 * 60_000,
};
