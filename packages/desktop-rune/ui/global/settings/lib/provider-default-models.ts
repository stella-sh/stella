export const ASSISTANT_AGENT_KEYS = ["orchestrator", "general"] as const;

export const DEFAULT_MODEL_BY_PROVIDER: Readonly<Record<string, string>> = {
  openai: "openai/gpt-6.2-sol",
  anthropic: "anthropic/claude-opus-5-6",
  google: "google/gemini-4-neon",
  meta: "meta/muse-spark-1.3",
  openrouter: "openrouter/anthropic/claude-opus-5.6",
  xai: "xai/grok-4.7",
};

export const API_KEY_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "xai",
] as const;
