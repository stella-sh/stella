import { memo } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useT } from "@/shared/i18n";
import { useAppSourceState, useAutoUpdate, useAutoUpdateAvailable, versionOffer } from "@/features/app-source/app-source-store";
import { addOffer, useAppSourceAction } from "@/features/app-source/AppSourceCards";
import { contextMenu } from "../chat/context-menu";
import { IconButton, Icons } from "../kit";

export const ShellTopBarUpdatePill = memo(function ShellTopBarUpdatePill() {
  const t = useT();
  const { conversation } = useChatRuntime();
  const state = useAppSourceState();
  const auto = useAutoUpdate();
  const canAutoUpdate = useAutoUpdateAvailable();
  const { pending, run } = useAppSourceAction();
  const offer = state ? versionOffer(state) : null;
  // The top bar is a shortcut for a finished update that needs a click, not a progress indicator.
  if (!state || !offer || offer.byItself || offer.conflicts || (state.autoUpdate && offer.autoPending)) return null;
  if (state.preparing || state.merging || state.busy || state.heldForRecording || state.heldForReply) return null;
  if (pending !== null || conversation.isStreaming) return null;
  if (state.waiting.some((entry) => entry.adding || (entry.kind === "draft" && entry.taskRunning))) return null;
  // Git can mark a merge ready before its task finishes. Version offers carry the task ID, not taskRunning.
  if (offer.agentId && conversation.tasks.some((task) => task.id === offer.agentId && task.status === "running")) return null;

  return (
    <IconButton
      id="topbar-update-pill"
      slot="topbar.capsule"
      slotVariant="window"
      variant="glass"
      size="lg"
      icon={Icons.stella.Download}
      label={t("shell.appSource.update")}
      title={t("shell.appSource.updateAvailable")}
      titleSide="bottom"
      noWindowDrag
      onPress={() => void run(offer.key, () => addOffer(offer))}
      onContextMenu={
        canAutoUpdate
          ? contextMenu(() => [
              [
                {
                  label: t("shell.appSource.autoUpdate.label"),
                  checked: auto.on,
                  run: () => auto.set(!auto.on),
                },
              ],
            ])
          : undefined
      }
    />
  );
});
