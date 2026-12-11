

import { bundledPrompt } from "./prompts/bundled.js";

export type CanonicalPrompts = {
  orchestratorBody: string;
  personalityBody: string;
};

export const CANONICAL_PROMPTS: CanonicalPrompts = {
  orchestratorBody: bundledPrompt("agents/orchestrator.md"),
  personalityBody: bundledPrompt("prompts/personality.md"),
};
