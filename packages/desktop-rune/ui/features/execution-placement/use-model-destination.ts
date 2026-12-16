import { useEffect, useMemo, useState } from "react";
import { isClaudeFableModel } from "@stella/contracts/claude-plan";
import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import {
  deviceEngineSignIns,
  type DeviceEngine,
} from "@stella/contracts/execution-context";
import { useUiState } from "@/context/ui-state";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import {
  useAccountProviders,
  useCloudEngines,
} from "@/features/cloud/cloud-engines-api";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { useT } from "@/shared/i18n";
import { useChatComputerLabel, useChatComputerModels } from "./chat-computer";
import {
  conversationBrainAvailable,
  useConversationBrain,
} from "./conversation-brain";

const C = "settings.engineAccounts.claude";

const computerName = (label: string | undefined): string =>
  label?.trim().replace(/\.local$/iu, "") ?? "";

export type OtherComputer = {
  deviceId: string;
  label: string;
  signedIn: DeviceEngine[];
};

export type ModelDestination =
  | { kind: "here" }
  | {
      kind: "cloud" | "device";
      placeStart: string;
      place: string;
      signedIn: readonly DeviceEngine[] | undefined;
      antigravityModels?: readonly string[];
      openCodeModels?: readonly { id: string; name: string }[];
      accountProviders: ReadonlySet<string> | undefined;
      linked?: boolean;
      fableUsesCredits?: boolean;
    };

