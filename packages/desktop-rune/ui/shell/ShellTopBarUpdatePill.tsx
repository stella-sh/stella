import { memo } from "react";
import { useT } from "@/shared/i18n";
import { useAppSourceState, useAutoUpdate, useAutoUpdateAvailable, versionOffer } from "@/features/app-source/app-source-store";
import { addOffer, useAppSourceAction } from "@/features/app-source/AppSourceCards";
import { contextMenu } from "../chat/context-menu";
import { IconButton, Icons } from "../kit";
import { useTokens } from "../theme";

export const ShellTopBarUpdatePill = memo(function ShellTopBarUpdatePill() {
  const t = useT();
  const tk = useTokens();
  const state = useAppSourceState();
  const auto = useAutoUpdate();
  const canAutoUpdate = useAutoUpdateAvailable();
  const { pending, run } = useAppSourceAction();
  const offer = state ? versionOffer(state) : null;
  if (offer?.byItself) return null;
  if (!state || !offer) return null;
  const updating = offer.adding || pending === offer.key || state.merging !== undefined;
  const held = state.heldForRecording || state.heldForReply;
  const label = updating
    ? state.heldForRecording
      ? t("shell.appSource.afterRecording")
      : state.heldForReply
        ? t("shell.appSource.afterReply")
        : t("shell.appSource.updating")
    : t("shell.appSource.update");
  const blocked = updating || state.busy || pending !== null;

  return (
    <IconButton
      id="topbar-update-pill"
      slot="topbar.button"
      about={{ id: "topbar-update-pill" }}
      icon={Icons.stella.Download}
      dot={updating ? undefined : tk.c.ring}
      label={label}
      title={updating ? label : t("shell.appSource.updateAvailable")}
      titleSide="bottom"
      noWindowDrag
      busy={updating && !held}
      disabled={blocked && !(updating && !held)}
      onPress={blocked ? undefined : () => void run(offer.key, () => addOffer(offer))}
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
