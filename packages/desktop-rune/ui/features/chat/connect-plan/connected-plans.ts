import { useMemo } from "react";
import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useAntigravity } from "@/features/antigravity/use-antigravity";

export type PlanId = "claude" | "chatgpt" | "gemini";
export type ConnectedPlans = Record<PlanId, boolean>;

type EngineConnection = Parameters<typeof isEngineConnectionUsable>[0];

export type ConnectedPlanSources = {
  claudeLocal: { available: boolean; signedIn: boolean };
  chatgpt: { available: boolean; usable: boolean };
  antigravity: { status: { signedIn?: boolean } | null };
  connections: readonly EngineConnection[];
};

/** Which AI subscriptions this computer (or, where it has no local sign-in, the account) can run on. */
export function connectedPlans({ claudeLocal, chatgpt, antigravity, connections }: ConnectedPlanSources): ConnectedPlans {
  return {
    claude: claudeLocal.available
      ? claudeLocal.signedIn
      : connections.some((row) => row.provider === "anthropic" && isEngineConnectionUsable(row)),
    chatgpt: chatgpt.available
      ? chatgpt.usable
      : connections.some((row) => row.provider === "chatgpt" && isEngineConnectionUsable(row)),
    gemini: Boolean(antigravity.status?.signedIn),
  };
}

export const connectedPlanCount = (plans: ConnectedPlans) => Number(plans.claude) + Number(plans.chatgpt) + Number(plans.gemini);

export function useConnectedPlans(): ConnectedPlans {
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(isAuthenticated);
  const claudeLocal = useClaudeLocalAccounts();
  const chatgpt = useChatGptProfiles();
  const antigravity = useAntigravity();
  const connections = engines?.connections;
  const claude = claudeLocal.available ? claudeLocal.signedIn : null;
  const gpt = chatgpt.available ? chatgpt.usable : null;
  const gemini = Boolean(antigravity.status?.signedIn);
  return useMemo(
    () =>
      connectedPlans({
        claudeLocal: { available: claude !== null, signedIn: claude === true },
        chatgpt: { available: gpt !== null, usable: gpt === true },
        antigravity: { status: { signedIn: gemini } },
        connections: connections ?? [],
      }),
    [claude, gpt, gemini, connections],
  );
}
