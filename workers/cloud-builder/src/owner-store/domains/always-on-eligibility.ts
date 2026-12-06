import {
  ALWAYS_ON_PLAN_ORDER,
  ALWAYS_ON_PREFERENCE_KEY,
  alwaysOnChoiceOf,
  chatGptIsTopTier,
  claudeIsTopTier,
  type AlwaysOnChoice,
  type TopTierPlan,
} from "@stella/contracts/always-on";
import { alwaysOnIsActive, topTierPlansOf, type AlwaysOnPlanPlace, type AlwaysOnStatus } from "@stella/contracts/always-on-status";
import type { OwnerDbReader } from "../registry.js";
import { snapshotDevices } from "./devices.js";
import { cloudChatGptPlanType, cloudClaudeLoginPlan } from "./engines.js";

/** The account's own choice; absent means undecided, which counts as off. */
export const alwaysOnChoice = (db: OwnerDbReader): AlwaysOnChoice | null =>
  alwaysOnChoiceOf(db.one<{ value: string }>("SELECT value FROM preferences WHERE key = ?", ALWAYS_ON_PREFERENCE_KEY)?.value);

/** The top-tier plan Stella's cloud runs on for this account: its cloud Claude login, else its cloud ChatGPT connection. */
export const alwaysOnCloudPlan = (ctx: { db: OwnerDbReader }): TopTierPlan | null => {
  if (claudeIsTopTier(cloudClaudeLoginPlan(ctx.db))) return "claude-max";
  if (chatGptIsTopTier(cloudChatGptPlanType(ctx.db))) return "chatgpt-pro";
  return null;
};

const COMPUTER_PLANS_TRUSTED_MS = 7 * 24 * 60 * 60_000;

const computerPlans = (db: OwnerDbReader, now: number): AlwaysOnPlanPlace[] => {
  const names = new Map((snapshotDevices(db).devices ?? []).map((device) => [device.deviceId, device.label] as const));
  return db
    .all<{ device_id: string; top_tier_plans?: string | null; connected: number; last_seen_at: number }>(
      "SELECT * FROM device_presence ORDER BY device_id",
    )
    .flatMap((row) => {
      if (!names.has(row.device_id) || !row.top_tier_plans) return [];
      if (!row.connected && now - row.last_seen_at > COMPUTER_PLANS_TRUSTED_MS) return [];
      let reported: unknown;
      try {
        reported = JSON.parse(row.top_tier_plans);
      } catch {
        return [];
      }
      const computer = names.get(row.device_id);
      return topTierPlansOf(reported).map((plan) => ({
        plan,
        where: "computer" as const,
        deviceId: row.device_id,
        ...(computer ? { computer } : {}),
      }));
    });
};

/** Plans a computer reported count while it is connected or was seen in the last week. */
export const alwaysOnStatus = (db: OwnerDbReader, now: number): AlwaysOnStatus => {
  const cloud = alwaysOnCloudPlan({ db });
  const plans = [...(cloud ? [{ plan: cloud, where: "cloud" as const }] : []), ...computerPlans(db, now)].sort(
    (a, b) => ALWAYS_ON_PLAN_ORDER.indexOf(a.plan) - ALWAYS_ON_PLAN_ORDER.indexOf(b.plan),
  );
  return { choice: alwaysOnChoice(db), eligible: plans.length > 0, plans };
};

/** On by the user's choice, with a top-tier plan connected in the cloud or on one of their computers. */
export const alwaysOnActive = (db: OwnerDbReader, now: number): boolean => alwaysOnIsActive(alwaysOnStatus(db, now));
