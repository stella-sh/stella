import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { useRemoteExecutionConsent } from "./remote-execution-consent.styles";
import { steadyNow } from "@stella/contracts/server-clock";
import { useCallback, useEffect, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { useExecutionDeviceList } from "@/features/cloud/use-execution-device-list";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import { backendUrl } from "@/platform/backend/backend-client";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { getDesktopApi } from "@/platform/desktop/api";
import { uiState } from "@/platform/ui-state";
import { useT } from "@/shared/i18n";

const ASKED_KEY = "stella:device-work-offer-asked";
const CALM_IDLE_MS = 3_000;
const CALM_POLL_MS = 1_000;

const askedHere = (deviceId: string): boolean => {
  try {
    const asked = JSON.parse(uiState.getItem(ASKED_KEY) ?? "[]") as unknown;
    return Array.isArray(asked) && asked.includes(deviceId);
  } catch {
    return false;
  }
};

const markAsked = (deviceId: string): void => {
  let asked: unknown = [];
  try {
    asked = JSON.parse(uiState.getItem(ASKED_KEY) ?? "[]");
  } catch {
    asked = [];
  }
  const list = Array.isArray(asked) ? asked.filter((id) => typeof id === "string") : [];
  if (!list.includes(deviceId)) uiState.setItem(ASKED_KEY, JSON.stringify([...list, deviceId]));
};

export const DeviceWorkOfferLayer = () => {
  const s = useRemoteExecutionConsent();
  const t = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const onboarding = useOnboardingState();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceDestination[] | null>(null);
  const [asked, setAsked] = useState(false);
  const [open, setOpen] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void getDeviceIdOrNull().then(
      (id) => {
        setDeviceId(id);
        if (id) setAsked(askedHere(id));
      },
      () => setDeviceId(null),
    );
  }, []);

  useExecutionDeviceList({
    httpOrigin: hasConnectedAccount && backendUrl ? backendUrl : null,
    onDevices: (next) => setDevices(next),
  });

  const self = devices?.find((device) => device.deviceId === deviceId);
  const eligible = Boolean(
    deviceId &&
      !asked &&
      onboarding.hydrated &&
      onboarding.completed &&
      self?.remoteExecution === "unconfigured" &&
      devices?.some((device) => device.deviceId !== deviceId),
  );

  // Opens only in a calm moment: the window shown and focused, nothing modal open (another
  // dialog, a menu), and no input for a few seconds. Input comes from the engine, which sees every
  // key, press and wheel in Stella's windows; an engine without `input.last` leaves the input the
  // UI hears (keys, presses and edits on its elements).
  useEffect(() => {
    if (!eligible || open) return;
    const since = steadyNow();
    let heardAt = since;
    const offHeard = stella.on("ev", (e) => {
      if (e.input) heardAt = steadyNow();
    });
    let checking = false;
    const idleFor = async () => {
      const sinceEligible = steadyNow() - since;
      try {
        const sinceInput = await stella.engine.sinceInput();
        return Math.min(sinceInput ?? Infinity, sinceEligible);
      } catch {
        return steadyNow() - heardAt;
      }
    };
    const timer = window.setInterval(() => {
      if (checking) return;
      checking = true;
      void idleFor().then((idle) => {
        checking = false;
        const calm =
          document.visibilityState === "visible" &&
          document.hasFocus() &&
          !stella.modalOpen?.() &&
          idle >= CALM_IDLE_MS;
        if (calm) setOpen(true);
      });
    }, CALM_POLL_MS);
    return () => {
      window.clearInterval(timer);
      offHeard();
    };
  }, [eligible, open]);

  const finish = useCallback(() => {
    if (deviceId) markAsked(deviceId);
    setAsked(true);
    setOpen(false);
  }, [deviceId]);

  const allow = useCallback(async () => {
    const remoteExecution = getDesktopApi()?.remoteExecution;
    if (!remoteExecution?.answer) return;
    setAnswering(true);
    setFailed(false);
    try {
      await remoteExecution.answer(true);
      finish();
    } catch {
      setFailed(true);
    } finally {
      setAnswering(false);
    }
  }, [finish]);

  if (!open) return null;

  return (
    <Dialog id="device-work-offer-layer" open onOpenChange={(next) => {
        if (!next && !answering) finish();
      }} size="sm" fit>
        <DialogHeader>
          <DialogTitle>{t("global.deviceWorkOffer.title")}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        <DialogBody><col w="full" {...s.remoteExecutionConsentBody}>
          <text w="full" {...s.remoteExecutionConsentText} {...s.remoteExecutionConsentBody_remoteExecutionConsentText}>
            {t("global.deviceWorkOffer.body")}
          </text>
          <text w="full" {...s.remoteExecutionConsentNote}>{t("global.deviceWorkOffer.note")}</text>
          {failed ? (
            <text w="full" {...s.remoteExecutionConsentError}>{t("global.deviceWorkOffer.failed")}</text>
          ) : null}
          <row {...s.remoteExecutionConsentActions}>
            <Button size="lg" disabled={answering} onPress={finish}>{t("global.deviceWorkOffer.later")}</Button>
            <Button variant="primary" size="lg" disabled={answering} onPress={() => void allow()}>{t("global.deviceWorkOffer.allow")}</Button>
          </row>
        </col></DialogBody>
    </Dialog>
  );
};
