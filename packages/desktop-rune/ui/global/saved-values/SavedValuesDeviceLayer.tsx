import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { useRemoteExecutionConsent } from "../execution/remote-execution-consent.styles";
import { useSavedValuesDevice } from "./saved-values-device.styles";
import { useEffect, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { formatJoinCode } from "@stella/contracts/saved-values-trust";
import { listExecutionDevices } from "@/features/cloud/placement-client";
import { useExecutionDeviceList } from "@/features/cloud/use-execution-device-list";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import { backendUrl } from "@/platform/backend/backend-client";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { getDesktopApi } from "@/platform/desktop/api";
import { useT } from "@/shared/i18n";
import { useSavedValuesSync } from "@/features/saved-values/use-saved-values-sync";

const FREE_POLL_MS = 1_000;

const useScreenFree = (wanted: boolean): boolean => {
  const [free, setFree] = useState(false);
  useEffect(() => {
    if (!wanted) {
      setFree(false);
      return;
    }
    const check = () => {
      const other = [...document.querySelectorAll('[data-slot="dialog-content"]')].some(
        (node) => !node.classList.contains("saved-values-device"),
      );
      setFree(!other);
    };
    check();
    const timer = window.setInterval(check, FREE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [wanted]);
  return free;
};

export const SavedValuesDeviceLayer = () => {
  const s = useRemoteExecutionConsent();
  const sSavedValuesDevice = useSavedValuesDevice();
  const t = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const onboarding = useOnboardingState();
  const { status, act } = useSavedValuesSync();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [devicesState, setDevicesState] = useState<{
    joinId: string;
    devices: DeviceDestination[];
  } | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const request = status?.standing === "member" ? status.requests.find((entry) => !dismissed.has(entry.joinId)) : undefined;
  // This device asking to join. It asks only when something here first needs
  // a saved value (or the user asks from Saved logins), and the card shows
  // from that moment, so both screens follow the same request. Skipping keeps
  // it off the list until it asks again from Saved logins.
  const waiting = status?.standing === "waiting" ? status.waiting : undefined;
  const asking =
    !!waiting &&
    !waiting.declined &&
    !waiting.removed &&
    !waiting.skipped &&
    !waiting.confirmed &&
    !waiting.askFailed &&
    (Boolean(waiting.code) || Boolean(waiting.askedAt));
  const ready = onboarding.hydrated && onboarding.completed;
  const showRequest = ready && Boolean(request);
  const showAsking = hasConnectedAccount && asking;
  const free = useScreenFree(showRequest || showAsking);

  const activeJoinId = showRequest && request ? request.joinId : null;

  useEffect(() => {
    if (!activeJoinId || !hasConnectedAccount) {
      setDevicesState(null);
      return;
    }
    setDevicesState((current) => (current?.joinId === activeJoinId ? current : null));
    let cancelled = false;
    void getDeviceIdOrNull().then(
      (id) => {
        if (!cancelled) setDeviceId(id);
      },
      () => {
        if (!cancelled) setDeviceId(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [activeJoinId, hasConnectedAccount]);

  useExecutionDeviceList({
    httpOrigin: hasConnectedAccount && activeJoinId && backendUrl ? backendUrl : null,
    onDevices: (next) => {
      if (!activeJoinId) return;
      setDevicesState({ joinId: activeJoinId, devices: next });
    },
  });

  const dismiss = (key: string) => {
    setDismissed((current) => new Set([...current, key]));
    setFailed(false);
  };

  const run = async (work: () => Promise<{ ok: boolean }>, after?: () => void) => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await work();
      if (!result.ok) setFailed(true);
      else after?.();
    } finally {
      setBusy(false);
    }
  };

  if (!free) return null;

  if (showRequest && request) {
    const allow = async () => {
      const result = await act({ action: "allow", joinId: request.joinId });
      if (!result.ok) return result;
      const resolvedDeviceId = deviceId ?? (await getDeviceIdOrNull().catch(() => null));
      let currentDevices =
        devicesState?.joinId === request.joinId ? devicesState.devices : null;
      if (!currentDevices && hasConnectedAccount && backendUrl) {
        currentDevices = await listExecutionDevices({
          httpOrigin: backendUrl,
          getToken: (tokenOptions) => getAuthToken(tokenOptions ?? {}),
        })
          .then((response) => response.devices)
          .catch(() => null);
      }
      const self = resolvedDeviceId
        ? currentDevices?.find((device) => device.deviceId === resolvedDeviceId)
        : undefined;
      if (self?.remoteExecution === "unconfigured") {
        await getDesktopApi()?.remoteExecution?.answer?.(true).catch(() => undefined);
      }
      return result;
    };
    const decline = () =>
      void run(() => act({ action: "decline", joinId: request.joinId }), () => dismiss(request.joinId));
    return (
      <Dialog id="saved-values-device-layer" open onOpenChange={(next) => !next && !busy && decline()} size="sm" fit>
          <DialogHeader>
            <DialogTitle>
              {request.code
                ? t("global.savedValuesDevices.matchTitle", { name: request.name })
                : t("global.savedValuesDevices.allowTitle", { name: request.name })}
            </DialogTitle>
            <DialogCloseButton />
          </DialogHeader>
          <DialogBody><col w="full" {...s.remoteExecutionConsentBody}>
            {request.code ? (
              <text w="full" {...sSavedValuesDevice.savedValuesDeviceCode}>
                {formatJoinCode(request.code)}
              </text>
            ) : request.answered ? (
              <text w="full" {...s.remoteExecutionConsentText} {...s.remoteExecutionConsentBody_remoteExecutionConsentText}>
                {t("settings.secureValues.waitingFor", { name: request.name })}
              </text>
            ) : (
              <text w="full" {...s.remoteExecutionConsentText} {...s.remoteExecutionConsentBody_remoteExecutionConsentText}>
                {t("global.savedValuesDevices.allowBody", { name: request.name })}
              </text>
            )}
            {failed ? <text w="full" {...s.remoteExecutionConsentError}>{t("global.savedValuesDevices.failed")}</text> : null}
            <row {...s.remoteExecutionConsentActions}>
              <Button size="lg" disabled={busy} onPress={decline}>{t("global.savedValuesDevices.notNow")}</Button>
              {request.code ? (
                <Button variant="primary" size="lg" disabled={busy} onPress={() => void run(allow, () => dismiss(request.joinId))}>{t("global.savedValuesDevices.matches")}</Button>
              ) : request.answered ? null : (
                <Button variant="primary" size="lg" disabled={busy} onPress={() => void run(() => act({ action: "answer", joinId: request.joinId }))}>{t("global.savedValuesDevices.allow")}</Button>
              )}
            </row>
          </col></DialogBody>
      </Dialog>
    );
  }

  if (!showAsking || !waiting) return null;

  const skip = () => void run(() => act({ action: "skip" }));
  const names = waiting.approvers?.join(" / ") || t("global.savedValuesDevices.otherDevice");
  return (
    <Dialog id="saved-values-device-layer-2" open onOpenChange={(next) => !next && !busy && skip()} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t("global.savedValuesDevices.unlockTitle")}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        <DialogBody><col w="full" {...s.remoteExecutionConsentBody}>
          <text w="full" {...s.remoteExecutionConsentText} {...s.remoteExecutionConsentBody_remoteExecutionConsentText}>
            {waiting.code
              ? t("global.savedValuesDevices.matchTitle", {
                  name: waiting.approver || t("global.savedValuesDevices.otherDevice"),
                })
              : waiting.forService
                ? t("global.savedValuesDevices.unlockBodyFor", { service: waiting.forService, names })
                : t("global.savedValuesDevices.unlockBody", { names })}
          </text>
          {waiting.code ? (
            <text w="full" {...sSavedValuesDevice.savedValuesDeviceCode}>
              {formatJoinCode(waiting.code)}
            </text>
          ) : null}
          {failed ? <text w="full" {...s.remoteExecutionConsentError}>{t("global.savedValuesDevices.failed")}</text> : null}
          <row {...s.remoteExecutionConsentActions}>
            <Button size="lg" disabled={busy} onPress={skip}>{t("global.savedValuesDevices.notNow")}</Button>
            {waiting.code ? (
              <Button variant="primary" size="lg" disabled={busy} onPress={() => void run(() => act({ action: "confirm" }))}>{t("global.savedValuesDevices.matches")}</Button>
            ) : null}
          </row>
        </col></DialogBody>
    </Dialog>
  );
};
