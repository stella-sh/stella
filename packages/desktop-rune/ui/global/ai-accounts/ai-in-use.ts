import { useEffect, useState } from "react";
import type { AntigravityStatus } from "@stella/contracts/antigravity";
import { DEFAULT_CODEX_MODEL, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { EngineSettings } from "@stella/contracts/backend/engines";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { DEFAULT_REASONING_EFFORT } from "@stella/contracts/reasoning-effort";
import { geminiAssistantModel } from "@/features/chat/connect-plan/route-assistant";
import { cloudEnginesApi } from "@/features/cloud/cloud-engines-api";
import { publishCloudExecutionSelection } from "@/features/cloud/cloud-execution-store";
import { cloudExecutionFromLocal } from "@/features/cloud/cloud-model-selection-mirror";
import { MODEL_PREFERENCES_CHANGED_EVENT, subscribeChatComputer } from "@/features/execution-placement/chat-computer";
import { buildModelSelectionPatch, isStellaModelId } from "@/global/settings/lib/engine-model-routing";
import { chatGptModelForAccount, engineSwitchPatch } from "@/global/settings/lib/switch-engine";
import { captureModelScope, EVERY_PROVIDER, isModelScopeCurrent, modelPreferences, readCachedModelPreferences } from "@/settings/model-preferences";
import type { AiPlan } from "./ai-sign-in-store";

export type AiInUse = AiPlan | "stella" | "other";

const aiOf = (execution: Pick<CloudExecutionSelection, "engine" | "provider">): AiInUse => {
  if (execution.engine === "anthropic") return "claude";
  if (execution.engine === "chatgpt") return "chatgpt";
  if (execution.engine === "stella") return "stella";
  return execution.provider === "antigravity" ? "gemini" : "other";
};

const aiOfPreferences = (preferences: LocalModelPreferences): AiInUse => {
  const execution = cloudExecutionFromLocal(preferences, EVERY_PROVIDER);
  return execution ? aiOf(execution) : "other";
};

/** Whose models the chat runs on now; undefined until known. */
export function useAiInUse(engines: EngineSettings | undefined): AiInUse | undefined {
  const [preferences, setPreferences] = useState<LocalModelPreferences | null>(readCachedModelPreferences);
  useEffect(() => {
    let sequence = 0;
    const load = () => {
      const mine = ++sequence;
      void modelPreferences.get().then(
        (next) => {
          if (mine === sequence && next) setPreferences(next);
        },
        () => undefined,
      );
    };
    load();
    window.addEventListener(MODEL_PREFERENCES_CHANGED_EVENT, load);
    const stop = subscribeChatComputer(load);
    return () => {
      sequence = -1;
      window.removeEventListener(MODEL_PREFERENCES_CHANGED_EVENT, load);
      stop();
    };
  }, []);
  if (preferences) return aiOfPreferences(preferences);
  const execution = engines?.selection ?? engines?.execution;
  return execution ? aiOf(execution) : undefined;
}

const patchFor = async (preferences: LocalModelPreferences, ai: AiPlan | "stella", gemini: AntigravityStatus | null): Promise<Partial<LocalModelPreferences>> => {
  if (ai === "claude") return engineSwitchPatch(preferences, "claude_code_local");
  if (ai === "chatgpt") {
    const fitted = modelPreferences.remote() ? undefined : await chatGptModelForAccount(preferences);
    return engineSwitchPatch(preferences, "codex_cli", fitted);
  }
  if (ai === "gemini") return buildModelSelectionPatch(preferences, geminiAssistantModel(gemini), { assistant: true, configurableAgentKeys: [] });
  const own = { ...preferences, ...engineSwitchPatch(preferences, "default") }.modelOverrides.orchestrator ?? "";
  return buildModelSelectionPatch(preferences, isStellaModelId(own) ? own : "", { assistant: true, configurableAgentKeys: [] });
};

const CLOUD_MODELS = { stella: "stella/default", claude: "default", chatgpt: DEFAULT_CODEX_MODEL } as const;

/** Moves the chat to another account's models, keeping the model last picked there. */
export const switchAi = async (ai: AiPlan | "stella", context: { gemini: AntigravityStatus | null; engines: EngineSettings | undefined }): Promise<void> => {
  const scope = captureModelScope();
  const preferences = await modelPreferences.get(scope);
  if (preferences) {
    if (aiOfPreferences(preferences) === ai && ai !== "chatgpt") return;
    const patch = await patchFor(preferences, ai, context.gemini);
    if (!isModelScopeCurrent(scope)) return;
    await modelPreferences.set(patch, scope);
    window.dispatchEvent(new CustomEvent(MODEL_PREFERENCES_CHANGED_EVENT));
    return;
  }
  if (ai === "gemini") return;
  const provider = ai === "claude" ? "anthropic" : ai;
  const execution = {
    engine: provider,
    provider,
    model: CLOUD_MODELS[ai],
    reasoningEffort: context.engines?.execution.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
  } as CloudExecutionSelection;
  await cloudEnginesApi.setExecution(execution);
  publishCloudExecutionSelection(execution);
};