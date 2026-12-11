import { AGENT_IDS } from "./agent-constants";
import {
  type ManagedGatewayProvider,
  type ManagedProtocol,
} from "./managed-gateway";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";
import { effectiveContextWindow } from "@stella/contracts/model-context";
export type {
  ManagedGatewayProvider,
  ManagedProtocol,
} from "./managed-gateway";
export type { ManagedModelAudience } from "@stella/contracts/gateway/capability";

type JSONValue =
  | string
  | number
  | boolean
  | null
  | JSONValue[]
  | { [key: string]: JSONValue };

export type ModelConfig = {
  model: string;
  fallback?: string;
  managedGatewayProvider?: ManagedGatewayProvider;
  fallbackManagedGatewayProvider?: ManagedGatewayProvider;
  api?: ManagedProtocol;
  temperature?: number;
  maxOutputTokens?: number;
  serviceTier?: string;
  fallbackServiceTier?: string;
  providerOptions?: Record<string, Record<string, JSONValue>>;
  fallbackProviderOptions?: Record<string, Record<string, JSONValue>>;
  /** OpenRouter endpoints for this config, in place of the model's default routing. */
  openRouterRouting?: OpenRouterProviderRouting;
};

export const getManagedReasoningEffort = (
  config: ModelConfig,
): string | undefined => {
  const effort = config.providerOptions?.openai?.reasoningEffort;
  return typeof effort === "string" && effort.trim()
    ? effort.trim()
    : undefined;
};

export const MODEL_MODES = [
  "standard",
  "priority",
  "light",
  "builder",
  "designer",
  "vision",
  "max",
] as const;

export type ModelMode = (typeof MODEL_MODES)[number];

type RoutedModelConfig = Omit<
  ModelConfig,
  | "fallback"
  | "fallbackManagedGatewayProvider"
  | "fallbackServiceTier"
  | "fallbackProviderOptions"
>;

type ModeConfig = RoutedModelConfig & {
  fallbackConfig?: RoutedModelConfig;
};

const clone = <T>(value: T): T => structuredClone(value);

export const DEEPSEEK_V4_FLASH_FIREWORKS_MODEL =
  "accounts/fireworks/models/deepseek-v4-flash-0731";
export const DEEPSEEK_V4_FLASH_DIRECT_MODEL = "deepseek/deepseek-v4-flash";
export const DEEPSEEK_V4_1_FLASH_MODEL = "deepseek/deepseek-v4.1-flash";
/** Same ceiling as Muse Ember, so a request's hold against the allowance stays as small. */
export const DEEPSEEK_V4_1_FLASH_MAX_OUTPUT_TOKENS = 131_072;

/**
 * DeepSeek V4.1 Flash's 2026-10-17 release, which OpenRouter lists apart from the
 * original V4.1 Flash. Stella keeps one id for DeepSeek (`deepseek/deepseek-v4.1-flash`,
 * the one saved in settings and conversations) and sends this one upstream.
 */
export const DEEPSEEK_V4_1_FLASH_1017_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/**
 * FP8 1017 endpoints only (FP4 hosts drift from the reference), tried in order
 * and never beyond, so one host's 429s or outage moves the request to the next
 * instead of failing it. Prompt caching is per endpoint, so a conversation leaves
 * the first only when it refuses. Per million input/output/cached (2026-12-03):
 * DeepInfra $0.098/$0.294/$0.00294 first (on dev's cached Stella turns as quick as
 * inference.net and under half its cost), inference.net $0.08/$0.635/$0.008,
 * Morph $0.059/$0.52/$0.005, then DeepSeek's own full-precision API
 * ($0.15/$0.60/$0.003) as the last resort.
 */
export const DEEPSEEK_V4_1_FLASH_OPENROUTER_PROVIDERS = [
  "deepinfra/fp8",
  "inference-net/fp8",
  "morph/fp8",
  "deepseek",
] as const;

export const DEEPSEEK_V4_1_FLASH_PROVIDER_OPTIONS = {
  openai: { reasoningEffort: "low" },
  gateway: {
    order: [...DEEPSEEK_V4_1_FLASH_OPENROUTER_PROVIDERS],
    only: [...DEEPSEEK_V4_1_FLASH_OPENROUTER_PROVIDERS],
    allow_fallbacks: false,
  },
};

