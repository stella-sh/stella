import { Button, Dialog, DialogBody, DialogHeader, DialogTitle } from "../../kit";
import { useLocalMode } from "../local-mode/local-mode.styles";
import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { wakeTelemetryAccountSync } from "@/features/cloud/TelemetryPreferenceBridge";
import { backendClient } from "@/platform/backend/backend-client";

/**
 * Where optional telemetry needs a yes first (main/observability/telemetry-opt-in.ts), asked once it could go:
 * after signing in, or after the first message to Stella's model. Nothing optional is sent until the answer.
 */
export function TelemetryOptInDialog() {
  const s = useLocalMode();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const system = window.desktop?.system;
    if (!system?.getTelemetryOptIn) return;
    let cancelled = false;
    const check = () =>
      void Promise.resolve(system.getTelemetryOptIn())
        .then((state) => {
          if (!cancelled) setOpen(Boolean(state?.ask));
        })
        .catch(() => undefined);
    check();
    const unsubscribe = system.onTelemetryOptInChanged?.(check);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  if (!open) return null;
  const answer = async (allow: boolean) => {
    setBusy(true);
    try {
      const result = await window.desktop?.system?.answerTelemetryOptIn?.(allow);
      // Yes gives back the account's telemetry if it was held off for this question; no turns it off.
      if (result?.restoreAccount) await backendClient.call("preferences.set", { telemetryEnabled: true }).catch(() => undefined);
      if (!allow) wakeTelemetryAccountSync();
      setOpen(false);
    } catch {
      // Left open: answered again.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog id="telemetry-opt-in-dialog" open onOpenChange={(next) => !next && !busy && setOpen(false)} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t("global.telemetryOptIn.title")}</DialogTitle>
        </DialogHeader>
        <DialogBody><col w="full" {...s.signOutChoiceBody}>
          <text w="full" {...s.signOutChoice_signOutChoiceText}>{t("global.telemetryOptIn.body")}</text>
          <row {...s.localModeChoiceActions}>
            <Button size="lg" disabled={busy} onPress={() => void answer(false)}>{t("global.telemetryOptIn.decline")}</Button>
            <Button variant="primary" size="lg" disabled={busy} onPress={() => void answer(true)}>{t("global.telemetryOptIn.allow")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>
  );
}