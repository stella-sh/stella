import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { fitChatGptModel } from "@stella/contracts/engine-model-catalog";
import {
  buildEngineRoutingPatch,
  buildEngineTransitionReasoningPatch,
  DEFAULT_CHATGPT_MODEL,
  type ModelPickerEngine,
} from "./engine-model-routing";

export const engineSwitchPatch = (
  preferences: LocalModelPreferences,
  engine: ModelPickerEngine,
  modelId?: string,
): Partial<LocalModelPreferences> => ({
  ...buildEngineRoutingPatch(preferences, engine, modelId),
  ...buildEngineTransitionReasoningPatch(preferences, engine),
});

export const chatGptModelForAccount = async (preferences: LocalModelPreferences): Promise<string | undefined> => {
  const wanted = preferences.codexModel || DEFAULT_CHATGPT_MODEL;
  const listed = await window.desktop?.system
    ?.listChatGptModels?.()
    .then((result) => (result.source === "account" ? result.models : []))
    .catch(() => []);
  const fitted = fitChatGptModel(wanted, listed ?? []);
  return fitted === wanted ? undefined : fitted;
};

export const switchEngine = async (engine: ModelPickerEngine): Promise<boolean> => {
  const system = window.desktop?.system;
  const preferences = await system?.getLocalModelPreferences?.();
  if (!system?.setLocalModelPreferences || !preferences) return false;
  const modelId = engine === "codex_cli" ? await chatGptModelForAccount(preferences) : undefined;
  if (preferences.agentRuntimeEngine === engine && !modelId) return true;
  await system.setLocalModelPreferences(engineSwitchPatch(preferences, engine, modelId));
  window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
  return true;
};
