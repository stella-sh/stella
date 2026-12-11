import type { TopTierPlan } from "@stella/contracts/always-on";
import { topTierPlansFrom } from "@stella/contracts/always-on-status";
import type { ClaudeLoginPlan } from "@stella/contracts/claude-plan";
import { storedChatGptPlanType } from "@stella/node-shared/storage/chatgpt-profiles";
import {
  antigravityHomeFor,
  knownAntigravitySignIn,
  knownAntigravityTier,
} from "../integrations/antigravity-cli-status.js";

/** The Google plan of this computer's Antigravity sign-in, as Antigravity last reported it. */
export const antigravityTierHere = (dataDir: string): string | undefined => {
  const home = antigravityHomeFor(dataDir);
  return knownAntigravitySignIn(home) ? knownAntigravityTier(home) : undefined;
};

/**
 * The plans that can run Always-on (Claude Max or a premium seat, a paid ChatGPT plan, Google AI Ultra) signed in on this computer.
 * `claude` is this computer's Claude Code login when it is signed in (the claude-config answer), else null.
 */
export const topTierPlansOnThisComputer = (dataDir: string, claude: ClaudeLoginPlan | null | undefined): TopTierPlan[] =>
  topTierPlansFrom({
    claude,
    chatGptPlanType: storedChatGptPlanType(dataDir),
    googleTier: antigravityTierHere(dataDir),
  });
