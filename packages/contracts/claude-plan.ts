import { claudeModelFamilyOf } from "./claude-usage-limit.js";

/**
 * A Claude login's plan as Claude Code records it: `plan` is its `subscriptionType` (pro, max, team, enterprise;
 * Ultra reports max), and on Team and Enterprise `seatTier` is the seat's tier (`oauthAccount.seatTier` in the config
 * folder's `.claude.json`).
 */
export type ClaudeLoginPlan = { plan?: string | null; seatTier?: string | null };

/**
 * The seat tiers Claude Code counts as standard seats (Claude Code 2.1.332 maps team_tier_1 and the other premium
 * tiers to premium, enterprise_usage_based and enterprise_hipaa_* to usage_based, enterprise_lite and
 * enterprise_bendep_global_access to other).
 */
const STANDARD_SEAT_TIERS: ReadonlySet<string> = new Set([
  "team_standard",
  "team_bendep_nonprofit_standard",
  "team_labs_standard",
  "enterprise_standard",
  "enterprise_nonprofit",
  "enterprise_higher_ed",
]);

const lower = (value: string | null | undefined) => value?.trim().toLowerCase() || undefined;

/**
 * Whether Fable runs on paid usage credits on this login rather than on the plan itself: Pro, and standard seats of
 * Team and seat-based Enterprise ("Claude Fable models on your plan", support.claude.com/en/articles/15424964). Max,
 * Ultra and premium seats include Fable; usage-based and other seats, and a login whose plan or seat is unknown, are
 * left as they are. Claude Code bills those credits without asking when it runs with -p, as Stella runs it.
 */
export const claudeFableUsesCredits = (login: ClaudeLoginPlan | null | undefined): boolean => {
  const plan = lower(login?.plan);
  if (plan === "pro") return true;
  if (plan !== "team" && plan !== "enterprise") return false;
  const seat = lower(login?.seatTier);
  return seat !== undefined && STANDARD_SEAT_TIERS.has(seat);
};

const PLAN_OF_ORGANIZATION_TYPE: ReadonlyMap<string, string> = new Map([
  ["claude_pro", "pro"],
  ["claude_max", "max"],
  ["claude_team", "team"],
  ["claude_enterprise", "enterprise"],
]);

/** The plan for an OAuth profile's `organization.organization_type`, as Claude Code maps it to `subscriptionType`. */
export const claudePlanOfOrganizationType = (type: unknown): string | undefined =>
  typeof type === "string" ? PLAN_OF_ORGANIZATION_TYPE.get(type) : undefined;

/** What a Fable pick runs on where Fable would bill usage credits. */
export const CLAUDE_FABLE_CREDITS_STAND_IN = "opus";

/** Told once per conversation when its Fable pick runs on Opus for that reason. */
export const CLAUDE_FABLE_CREDITS_NOTICE = "Fable runs on paid usage credits on your Claude plan, so Stella uses Opus.";

/** Whether a Claude Code model (alias or model id, with or without `claude-code/`) is a Fable model. */
export const isClaudeFableModel = (model: string | null | undefined): boolean =>
  claudeModelFamilyOf((model ?? "").trim().replace(/^claude-code\//u, "")) === "fable";

/** The Claude Code models a picker offers: Fable left out where it would bill usage credits (`claudeFableUsesCredits`). */
export const claudeModelsOffered = <T extends { id: string }>(models: readonly T[], fableUsesCredits: boolean): T[] =>
  fableUsesCredits ? models.filter((model) => !isClaudeFableModel(model.id)) : [...models];
