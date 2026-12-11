import { reasoningEffortLadder, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { backendOrigin, getJson } from "./http";

export type ReasoningEffort = ReasoningEffortLevel;

export const REASONING_OPTIONS: ReadonlyArray<{
  id: ReasoningEffort;
  label: string;
}> = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Med" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
  { id: "max", label: "Max" },
];

export type StellaCatalogModel = {
  id: string;
  name: string;
  allowedForAudience: boolean;
  /** The levels the gateway really sends this model at (others go to the nearest); unset when unknown. */
  reasoningLevels?: ReasoningEffortLevel[];
};

export type StellaCatalog = {
  models: StellaCatalogModel[];
  agentKeys: string[];
};

export const STELLA_DEFAULT_MODEL = "stella/default";

const FALLBACK_AGENT_KEYS = ["orchestrator", "general"];

const FALLBACK_STELLA_MODELS: StellaCatalogModel[] = [
  {
    id: STELLA_DEFAULT_MODEL,
    name: "Stella Recommended",
    allowedForAudience: true,
  },
];

type CatalogApiResponse = {
  data?: Array<{
    id?: unknown;
    name?: unknown;
    provider?: unknown;
    allowedForAudience?: unknown;
    reasoningLevels?: unknown;
  }>;
  defaults?: Array<{ agentType?: unknown }>;
};

export async function fetchStellaCatalog(
  options?: { headers?: Record<string, string> },
): Promise<StellaCatalog> {
  let parsed: CatalogApiResponse;
  try {
    parsed = (await getJson("/api/stella/models", {
      ...options,
      origin: backendOrigin(),
    })) as CatalogApiResponse;
  } catch {
    return { models: FALLBACK_STELLA_MODELS, agentKeys: FALLBACK_AGENT_KEYS };
  }
  const models = (parsed.data ?? [])
    .filter((model) => model.provider === "stella")
    .map((model) => ({
      id: typeof model.id === "string" ? model.id : "",
      name: typeof model.name === "string" ? model.name : "",
      allowedForAudience: model.allowedForAudience !== false,
      ...(Array.isArray(model.reasoningLevels) ? { reasoningLevels: reasoningEffortLadder(model.reasoningLevels) } : {}),
    }))
    .filter((model) => model.id && model.name);
  const agentKeys = Array.from(
    new Set(
      (parsed.defaults ?? [])
        .map((entry) =>
          typeof entry.agentType === "string" ? entry.agentType.trim() : "",
        )
        .filter((key) => key.length > 0),
    ),
  );
  return {
    models: models.length > 0 ? models : FALLBACK_STELLA_MODELS,
    agentKeys: agentKeys.length > 0 ? agentKeys : FALLBACK_AGENT_KEYS,
  };
}

export const stellaModelLabel = (
  catalog: StellaCatalog,
  modelId: string,
): string => {
  if (!modelId || modelId === STELLA_DEFAULT_MODEL) {
    return (
      catalog.models.find((model) => model.id === STELLA_DEFAULT_MODEL)?.name ??
      "Stella"
    );
  }
  const match = catalog.models.find((model) => model.id === modelId);
  if (match) return match.name;
  const slash = modelId.lastIndexOf("/");
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
};
