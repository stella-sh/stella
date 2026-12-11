import type { Env } from "./build-session/shared/env.js";

const HOURLY_CRON = "41 * * * *";

type NamedSweep = [string, () => Promise<unknown>];

const runSweep = async ([name, sweep]: NamedSweep): Promise<void> => {
  try {
    await sweep();
  } catch (error) {
    console.error(`[cron] ${name} failed`, error);
  }
};

const runSequentially = async (sweeps: readonly NamedSweep[]): Promise<void> => {
  for (const sweep of sweeps) await runSweep(sweep);
};

export async function runScheduled(
  controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const cfEnv = env as unknown as Cloudflare.Env;
  const deletions: NamedSweep = [
    "account deletions",
    async () => (await import("./auth/account-deletion.js")).runAccountDeletions(cfEnv),
  ];
  const feedback: NamedSweep = [
    "feedback emails",
    async () => (await import("./owner-store/domains/feedback.js")).retryFeedbackEmails(cfEnv),
  ];
  const providerUsage: NamedSweep = [
    "provider usage",
    async () => (await import("./billing/provider-usage.js")).recordProviderUsage(cfEnv),
  ];
  if (controller.cron === HOURLY_CRON) {
    // Disjoint tables and upstreams: run concurrently so wall time is bounded by the slowest sweep.
    await Promise.all([runSweep(deletions), runSweep(feedback), runSweep(providerUsage)]);
    return;
  }
  // Keep user/session-touching auth sweeps serialized in one lane while all disjoint sweeps run concurrently.
  const authLane: NamedSweep[] = [
    deletions,
    ["auth tables", async () => (await import("./auth/sweeps.js")).sweepAuthTables(env)],
    ["anonymous users", async () => (await import("./auth/sweeps.js")).sweepAnonymousUsers(env)],
  ];
  const independent: NamedSweep[] = [
    feedback,
    providerUsage,
    ["model prices", async () => (await import("./catalog/prices.js")).syncModelPrices(env)],
    ["abuse tables", async () => (await import("./owner-store/domains/abuse.js")).sweepAbuseTables(env)],
    ["slack previews", async () => (await import("./slack/previews.js")).sweepSlackPreviews(env)],
    ["anonymous trial usage", async () => (await import("./billing/anon-trial.js")).pruneAnonTrialUsage(cfEnv)],
    ["site guide", async () => (await import("./site-guide/route.js")).pruneSiteGuide(cfEnv)],
    [
      "voice hang-up refunds",
      async () => (await import("./billing/voice-hangup-refund-sweep.js")).wakeVoiceHangupRefundOwners(cfEnv),
    ],
    ["device pairings", async () => (await import("./selfhost/pairing.js")).sweepDevicePairings(cfEnv)],
  ];
  await Promise.all([runSequentially(authLane), ...independent.map(runSweep)]);
}