/**
 * Stella's own model on Free's chat and every plan's tasks until 2026-12-04 (too slow; now only
 * picked by name), at low effort:
 * building the same App (2026-12-03) took 45 min and $0.18 at low against
 * 83 min and $0.44 at high, graded 8.5 and 9 of 10. DeepSeek runs medium as high.
 */
const DEEPSEEK_V4_FLASH_MODEL_CONFIG: ModeConfig = {
  model: DEEPSEEK_V4_1_FLASH_MODEL,
  managedGatewayProvider: "openrouter",
  api: "openai-completions",
  temperature: 1.0,
  maxOutputTokens: DEEPSEEK_V4_1_FLASH_MAX_OUTPUT_TOKENS,
  providerOptions: DEEPSEEK_V4_1_FLASH_PROVIDER_OPTIONS,
};

export const GPT_6_LUNA_MODEL = "openai/gpt-6-luna";
export const GPT_6_LUNA_MAX_OUTPUT_TOKENS = 128_000;

const GPT_6_LUNA_MODEL_CONFIG: ModeConfig = {
  model: GPT_6_LUNA_MODEL,
  managedGatewayProvider: "openrouter",
  api: "openai-completions",
  maxOutputTokens: GPT_6_LUNA_MAX_OUTPUT_TOKENS,
  providerOptions: { openai: { reasoningEffort: "high" } },
};

export const MUSE_EMBER_MODEL = "meta/muse-ember";
export const MUSE_EMBER_MAX_OUTPUT_TOKENS = 131_072;

/**
 * OpenRouter endpoints by tag, tried in order and never beyond: Google Vertex
 * has no cache-write surcharge (Meta's own endpoint adds $0.125/M), with the
 * same $0.10 input, $0.004 cached input and $0.50 output per million.
 */
export const MUSE_EMBER_OPENROUTER_PROVIDERS = ["google-vertex/global", "meta"] as const;

/**
 * Stella's own model (Starter AI, Free, signed out or in, and every plan's tasks) since
 * 2026-12-05, at high effort (Rahul). Google Vertex through OpenRouter first; neither Vertex nor
 * Meta's own Ember endpoint trains on what is sent. Fallbacks, in order: Standard Spark, then
 * GPT-6 Luna (`STELLA_PICKED_MODEL_FALLBACKS`).
 */
const MUSE_EMBER_MODEL_CONFIG: ModeConfig = {
  model: MUSE_EMBER_MODEL,
  managedGatewayProvider: "openrouter",
  api: "openai-completions",
  maxOutputTokens: MUSE_EMBER_MAX_OUTPUT_TOKENS,
  providerOptions: { openai: { reasoningEffort: "high" } },
};

export const MUSE_SPARK_1_3_CONTRIBUTOR_MODEL = "meta/muse-spark-1.3-contributor";
/** Room for high effort and a long answer; at $0.20/M output a full hold is ~1.3 cents. */
export const MUSE_SPARK_1_3_CONTRIBUTOR_MAX_OUTPUT_TOKENS = 65_536;

/**
 * OpenRouter serves the Contributor model only from Meta's endpoint (on OpenRouter's own Meta
 * account, so its own rate limit), at the same $0.10 input, $0.002 cached input, $0.20 output.
 */
export const MUSE_SPARK_1_3_CONTRIBUTOR_OPENROUTER_PROVIDERS = ["meta"] as const;

/**
 * Contributor mode: Meta may train on what is sent. Stella's model for signed-out trials on
 * 2026-12-04 only; no route runs it now (`MODELS_THAT_TRAIN`), and it stays priced so that
 * day's usage still resolves.
 */
const MUSE_SPARK_1_3_CONTRIBUTOR_MODEL_CONFIG: ModeConfig = {
  model: MUSE_SPARK_1_3_CONTRIBUTOR_MODEL,
  managedGatewayProvider: "meta",
  api: "openai-completions",
  maxOutputTokens: MUSE_SPARK_1_3_CONTRIBUTOR_MAX_OUTPUT_TOKENS,
  providerOptions: { openai: { reasoningEffort: "high" } },
};

/**
 * Output room each effort needs on Muse Spark 1.3 and Muse Ember (which reasons less still),
 * in place of the general table (which assumes
 * thinking may fill 24,576 at high). On Stella's steps Spark reasons a few hundred to ~2,000
 * tokens at high (dev 2026-12-04), so a small capability near the end of an allowance still runs
 * it at high. A reply that does run out of room is retried at low by the client. Contributor
 * offers up to xhigh (no max).
 */
