import type { ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { resolveStellaModelConfigForSelection, toStellaModelId } from "./aliases";
import { resolveManagedGatewayProvider } from "./managed-gateway";
import { managedReasoningLevels } from "./request-shaping";

/**
 * The levels the gateway really sends a Stella model at (`applyManagedReasoningEffort`
 * maps any other level to the nearest of these). Empty when the model takes no
 * effort, so a picked level changes nothing.
 */
export const stellaModelReasoningLevels = (upstreamModel: string): ReasoningEffortLevel[] => {
  const { config } = resolveStellaModelConfigForSelection(toStellaModelId(upstreamModel), "general", "pro");
  const provider = resolveManagedGatewayProvider({
    model: config.model,
    configuredProvider: config.managedGatewayProvider,
  });
  return [...(managedReasoningLevels(provider, config.model) ?? [])];
};
