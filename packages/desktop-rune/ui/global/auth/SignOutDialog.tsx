import { Button, Checkbox, showToast, Dialog, DialogBody, DialogHeader, DialogTitle } from "../../kit";
import { useLocalMode } from "../local-mode/local-mode.styles";
import { useState, useSyncExternalStore } from "react";
import { useT } from "@/shared/i18n";
import { secureSignOut } from "@/global/auth/services/auth";
import { wipeAccountsFromThisComputer } from "@/features/cloud/paused-account";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { onPhone } from "../../shell/phone";

let open = false;
const listeners = new Set<() => void>();
const setOpen = (next: boolean) => {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const openSignOutDialog = () => setOpen(true);

export const signOutOfThisComputer = async (removeFromComputer: boolean) => {
  await secureSignOut("current_device", { forgetAccount: removeFromComputer });
  if (removeFromComputer) await wipeAccountsFromThisComputer(null);
  accountHintChanged();
  SIGN_IN_TOAST_ACTION.onClick();
};

export function SignOutDialog() {
  const s = useLocalMode();
  const t = useT();
  const isOpen = useSyncExternalStore(subscribe, () => open, () => false);
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!isOpen) return null;
  const phone = onPhone();
  const close = () => {
    if (busy) return;
    setOpen(false);
    setRemove(false);
  };
  const confirm = async () => {
    setBusy(true);
    try {
      await signOutOfThisComputer(remove);
      setOpen(false);
      setRemove(false);
    } catch (error) {
      console.warn("[auth] Sign-out failed.", error);
      showToast({ title: t("global.signOut.failed"), variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog id="sign-out-dialog" open onOpenChange={(next) => !next && close()} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t(phone ? "global.signOut.phoneTitle" : "global.signOut.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody><col w="full" {...s.signOutChoiceBody}>
          <text w="full" {...s.signOutChoice_signOutChoiceText}>
            {t(phone ? "global.signOut.phoneBody" : "global.signOut.body")}
          </text>
          <row {...s.signOutChoiceCheck} onPress={busy ? undefined : () => setRemove(!remove)}>
            <box {...s.signOutChoiceCheck_input} shrink={false}>
              <Checkbox id="sign-out-remove" checked={remove} disabled={busy} onCheckedChange={setRemove} label={t(phone ? "global.signOut.phoneRemove" : "global.signOut.remove")} hideLabel />
            </box>
            <col grow={1} shrink minW={0}>
              <text {...s.signOutChoiceCheckText}>{t(phone ? "global.signOut.phoneRemove" : "global.signOut.remove")}</text>
              <text {...s.signOutChoiceCheck_small}>{t(phone ? "global.signOut.phoneRemoveNote" : "global.signOut.removeNote")}</text>
            </col>
          </row>
          <row {...s.localModeChoiceActions}>
            <Button size="lg" disabled={busy} onPress={close}>{t("common.cancel")}</Button>
            <Button variant="primary" size="lg" disabled={busy} onPress={() => void confirm()}>{t("common.signOut")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>
  );
}
