import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { useConnectDialog } from "./ConnectDialog.styles";
import { useCallback } from "react";
import { useNavigate } from "../../app/route-store";
import { ExecutionDevicesCard } from "../../settings/ExecutionDevicesCard";
import { GetTheApp } from "./GetTheApp";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useT } from "@/shared/i18n";
import { noteSignInFrom } from "@/global/auth/sign-in-from";

interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ConnectDialog = ({ open, onOpenChange }: ConnectDialogProps) => {
  const s = useConnectDialog();
  const t = useT();
  const navigate = useNavigate();
  const { hasConnectedAccount } = useAuthSessionState();

  const handleSignIn = useCallback(() => {
    noteSignInFrom("connect");
    void navigate({
      to: ".",
      search: (prev: Record<string, unknown> | undefined) => ({
        ...(prev ?? {}),
        dialog: "auth" as const,
      }),
    });
  }, [navigate]);

  return (
    <Dialog id="connect-dialog" open={open} onOpenChange={onOpenChange} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t("global.integrations.connectStellaApp")}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        <DialogBody><col w="full" {...s.connectDialog_dialogBody}>
          <col {...s.connectSection}>
            <text role="heading" {...s.connectSectionTitle}>
              {t("global.integrations.getApp.title")}
            </text>
            <row {...s.connectPanel}>
              <GetTheApp />
            </row>
          </col>

          <col {...s.connectSection}>
            <text role="heading" {...s.connectSectionTitle}>
              {t("settings.executionDevices.title")}
            </text>
            {hasConnectedAccount ? (
              <ExecutionDevicesCard />
            ) : (
              <Button onPress={handleSignIn}>{t("global.integrations.signInToConnect")}</Button>
            )}
          </col>
        </col></DialogBody>
    </Dialog>
  );
};
