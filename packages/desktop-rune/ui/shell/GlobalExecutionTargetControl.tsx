import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import { useEffect, useMemo, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { useExecutionDeviceList } from "@/features/cloud/use-execution-device-list";
import { backendUrl } from "@/platform/backend/backend-client";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { AUTOMATIC_EXECUTION_TARGET, executionTargetStore, useExecutionTarget, type DesktopExecutionTarget } from "@/features/execution-placement/execution-target-store";
import { executionDeviceBlocker, isExecutionDeviceSelectable, type DeviceExecutionBlocker } from "@/features/execution-placement/device-remote-execution";
import { openConnectDialog } from "@/global/integrations/connect-action";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { platformCapabilities } from "@/platform/capabilities";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { useUiState } from "@/context/ui-state";
import { showToast } from "@/kit";
import { useT } from "@/shared/i18n";
import { chosenBrainPlace, conversationBrainAvailable, useConversationBrain } from "@/features/execution-placement/conversation-brain";
import { useCloudConversationBrain } from "@/features/execution-placement/cloud-conversation-brain";
import { Button, DropdownMenu, Icon, Icons, MenuItem, type IconData } from "../kit";
import { fontSize, look, mix, useTokens } from "../theme";

const BLOCKER_LABEL_KEYS: Record<DeviceExecutionBlocker, string> = {
  offline: "shell.executionTarget.blocker.offline",
  updating: "shell.executionTarget.blocker.updating",
  reconnecting: "shell.executionTarget.blocker.reconnecting",
  notEnabled: "shell.executionTarget.blocker.notEnabled",
  asking: "shell.executionTarget.blocker.asking",
  declined: "shell.executionTarget.blocker.declined",
  notReady: "shell.executionTarget.blocker.notReady",
};

export const CLOUD_ICON: IconData = {
  name: "topbar-models/cloud",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g>`,
};

const moveErrorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/u, "");

const FOOTER_LABEL = look(fontSize.sm, 400, { lh: 1.4 });
const NOTE_TEXT = look(fontSize.xs, 400);

const CHEVRON_UP: IconData = {
  name: "execution-target/chevron-up",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6.5 14.75 5.5-5.5 5.5 5.5"/></g>`,
};

function Trailing({ mark }: { mark?: { check: true } | { note: string } }) {
  const t = useTokens();
  if (!mark) return null;
  return "check" in mark ? <Icon icon={Icons.stella.Check} size={14} color={t.c.textBase} /> : <text {...NOTE_TEXT} color={t.c.textWeak} shrink={false} pl={8}>{mark.note}</text>;
}

export function ExecutionTargetFooter({ active, onClose }: { active: boolean; onClose: () => void }) {
  const isPrivate = useChatStorageMode() === "local";
  const palette = useTokens();
  const t = useT();
  const { isCloudConversationReady: authCloudReady } = useCloudConversationSession();
  const isCloudConversationReady = !isPrivate && authCloudReady;
  const { hasConnectedAccount } = useAuthSessionState();
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const storedTarget = useExecutionTarget();
  const movesBrain = conversationBrainAvailable();
  const { state: uiState } = useUiState();
  const brainConversationId = movesBrain && isCloudConversationReady && hasConnectedAccount ? uiState.conversationId : null;
  const { brain, moving, move } = useConversationBrain(brainConversationId);
  const brainTarget: DesktopExecutionTarget = !brain || brain.here ? AUTOMATIC_EXECUTION_TARGET : brain.target;
  const httpOrigin = isCloudConversationReady && hasConnectedAccount && backendUrl ? backendUrl : null;
  const cloudBrain = useCloudConversationBrain(uiState.conversationId, movesBrain ? null : httpOrigin);
  const running = !hasConnectedAccount ? AUTOMATIC_EXECUTION_TARGET : movesBrain ? brainTarget : storedTarget;
  const [destinations, setDestinations] = useState<DeviceDestination[] | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);

  useExecutionDeviceList({
    httpOrigin: active && isCloudConversationReady && hasConnectedAccount ? httpOrigin : null,
    onDevices: (devices) => setDestinations(devices),
  });

  useEffect(() => {
    void getDeviceIdOrNull().then(setCurrentDeviceId, () => setCurrentDeviceId(null));
  }, []);

  const { chosen, awayNote } =
    hasConnectedAccount && movesBrain
      ? chosenBrainPlace(brain, currentDeviceId, (deviceId) => destinations?.find((device) => device.deviceId === deviceId)?.label)
      : { chosen: running, awayNote: undefined };
  const target: DesktopExecutionTarget = chosen;
  const isAway = awayNote !== undefined;

  const otherDevices = useMemo(
    () => (destinations ?? []).filter((device) => device.deviceId !== currentDeviceId && (device.online || (target.mode === "device" && target.deviceId === device.deviceId))),
    [currentDeviceId, destinations, target],
  );
  const hasDeviceToEnable = otherDevices.some((device) => !device.remoteExecutionEnabled);

  useEffect(() => {
    if (!active) setMenuOpen(false);
  }, [active]);

  const choose = (next: DesktopExecutionTarget) => {
    if (!movesBrain) {
      if (!httpOrigin) {
        executionTargetStore.set(next);
        return;
      }
      const label = next.mode === "device" ? destinations?.find((device) => device.deviceId === next.deviceId)?.label : undefined;
      void cloudBrain.move(next, label).catch((error: unknown) => {
        showToast({ title: t("shell.executionTarget.moveFailed"), description: moveErrorMessage(error), variant: "error" });
      });
      return;
    }
    if (!brainConversationId) return;
    void move(next).catch((error: unknown) => {
      showToast({ title: t("shell.executionTarget.moveFailed"), description: moveErrorMessage(error), variant: "error" });
    });
  };

  if (isPrivate) return null;

  const knownDeviceLabel = (deviceId: string): string | undefined =>
    destinations?.find((device) => device.deviceId === deviceId)?.label ??
    (brain?.away?.deviceId === deviceId ? brain.away.label : undefined) ??
    (brain && !brain.here && brain.target.mode === "device" && brain.target.deviceId === deviceId ? brain.label : undefined);
  const automaticIcon = platformCapabilities.website ? Icons.stella.Globe : Icons.stella.Monitor;
  const automaticLabel = t(platformCapabilities.website ? "shell.executionTarget.automatic" : "shell.executionTarget.thisComputer");
  const triggerLabel = t("shell.executionTarget.title");
  const chosenLabel =
    target.mode === "cloud" ? t("shell.executionTarget.cloud") : target.mode === "device" ? (knownDeviceLabel(target.deviceId) ?? t("shell.executionTarget.computer")) : automaticLabel;
  const chosenIcon = target.mode === "cloud" ? CLOUD_ICON : target.mode === "device" ? Icons.stella.Monitor : automaticIcon;
  const busy = moving || cloudBrain.moving;

  return (
    <col id="execution-target-section" w="full" shrink={false} label={triggerLabel}>
      <box w="full" h={1} fill={mix(palette.c.foreground, 8, "transparent")} />
      <row w="full" pt={8} pl={4} gap={8} align="center">
        <text {...FOOTER_LABEL} color={palette.c.textWeak} grow={1} shrink minW={0} truncate>
          {triggerLabel}
        </text>
        <DropdownMenu
          id="execution-target-menu"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          side="top"
          align="end"
          sideOffset={6}
          minW={220}
          maxW={300}
          maxH={320}
          trigger={(trig) => (
            <Button id={trig.id} variant="ghost" size="sm" icon={chosenIcon} iconRight={CHEVRON_UP} label={t("shell.executionTarget.triggerLabel", { title: triggerLabel, target: chosenLabel })} expanded={trig.open} selected={trig.open} busy={busy} maxW={200} onPress={trig.toggle}>
              {chosenLabel}
            </Button>
          )}
        >
          <MenuItem id="execution-target-automatic" icon={automaticIcon} trailing={<Trailing mark={target.mode === "automatic" ? { check: true } : undefined} />} onSelect={() => choose({ mode: "automatic" })}>
            {automaticLabel}
          </MenuItem>
          <MenuItem
            id="execution-target-cloud"
            icon={CLOUD_ICON}
            label={hasConnectedAccount ? t("shell.executionTarget.cloud") : t("shell.executionTarget.cloudSignIn")}
            trailing={<Trailing mark={!hasConnectedAccount ? { note: t("common.signIn") } : target.mode === "cloud" ? { check: true } : undefined} />}
            onSelect={() => {
              if (hasConnectedAccount) {
                choose({ mode: "cloud" });
                return;
              }
              onClose();
              openSignInDialogFrom("capability");
            }}
          >
            {t("shell.executionTarget.cloud")}
          </MenuItem>
          {otherDevices.map((device) => {
            const blocker = executionDeviceBlocker(device);
            const isChosen = target.mode === "device" && target.deviceId === device.deviceId;
            const name = device.label ?? t("shell.executionTarget.computer");
            const note = isChosen && isAway ? undefined : blocker ? t(BLOCKER_LABEL_KEYS[blocker]) : undefined;
            return (
              <MenuItem
                key={device.deviceId}
                id={`execution-target-${device.deviceId}`}
                icon={Icons.stella.Monitor}
                label={note ? t("shell.executionTarget.deviceWithNote", { name, note }) : name}
                disabled={!isExecutionDeviceSelectable(device)}
                trailing={<Trailing mark={note ? { note } : isChosen ? { check: true } : undefined} />}
                onSelect={() => choose({ mode: "device", deviceId: device.deviceId })}
              >
                {name}
              </MenuItem>
            );
          })}
          {hasConnectedAccount && hasDeviceToEnable ? (
            <MenuItem
              id="execution-target-enable"
              icon={Icons.stella.Monitor}
              onSelect={() => {
                onClose();
                openConnectDialog();
              }}
            >
              {t("shell.executionTarget.enableComputer")}
            </MenuItem>
          ) : null}
          {awayNote ? (
            <box w="full" px={12} pt={6} pb={4} role="status">
              <text {...NOTE_TEXT} color={palette.c.textWeak}>{awayNote}</text>
            </box>
          ) : null}
        </DropdownMenu>
      </row>
    </col>
  );
}
