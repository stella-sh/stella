import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { P2pComputer, P2pPeers } from "@stella/contracts/p2p";
import { currentDeviceDestinations, type DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { executionDeviceBlocker, isExecutionDeviceSelectable, type DeviceExecutionBlocker } from "@/features/execution-placement/device-remote-execution";
import { AUTOMATIC_EXECUTION_TARGET, executionTargetStore, useExecutionTarget, type DesktopExecutionTarget } from "@/features/execution-placement/execution-target-store";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useOptionalUiState } from "@/context/ui-state";
import { useCloudConversationBrain } from "@/features/execution-placement/cloud-conversation-brain";
import { backendUrl } from "@/platform/backend/backend-url";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { phoneP2p } from "../../../js/p2p";
import { computerMode, useComputerMode } from "../../computer/computer-mode";

// Where the phone's Stella works, as one authority. Two separate things used to hide behind one
// "Cloud" check mark:
//
// - the ACCOUNT target: where the phone's own account chats run (`automatic`, `cloud`, or one of
//   the account's computers by backend `deviceId`). It is the desktop's execution-target store,
//   the value every account send hands the dispatcher (`use-conversation.ts` →
//   `browserExecutionSubmitArgs` → `targetMode`/`targetDeviceId`);
// - PRIVATE PAIRED mode: the phone using one computer's Stella over the paired device link, with
//   that computer's chats and no account (computer-mode.ts). Its ids are the link's peer ids,
//   never backend device ids, and it never touches the account target.
//
// The picker, its label and what the model list offers all read this, so what it says is where a
// send goes.

export type AccountTarget = DesktopExecutionTarget;

export type PhoneDestination =
  /** Not signed in and not using a paired computer: nowhere to run yet. */
  | { kind: "none" }
  | { kind: "account"; target: AccountTarget }
  | { kind: "paired"; computerId: string };

const NO_PEERS: P2pPeers = { devices: [], computers: [] };

/** The computers paired over the device link, read from its store without starting it. */
export const usePairedComputers = (): P2pComputer[] => useSyncExternalStore(phoneP2p.subscribe, phoneP2p.peers, () => NO_PEERS).computers;

export function usePhoneDestination(): PhoneDestination {
  const { hasConnectedAccount } = useAuthSessionState();
  const paired = useComputerMode();
  const target = useExecutionTarget();
  return useMemo((): PhoneDestination => {
    if (paired) return { kind: "paired", computerId: paired };
    if (!hasConnectedAccount) return { kind: "none" };
    return { kind: "account", target };
  }, [hasConnectedAccount, paired, target]);
}

export type AccountComputerStatus = "online" | DeviceExecutionBlocker;

export type AccountComputer = {
  deviceId: string;
  label?: string;
  device: DeviceDestination;
  selectable: boolean;
  status: AccountComputerStatus;
  /** Remote execution isn't on (or was declined): the phone can ask the computer for it. */
  canEnable: boolean;
};

const statusOf = (device: DeviceDestination): AccountComputerStatus => executionDeviceBlocker(device) ?? "online";

/**
 * The account's computers (`devices.list`, live), one row per current machine, online ones first.
 * A phone has no Stella device identity of its own and never appears in that list, so nothing is
 * excluded: an offline or not-yet-allowed computer is listed with its status rather than hidden.
 */
export function useAccountComputers(enabled: boolean): AccountComputer[] | undefined {
  const list = useBackendValue("devices.list", enabled ? {} : "skip");
  return useMemo(() => {
    if (!list) return undefined;
    return currentDeviceDestinations(list.devices)
      .sort((a, b) => Number(b.online) - Number(a.online))
      .map((device): AccountComputer => {
        const status = statusOf(device);
        return {
          deviceId: device.deviceId,
          ...(device.label ? { label: device.label } : {}),
          device,
          selectable: isExecutionDeviceSelectable(device),
          status,
          canEnable: device.online && (status === "notEnabled" || status === "declined"),
        };
      });
  }, [list]);
}

/** Asks the computer to let this account's chats run there (it shows its own consent prompt). */
export const enableAccountComputer = (deviceId: string) => backendClient.call("devices.setRemoteExecution", { deviceId, enabled: true });

// Where the open chat runs is one record in the cloud that every device's picker shows and moves
// (the desktop moves it from its own picker). The phone keeps its account target on that record,
// so a choice made on the desktop is what the phone shows and sends to, and a choice made here
// moves it for every device.
let moveConversationPlace: ((target: AccountTarget, label?: string) => Promise<void>) | null = null;

/** Mount once with the phone's chrome: follows the open account chat's place. */
export function usePhoneConversationPlaceSync(): void {
  const { hasConnectedAccount } = useAuthSessionState();
  const { isCloudConversationReady } = useCloudConversationSession();
  const paired = useComputerMode();
  const openConversationId = useOptionalUiState()?.state.conversationId ?? null;
  const conversationId = hasConnectedAccount && isCloudConversationReady && !paired ? openConversationId : null;
  const { move } = useCloudConversationBrain(conversationId, conversationId && backendUrl ? backendUrl : null);
  useEffect(() => {
    if (!conversationId) return;
    moveConversationPlace = move;
    return () => {
      if (moveConversationPlace === move) moveConversationPlace = null;
    };
  }, [conversationId, move]);
}

/** The actions behind the picker, each leaving the other mode as it should. */
export function useDestinationActions() {
  const chooseAccount = useCallback(async (target: AccountTarget, label?: string) => {
    // An account target is the phone's own Stella: leave a paired computer first.
    if (computerMode.current()) await computerMode.leave();
    if (moveConversationPlace) await moveConversationPlace(target, label);
    else executionTargetStore.set(target);
  }, []);
  const choosePaired = useCallback(async (computer: P2pComputer) => {
    // Only the link's own peer id goes to P2P, and the account target stays as it was for when
    // the phone comes back to its own Stella.
    await computerMode.enter(computer, null);
  }, []);
  return { chooseAccount, choosePaired };
}

/**
 * Which of the account's computers a chat that needs one (Google Antigravity runs only on a
 * computer) can reach from the current destination: none for Cloud, just the chosen one for a
 * computer, any online one for Automatic.
 */
export function computersReachableFrom(destination: PhoneDestination, devices: readonly DeviceDestination[] | undefined): DeviceDestination[] {
  if (destination.kind !== "account" || !devices) return [];
  const online = devices.filter((device) => device.online);
  const { target } = destination;
  if (target.mode === "cloud") return [];
  if (target.mode === "device") return online.filter((device) => device.deviceId === target.deviceId);
  return online;
}

export const isAutomatic = (target: AccountTarget) => target.mode === AUTOMATIC_EXECUTION_TARGET.mode;
