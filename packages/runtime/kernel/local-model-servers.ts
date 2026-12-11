import type { Api, Model } from "@earendil-works/pi-ai";
import {
  DEFAULT_LOCAL_MODEL_BASE_URL,
  LOCAL_MODEL_PROVIDER_ID,
  LOCAL_MODEL_SERVERS,
  isLocalEmbeddingModel,
  localModelId,
} from "@stella/contracts/local-model";

export const createLocalOpenAICompatibleModel = (
  modelId: string,
  baseUrl = DEFAULT_LOCAL_MODEL_BASE_URL,
  name = modelId,
): Model<"openai-completions"> => ({
  id: modelId,
  name,
  api: "openai-completions",
  provider: LOCAL_MODEL_PROVIDER_ID,
  baseUrl,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsUsageInStreaming: false,
    maxTokensField: "max_tokens",
    supportsStrictMode: false,
    supportsLongCacheRetention: false,
  },
});

const PROBE_TIMEOUT_MS = 1_500;

const listServerModels = async (baseUrl: string): Promise<string[]> => {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(body?.data)) return [];
    return body.data
      .map((entry) => (typeof entry?.id === "string" ? entry.id.trim() : ""))
      .filter((id) => id && !isLocalEmbeddingModel(id));
  } catch {
    return [];
  }
};

export const discoverLocalModels = async (): Promise<Model<Api>[]> => {
  const lists = await Promise.all(
    LOCAL_MODEL_SERVERS.map(async (server) => ({
      server,
      models: await listServerModels(server.baseUrl),
    })),
  );
  return lists.flatMap(({ server, models }) =>
    // Ollama answers to "llama3.2" for "llama3.2:latest"; the short name is the one people know.
    [...new Set(server.baseUrl === DEFAULT_LOCAL_MODEL_BASE_URL ? models.map((model) => model.replace(/:latest$/, "")) : models)].map((model) =>
      createLocalOpenAICompatibleModel(
        localModelId(server.baseUrl, model),
        server.baseUrl,
        server.baseUrl === DEFAULT_LOCAL_MODEL_BASE_URL ? model : `${model} (${server.name})`,
      ),
    ),
  );
};
