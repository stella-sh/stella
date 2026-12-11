import { ownerGateStub } from "../rpc-release.js";

/** Live voice hang-ups never reached the provider before this day's deploy (see voice.ts liveAttachUrl). */
const LAST_AFFECTED_DAY = "2026-12-15";
/** By then every affected owner has been woken many times over; delete this sweep after it. */
const SWEEP_UNTIL = Date.UTC(2027, 1, 1);

/**
 * Daily: wake every owner whose live voice calls were billed through the broken hang-up, so its
 * `billing.9-voice-hangup-refund` migration queues and runs the refund even if the account never opens
 * Stella again. An owner already refunded (or with only real failures) just exports its cost rollup.
 */
export const wakeVoiceHangupRefundOwners = async (env: Cloudflare.Env, now = Date.now()): Promise<void> => {
  if (now >= SWEEP_UNTIL || !env.DB) return;
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT owner_id FROM owner_cost_daily
      WHERE category = 'voice' AND failures > 0 AND day <= ?`,
  )
    .bind(LAST_AFFECTED_DAY)
    .all<{ owner_id: string }>();
  for (const { owner_id: ownerId } of results) {
    try {
      await ownerGateStub(env.OWNER_GATES, ownerId).exportBillingCosts();
    } catch (error) {
      console.error("[cron] voice hang-up refund wake failed", ownerId, error);
    }
  }
};
