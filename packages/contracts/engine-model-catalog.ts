import { reasoningEffortLadder, type ReasoningEffortLevel } from "./reasoning-effort.js";

export type EngineModelOption = {
  id: string;
  name: string;
  description?: string;
};

export const CLAUDE_ENGINE_MODELS: readonly EngineModelOption[] = [
  {
    id: "default",
    name: "Default",
    description: "Recommended model for your Claude account",
  },
  {
    id: "best",
    name: "Best",
    description: "Most capable model available to you",
  },
  {
    id: "fable",
    name: "Fable",
    description: "Long, hard tasks and deep autonomy",
  },
  {
    id: "opus",
    name: "Opus",
    description: "Latest Opus for complex reasoning",
  },
  {
    id: "sonnet",
    name: "Sonnet",
    description: "Latest Sonnet for everyday work",
  },
  {
    id: "haiku",
    name: "Haiku",
    description: "Fast and efficient for simple tasks",
  },
];

/**
 * The short name of each Claude Code alias, for a model pill. A computer's own catalog names an alias
 * after the model it last ran ("Haiku · Haiku 5.5"); a pill shows only the alias.
 */
export const CLAUDE_CODE_ALIAS_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  best: "Best",
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
  opusplan: "Opus Plan",
  "sonnet[1m]": "Sonnet · 1M",
  "opus[1m]": "Opus · 1M",
};

export const CHATGPT_ENGINE_MODELS: readonly EngineModelOption[] = [
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    description: "Balanced default for everyday coding",
  },
  {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    description: "Most capable for hard, long tasks",
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    description: "Fast and low-cost",
  },
];

/**
 * ChatGPT picks saved before GPT-6.2 move to their successor once (desktop
 * preferences and the account's cloud selection); a later pick of the older
 * model sticks. Raise CHATGPT_MODEL_GENERATION when adding entries.
 */
export const CHATGPT_REPLACED_MODELS: Readonly<Record<string, string>> = {
  "gpt-6.1-sol": "gpt-6.2-sol",
  "gpt-6-astra": "gpt-6.2-astra",
};

export const CHATGPT_MODEL_GENERATION = 1;

export const chatGptModelSuccessor = (id: string): string =>
  Object.hasOwn(CHATGPT_REPLACED_MODELS, id) ? CHATGPT_REPLACED_MODELS[id]! : id;

const chatGptModelKey = (id: string): string => id.trim().toLowerCase().replace(/\./gu, "-");

/**
 * The ChatGPT model to run when `wanted` may not be on the signed-in account's
 * plan: `wanted` when the account lists it (or nothing is known), else the
 * first of Stella's ChatGPT models the account lists, else the first model it
 * lists. ChatGPT's plans differ (Free and Go get GPT-6 Luna only; GPT-6.2
 * models are off by default in Enterprise and Edu workspaces), and a model the
 * account lacks fails every turn.
 */
export const fitChatGptModel = (wanted: string, listed: readonly { id: string }[]): string => {
  if (listed.length === 0) return wanted;
  const byKey = new Map(listed.map((model) => [chatGptModelKey(model.id), model.id]));
  if (byKey.has(chatGptModelKey(wanted))) return wanted;
  for (const option of CHATGPT_ENGINE_MODELS) {
    const id = byKey.get(chatGptModelKey(option.id));
    if (id) return id;
  }
  return listed[0]!.id;
};

export const ANTIGRAVITY_MODEL_IDS: readonly string[] = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
];

/** Google removes these from Antigravity on 2026-11-30. */
const ANTIGRAVITY_REPLACED_MODELS: Readonly<Record<string, string>> = {
  "gemini-4-argon": "gemini-4-neon",
  "gemini-3.8-flash": "gemini-4-hydrogen",
};

const ANTIGRAVITY_MODEL_NOTES: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Most capable",
  "gemini-4-hydrogen": "Fast",
};

const MAX_ANTIGRAVITY_MODELS = 12;
const ANTIGRAVITY_MODEL_ID = /^gemini-[a-z0-9][a-z0-9.-]{0,47}$/u;

