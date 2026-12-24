import { Button, showToast, Dialog, DialogBody, DialogHeader, DialogTitle } from "../../kit";
import { useLocalMode } from "../local-mode/local-mode.styles";
import { useAuthDialog } from "./AuthDialog.styles";
import { useState } from "react";
import type { AccountHint } from "@stella/contracts/auth-session";
import { useT, useTPlural } from "@/shared/i18n";
import { uiState } from "@/platform/ui-state";
import { removeWaitingMessage, waitingMessages, wipeAccountsFromThisComputer } from "@/features/cloud/paused-account";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { showSomeStayed } from "@/global/auth/SignOutDialog";

function SwitchAccountDialog({
  account,
  unsent,
  onCancel,
  onConfirm,
  busy,
}: {
  account: string;
  unsent: number;
  onCancel: () => void;
  onConfirm: () => void;
  busy: boolean;
}) {
  const s = useLocalMode();
  const t = useT();
  const tPlural = useTPlural();
  return (
    <Dialog id="remembered-account-sign-in" open onOpenChange={(next) => !next && !busy && onCancel()} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t("global.switchAccount.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody><col w="full" {...s.signOutChoiceBody}>
          <text w="full" {...s.signOutChoice_signOutChoiceText}>
            {unsent > 0
              ? tPlural("global.switchAccount.bodyUnsent", unsent, { account })
              : t("global.switchAccount.body", { account })}
          </text>
          <row {...s.localModeChoiceActions}>
            <Button size="lg" disabled={busy} onPress={onCancel}>{t("common.cancel")}</Button>
            <Button variant="primary" size="lg" disabled={busy} onPress={onConfirm}>{t("global.switchAccount.confirm")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>
  );
}

export function RememberedAccountSignIn({
  hint,
  account,
  onSignIn,
  onDismiss,
}: {
  hint: AccountHint;
  account: string;
  onSignIn: () => void;
  onDismiss: () => void;
}) {
  const sAuthDialog = useAuthDialog();
  const t = useT();
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [busy, setBusy] = useState(false);

  const switchAccount = async () => {
    setBusy(true);
    try {
      // The messages the question named go, so they don't keep their chat. An account on another server keeps its own.
      const scope = `account:${hint.userId}`;
      for (const { id } of waitingMessages(scope)) removeWaitingMessage(scope, id);
      await wipeAccountsFromThisComputer(null, { keepUnsent: true });
      uiState.flush();
      const chats = await window.desktop?.system.removeAccountChats(hint.userId);
      if (chats?.removed === false) showSomeStayed(t("global.signOut.someStayed"));
      setConfirmSwitch(false);
      onSignIn();
      accountHintChanged();
    } catch (error) {
      console.warn("[auth] Couldn't remove the previous account.", error);
      showToast({ title: t("global.switchAccount.failed"), variant: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <col {...sAuthDialog.authDialogHero}>
        <text w="full" textAlign="center" {...sAuthDialog.authDialogHeadline}>{t("global.signedOut.title")}</text>
        <text w="full" textAlign="center" {...sAuthDialog.authDialogSub}>{t("global.signedOut.body")}</text>
      </col>
      <row {...sAuthDialog.authRememberedAccount}>
        <row {...sAuthDialog.authRememberedAvatar}>
          <text {...sAuthDialog.authRememberedAvatarText}>{(hint.name ?? account).trim().charAt(0).toUpperCase()}</text>
        </row>
        <col {...sAuthDialog.authRememberedWho}>
          {hint.name ? <text {...sAuthDialog.authRememberedName}>{hint.name}</text> : null}
          <text {...sAuthDialog.authRememberedEmail}>{account}</text>
        </col>
        <Button variant="primary" size="sm" autoFocus onPress={onSignIn}>
          {t("common.signIn")}
        </Button>
      </row>
      <row {...sAuthDialog.authRememberedLinks}>
        <Button variant="ghost" size="sm" onPress={() => setConfirmSwitch(true)}>
          {t("global.signedOut.differentAccount")}
        </Button>
        <Button variant="ghost" size="sm" onPress={onDismiss}>
          {t("global.signedOut.withoutAccount")}
        </Button>
      </row>
      {confirmSwitch ? (
        <SwitchAccountDialog account={account} unsent={waitingMessages(`account:${hint.userId}`).length} busy={busy} onCancel={() => setConfirmSwitch(false)} onConfirm={() => void switchAccount()} />
      ) : null}
    </>
  );
}
