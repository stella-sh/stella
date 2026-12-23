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
    const gpuRentals: NamedSweep = [
      "gpu rentals",
      async () => {
        const { settings, fleet } = await import("./gpu/settings.js");
        if (settings(cfEnv)) await fleet(cfEnv).sweep();
      },
    ];
    const slackCache: NamedSweep = [
      "slack cache",
      async () => (await import("./slack/store.js")).sweepSlackCache(cfEnv),
    ];
    const slackRevocations: NamedSweep = [
      "slack revocations",
      async () => (await import("./slack/revocations.js")).sweepSlackRevocations(cfEnv),
    ];
    await Promise.all(
      [deletions, feedback, providerUsage, gpuRentals, slackCache, slackRevocations].map(runSweep),
    );
    return;
  }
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
    ["answer days", async () => (await import("./owner-store/domains/answer-days.js")).pruneAnswerDays(cfEnv)],
    ["site guide", async () => (await import("./site-guide/route.js")).pruneSiteGuide(cfEnv)],
    [
      "voice hang-up refunds",
      async () => (await import("./billing/voice-hangup-refund-sweep.js")).wakeVoiceHangupRefundOwners(cfEnv),
    ],
    ["device pairings", async () => (await import("./selfhost/pairing.js")).sweepDevicePairings(cfEnv)],
  ];
  await Promise.all([runSequentially(authLane), ...independent.map(runSweep)]);
}
