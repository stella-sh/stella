import { ownerGateStub } from "../rpc-release.js";

const LAST_AFFECTED_DAY = "2026-12-15";
const SWEEP_UNTIL = Date.UTC(2027, 1, 1);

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