export const antigravityModelBase = (id: string): string =>
  id.replace(/-(?:minimal|low|medium|high|xhigh|max)$/u, "");

export const antigravityModelsOf = (reported: unknown): string[] =>
  Array.isArray(reported)
    ? [
        ...new Set(
          reported
            .filter((id): id is string => typeof id === "string")
            .map(antigravityModelBase)
            .filter(
              (id) =>
                ANTIGRAVITY_MODEL_ID.test(id) &&
                !id.includes("orchestrator") &&
                !Object.hasOwn(ANTIGRAVITY_REPLACED_MODELS, id),
            ),
        ),
      ].slice(0, MAX_ANTIGRAVITY_MODELS)
    : [];

const MAX_ANTIGRAVITY_REPORTED = 64;
const ANTIGRAVITY_TIER = /-(minimal|low|medium|high|xhigh|max)$/u;

/**
 * Antigravity's models as `agy` reports them, each thinking tier its own id
 * (`gemini-4-neon-xhigh`). Kept whole so the tiers a model has can be read
 * back; `antigravityModelsOf` still gives the models without tiers.
 */
export const antigravityReportedOf = (reported: unknown): string[] =>
  Array.isArray(reported)
    ? [
        ...new Set(
          reported.filter(
            (id): id is string =>
              typeof id === "string" && antigravityModelsOf([id]).length === 1,
          ),
        ),
      ].slice(0, MAX_ANTIGRAVITY_REPORTED)
    : [];

/**
 * The thinking levels `agy` offers for `model`, in ladder order: undefined
 * when the report doesn't name the model (any level may run), empty when it
 * names it without tiers (the level changes nothing).
 */
export const antigravityModelLevels = (
  reported: readonly string[] | undefined,
  model: string,
): ReasoningEffortLevel[] | undefined => {
  const base = antigravityModelBase(antigravityModelInUse(model, reported));
  const ids = antigravityReportedOf(reported).filter((id) => antigravityModelBase(id) === base);
  if (ids.length === 0) return undefined;
  return reasoningEffortLadder(ids.map((id) => ANTIGRAVITY_TIER.exec(id)?.[1]));
};

export const antigravityModelName = (id: string): string =>
  id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

export const antigravityModelOptions = (reported?: readonly string[]): EngineModelOption[] => {
  const listed = antigravityModelsOf(reported);
  return (listed.length > 0 ? listed : ANTIGRAVITY_MODEL_IDS).map((id) => ({
    id,
    name: antigravityModelName(id),
    ...(ANTIGRAVITY_MODEL_NOTES[id] ? { description: ANTIGRAVITY_MODEL_NOTES[id] } : {}),
  }));
};

export const antigravityModelRemoved = (model: string): boolean =>
  Object.hasOwn(ANTIGRAVITY_REPLACED_MODELS, antigravityModelBase(model));

export const antigravityModelInUse = (model: string, reported?: readonly string[]): string => {
  const base = antigravityModelBase(model);
  const successor = antigravityModelRemoved(model)
    ? ANTIGRAVITY_REPLACED_MODELS[base]!
    : model;
  const listed = antigravityModelsOf(reported);
  return listed.length === 0 || listed.includes(antigravityModelBase(successor))
    ? successor
    : listed[0]!;
};

const ANTIGRAVITY_REF = "antigravity/";

export const currentModelReference = (reference: string): string =>
  reference.startsWith(ANTIGRAVITY_REF)
    ? `${ANTIGRAVITY_REF}${antigravityModelInUse(reference.slice(ANTIGRAVITY_REF.length))}`
    : reference;

export type EngineModelCatalog = {
  claude: EngineModelOption[];
  chatgpt: EngineModelOption[];
};

export const ENGINE_MODEL_CATALOG: EngineModelCatalog = {
  claude: [...CLAUDE_ENGINE_MODELS],
  chatgpt: [...CHATGPT_ENGINE_MODELS],
};
