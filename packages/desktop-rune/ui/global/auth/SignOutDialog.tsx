import { Button, Checkbox, dismissToast, showToast, Dialog, DialogBody, DialogHeader, DialogTitle } from "../../kit";
import { useLocalMode } from "../local-mode/local-mode.styles";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useT } from "@/shared/i18n";
import { secureSignOut } from "@/global/auth/services/auth";
import { hasUnsentMessages, lastAccountScope, wipeAccountsFromThisComputer } from "@/features/cloud/paused-account";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";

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

/** False when the chat was to go from this computer and some of it is still here. */
const removeAccountFromThisComputer = async (): Promise<boolean> => {
  const failed = (error: unknown) => {
    console.warn("[auth] Couldn't remove the account's chat from this computer.", error);
    return false;
  };
  const unsent = hasUnsentMessages(lastAccountScope());
  // First, so that no window goes back to a chat whose file goes.
  const forgotten = await wipeAccountsFromThisComputer(null, { keepUnsent: true }).then(() => true, failed);
  const removed = await window.desktop?.system.removeAccountChats().then((chats) => chats.removed, failed);
  return forgotten && removed !== false && !unsent;
};

export const signOutOfThisComputer = async (removeFromComputer: boolean): Promise<{ removed: boolean }> => {
  await secureSignOut("current_device", { forgetAccount: removeFromComputer });
  const removed = removeFromComputer ? await removeAccountFromThisComputer() : true;
  accountHintChanged();
  SIGN_IN_TOAST_ACTION.onClick();
  return { removed };
};

let someStayed = "";
/** It says "You're signed out", so the next sign-in closes it. */
export const showSomeStayed = (title: string) => {
  someStayed = showToast({ title, variant: "error", duration: 0 });
};

export function SignOutDialog() {
  const s = useLocalMode();
  const t = useT();
  const isOpen = useSyncExternalStore(subscribe, () => open, () => false);
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const { hasConnectedAccount } = useAuthSessionState();
  useEffect(() => {
    if (hasConnectedAccount) dismissToast(someStayed);
  }, [hasConnectedAccount]);
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (!isOpen) return setWorking(false);
    void window.desktop?.system.isWorking().then(setWorking, () => undefined);
  }, [isOpen]);
  if (!isOpen) return null;
  const close = () => {
    if (busy) return;
    setOpen(false);
    setRemove(false);
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const { removed } = await signOutOfThisComputer(remove);
      if (!removed) showSomeStayed(t("global.signOut.someStayed"));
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
          <DialogTitle>{t("global.signOut.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody><col w="full" {...s.signOutChoiceBody}>
          <text w="full" {...s.signOutChoice_signOutChoiceText}>
            {t("global.signOut.body")}
          </text>
          {working ? <text w="full" {...s.signOutChoice_signOutChoiceText}>{t("global.signOut.working")}</text> : null}
          <row {...s.signOutChoiceCheck} onPress={busy ? undefined : () => setRemove(!remove)}>
            <box {...s.signOutChoiceCheck_input} shrink={false}>
              <Checkbox id="sign-out-remove" checked={remove} disabled={busy} onCheckedChange={setRemove} label={t("global.signOut.remove")} hideLabel />
            </box>
            <col grow={1} shrink minW={0}>
              <text {...s.signOutChoiceCheckText}>{t("global.signOut.remove")}</text>
              <text {...s.signOutChoiceCheck_small}>{t("global.signOut.removeNote")}</text>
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
