import { memo } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useT } from "@/shared/i18n";
import { appSourceApi, offersUpdate, useAppSourceState, useAutoUpdate, useAutoUpdateAvailable, versionOffer } from "@/features/app-source/app-source-store";
import { addOffer, useAppSourceAction, useWaitsForText } from "@/features/app-source/AppSourceCards";
import { contextMenu } from "../chat/context-menu";
import { IconButton, Icons } from "../kit";

const IDLE_KEY = "update-idle";

export const ShellTopBarUpdatePill = memo(function ShellTopBarUpdatePill() {
  const t = useT();
  const { conversation } = useChatRuntime();
  const state = useAppSourceState();
  const auto = useAutoUpdate();
  const canAutoUpdate = useAutoUpdateAvailable();
  const { pending, run } = useAppSourceAction();
  const waiting = useWaitsForText();
  const offer = state ? versionOffer(state) : null;
  if (!state) return null;
  // An update that waits for nobody to be at the computer is the user's to put in now, whatever else is going on.
  const idle = state.awaitsApproval || (state.autoUpdate && state.awaitsIdle === true);
  const updating = pending === IDLE_KEY;
  if (!idle && !updating) {
    // The top bar is a shortcut for a finished update that needs a click, not a progress indicator.
    if (!offer || offer.conflicts || !offersUpdate(state, offer)) return null;
    if (state.preparing || state.merging || state.busy || state.heldFor) return null;
    if (pending !== null || conversation.isStreaming) return null;
    if (state.waiting.some((entry) => entry.adding || (entry.kind === "draft" && entry.taskRunning))) return null;
    // Git can mark a merge ready before its task finishes. Version offers carry the task ID, not taskRunning.
    if (offer.agentId && conversation.tasks.some((task) => task.id === offer.agentId && task.status === "running")) return null;
  }

  return (
    <IconButton
      id="topbar-update-pill"
      slot="topbar.capsule"
      slotVariant="window"
      variant="glass"
      size="lg"
      icon={Icons.stella.Download}
      label={t("shell.appSource.update")}
      title={updating ? (waiting ?? t("shell.appSource.updating")) : idle && !state.awaitsApproval ? t("shell.appSource.whenIdle") : t("shell.appSource.updateAvailable")}
      disabled={pending !== null}
      titleSide="bottom"
      noWindowDrag
      onPress={() => {
        const api = appSourceApi();
        if (idle && api) void run(IDLE_KEY, () => api.applyIdle());
        else if (offer) void run(offer.key, () => addOffer(offer));
      }}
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