export const MUSE_EFFORT_MIN_OUTPUT_TOKENS = {
  low: 0,
  medium: 2_048,
  high: 6_144,
  xhigh: 24_576,
  max: 49_152,
} as const;

/** Muse Spark 1.3 in Standard mode (Meta doesn't train on it), $1.25/$0.15 cached/$4.25. */
export const MUSE_SPARK_1_3_MODEL = "meta/muse-spark-1.3";
/** Google Vertex first (other infrastructure than Meta's), then OpenRouter's Meta endpoint. */
export const MUSE_SPARK_1_3_OPENROUTER_PROVIDERS = ["google-vertex/global", "meta"] as const;
const MUSE_SPARK_1_3_MODEL_CONFIG: ModeConfig = {
  model: MUSE_SPARK_1_3_MODEL,
  managedGatewayProvider: "meta",
  api: "openai-completions",
  maxOutputTokens: MUSE_SPARK_1_3_CONTRIBUTOR_MAX_OUTPUT_TOKENS,
  providerOptions: { openai: { reasoningEffort: "high" } },
};

/** Models whose provider may train on what is sent. The gateway never runs them. */
export const MODELS_THAT_TRAIN: ReadonlySet<string> = new Set([MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]);

/** What runs in place of a model that trains: Muse Ember, then Standard Spark, then GPT-6 Luna. */
export const STELLA_NON_TRAINING_MODEL_CONFIG: ModelConfig = structuredClone(MUSE_EMBER_MODEL_CONFIG);

export const GPT_6_1_TERRA_MODEL = "openai/gpt-6.1-terra";
export const GPT_6_1_TERRA_MAX_OUTPUT_TOKENS = 128_000;

/**
 * OpenAI's own endpoint, then Azure; never Vertex or the flex/fast tiers.
 * Prompt caching is per endpoint, so one conversation stays on one of them.
 */
export const GPT_6_1_TERRA_OPENROUTER_PROVIDERS = ["openai", "azure"] as const;

/**
 * Low, the plans' chosen trade: on dev's main-chat set (2026-11-30) a Terra
 * turn cost ~0.8¢ at low vs ~1.2¢ at medium or high, reasoning ~9 tokens a call
 * instead of 40-90, and answered faster (median 2.7 s a call vs 3.6-4.1 s);
 * graded answers were a little weaker on the hardest asks (3.8 of 5 vs 4.2-4.6).
 */
export const GPT_6_1_TERRA_PROVIDER_OPTIONS = { openai: { reasoningEffort: "low" } };

const GPT_6_1_TERRA_MODEL_CONFIG: ModeConfig = {
  model: GPT_6_1_TERRA_MODEL,
  managedGatewayProvider: "openrouter",
  api: "openai-completions",
  maxOutputTokens: GPT_6_1_TERRA_MAX_OUTPUT_TOKENS,
  providerOptions: GPT_6_1_TERRA_PROVIDER_OPTIONS,
};

export type OpenRouterProviderRouting = {
  order?: readonly string[];
  only?: readonly string[];
  allow_fallbacks: boolean;
};

/**
 * Exactly these endpoints, in this order. `order` with fallbacks off still lets
 * OpenRouter reach the account's unlisted private endpoints once the list is
 * spent; `only` closes that.
 */
const pinnedOpenRouterEndpoints = (
  endpoints: readonly string[],
): OpenRouterProviderRouting => ({ order: endpoints, only: endpoints, allow_fallbacks: false });

/** OpenRouter's `provider` routing object, sent with every managed request for these models. */
export const MANAGED_MODEL_OPENROUTER_ROUTING: Readonly<Record<string, OpenRouterProviderRouting>> = {
  [DEEPSEEK_V4_1_FLASH_MODEL]: pinnedOpenRouterEndpoints(DEEPSEEK_V4_1_FLASH_OPENROUTER_PROVIDERS),
  [MUSE_EMBER_MODEL]: pinnedOpenRouterEndpoints(MUSE_EMBER_OPENROUTER_PROVIDERS),
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: pinnedOpenRouterEndpoints(MUSE_SPARK_1_3_CONTRIBUTOR_OPENROUTER_PROVIDERS),
  [MUSE_SPARK_1_3_MODEL]: pinnedOpenRouterEndpoints(MUSE_SPARK_1_3_OPENROUTER_PROVIDERS),
  [GPT_6_1_TERRA_MODEL]: pinnedOpenRouterEndpoints(GPT_6_1_TERRA_OPENROUTER_PROVIDERS),
};

