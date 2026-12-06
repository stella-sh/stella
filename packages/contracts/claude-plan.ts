import { claudeModelFamilyOf } from "./claude-usage-limit.js";

export const CLAUDE_PROFILE_FRESH_MS = 24 * 3_600_000;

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

const PREMIUM_SEAT = /(?:^|_)(?:premium|tier_1)(?:_|$)/u;

/** Premium Team and Enterprise seats, by Claude Code's premium seat tiers (team_tier_1, *_premium); an unknown seat is not premium. */
export const claudeSeatIsPremium = (seatTier: string | null | undefined): boolean => {
  const seat = lower(seatTier);
  return seat !== undefined && !STANDARD_SEAT_TIERS.has(seat) && PREMIUM_SEAT.test(seat);
};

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

/** Claude Code's best is a configurable alias, not a guarantee of Opus. On credit-billed plans the best
 * included pick is Opus even before we have seen what the CLI resolves the alias to. */
export const isClaudeBestModel = (model: string): boolean => /^(?:claude-code\/)?best(?:\[1m\])?$/iu.test(model.trim());

export const CLAUDE_FABLE_CREDITS_STAND_IN = "opus";

export const CLAUDE_FABLE_CREDITS_NOTICE = "Fable runs on paid usage credits on your Claude plan, so Stella uses Opus.";

export const isClaudeFableModel = (model: string | null | undefined): boolean =>
  claudeModelFamilyOf((model ?? "").trim().replace(/^claude-code\//u, "")) === "fable";

export const claudeModelsOffered = <T extends { id: string }>(models: readonly T[], fableUsesCredits: boolean): T[] =>
  fableUsesCredits ? models.filter((model) => !isClaudeFableModel(model.id)) : [...models];
