import { LOCAL_MODEL_PROVIDER_ID } from "../local-model.js";

export const ANSWER_ENGINES = ["stella", "claude_code", "chatgpt", "gemini", "opencode", "api_key", "local"] as const;
export type AnswerEngine = (typeof ANSWER_ENGINES)[number];

export const isAnswerEngine = (value: unknown): value is AnswerEngine =>
  typeof value === "string" && (ANSWER_ENGINES as readonly string[]).includes(value);

const ENGINE_OF_PROVIDER: Readonly<Record<string, AnswerEngine>> = {
  stella: "stella",
  "claude-code": "claude_code",
  chatgpt: "chatgpt",
  antigravity: "gemini",
  "opencode-cli": "opencode",
  [LOCAL_MODEL_PROVIDER_ID]: "local",
};

/** Which kind of AI wrote a stored reply. Notices Stella writes herself carry a `stella…` api and no AI. */
export const answerEngineOf = (message: { api?: unknown; provider?: unknown }): AnswerEngine | undefined => {
  const { api, provider } = message;
  if (typeof provider !== "string" || !provider) return undefined;
  if (typeof api === "string" && api.startsWith("stella")) return undefined;
  if (api === "claude-code") return ENGINE_OF_PROVIDER[provider] ?? "claude_code";
  return ENGINE_OF_PROVIDER[provider] ?? "api_key";
};

export const answerEngineSet = (engines: Iterable<AnswerEngine>): AnswerEngine[] => {
  const held = new Set(engines);
  return ANSWER_ENGINES.filter((engine) => held.has(engine));
};

export const isAnswerEngineSet = (value: unknown): value is AnswerEngine[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(isAnswerEngine) &&
  answerEngineSet(value).every((engine, index) => engine === value[index]) &&
  new Set(value).size === value.length;

export const formatAnswerEngines = (engines: readonly AnswerEngine[]): string => answerEngineSet(engines).join("+");

export const parseAnswerEngines = (text: string): AnswerEngine[] => answerEngineSet(text.split("+").filter(isAnswerEngine));
