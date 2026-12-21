import { translateNow } from "@/shared/i18n";

export type LlmProviderEntry = {
  key: string;
  label: string;
  labelKey?: string;
  placeholder?: string;
  placeholderKey?: string;
  oauthOnly?: boolean;
};

const PROVIDER_RAIL_PRIORITY: readonly string[] = [
  "stella",
  "anthropic",
  "openai",
  "chatgpt",
  "meta",
  "xai",
  "openrouter",
  "github-copilot",
  "google",
  "kimi-coding",
  "zai",
];

export const compareProviderRailOrder = (
  aKey: string,
  bKey: string,
  aLabel: string,
  bLabel: string,
): number => {
  const aIndex = PROVIDER_RAIL_PRIORITY.indexOf(aKey);
  const bIndex = PROVIDER_RAIL_PRIORITY.indexOf(bKey);
  const aRank = aIndex >= 0 ? aIndex : PROVIDER_RAIL_PRIORITY.length;
  const bRank = bIndex >= 0 ? bIndex : PROVIDER_RAIL_PRIORITY.length;
  if (aRank !== bRank) return aRank - bRank;
  return aLabel.localeCompare(bLabel, undefined, { sensitivity: "base" });
};

export const LLM_PROVIDERS: readonly LlmProviderEntry[] = [
  { key: "local", label: "Local", labelKey: "settings.modelPicker.local.providerLabel", placeholderKey: "settings.modelPicker.local.noKeyNeeded" },
  { key: "anthropic", label: "Anthropic", placeholder: "sk-ant-..." },
  { key: "openai", label: "OpenAI", placeholder: "sk-..." },
  { key: "chatgpt", label: "OpenAI", placeholder: "eyJ..." },
  { key: "google", label: "Google", placeholder: "AIza..." },
  { key: "meta", label: "Meta", placeholder: "LLM|..." },
  { key: "kimi-coding", label: "Kimi (Moonshot AI)", placeholder: "sk-..." },
  { key: "zai", label: "Z.AI", placeholder: "..." },
  { key: "xai", label: "xAI", placeholder: "xai-..." },
  { key: "cerebras", label: "Cerebras", placeholder: "..." },
  { key: "openrouter", label: "OpenRouter", placeholder: "sk-or-..." },
  { key: "vercel-ai-gateway", label: "Vercel AI Gateway", placeholder: "..." },
  { key: "opencode", label: "OpenCode Zen", placeholder: "..." },
  { key: "github-copilot", label: "GitHub Copilot", oauthOnly: true },
];

export const PROVIDER_CREDENTIALS: readonly LlmProviderEntry[] = [
  ...LLM_PROVIDERS,
  { key: "fal", label: "fal", placeholder: "fal-..." },
  { key: "fireworks", label: "Fireworks", placeholder: "fw_..." },
];

export const LOCAL_MODEL_PROVIDER_KEYS = new Set(
  LLM_PROVIDERS.map((entry) => entry.key),
);

export const llmProviderPlaceholder = (
  entry: LlmProviderEntry | undefined,
): string | undefined =>
  entry?.placeholderKey ? translateNow(entry.placeholderKey) : entry?.placeholder;

export const llmProviderLabel = (entry: LlmProviderEntry): string =>
  entry.labelKey ? translateNow(entry.labelKey) : entry.label;
