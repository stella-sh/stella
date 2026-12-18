const STELLA_API_BASE_PATH = "/api/stella";
export const STELLA_MODELS_PATH = `${STELLA_API_BASE_PATH}/models`;
export const STELLA_PROMPTS_PATH = `${STELLA_API_BASE_PATH}/prompts/v4`;
export const STELLA_DEFAULT_MODEL = "stella/default";
export const STELLA_STANDARD_MODEL = "stella/standard";
export const STELLA_DEFAULT_UPSTREAM_MODEL = "meta/muse-ember-1.1";

/**
 * Picks no longer offered on Stella's own AI, which runs Muse Ember on every plan. Apps and chats
 * that saved one still send it, and run Stella's default model.
 */
const RETIRED_STELLA_MODELS: ReadonlySet<string> = new Set([
  "stella/openai/gpt-6.1-terra",
  "stella/deepseek/deepseek-v4.1-flash",
  "stella/deepseek/deepseek-v4.1-flash-1017",
  "stella/deepseek/deepseek-v4-flash",
  "stella/accounts/fireworks/models/deepseek-v4-flash-0731",
  "stella/meta/muse-spark-1.3",
]);

export const isRetiredStellaModel = (model: string | null | undefined): boolean =>
  RETIRED_STELLA_MODELS.has(model?.trim() ?? "");
export const STELLA_MUSE_EMBER_UPSTREAM_MODEL = "meta/muse-ember";
export const STELLA_DEEPSEEK_V4_FLASH_UPSTREAM_MODEL =
  "deepseek/deepseek-v4.1-flash";

export const STELLA_RELAY_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "fireworks",
  "deepseek",
  "openrouter",
] as const;
export type StellaRelayProvider = (typeof STELLA_RELAY_PROVIDERS)[number];

export const normalizeStellaSiteUrl = (value: string): string =>
  value
    .trim()
    .replace(/\/api\/stella\/(?:models|prompts(?:\/v\d+)?)\/?$/i, "")
    .replace(/\/api\/stella\/?$/i, "")
    .replace(/\/+$/, "");

export const readConfiguredBackendUrl = (
  value: string | null | undefined,
): string | null => {
  if (typeof value !== "string") return null;
  const normalized = normalizeStellaSiteUrl(value);
  return normalized.length > 0 ? normalized : null;
};

