import { useEffect, useMemo, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { useUiState } from "@/context/ui-state";
import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import { useExecutionDeviceList } from "@/features/cloud/use-execution-device-list";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { showToast } from "@/kit";
import { backendClient, backendUrl } from "@/platform/backend/backend-client";
import { platformCapabilities } from "@/platform/capabilities";
import { getDeviceIdOrNull, peekDeviceId } from "@/platform/desktop/device-id";
import { uiState } from "@/platform/ui-state";
import { useT } from "@/shared/i18n";
import { useCloudConversationBrain } from "./cloud-conversation-brain";
import { chosenBrainPlace, conversationBrainAvailable, useConversationBrain } from "./conversation-brain";
import { executionDeviceBlocker, type DeviceExecutionBlocker } from "./device-remote-execution";
import { AUTOMATIC_EXECUTION_TARGET, executionTargetStore, useExecutionTarget, type DesktopExecutionTarget } from "./execution-target-store";
import { cancelMoveWhenAllowed, moveWhenAllowed } from "./move-when-allowed";

const OTHER_COMPUTERS_KEY = "stella:other-computers-listed";

const BLOCKER_KEYS: Record<Exclude<DeviceExecutionBlocker, "notEnabled" | "declined">, string> = {
  offline: "shell.executionTarget.blocker.offline",
  updating: "shell.executionTarget.blocker.updating",
  reconnecting: "shell.executionTarget.blocker.reconnecting",
  asking: "shell.executionTarget.blocker.asking",
  notReady: "shell.executionTarget.blocker.notReady",
};

export type OtherWorkplace = {
  id: string;
  name: string;
  note?: string;
  /** Unset while the computer can't take work. */
  action?: "move" | "turn-on";
};

const cleanName = (label: string | undefined): string | undefined => label?.trim().replace(/\.local$/iu, "") || undefined;

const errorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/u, "");

const listedLastTime = (): number => Math.min(6, Math.max(0, Number(uiState.getItem(OTHER_COMPUTERS_KEY)) || 0));

/** Where this chat's Stella works, and the one place that moves it. */
export function useWorkplace() {
  const t = useT();
  const isPrivate = useChatStorageMode() === "local";
  const { isCloudConversationReady } = useCloudConversationSession();
  const { hasConnectedAccount } = useAuthSessionState();
  const { conversationId } = useUiState().state;
  const storedTarget = useExecutionTarget();
  const movesBrain = conversationBrainAvailable();
  const connected = hasConnectedAccount && !isPrivate;
  const ready = connected && isCloudConversationReady;
  const httpOrigin = ready && backendUrl ? backendUrl : null;
  const { brain, move } = useConversationBrain(movesBrain && ready ? conversationId : null);
  const cloudBrain = useCloudConversationBrain(conversationId, movesBrain ? null : httpOrigin);
  const [devices, setDevices] = useState<DeviceDestination[] | undefined>(() => (connected ? backendClient.peek("devices.list", {})?.value.devices : undefined));
  const [hereId, setHereId] = useState<string | null | undefined>(peekDeviceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const [reserved] = useState(listedLastTime);

  useExecutionDeviceList({ httpOrigin, onDevices: setDevices });

  useEffect(() => {
    let live = true;
    void getDeviceIdOrNull().then((id) => live && setHereId(id));
    return () => {
      live = false;
    };
  }, []);

  const labelOf = (deviceId: string): string | undefined =>
    cleanName(
      devices?.find((device) => device.deviceId === deviceId)?.label ??
        (brain?.away?.deviceId === deviceId ? brain.away.label : undefined) ??
        (brain && !brain.here && brain.target.mode === "device" && brain.target.deviceId === deviceId ? brain.label : undefined),
    );

  const { chosen: target, awayNote }: { chosen: DesktopExecutionTarget; awayNote?: string } = !connected
    ? { chosen: AUTOMATIC_EXECUTION_TARGET }
    : movesBrain
      ? chosenBrainPlace(brain, hereId ?? null, labelOf)
      : { chosen: storedTarget };
  const chosenId = target.mode === "device" ? target.deviceId : null;

  const listed = useMemo(
    () => (hereId === undefined ? undefined : devices?.filter((device) => device.deviceId !== hereId && (device.online || device.deviceId === chosenId || seen.has(device.deviceId)))),
    [chosenId, devices, hereId, seen],
  );
  const listedIds = listed?.map((device) => device.deviceId).join(" ");
  useEffect(() => {
    if (!connected || listedIds === undefined) return;
    const ids = listedIds ? listedIds.split(" ") : [];
    uiState.setItem(OTHER_COMPUTERS_KEY, String(ids.length));
    setSeen((before) => (ids.every((id) => before.has(id)) ? before : new Set([...before, ...ids])));
  }, [connected, listedIds]);

  const here = {
    name: platformCapabilities.website ? t("shell.executionTarget.automatic") : ((hereId && labelOf(hereId)) || t("shell.executionTarget.thisComputer")),
  };

  const others: OtherWorkplace[] = (connected ? (listed ?? []) : []).map((device) => {
    const blocker = executionDeviceBlocker(device);
    const name = cleanName(device.label) ?? t("shell.executionTarget.computer");
    if (blocker === "notEnabled" || blocker === "declined") return { id: device.deviceId, name, note: t("shell.executionTarget.turnOn"), action: "turn-on" };
    const away = device.deviceId === chosenId && awayNote !== undefined;
    return { id: device.deviceId, name, note: blocker && !away ? t(BLOCKER_KEYS[blocker]) : undefined, action: blocker ? undefined : "move" };
  });

  const choose = async (next: DesktopExecutionTarget): Promise<void> => {
    cancelMoveWhenAllowed();
    if (movesBrain && !ready) return;
    setBusy(next.mode === "device" ? next.deviceId : next.mode);
    try {
      if (movesBrain) await move(next);
      else if (httpOrigin) await cloudBrain.move(next, next.mode === "device" ? labelOf(next.deviceId) : undefined);
      else executionTargetStore.set(next);
    } catch (error) {
      showToast({ title: t("shell.executionTarget.moveFailed"), description: errorMessage(error), variant: "error" });
    } finally {
      setBusy(null);
    }
  };

  const turnOn = async ({ id, name }: OtherWorkplace): Promise<void> => {
    setBusy(id);
    try {
      const { remoteExecution } = await backendClient.call("devices.setRemoteExecution", { deviceId: id, enabled: true });
      if (remoteExecution === "asking") showToast({ description: t("devices.nearby.waiting", { name }) });
      moveWhenAllowed(id, {
        onAllowed: () => void choose({ mode: "device", deviceId: id }),
        onDeclined: () => showToast({ title: t("shell.executionTarget.moveFailed"), description: t("devices.nearby.denied", { name }), variant: "error" }),
      });
    } catch {
      showToast({ description: t("settings.executionDevices.errors.update"), variant: "error" });
    } finally {
      setBusy(null);
    }
  };

  return {
    hasConnectedAccount,
    known: connected && (!movesBrain || brain !== undefined),
    target,
    awayNote,
    here,
    others,
    /** Rows to hold open while the computers load. */
    loadingRows: connected && listed === undefined ? reserved : 0,
    busy,
    choose,
    turnOn,
    labelOf,
  };
}