import { Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { useConnectDialog } from "./ConnectDialog.styles";
import { GetTheApp } from "./GetTheApp";
import { useT } from "@/shared/i18n";

interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ConnectDialog = ({ open, onOpenChange }: ConnectDialogProps) => {
  const s = useConnectDialog();
  const t = useT();
  const title = t("shell.accountMenu.phone");

  return (
    <Dialog id="connect-dialog" open={open} onOpenChange={onOpenChange} size="sm" fit label={title}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <DialogBody>
        <col w="full" {...s.connectBody}>
          <GetTheApp />
          <text {...s.connectNote}>{t("global.integrations.getApp.sameAccount")}</text>
        </col>
      </DialogBody>
    </Dialog>
  );
};
