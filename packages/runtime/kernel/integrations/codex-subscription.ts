import {
  DEFAULT_CODEX_MODEL,
} from "@stella/contracts/agent-engine";
import {
  parseReasoningEffortLevel,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import { loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences.js";

type CodexReasoningEffort = "none" | ReasoningEffortLevel;

export const CODEX_LIGHT_MODEL = "gpt-6-luna";

const normalizeCodexReasoningEffort = (
  value: unknown,
): CodexReasoningEffort | undefined =>
  value === "none" ? "none" : parseReasoningEffortLevel(value);

export const getCodexSubscriptionPreferences = (
  stellaDataDir?: string,
  stellaModel?: string,
  modelOverride?: string,
): {
  model: string;
  reasoningEffort?: CodexReasoningEffort;
} => {
  const prefs = stellaDataDir ? loadLocalPreferences(stellaDataDir) : null;
  const lightDefault =
    stellaModel?.trim() === "stella/light" ? CODEX_LIGHT_MODEL : undefined;
  const preferredModel = prefs?.codexModel;
  const userSelectedModel =
    prefs?.codexModelExplicit === true && preferredModel
      ? preferredModel
      : undefined;
  const model =
    modelOverride?.trim() ||
    process.env.STELLA_CODEX_MODEL?.trim() ||
    userSelectedModel ||
    lightDefault ||
    preferredModel ||
    DEFAULT_CODEX_MODEL;
  const envReasoning = normalizeCodexReasoningEffort(
    process.env.STELLA_CODEX_REASONING_EFFORT?.trim(),
  );
  const reasoningEffort = envReasoning ?? prefs?.codexReasoningEffort;
  return {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
};
