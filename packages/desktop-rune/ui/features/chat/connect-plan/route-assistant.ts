import type { AntigravityStatus } from "@stella/contracts/antigravity";
import { ANTIGRAVITY_MODEL_IDS, antigravityModelInUse } from "@stella/contracts/engine-model-catalog";
import {
  buildEngineRoutingPatch,
  buildEngineTransitionReasoningPatch,
  isStellaModelId,
} from "@/global/settings/lib/engine-model-routing";
import { ASSISTANT_AGENT_KEYS } from "@/global/settings/lib/provider-default-models";
import { fetchLocalModelPreferences, seedLocalModelPreferences } from "./use-connect-plan-pill";

/** The model a Gemini plan runs the assistant on: the newest Antigravity model this computer has. */
export const geminiAssistantModel = (status: AntigravityStatus | null | undefined): string =>
  `antigravity/${antigravityModelInUse(ANTIGRAVITY_MODEL_IDS[0]!, status?.models)}`;

/** Routes the assistant to `model`, or back to Stella's own models when `model` is null. */
export const routeAssistantToModel = async (model: string | null): Promise<boolean> => {
  const system = window.desktop?.system;
  const preferences = await system?.getLocalModelPreferences?.();
  if (!system?.setLocalModelPreferences || !preferences) return false;
  const enginePatch =
    preferences.agentRuntimeEngine === "default"
      ? {}
      : {
          ...buildEngineRoutingPatch(preferences, "default"),
          ...buildEngineTransitionReasoningPatch(preferences, "default"),
        };
  const modelOverrides = {
    ...(enginePatch.modelOverrides ?? preferences.modelOverrides ?? {}),
  };
  for (const key of ASSISTANT_AGENT_KEYS) {
    if (model !== null) modelOverrides[key] = model;
    else if (!isStellaModelId(modelOverrides[key] ?? "")) delete modelOverrides[key];
  }
  const updated = await system.setLocalModelPreferences({ ...enginePatch, modelOverrides });
  if (updated) seedLocalModelPreferences(updated);
  else void fetchLocalModelPreferences(true);
  window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
  return true;
};
