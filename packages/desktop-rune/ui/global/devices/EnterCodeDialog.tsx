import { Button, Dialog, DialogHeader, DialogTitle, TextField } from "../../kit";
import { useSelfHost } from "../self-host/self-host.styles";
import { useState } from "react";
import { useT, useTPlural } from "@/shared/i18n";
import { localizeP2pError } from "@stella/contracts/p2p-errors";
import { p2p } from "./use-devices";

export function EnterCodeDialog({ onClose, onPaired }: { onClose: () => void; onPaired: (conversationId: string | null) => void }) {
  const s = useSelfHost();
  const t = useT();
  const tPlural = useTPlural();
  const api = p2p();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pairWithCode = async () => {
    if (!api || busy || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      onPaired((await api.pair(text)).conversationId);
    } catch (failure) {
      setError(localizeP2pError(failure, { t, tPlural }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog id="enter-code-dialog" open onOpenChange={(open) => { if (!open && !busy) onClose(); }} fit>
      <DialogHeader>
        <DialogTitle>{t("devices.enter.title")}</DialogTitle>
      </DialogHeader>
      <col {...s.selfHostDialogBody}>
        <text w="full" {...s.selfHostDialogDescription}>{t("devices.enter.intro")}</text>
        <TextField id="enter-code-text" code autocapitalize="characters" value={text} spellcheck={false} autoFocus placeholder="K7M-Q2X-49P" label={t("devices.enter.label")} hideLabel onValueChange={setText} onSubmit={() => void pairWithCode()} disabled={busy} />
        {error ? <text w="full" {...s.selfHostDialogError} role="alert">{error}</text> : null}
        <row {...s.selfHostDialogActions}>
          <Button size="lg" onPress={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button variant="primary" size="lg" onPress={() => void pairWithCode()} disabled={busy || !text.trim()}>
            {busy ? t("devices.enter.connecting") : t("devices.enter.connect")}
          </Button>
        </row>
      </col>
    </Dialog>
  );
}