/**
 * Another provider serving the same model at the same price, tried in order when the model's
 * own provider still refuses (429, a passing 5xx, or no connection) after the gateway's
 * retries. `longContext` is a provider billing a whole request at `multiplier` times its
 * listed price once the request's input passes `aboveInputTokens`.
 */
export type ManagedModelFallback = {
  provider: ManagedGatewayProvider;
  longContext?: { aboveInputTokens: number; multiplier: number };
};

/** The model's id on Meta's own Model API, which names versions where OpenRouter doesn't. */
export const META_NATIVE_MODEL_IDS: Readonly<Record<string, string>> = {
  [MUSE_EMBER_MODEL]: "muse-ember-1.0",
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: "muse-spark-1.3-contributor",
  [MUSE_SPARK_1_3_MODEL]: "muse-spark-1.3",
};

/** The model OpenRouter is asked for, where it differs from Stella's id for it. */
export const OPENROUTER_NATIVE_MODEL_IDS: Readonly<Record<string, string>> = {
  [DEEPSEEK_V4_1_FLASH_MODEL]: DEEPSEEK_V4_1_FLASH_1017_MODEL,
};

export const MANAGED_MODEL_FALLBACKS: Readonly<Record<string, readonly ManagedModelFallback[]>> = {
  // Meta's Model API: $0.10 input, $0.004 cached input, $0.50 output per million, no
  // cache-write charge, 3x for a request over 200K input. Its own team rate limit.
  [MUSE_EMBER_MODEL]: [
    { provider: "meta", longContext: { aboveInputTokens: 200_000, multiplier: 3 } },
  ],
  // Meta's own API first (the config's provider); OpenRouter's endpoints when it still refuses.
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: [{ provider: "openrouter" }],
  [MUSE_SPARK_1_3_MODEL]: [{ provider: "openrouter" }],
};

/**
 * When Stella picked the model (stella/default or a mode, never a model the user chose), these
 * answer in order, silently, once every host of the picked model refused or failed. Each is
 * charged at the picked model's tariff, so an outage never costs the user more.
 */
export const STELLA_PICKED_MODEL_FALLBACKS: Readonly<Record<string, readonly ModelConfig[]>> = {
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: [MUSE_EMBER_MODEL_CONFIG, GPT_6_LUNA_MODEL_CONFIG],
  [MUSE_EMBER_MODEL]: [MUSE_SPARK_1_3_MODEL_CONFIG, GPT_6_LUNA_MODEL_CONFIG],
  [MUSE_SPARK_1_3_MODEL]: [MUSE_EMBER_MODEL_CONFIG, GPT_6_LUNA_MODEL_CONFIG],
  [GPT_6_1_TERRA_MODEL]: [MUSE_EMBER_MODEL_CONFIG, MUSE_SPARK_1_3_MODEL_CONFIG, GPT_6_LUNA_MODEL_CONFIG],
  [GPT_6_LUNA_MODEL]: [MUSE_EMBER_MODEL_CONFIG],
};

export const MANAGED_MODEL_GATEWAY_OVERRIDES: Readonly<
  Record<string, ManagedGatewayProvider>
> = {
  [DEEPSEEK_V4_1_FLASH_MODEL]: "openrouter",
  [GPT_6_LUNA_MODEL]: "openrouter",
  [MUSE_EMBER_MODEL]: "openrouter",
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: "meta",
  [MUSE_SPARK_1_3_MODEL]: "meta",
  [GPT_6_1_TERRA_MODEL]: "openrouter",
};

export const MANAGED_MODEL_API_OVERRIDES: Readonly<
  Record<string, ManagedProtocol>
> = {
  [DEEPSEEK_V4_1_FLASH_MODEL]: "openai-completions",
  [GPT_6_LUNA_MODEL]: "openai-completions",
  [MUSE_EMBER_MODEL]: "openai-completions",
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: "openai-completions",
  [MUSE_SPARK_1_3_MODEL]: "openai-completions",
  [GPT_6_1_TERRA_MODEL]: "openai-completions",
};

export const GEMINI_3_1_FLASH_LITE_MODEL = "google/gemini-3.1-flash-lite";