export function useOtherComputers(): {
  computers: OtherComputer[];
  labelOf: (deviceId: string) => string;
  signInsOf: (deviceId: string) => readonly DeviceEngine[] | undefined;
  fableUsesCreditsOn: (deviceId: string) => boolean;
  openCodeModelsOf: (deviceId: string) => readonly string[] | undefined;
  antigravityModelsOf: (deviceId: string) => readonly string[] | undefined;
} {
  const t = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const [thisDeviceId, setThisDeviceId] = useState<string | null | undefined>(undefined);
  const list = useBackendValue("devices.list", hasConnectedAccount ? {} : "skip");
  useEffect(() => {
    let live = true;
    void getDeviceIdOrNull().then((id) => {
      if (live) setThisDeviceId(id);
    });
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => {
    const devices = list?.devices ?? [];
    const find = (deviceId: string) =>
      devices.find((device) => device.deviceId === deviceId);
    const labelOf = (deviceId: string) =>
      computerName(find(deviceId)?.label) || t(`${C}.otherComputer`);
    return {
      computers:
        thisDeviceId === undefined
          ? []
          : devices
              .filter((device) => device.online && device.deviceId !== thisDeviceId)
              .map((device) => ({
                deviceId: device.deviceId,
                label: labelOf(device.deviceId),
                signedIn: deviceEngineSignIns(device.availability?.capabilities) ?? [],
              })),
      labelOf,
      signInsOf: (deviceId: string) =>
        deviceEngineSignIns(find(deviceId)?.availability?.capabilities),
      fableUsesCreditsOn: (deviceId: string) => find(deviceId)?.availability?.capabilities.includes("claude-fable-on-credits") === true,
      openCodeModelsOf: (deviceId: string) => find(deviceId)?.availability?.openCodeModels,
      antigravityModelsOf: (deviceId: string) =>
        find(deviceId)?.availability?.antigravityModels,
    };
  }, [list, t, thisDeviceId]);
}

export function useModelDestination(): {
  destination: ModelDestination;
  computers: OtherComputer[];
} {
  const t = useT();
  const isPrivate = useChatStorageMode() === "local";
  const { isCloudConversationReady } = useCloudConversationSession();
  const { hasConnectedAccount } = useAuthSessionState();
  const { state: uiState } = useUiState();
  const { computers, labelOf, signInsOf, openCodeModelsOf, antigravityModelsOf, fableUsesCreditsOn } = useOtherComputers();
  const { brain } = useConversationBrain(
    conversationBrainAvailable() &&
      !isPrivate &&
      isCloudConversationReady &&
      hasConnectedAccount
      ? uiState.conversationId
      : null,
  );
  const target = brain && !brain.here ? brain.target : undefined;
  const brainLabel = brain && !brain.here ? brain.label : undefined;
  const engines = useCloudEngines(target?.mode === "cloud");
  const providers = useAccountProviders(target !== undefined);
  const computerLabel = useChatComputerLabel();
  const computer = useChatComputerModels();
  const destination = useMemo((): ModelDestination => {
    if (computerLabel !== null) {
      const label = computerName(computerLabel) || t(`${C}.otherComputer`);
      return {
        kind: "device",
        placeStart: label,
        place: label,
        signedIn: computer?.signedIn,
        antigravityModels: computer?.antigravity,
        openCodeModels: computer?.openCode,
        accountProviders: computer ? new Set(computer.providers) : undefined,
        linked: true,
        fableUsesCredits: computer?.fableUsesCredits || (computer?.signedIn.includes("claude-code") && computer.claudeCode.length > 0 && !computer.claudeCode.some(({ id }) => isClaudeFableModel(id))),
      };
    }
    if (!target) return { kind: "here" };
    const accountProviders = providers
      ? new Set<string>(
          providers.providers
            .filter((provider) => provider.connection?.status === "ok")
            .map((provider) => provider.id),
        )
      : undefined;
    if (target.mode === "cloud") {
      const connected = engines?.connections.filter(isEngineConnectionUsable);
      const signedIn: DeviceEngine[] = [];
      if (connected?.some((row) => row.provider === "anthropic")) signedIn.push("claude-code");
      if (connected?.some((row) => row.provider === "chatgpt")) signedIn.push("chatgpt");
      return {
        kind: "cloud",
        placeStart: t(`${C}.cloudStart`),
        place: t(`${C}.cloudInline`),
        signedIn: connected ? signedIn : undefined,
        accountProviders,
      };
    }
    const label = computerName(brainLabel) || labelOf(target.deviceId);
    return {
      kind: "device",
      placeStart: label,
      place: label,
      signedIn: signInsOf(target.deviceId),
      fableUsesCredits: fableUsesCreditsOn(target.deviceId),
      antigravityModels: antigravityModelsOf(target.deviceId),
      openCodeModels: openCodeModelsOf(target.deviceId)?.map((id) => ({ id, name: id })),
      accountProviders,
    };
  }, [openCodeModelsOf, antigravityModelsOf, fableUsesCreditsOn, brainLabel, computer, computerLabel, engines, labelOf, providers, signInsOf, t, target]);
  return { destination, computers };
}

/** The Gemini models where the chat runs can use (its Google sign-in's list, as its plan allows); undefined while unknown. */
export function useDestinationAntigravityModels(): readonly string[] | undefined {
  const { destination } = useModelDestination();
  const here = useAntigravity().status;
  return destination.kind === "here" ? here?.models : destination.antigravityModels;
}

export const planOfModel = (modelId: string): DeviceEngine | undefined =>
  modelId.startsWith("claude-code/")
    ? "claude-code"
    : modelId.startsWith("codex-cli/") || modelId.startsWith("chatgpt/")
      ? "chatgpt"
      : modelId.startsWith("antigravity/")
        ? "antigravity"
        : modelId.startsWith("opencode-cli/") ? "opencode-cli" : undefined;

export const planSignedInAt = (
  destination: ModelDestination,
  plan: DeviceEngine,
): boolean | undefined =>
  destination.kind === "here" ? undefined : destination.signedIn?.includes(plan);

export const providerOnlyHere = (
  destination: ModelDestination,
  provider: string,
): boolean =>
  destination.kind !== "here" &&
  destination.accountProviders !== undefined &&
  provider !== "stella" &&
  provider !== "antigravity" &&
  provider !== "opencode-cli" &&
  !destination.accountProviders.has(provider);

export type ModelBlock = "signed-out" | "only-here" | "unavailable";

export const modelBlockedAt = (
  destination: ModelDestination,
  modelId: string,
): ModelBlock | undefined => {
  if (destination.kind === "here" || !modelId) return undefined;
  const plan = planOfModel(modelId);
  if (plan === "opencode-cli") {
    if (destination.kind === "cloud") return "only-here";
    const nativeId = modelId.slice("opencode-cli/".length);
    return destination.openCodeModels?.some(({ id }) => id === nativeId) ? undefined : "unavailable";
  }
  if (plan) return planSignedInAt(destination, plan) === false ? "signed-out" : undefined;
  const slash = modelId.indexOf("/");
  return slash > 0 && providerOnlyHere(destination, modelId.slice(0, slash))
    ? "only-here"
    : undefined;
};
