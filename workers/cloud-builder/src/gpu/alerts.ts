import { MICRO_CENTS_PER_USD } from "@stella/contracts/billing-tariffs";
import { providerAlerts } from "./policy.js";
import type { GpuOffer } from "./provider.js";

type Provider = GpuOffer["provider"];
const dayAt = (at: number) => new Date(at).toISOString().slice(0, 10);

// A single fleet per environment claims the alert before yielding. No owner,
// job, provider payload or GPU credentials go into operator mail or logs.
async function notify(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  provider: Provider,
  day: string,
  kind: "hourly" | "daily",
  usd: number,
) {
  const limit = providerAlerts[provider][kind];
  if (usd < limit) return;
  const key = `spend-alert:${day}:${provider}:${kind}`;
  if (storage.kv.get(key)) return;
  storage.kv.put(key, true);
  const rate = kind === "hourly";
  const unit = rate ? "/h" : "";
  const measure = rate ? "combined active rental rate" : "exported provider cost";
  const prefix = env.TELEMETRY_ENVIRONMENT === "production" ? "" : "[dev] ";
  const subject = `${prefix}Stella GPUs: ${provider} reached $${limit}${unit}`;
  const text = `${day} UTC: ${provider} ${measure} was $${usd.toFixed(2)}${unit}. Check the dedicated GPU balance and running machines. This alert does not stop jobs or add funds.`;
  console.warn("gpu_spend_alert", provider, day, kind, usd, limit);
  try {
    const { alertInbox } = await import("../billing/anon-trial.js");
    const { sendEmail } = await import("../auth/config.js");
    const to = alertInbox(env);
    if (!to) throw new Error("Missing operator inbox");
    await sendEmail(env, { to, subject, text, html: `<p>${text}</p>` });
  } catch {
    storage.kv.delete(key);
    console.error("gpu_spend_alert_failed", provider, day, kind);
  }
}

// Check the instantaneous rate at allocation, without waiting for owners'
// hourly cost exports. Include booting and not-yet-confirmed deletions.
export async function alertGpuRates(
  env: Cloudflare.Env,
  storage: DurableObjectStorage,
  active: { started?: number; verified?: boolean; offer: GpuOffer }[],
) {
  const rates = { vast: 0, runpod: 0 };
  for (const { started, verified, offer } of active) {
    if (started && !verified) rates[offer.provider] += offer.usdPerHour;
  }
  const day = dayAt(Date.now());
  await Promise.all([
    notify(env, storage, "vast", day, "hourly", rates.vast),
    notify(env, storage, "runpod", day, "hourly", rates.runpod),
  ]);
}

// Include yesterday so a delayed export cannot hide a midnight crossing.
export async function alertGpuCosts(env: Cloudflare.Env, storage: DurableObjectStorage) {
  const yesterday = dayAt(Date.now() - 86_400_000);
  for (const [key] of storage.kv.list({ prefix: "spend-alert:" })) {
    if (key < `spend-alert:${yesterday}:`) storage.kv.delete(key);
  }
  if (!env.DB) return;
  const { results } = await env.DB.prepare(
    `SELECT day, provider, SUM(provider_cost) AS cost FROM owner_cost_daily
     WHERE day >= ? AND category = 'gpu' AND provider IN ('vast','runpod') GROUP BY day, provider`,
  )
    .bind(yesterday)
    .all<{ day: string; provider: Provider; cost: number }>();
  for (const { day, provider, cost } of results) {
    await notify(env, storage, provider, day, "daily", cost / MICRO_CENTS_PER_USD);
  }
}