const GEMINI_3_1_FLASH_LITE_IMAGE_DESCRIPTION_CONFIG: ModelConfig = {
  model: GEMINI_3_1_FLASH_LITE_MODEL,
  managedGatewayProvider: "openrouter",
  api: "openai-completions",
  maxOutputTokens: 4096,
};

export const GEMINI_3_8_FLASH_OFFLINE_RESPONDER_MODEL =
  "google/gemini-3.8-flash";

const GEMINI_3_8_FLASH_OFFLINE_RESPONDER_CONFIG: ModelConfig = {
  model: GEMINI_3_8_FLASH_OFFLINE_RESPONDER_MODEL,
  managedGatewayProvider: "openrouter",
  maxOutputTokens: 65_536,
  providerOptions: {
    openai: {
      reasoningEffort: "low",
    },
  },
};

/**
 * DeepSeek's endpoints serve at least 1,040,000 of the model's 1,048,576
 * (inference.net's limit). GPT-6 Luna serves 1,050,000, but OpenAI
 * bills prompts above 272K at a higher tier; Muse Ember serves 1,048,576 and
 * bills above 200K at 3x. pi compacts before any request whose estimated input
 * passes the window less its 16,384-token reserve, so orchestrators and tasks
 * hand off before the higher tier. Verified 2026-10-11 against OpenAI, Google
 * and OpenRouter; Muse Ember 2026-11-29.
 */
export const MANAGED_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  [MUSE_EMBER_MODEL]: effectiveContextWindow(MUSE_EMBER_MODEL, 1_048_576),
  // No long-context premium on Muse Spark (Meta bills every size alike).
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: effectiveContextWindow(MUSE_SPARK_1_3_CONTRIBUTOR_MODEL, 1_048_576),
  [MUSE_SPARK_1_3_MODEL]: effectiveContextWindow(MUSE_SPARK_1_3_MODEL, 1_048_576),
  [GPT_6_LUNA_MODEL]: effectiveContextWindow(GPT_6_LUNA_MODEL, 1_050_000),
  [GPT_6_1_TERRA_MODEL]: effectiveContextWindow(GPT_6_1_TERRA_MODEL, 1_050_000),
  [DEEPSEEK_V4_1_FLASH_MODEL]: 1_040_000,
  [GEMINI_3_8_FLASH_OFFLINE_RESPONDER_MODEL]: 1_048_576,
  [GEMINI_3_1_FLASH_LITE_MODEL]: 1_048_576,
};

/**
 * Provider options a model keeps when picked explicitly, so a picked model runs
 * at its own configured effort instead of the role default's model's.
 */
export const MANAGED_MODEL_PROVIDER_OPTIONS: Readonly<
  Record<string, NonNullable<ModeConfig["providerOptions"]>>
> = {
  [DEEPSEEK_V4_1_FLASH_MODEL]: DEEPSEEK_V4_FLASH_MODEL_CONFIG.providerOptions!,
  [GPT_6_1_TERRA_MODEL]: GPT_6_1_TERRA_MODEL_CONFIG.providerOptions!,
  [MUSE_EMBER_MODEL]: MUSE_EMBER_MODEL_CONFIG.providerOptions!,
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: MUSE_SPARK_1_3_CONTRIBUTOR_MODEL_CONFIG.providerOptions!,
  [MUSE_SPARK_1_3_MODEL]: MUSE_SPARK_1_3_MODEL_CONFIG.providerOptions!,
  [GPT_6_LUNA_MODEL]: GPT_6_LUNA_MODEL_CONFIG.providerOptions!,
};

/** Models whose efforts need other output room than `REASONING_EFFORT_MIN_OUTPUT_TOKENS`. */
export const MANAGED_MODEL_EFFORT_MIN_OUTPUT_TOKENS: Readonly<
  Record<string, Readonly<Record<"low" | "medium" | "high" | "xhigh" | "max", number>>>
> = {
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: MUSE_EFFORT_MIN_OUTPUT_TOKENS,
  [MUSE_SPARK_1_3_MODEL]: MUSE_EFFORT_MIN_OUTPUT_TOKENS,
  [MUSE_EMBER_MODEL]: MUSE_EFFORT_MIN_OUTPUT_TOKENS,
};

