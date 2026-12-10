import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useComputerMode } from "../../computer/computer-mode";
import { useAccountComputers, usePairedComputers } from "../chat-settings/destination";
import { openChatSettingsPage } from "../nav";

// Whether the phone has an AI to run a chat on: a computer (paired, or one of the account's,
// which runs on the AI it has), Stella's own models (a legacy plan, or a backend from before they
// were retired), or the account's own: a ChatGPT plan, a Claude plan where the cloud can run it,
// or a provider key. null while that is still being read.

export type PhoneAi = {
  ready: boolean | null;
  /** The account can run Claude Code in the cloud (Stella Cloud or a legacy plan). */
  cloudContainers: boolean;
  /** Stella's own hosted models: false only when the backend says the account has none. */
  hostedModels: boolean;
  hasComputer: boolean;
};

export function usePhoneAi(enabled = true): PhoneAi {
  const { hasConnectedAccount: signedIn } = useAuthSessionState();
  const paired = useComputerMode();
  const pairedComputers = usePairedComputers();
  const account = enabled && signedIn && paired === null;
  const accountComputers = useAccountComputers(account);
  const billing = useBackendValue("billing.status", account ? {} : "skip");
  const engines = useCloudEngines(account);
  const providers = useBackendValue("providers.get", account ? {} : "skip");

  const hasComputer = paired !== null || pairedComputers.length > 0 || (accountComputers?.length ?? 0) > 0;
  const cloudContainers = Boolean(billing?.cloudSandbox?.enabled);
  const hostedModels = billing ? billing.hostedModels !== false : true;
  if (!enabled) return { ready: null, cloudContainers, hostedModels, hasComputer };
  if (hasComputer) return { ready: true, cloudContainers, hostedModels, hasComputer };
  if (!signedIn) return { ready: false, cloudContainers, hostedModels, hasComputer };
  if (billing === undefined) return { ready: null, cloudContainers, hostedModels, hasComputer };
  if (billing.hostedModels !== false) return { ready: true, cloudContainers, hostedModels, hasComputer };
  const usable = (engines?.connections ?? []).filter(isEngineConnectionUsable);
  const plan = usable.some((row) => row.provider === "chatgpt" || (row.provider === "anthropic" && cloudContainers));
  const key = (providers?.providers ?? []).some((provider) => provider.id !== "stella" && provider.id !== "chatgpt" && provider.connection?.status === "ok");
  if (plan || key) return { ready: true, cloudContainers, hostedModels, hasComputer };
  if (engines === undefined || providers === undefined) return { ready: null, cloudContainers, hostedModels, hasComputer };
  return { ready: false, cloudContainers, hostedModels, hasComputer };
}


/** Opens the connect card (the chat settings drawer's Connect page). */
export const openConnectAi = (): void => {
  openChatSettingsPage("connect");
};
