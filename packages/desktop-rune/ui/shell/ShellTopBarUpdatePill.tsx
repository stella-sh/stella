import { memo } from "react";
import { useT } from "@/shared/i18n";
import { useAppSourceState, useAutoUpdate, useAutoUpdateAvailable, versionOffer } from "@/features/app-source/app-source-store";
import { addOffer, useAppSourceAction } from "@/features/app-source/AppSourceCards";
import { contextMenu } from "../chat/context-menu";
import { IconButton, Icons } from "../kit";

export const ShellTopBarUpdatePill = memo(function ShellTopBarUpdatePill() {
  const t = useT();
  const state = useAppSourceState();
  const auto = useAutoUpdate();
  const canAutoUpdate = useAutoUpdateAvailable();
  const { pending, run } = useAppSourceAction();
  const offer = state ? versionOffer(state) : null;
  // The top bar is a shortcut for a finished update that needs a click, not a progress indicator.
  if (!state || !offer || offer.byItself || offer.conflicts || (state.autoUpdate && offer.autoPending)) return null;
  if (state.preparing || state.merging || state.busy || state.heldForRecording || state.heldForReply) return null;
  if (pending !== null || state.waiting.some((entry) => entry.adding)) return null;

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