export const MANAGED_MODEL_MAX_OUTPUT_TOKENS: Readonly<Record<string, number>> = {
  [MUSE_EMBER_MODEL]: MUSE_EMBER_MAX_OUTPUT_TOKENS,
  [MUSE_SPARK_1_3_CONTRIBUTOR_MODEL]: MUSE_SPARK_1_3_CONTRIBUTOR_MAX_OUTPUT_TOKENS,
  [MUSE_SPARK_1_3_MODEL]: MUSE_SPARK_1_3_CONTRIBUTOR_MAX_OUTPUT_TOKENS,
  [GPT_6_LUNA_MODEL]: GPT_6_LUNA_MAX_OUTPUT_TOKENS,
  [GPT_6_1_TERRA_MODEL]: GPT_6_1_TERRA_MAX_OUTPUT_TOKENS,
  [DEEPSEEK_V4_1_FLASH_MODEL]: DEEPSEEK_V4_1_FLASH_MAX_OUTPUT_TOKENS,
  [GEMINI_3_8_FLASH_OFFLINE_RESPONDER_MODEL]: 65_536,
};

const INTERNAL_MODEL_CONFIGS = {
  image_description: GEMINI_3_1_FLASH_LITE_IMAGE_DESCRIPTION_CONFIG,
  offline_responder: GEMINI_3_8_FLASH_OFFLINE_RESPONDER_CONFIG,
} as const satisfies Record<string, ModelConfig>;

type InternalModelConfigKey = keyof typeof INTERNAL_MODEL_CONFIGS;
type TaskModelSelection = ModelMode | InternalModelConfigKey;

const BASE_MODE_CONFIGS: Record<ModelMode, ModeConfig> = {
  standard: MUSE_EMBER_MODEL_CONFIG,
  priority: MUSE_EMBER_MODEL_CONFIG,
  light: MUSE_EMBER_MODEL_CONFIG,
  builder: MUSE_EMBER_MODEL_CONFIG,
  designer: MUSE_EMBER_MODEL_CONFIG,
  vision: MUSE_EMBER_MODEL_CONFIG,
  max: MUSE_EMBER_MODEL_CONFIG,
};

/**
 * Paid plans' smarter model is the "standard" mode. "light" stays Muse Ember
 * everywhere: Starter AI and Free run on it, every plan's tasks run on it, and
 * paid plans start new conversations on it near a limit.
 */
const PAID_MODE_OVERRIDES: Partial<Record<ModelMode, ModeConfig>> = {
  standard: GPT_6_1_TERRA_MODEL_CONFIG,
};

const AUDIENCE_MODE_OVERRIDES: Record<
  ManagedModelAudience,
  Partial<Record<ModelMode, ModeConfig>>
> = {
  free: {},
  plus: PAID_MODE_OVERRIDES,
  pro: PAID_MODE_OVERRIDES,
  max: PAID_MODE_OVERRIDES,
};

/**
 * The main chat and the tasks it starts, per plan: Free on Muse Spark for both;
 * Plus, Pro and Max with a Terra main chat over Muse Spark tasks, the plans
 * differing only in how much use they include.
 */
const AUDIENCE_AGENT_MODE_OVERRIDES: Partial<
  Record<ManagedModelAudience, Partial<Record<string, TaskModelSelection>>>
> = {
  free: { [AGENT_IDS.ORCHESTRATOR]: "light", [AGENT_IDS.GENERAL]: "light" },
  plus: { [AGENT_IDS.ORCHESTRATOR]: "standard", [AGENT_IDS.GENERAL]: "light" },
  pro: { [AGENT_IDS.ORCHESTRATOR]: "standard", [AGENT_IDS.GENERAL]: "light" },
  max: { [AGENT_IDS.ORCHESTRATOR]: "standard", [AGENT_IDS.GENERAL]: "light" },
};

/** The model a plan's conversation falls back to near a limit (and Free's). */
export const LIGHTER_MODEL_MODE: ModelMode = "light";

export const canOverrideStellaModel = (
  audience: ManagedModelAudience,
): boolean => audience !== "free";

const UNPAID_MODEL_AUDIENCES = new Set<ManagedModelAudience>(["free"]);

export const isPaidManagedAudience = (
  audience: ManagedModelAudience,
): boolean => !UNPAID_MODEL_AUDIENCES.has(audience);

const PAID_ONLY_STELLA_MODE_IDS: ReadonlySet<string> = new Set<string>([
  "stella/max",
]);

