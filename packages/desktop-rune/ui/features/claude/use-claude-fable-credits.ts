import { claudeFableUsesCredits } from "@stella/contracts/claude-plan";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import type { ModelDestination } from "@/features/execution-placement/use-model-destination";
import { useClaudeLocalAccounts } from "./use-claude-local-accounts";

export function useClaudeFableUsesCredits(destination: ModelDestination): boolean {
  const local = useClaudeLocalAccounts();
  const cloud = useCloudEngines(destination.kind === "cloud");
  if (destination.kind === "here") {
    return claudeFableUsesCredits(local.configs.find((config) => config.configId === local.activeConfigId));
  }
  if (destination.kind === "cloud") {
    const inUse = cloud?.claude?.places.find((place) => place.kind === "cloud")?.inUse?.accountId;
    const account = cloud?.connections.find((connection) => connection.provider === "anthropic" && connection.accountId === inUse);
    return claudeFableUsesCredits(account);
  }
  return destination.fableUsesCredits === true;
}