import { fixed } from "../../theme";
import { Button, Icons, Dialog, DialogHeader, DialogTitle } from "../../kit";
import { useSelfHost } from "./self-host.styles";
import { serverNow } from "@stella/contracts/server-clock";
import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";
import { qrSvgDataUrl } from "@stella/contracts/qr-code";

type Pairing = { pairingId: string; link: string; expiresAt: number; qr: string };

type State =
  | { kind: "starting" }
  | { kind: "ready"; pairing: Pairing }
  | { kind: "claimed"; deviceName: string | null }
  | { kind: "expired" }
  | { kind: "failed"; error: string };

const POLL_MS = 2_000;

const remaining = (expiresAt: number, now: number) => {
  const seconds = Math.max(0, Math.round((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export function ConnectDeviceDialog({ onClose }: { onClose: () => void }) {
  const s = useSelfHost();
  const t = useT();
  const [state, setState] = useState<State>({ kind: "starting" });
  const [now, setNow] = useState(() => serverNow());
  const [copied, setCopied] = useState(false);
  const pendingId = useRef<string | null>(null);

  const start = useCallback(async () => {
    const api = window.desktop?.selfHost;
    if (!api) return;
    setState({ kind: "starting" });
    const result = await api.startPairing();
    if (!result.ok) {
      setState({ kind: "failed", error: result.error });
      return;
    }
    const qr = qrSvgDataUrl(result.link, {
      width: 400,
      margin: 1,
      errorCorrection: "M",
      dark: fixed.black,
      light: fixed.white,
    });
    pendingId.current = result.pairingId;
    setState({ kind: "ready", pairing: { ...result, qr } });
  }, []);

  useEffect(() => {
    void start();
    return () => {
      const id = pendingId.current;
      pendingId.current = null;
      if (id) void window.desktop?.selfHost?.cancelPairing(id);
    };
  }, [start]);

  const pairingId = state.kind === "ready" ? state.pairing.pairingId : null;
  const expiresAt = state.kind === "ready" ? state.pairing.expiresAt : 0;
  useEffect(() => {
    if (!pairingId) return;
    let stopped = false;
    const tick = window.setInterval(() => setNow(serverNow()), 1_000);
    const poll = async () => {
      if (stopped) return;
      const status = await window.desktop?.selfHost?.pairingStatus(pairingId);
      if (stopped || !status) return;
      if (status.ok && status.status === "claimed") {
        pendingId.current = null;
        setState({ kind: "claimed", deviceName: status.deviceName });
        return;
      }
      if ((status.ok && status.status !== "pending") || serverNow() > expiresAt) {
        pendingId.current = null;
        setState({ kind: "expired" });
        return;
      }
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    let timer = window.setTimeout(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(tick);
      window.clearTimeout(timer);
    };
  }, [expiresAt, pairingId]);

  const copyLink = useCallback(async (link: string) => {
    const ok = await copyTextToClipboard(link);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1_500);
  }, []);

  return (
    <Dialog id="connect-device-dialog" open onOpenChange={(open) => (!open ? onClose() : undefined)} fit>
        <DialogHeader>
          <DialogTitle>{t("selfHost.device.title")}</DialogTitle>
        </DialogHeader>
        <col {...s.selfHostDialogBody}>
          {state.kind === "claimed" ? (
            <text w="full" {...s.selfHostDialogDescription}>
              {state.deviceName
                ? t("selfHost.device.claimedNamed", { name: state.deviceName })
                : t("selfHost.device.claimed")}
            </text>
          ) : (
            <text w="full" {...s.selfHostDialogDescription}>
              {t("selfHost.device.intro")}
            </text>
          )}

          {state.kind === "ready" ? (
            <>
              <col w="full" {...s.selfHostQr}>
                <image src={state.pairing.qr} label={t("selfHost.device.qrAlt")} />
              </col>
              <row {...s.selfHostLink}>
                <text {...s.selfHostLinkText}>{state.pairing.link}</text>
                <Button size="sm" icon={Icons.stella.Copy} onPress={() => void copyLink(state.pairing.link)}>
                  {copied ? t("selfHost.device.copied") : t("selfHost.device.copy")}
                </Button>
              </row>
              <text w="full" {...s.selfHostDialogMeta}>
                {t("selfHost.device.expires", { time: remaining(state.pairing.expiresAt, now) })}
              </text>
            </>
          ) : state.kind === "starting" ? (
            <col w="full" {...s.selfHostQr} {...s.selfHostQrPlaceholder} />
          ) : state.kind === "expired" ? (
            <text w="full" {...s.selfHostDialogError} role="status">
              {t("selfHost.device.expired")}
            </text>
          ) : state.kind === "failed" ? (
            <text w="full" {...s.selfHostDialogError} role="alert">
              {state.error}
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