const PRO_ALLOWED_STELLA_MODEL_IDS: ReadonlySet<string> = new Set<string>([
  "stella/light",
  `stella/${DEEPSEEK_V4_FLASH_FIREWORKS_MODEL}`,
  `stella/${DEEPSEEK_V4_FLASH_DIRECT_MODEL}`,
  `stella/${DEEPSEEK_V4_1_FLASH_1017_MODEL}`,
  `stella/${DEEPSEEK_V4_1_FLASH_MODEL}`,
  `stella/${GPT_6_LUNA_MODEL}`,
  `stella/${MUSE_EMBER_MODEL}`,
  `stella/${MUSE_SPARK_1_3_MODEL}`,
  `stella/${GPT_6_1_TERRA_MODEL}`,
]);

export const resolveManagedModelRouteAlias = (model: string): string =>
  model === DEEPSEEK_V4_FLASH_FIREWORKS_MODEL ||
  model === DEEPSEEK_V4_FLASH_DIRECT_MODEL ||
  model === DEEPSEEK_V4_1_FLASH_1017_MODEL
    ? DEEPSEEK_V4_FLASH_MODEL_CONFIG.model
    : model;

export const isStellaModelAllowedForAudience = (
  modelId: string,
  audience: ManagedModelAudience,
): boolean => {
  if (!canOverrideStellaModel(audience)) {
    return modelId === "stella/default" || modelId === "stella/light";
  }
  if (!PRO_ALLOWED_STELLA_MODEL_IDS.has(modelId)) {
    return false;
  }
  if (PAID_ONLY_STELLA_MODE_IDS.has(modelId)) {
    return isPaidManagedAudience(audience);
  }
  return true;
};

export const LOCKED_AGENT_TYPES: ReadonlySet<string> = new Set<string>([
  "chronicle",
  AGENT_IDS.OFFLINE_RESPONDER,
  "image_description",
]);

export const TASK_MODEL_SELECTIONS: Record<string, TaskModelSelection> = {
  [AGENT_IDS.OFFLINE_RESPONDER]: "offline_responder",
  [AGENT_IDS.ORCHESTRATOR]: "light",
  [AGENT_IDS.GENERAL]: "light",
  [AGENT_IDS.INSTALL_UPDATE]: "light",
  [AGENT_IDS.STORE]: "light",

  schedule: "light",
  synthesis: "light",
  welcome: "light",
  asset_metadata: "light",
  chronicle: "light",
  image_description: "image_description",
  html_finish: "light",
  // Ask Stella on stella.sh: requests name Muse Ember (contracts/site-guide.ts); this is the fallback mode.
  site_guide: "light",
};

const buildResolvedModeConfig = (
  mode: ModelMode,
  rawModeCatalog: Record<ModelMode, ModeConfig>,
): ModelConfig => {
  const config = rawModeCatalog[mode];
  return buildResolvedConfig(config);
};

const buildResolvedConfig = (config: ModeConfig): ModelConfig => {
  const fallbackConfig = config.fallbackConfig;

  return {
    model: config.model,
    fallback: fallbackConfig?.model,
    managedGatewayProvider: config.managedGatewayProvider,
    fallbackManagedGatewayProvider: fallbackConfig?.managedGatewayProvider,
    api: config.api,
    temperature: config.temperature,
    maxOutputTokens: config.maxOutputTokens,
    serviceTier: config.serviceTier,
    fallbackServiceTier: fallbackConfig?.serviceTier,
    ...(config.openRouterRouting ? { openRouterRouting: clone(config.openRouterRouting) } : {}),
    providerOptions: config.providerOptions
      ? clone(config.providerOptions)
      : undefined,
    fallbackProviderOptions: fallbackConfig?.providerOptions
      ? clone(fallbackConfig.providerOptions)
      : undefined,
  };
};

const buildAudienceRawModeCatalog = (
  audience: ManagedModelAudience,
): Record<ModelMode, ModeConfig> => {
  const rawModeCatalog = {} as Record<ModelMode, ModeConfig>;

  for (const mode of MODEL_MODES) {
    rawModeCatalog[mode] =
      AUDIENCE_MODE_OVERRIDES[audience][mode] ?? clone(BASE_MODE_CONFIGS[mode]);
  }

  return rawModeCatalog;
};

