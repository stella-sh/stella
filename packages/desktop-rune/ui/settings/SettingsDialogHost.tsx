import { memo, useCallback } from "react";
import { useComposerFocusOnClose } from "@/chat/composer-focus-return";
import { openSignOutDialog } from "@/global/auth/SignOutDialog";
import { settingsDialog, useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { useWindowKeys } from "@/shell/window-keys";
import { Dialog, DialogCloseButton } from "../kit";
import { lazyScreen, useLazyReady } from "../kit/lazy";
import { useI18n } from "../i18n";

const SettingsScreen = lazyScreen(() => import("./SettingsView"), (module) => module.SettingsScreen);

export const SettingsDialogHost = memo(function SettingsDialogHost() {
  const open = useSettingsDialogOpen();
  useWindowKeys(["mod+,"], settingsDialog.open, process.platform === "darwin");
  return (
    <>
      <ComposerFocusAfterSettings open={open} />
      <SettingsDialog open={open} />
    </>
  );
});

/** On its own: it renders with every change in the composer, and stays when the dialog goes. */
function ComposerFocusAfterSettings({ open }: { open: boolean }) {
  useComposerFocusOnClose(open, { unlessHeldOutside: "settings-dialog" });
  return null;
}

const SettingsDialog = memo(function SettingsDialog({ open }: { open: boolean }) {
  const { t, isRTL } = useI18n();
  const handleSignOut = useCallback(() => {
    settingsDialog.close();
    openSignOutDialog();
  }, []);

  const ready = useLazyReady(open, SettingsScreen);
  if (!open || !ready) return null;

  return (
    <Dialog id="settings-dialog" open onOpenChange={(next) => settingsDialog.setOpen(next)} size="page" focusSelf instant label={t("settings.title")}>
      <box absolute={isRTL ? { top: 14, left: 14 } : { top: 14, right: 14 }} raise>
        <DialogCloseButton id="settings-dialog-close" onPress={() => settingsDialog.setOpen(false)} />
      </box>
      <col w="full" grow={1} shrink minH={0}>
        <SettingsScreen onSignOut={handleSignOut} />
      </col>
    </Dialog>
  );
});
