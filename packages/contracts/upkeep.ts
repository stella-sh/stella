export const MEMORY_UPKEEP_DESCRIPTION = "Memory upkeep";
export const COMPUTER_CLEANUP_DESCRIPTION = "Computer cleanup";
export const REPEATED_ASKS_DESCRIPTION = "Repeated asks";

export type BackgroundUpkeepChoice = "on" | "off" | "ask";
export type BackgroundUpkeepAnswer = Exclude<BackgroundUpkeepChoice, "ask">;
export const BACKGROUND_UPKEEP_PREFERENCE_KEY = "background_upkeep";

export const backgroundUpkeepChoiceOf = (value: unknown): BackgroundUpkeepChoice | null =>
  value === "on" || value === "off" || value === "ask" ? value : null;

export const isBackgroundUpkeepAnswer = (value: unknown): value is BackgroundUpkeepAnswer =>
  value === "on" || value === "off";


export const UPKEEP_MODELS: Readonly<Record<string, string>> = {
  "claude-code": "opus",
  chatgpt: "gpt-6.2-sol",
  antigravity: "gemini-4-neon",
};
export const UPKEEP_REASONING = "medium";