const buildAudienceModeCatalog = (
  audience: ManagedModelAudience,
): Record<ModelMode, ModelConfig> => {
  const rawModeCatalog = buildAudienceRawModeCatalog(audience);
  const resolvedModeCatalog = {} as Record<ModelMode, ModelConfig>;
  for (const mode of MODEL_MODES) {
    resolvedModeCatalog[mode] = buildResolvedModeConfig(mode, rawModeCatalog);
  }

  return resolvedModeCatalog;
};

const buildAudienceAgentCatalog = (
  audience: ManagedModelAudience,
  modeCatalog: Record<ModelMode, ModelConfig>,
): Record<string, ModelConfig> => {
  const taskCatalog: Record<string, ModelConfig> = {};
  const audienceModeOverrides = AUDIENCE_AGENT_MODE_OVERRIDES[audience] ?? {};

  for (const [agentType, defaultSelection] of Object.entries(
    TASK_MODEL_SELECTIONS,
  )) {
    const selection = audienceModeOverrides[agentType] ?? defaultSelection;
    taskCatalog[agentType] = isModelMode(selection)
      ? clone(modeCatalog[selection])
      : clone(INTERNAL_MODEL_CONFIGS[selection]);
  }

  return taskCatalog;
};

const AUDIENCE_MODE_CONFIGS: Record<
  ManagedModelAudience,
  Record<ModelMode, ModelConfig>
> = {
  free: buildAudienceModeCatalog("free"),
  plus: buildAudienceModeCatalog("plus"),
  pro: buildAudienceModeCatalog("pro"),
  max: buildAudienceModeCatalog("max"),
};

export const AUDIENCE_AGENT_MODELS: Record<
  ManagedModelAudience,
  Record<string, ModelConfig>
> = {
  free: buildAudienceAgentCatalog("free", AUDIENCE_MODE_CONFIGS.free),
  plus: buildAudienceAgentCatalog("plus", AUDIENCE_MODE_CONFIGS.plus),
  pro: buildAudienceAgentCatalog("pro", AUDIENCE_MODE_CONFIGS.pro),
  max: buildAudienceAgentCatalog("max", AUDIENCE_MODE_CONFIGS.max),
};

export const AGENT_MODELS = AUDIENCE_AGENT_MODELS.free;
export const DEFAULT_MODEL = AGENT_MODELS[AGENT_IDS.OFFLINE_RESPONDER];

export function getModeConfig(
  mode: ModelMode,
  audience: ManagedModelAudience = "free",
): ModelConfig {
  const config = AUDIENCE_MODE_CONFIGS[audience]?.[mode];
  if (!config) throw new Error(`No model mode config for mode: ${mode}`);
  return config;
}

export function getModelConfig(
  agentType: string,
  audience: ManagedModelAudience = "free",
): ModelConfig {
  const config =
    AUDIENCE_AGENT_MODELS[audience]?.[agentType] ?? AGENT_MODELS[agentType];
  if (!config) throw new Error(`No model config for agent type: ${agentType}`);
  return config;
}

export function isModelMode(value: string): value is ModelMode {
  return Object.prototype.hasOwnProperty.call(BASE_MODE_CONFIGS, value);
}

/** Listed though no mode runs them: still pickable by name, and conversations already on them keep them. */
export const ADDITIONAL_MANAGED_MODEL_IDS = [
  GPT_6_1_TERRA_MODEL,
  MUSE_EMBER_MODEL,
  MUSE_SPARK_1_3_MODEL,
  DEEPSEEK_V4_1_FLASH_MODEL,
] as const;

export function listManagedModelIds(): string[] {
  const modelIds = new Set<string>();

  const append = (value?: string) => {
    const trimmed = value?.trim();
    if (trimmed) {
      modelIds.add(trimmed);
    }
  };

  append(DEFAULT_MODEL.model);
  append(DEFAULT_MODEL.fallback);

  for (const modeCatalog of Object.values(AUDIENCE_MODE_CONFIGS)) {
    for (const config of Object.values(modeCatalog)) {
      append(config.model);
      append(config.fallback);
    }
  }

  for (const configMap of Object.values(AUDIENCE_AGENT_MODELS)) {
    for (const config of Object.values(configMap)) {
      append(config.model);
      append(config.fallback);
    }
  }

  for (const modelId of ADDITIONAL_MANAGED_MODEL_IDS) {
    append(modelId);
  }

  return Array.from(modelIds).sort();
}
