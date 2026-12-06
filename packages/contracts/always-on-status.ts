import {
  ALWAYS_ON_PLAN_ORDER,
  chatGptIsTopTier,
  claudeIsTopTier,
  googleIsTopTier,
  type AlwaysOnChoice,
  type TopTierPlan,
} from "./always-on.js";
import type { ClaudeLoginPlan } from "./claude-plan.js";

export type AlwaysOnPlanPlace =
  | { plan: TopTierPlan; where: "cloud" }
  | { plan: TopTierPlan; where: "computer"; deviceId: string; computer?: string };

/** The account's Always-on choice and the top-tier plans connected to it, in the cloud and on its computers. */
export type AlwaysOnStatus = {
  choice: AlwaysOnChoice | null;
  eligible: boolean;
  plans: AlwaysOnPlanPlace[];
};

export const topTierPlansOf = (reported: unknown): TopTierPlan[] =>
  Array.isArray(reported) ? ALWAYS_ON_PLAN_ORDER.filter((plan) => reported.includes(plan)) : [];

/** What a computer knows of each plan signed in there; a plan that isn't signed in is absent. */
export type ComputerPlanSignIns = {
  claude?: ClaudeLoginPlan | null;
  chatGptPlanType?: string | null;
  googleTier?: string | null;
};

export const topTierPlansFrom = (signIns: ComputerPlanSignIns): TopTierPlan[] =>
  ALWAYS_ON_PLAN_ORDER.filter((plan) =>
    plan === "claude-max"
      ? claudeIsTopTier(signIns.claude)
      : plan === "chatgpt-pro"
        ? chatGptIsTopTier(signIns.chatGptPlanType)
        : googleIsTopTier(signIns.googleTier),
  );

export const alwaysOnIsActive = (status: Pick<AlwaysOnStatus, "choice" | "eligible"> | null | undefined): boolean =>
  status?.choice === "on" && status.eligible;
