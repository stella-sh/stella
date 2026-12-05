export const LOCAL_MODEL_PROVIDER_ID = "local";
export const DEFAULT_LOCAL_MODEL_BASE_URL = "http://127.0.0.1:11434/v1";

export const LOCAL_MODEL_UNREACHABLE_MARK = "[local-model/unreachable]";
export const LOCAL_MODEL_MISSING_MARK = "[local-model/missing]";

export type LocalModelServer = { name: string; baseUrl: string };

export const LOCAL_MODEL_SERVERS: readonly LocalModelServer[] = [
  { name: "Ollama", baseUrl: DEFAULT_LOCAL_MODEL_BASE_URL },
  { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { name: "Jan", baseUrl: "http://127.0.0.1:1337/v1" },
  { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { name: "vLLM", baseUrl: "http://127.0.0.1:8000/v1" },
];

const normalizedBaseUrl = (baseUrl: string): string => baseUrl.trim().replace(/\/+$/, "");

export const localModelServerName = (baseUrl: string): string | null =>
  LOCAL_MODEL_SERVERS.find((server) => normalizedBaseUrl(server.baseUrl) === normalizedBaseUrl(baseUrl))?.name ?? null;

export const localModelServerAddress = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
};

export const localModelId = (baseUrl: string, model: string): string =>
  normalizedBaseUrl(baseUrl) === normalizedBaseUrl(DEFAULT_LOCAL_MODEL_BASE_URL)
    ? model
    : `${encodeURIComponent(normalizedBaseUrl(baseUrl))}/${model}`;

const UNREACHABLE_PATTERN =
  /econnrefused|connection refused|unable to connect|connection error|fetch failed|failed to fetch|enotfound|ehostunreach|enetunreach|eaddrnotavail|socket hang up/i;
const MISSING_PATTERN = /model[^\n]{0,120}?(?:not found|does not exist|not loaded|no such)|model_not_found|not_found_error|no models? (?:are )?loaded/i;

export const describeLocalModelFailure = (
  raw: string | undefined,
  target: { baseUrl: string; model: string },
): string | null => {
  const text = raw?.trim() ?? "";
  if (!text || text.startsWith(LOCAL_MODEL_UNREACHABLE_MARK) || text.startsWith(LOCAL_MODEL_MISSING_MARK)) return null;
  const address = localModelServerAddress(target.baseUrl);
  const server = localModelServerName(target.baseUrl);
  if (UNREACHABLE_PATTERN.test(text)) {
    const app = server ?? "the app that runs your model";
    return `${LOCAL_MODEL_UNREACHABLE_MARK} Nothing is answering at ${address}, where Stella expects your local model server. Open ${app} and send again, or pick another model in Models.`;
  }
  if (/\b404\b/.test(text) || MISSING_PATTERN.test(text)) {
    const fix =
      server === "Ollama"
        ? `Download it with \`ollama pull ${target.model}\``
        : server === "LM Studio"
          ? "Download and load it in LM Studio"
          : "Download or load it in your model app";
    return `${LOCAL_MODEL_MISSING_MARK} Your local model server at ${address} doesn't have the model “${target.model}”. ${fix}, or pick one of your installed models in Models.`;
  }
  return null;
};

export const isLocalEmbeddingModel = (name: string): boolean => /embed/i.test(name);
