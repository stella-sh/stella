import { memo, useCallback } from "react";
import { openSignOutDialog } from "@/global/auth/SignOutDialog";
import { settingsDialog, useSettingsDialogOpen } from "@/shell/settings-dialog-store";
import { Dialog, DialogCloseButton } from "../kit";
import { lazyScreen, useLazyReady } from "../kit/lazy";
import { useT } from "../i18n";

const SettingsScreen = lazyScreen(() => import("./SettingsView"), (module) => module.SettingsScreen);

export const SettingsDialogHost = memo(function SettingsDialogHost() {
  const open = useSettingsDialogOpen();
  const t = useT();
  const handleSignOut = useCallback(() => {
    settingsDialog.close();
    openSignOutDialog();
  }, []);

  const ready = useLazyReady(open, SettingsScreen);
  if (!open || !ready) return null;

  return (
    <Dialog id="settings-dialog" open onOpenChange={(next) => settingsDialog.setOpen(next)} size="page" focusSelf instant label={t("settings.title")}>
      <box absolute={{ top: 14, right: 14 }} raise>
        <DialogCloseButton id="settings-dialog-close" onPress={() => settingsDialog.setOpen(false)} />
      </box>
      <col w="full" grow={1} shrink minH={0}>
        <SettingsScreen onSignOut={handleSignOut} />
      </col>
    </Dialog>
  );
});
