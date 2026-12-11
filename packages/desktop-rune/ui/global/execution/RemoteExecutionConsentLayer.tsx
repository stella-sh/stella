import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { useRemoteExecutionConsent } from "./remote-execution-consent.styles";
import { useCallback, useEffect, useState } from "react";
import { getDesktopApi } from "@/platform/desktop/api";
import { useT } from "@/shared/i18n";

type PendingRemoteExecutionRequest = {
  requestedAt: number;
  requesterLabel?: string;
};

export const RemoteExecutionConsentLayer = () => {
  const s = useRemoteExecutionConsent();
  const t = useT();
  const [pending, setPending] = useState<PendingRemoteExecutionRequest | null>(
    null,
  );
  const [answering, setAnswering] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const remoteExecution = getDesktopApi()?.remoteExecution;
    if (!remoteExecution?.onRequest) return;
    let received = false;
    const unsubscribe = remoteExecution.onRequest((request) => {
      received = true;
      setFailed(false);
      setAnswering(false);
      setPending(request);
    });
    void remoteExecution
      .pending?.()
      .then((request) => {
        if (request && !received) setPending(request);
      })
      .catch(() => undefined);
    return unsubscribe;
  }, []);

  const answer = useCallback(async (allow: boolean) => {
    const remoteExecution = getDesktopApi()?.remoteExecution;
    if (!remoteExecution?.answer) return;
    setAnswering(true);
    setFailed(false);
    try {
      await remoteExecution.answer(allow);
      setPending(null);
    } catch {
      setFailed(true);
    } finally {
      setAnswering(false);
    }
  }, []);

  if (!pending) return null;

  const title = t("global.remoteExecutionConsent.title");
  const body = pending.requesterLabel
    ? t("global.remoteExecutionConsent.bodyFrom", {
        requester: pending.requesterLabel,
      })
    : t("global.remoteExecutionConsent.body");

  return (
    <Dialog id="remote-execution-consent-layer" open onOpenChange={(next) => {
        if (!next && !answering) setPending(null);
      }} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        <DialogBody><col w="full" {...s.remoteExecutionConsentBody}>
          <text w="full" {...s.remoteExecutionConsentText} {...s.remoteExecutionConsentBody_remoteExecutionConsentText}>
            {body}
          </text>
          <text w="full" {...s.remoteExecutionConsentNote}>
            {t("global.remoteExecutionConsent.note")}
          </text>
          {failed ? (
            <text w="full" {...s.remoteExecutionConsentError}>
              {t("global.remoteExecutionConsent.failed")}
            </text>
          ) : null}
          <row {...s.remoteExecutionConsentActions}>
            <Button size="lg" disabled={answering} onPress={() => void answer(false)}>{t("global.remoteExecutionConsent.decline")}</Button>
            <Button variant="primary" size="lg" disabled={answering} onPress={() => void answer(true)}>{t("global.remoteExecutionConsent.allow")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>
  );
};
