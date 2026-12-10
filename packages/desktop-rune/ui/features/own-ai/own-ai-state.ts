import { hostedModelsNow, useHostedModels } from "@/global/billing/hosted-models";
import {
  getCachedLocalModelPreferences,
  useOnStellaModel,
} from "@/features/chat/connect-plan/use-connect-plan-pill";
import { isStellaModelId } from "@/global/settings/lib/engine-model-routing";
import { isSelfHostedServer, useSelfHostedServer } from "@/platform/backend/server-discovery";

/**
 * True when the chat would run on Stella's own model but the account has none: Stella runs on the user's own AI and
 * nothing is connected yet. False while that isn't known, so nothing is blocked on a slow billing answer (the backend
 * still refuses, and that refusal shows the same card).
 */
export function useNeedsOwnAi(): boolean {
  const selfHosted = useSelfHostedServer();
  const hosted = useHostedModels();
  const onStella = useOnStellaModel(!selfHosted);
  return !selfHosted && hosted === false && onStella;
}

export const needsOwnAiNow = (): boolean => {
  if (isSelfHostedServer() || hostedModelsNow() !== false) return false;
  const preferences = getCachedLocalModelPreferences();
  if (!preferences.loaded || !preferences.value) return false;
  return (
    (preferences.value.agentRuntimeEngine ?? "default") === "default" &&
    isStellaModelId(preferences.value.modelOverrides?.orchestrator ?? "")
  );
};