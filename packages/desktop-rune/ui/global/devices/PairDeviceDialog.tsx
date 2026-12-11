import { fixed } from "../../theme";
import { Button, Icons, Dialog, DialogHeader, DialogTitle } from "../../kit";
import { useSelfHost } from "../self-host/self-host.styles";
import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT, useTPlural } from "@/shared/i18n";
import { localizeP2pError } from "@stella/contracts/p2p-errors";
import type { P2pPairing } from "@stella/contracts/p2p";
import { p2p } from "./use-devices";
import { useDevicesStyles } from "./devices.styles";
import { qrSvgDataUrl } from "@stella/contracts/qr-code";

type State =
  | { kind: "starting" }
  | { kind: "ready"; pairing: P2pPairing; short: string | null; qr: string }
  | { kind: "accepted"; name: string }
  | { kind: "paired"; name: string }
  | { kind: "expired" }
  | { kind: "failed"; error: unknown };

const remaining = (expiresAt: number, now: number) => {
  const seconds = Math.max(0, Math.round((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const qrFor = (url: string) => qrSvgDataUrl(url, { width: 400, margin: 1, errorCorrection: "L", dark: fixed.black, light: fixed.white });

/** This computer's one-time code: a QR code for a phone, a short code to type on another computer,
 *  and the full code for when there's no internet. */
export function PairDeviceDialog({ onClose }: { onClose: () => void }) {
  const s = useSelfHost();
  const d = useDevicesStyles();
  const t = useT();
  const tPlural = useTPlural();
  const [state, setState] = useState<State>({ kind: "starting" });
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [offline, setOffline] = useState(false);
  const live = useRef(true);
  /** This dialog's codes: once it closes, its late replies can't replace or withdraw a newer dialog's. */
  const owner = useRef<number | undefined>(undefined);

  const start = useCallback(async () => {
    const api = p2p();
    if (!api) return;
    setState({ kind: "starting" });
    setOffline(false);
    try {
      const short = await api.createShortCode(owner.current).catch(() => null);
      // Closed while the short code was on its way: no new code for a dialog nobody sees.
      if (!live.current) return;
      const pairing = short ?? (await api.createPairing(owner.current));
      const qr = qrFor(pairing.url);
      if (!live.current) return;
      setState({ kind: "ready", pairing, short: short?.short ?? null, qr });
      if (!short) setOffline(true);
    } catch (error) {
      if (live.current) setState({ kind: "failed", error });
    }
  }, []);

  useEffect(() => {
    live.current = true;
    const api = p2p();
    owner.current = api?.pairingOwner?.();
    void start();
    // Redeemed: the device still has to save this computer and connect before it is connected.
    const offAccepted = api?.onAccepted?.((device) =>
      setState((current) => (current.kind === "paired" ? current : { kind: "accepted", name: device.name })),
    );
    const offPaired = api?.onPaired((device) => setState({ kind: "paired", name: device.name }));
    // A wrong guess spends a short code; the same pairing gets a new one.
    const offShort = api?.onShortCodeEnded((reason) => {
      if (reason !== "failed" || !live.current) return;
      void api
        .createShortCode(owner.current)
        .then((short) => setState((current) => (current.kind === "ready" ? { ...current, short: short.short } : current)))
        .catch(() => setState((current) => (current.kind === "ready" ? { ...current, short: null } : current)));
    });
    return () => {
      live.current = false;
      offAccepted?.();
      offPaired?.();
      offShort?.();
      void api?.cancelPairing(owner.current).catch(() => undefined);
    };
  }, [start]);

  const expiresAt = state.kind === "ready" ? state.pairing.expiresAt : 0;
  useEffect(() => {
    if (!expiresAt) return;
    const tick = window.setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at > expiresAt) setState({ kind: "expired" });
    }, 1_000);
    return () => window.clearInterval(tick);
  }, [expiresAt]);

  const copyCode = useCallback(async (code: string) => {
    const ok = await copyTextToClipboard(code);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1_500);
  }, []);

  return (
    <Dialog id="pair-device-dialog" open onOpenChange={(open) => (!open ? onClose() : undefined)} fit>
        <DialogHeader>
          <DialogTitle>{t("selfHost.device.title")}</DialogTitle>
        </DialogHeader>
        <col {...s.selfHostDialogBody}>
          <text w="full" {...s.selfHostDialogDescription}>
            {state.kind === "paired"
              ? t("selfHost.device.claimedNamed", { name: state.name })
              : state.kind === "accepted"
                ? t("devices.pair.finishing", { name: state.name })
                : t("devices.pair.intro")}
          </text>

          {state.kind === "ready" ? (
            <>
              <col w="full" {...s.selfHostQr}>
                <image src={state.qr} label={t("selfHost.device.qrAlt")} />
              </col>
              {state.short ? (
                <col w="full" {...d.shortBlock}>
                  <text {...d.shortCode} selectable label={t("devices.pair.shortLabel")}>
                    {state.short}
                  </text>
                  <text w="full" {...s.selfHostDialogMeta}>
                    {t("selfHost.device.expires", { time: remaining(state.pairing.expiresAt, now) })}
                  </text>
                </col>
              ) : null}
              {offline ? (
                <col w="full" {...d.offlineBlock}>
                  {!state.short ? (
                    <text w="full" {...s.selfHostDialogMeta}>
                      {t("devices.pair.noShort")}
                    </text>
                  ) : null}
                  <row {...s.selfHostLink}>
                    <text {...s.selfHostLinkText}>{state.pairing.code}</text>
                    <Button size="sm" icon={Icons.stella.Copy} onPress={() => void copyCode(state.pairing.code)}>
                      {copied ? t("selfHost.device.copied") : t("devices.pair.copy")}
                    </Button>
                  </row>
                </col>
              ) : (
                <row {...d.quietLink}>
                  <Button variant="ghost" size="sm" onPress={() => setOffline(true)}>{t("devices.pair.useOffline")}</Button>
                </row>
              )}
            </>
          ) : state.kind === "starting" ? (
            <col w="full" {...s.selfHostQr} {...s.selfHostQrPlaceholder} />
          ) : state.kind === "expired" ? (
            <text w="full" {...s.selfHostDialogError} role="status">
              {t("selfHost.device.expired")}
            </text>
          ) : state.kind === "failed" ? (
            <text w="full" {...s.selfHostDialogError} role="alert">
              {localizeP2pError(state.error, { t, tPlural })}
            </text>
          ) : null}

          <row {...s.selfHostDialogActions}>
            {state.kind === "expired" || state.kind === "failed" ? (
              <Button size="lg" onPress={() => void start()}>{t("selfHost.device.newCode")}</Button>
            ) : null}
            <Button variant="primary" size="lg" onPress={onClose}>{t("selfHost.device.done")}</Button>
          </row>
        </col>
    </Dialog>
  );
}
