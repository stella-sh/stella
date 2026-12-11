import { Button, Dialog, DialogHeader, DialogTitle, TextField, Icon, Icons } from "../../kit";
import { useSelfHost } from "../self-host/self-host.styles";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useT, useTPlural } from "@/shared/i18n";
import type { P2pNearbyComputer } from "@stella/contracts/p2p";
import { localizeP2pError } from "@stella/contracts/p2p-errors";
import { p2p, useLocalNetwork } from "./use-devices";
import { useDevicesStyles } from "./devices.styles";

const NONE: P2pNearbyComputer[] = [];
const noop = () => () => {};

/** Pairs this device to another computer's Stella: one on this network with the six digits it
 *  shows, or anywhere with the code from its Connect a device dialog. */
export function EnterCodeDialog({ initialCode, onClose, onPaired }: { initialCode?: string; onClose: () => void; onPaired: (conversationId: string | null) => void }) {
  const s = useSelfHost();
  const d = useDevicesStyles();
  const t = useT();
  const tPlural = useTPlural();
  const api = p2p();
  // Nearby computers are looked for only while the person has turned on finding devices on this network.
  const localNetwork = useLocalNetwork();
  const watching = api && localNetwork;
  const nearby = useSyncExternalStore(watching ? api.watchNearby : noop, watching ? api.nearby : () => NONE, () => NONE);
  const [text, setText] = useState(initialCode ?? "");
  const [asking, setAsking] = useState<P2pNearbyComputer | null>(null);
  const [digits, setDigits] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const askingRef = useRef(asking);
  askingRef.current = asking;
  const stoppedAsking = useRef<string | null>(null);

  useEffect(
    () =>
      api?.onNearbyEnded((id, reason) => {
        const current = askingRef.current;
        if (current?.id !== id) return;
        setAsking(null);
        setBusy(null);
        setDigits("");
        setError(reason === "denied" ? t("devices.nearby.denied", { name: current.name }) : t("devices.nearby.ended", { name: current.name }));
      }),
    [api, t],
  );

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(localizeP2pError(failure, { t, tPlural }));
    } finally {
      setBusy(null);
    }
  };

  const pairWithCode = () =>
    void run("code", async () => {
      if (!api || !text.trim()) return;
      onPaired((await api.pair(text)).conversationId);
    });

  const ask = (computer: P2pNearbyComputer) =>
    void run(computer.id, async () => {
      if (!api) return;
      stoppedAsking.current = null;
      try {
        await api.askNearby(computer.id);
      } catch (failure) {
        if (stoppedAsking.current === computer.id) return;
        throw failure;
      }
      setDigits("");
      setAsking(computer);
    });

  const confirm = () =>
    void run("digits", async () => {
      if (!api || !asking) return;
      onPaired((await api.confirmNearby(asking.id, digits)).conversationId);
    });

  const back = () => {
    if (asking) api?.cancelNearby(asking.id);
    setAsking(null);
    setError(null);
  };

  const unpaired = nearby.filter((c) => !c.paired);
  // Asked, and waiting for the person at that computer to allow it.
  const waitingOn = busy ? (unpaired.find((c) => c.id === busy) ?? null) : null;

  const stopWaiting = () => {
    if (!waitingOn) return;
    stoppedAsking.current = waitingOn.id;
    api?.cancelNearby(waitingOn.id);
  };

  const close = () => {
    if (asking) api?.cancelNearby(asking.id);
    stopWaiting();
    onClose();
  };

  return (
    <Dialog id="enter-code-dialog" open onOpenChange={(open) => (!open && (!busy || waitingOn) ? close() : undefined)} fit>
        <DialogHeader>
          <DialogTitle>{asking ? t("devices.nearby.digitsTitle", { name: asking.name }) : t("devices.enter.title")}</DialogTitle>
        </DialogHeader>
        {asking ? (
          <col {...s.selfHostDialogBody}>
            <text w="full" {...s.selfHostDialogDescription}>{t("devices.nearby.digitsIntro", { name: asking.name })}</text>
            <TextField id="enter-code-digits" code value={digits} spellcheck={false} autoFocus placeholder="000000" label={t("devices.nearby.digitsLabel")} hideLabel onValueChange={(next) => setDigits(next.replace(/\D/g, "").slice(0, 6))} onSubmit={() => { if (busy === null && digits.length === 6) confirm(); }} disabled={busy !== null} />
            {error ? (
              <text w="full" {...s.selfHostDialogError} role="alert">
                {error}
              </text>
            ) : null}
            <row {...s.selfHostDialogActions}>
              <Button size="lg" onPress={back} disabled={busy !== null}>{t("common.back")}</Button>
              <Button variant="primary" size="lg" onPress={confirm} disabled={busy !== null || digits.length !== 6}>
                {busy ? t("devices.enter.connecting") : t("devices.enter.connect")}
              </Button>
            </row>
          </col>
        ) : (
          <col {...s.selfHostDialogBody}>
            {localNetwork ? (
            <col w="full" gap={4}>
              <text {...d.sectionLabel}>{t("devices.nearby.title")}</text>
              {unpaired.length ? (
                <col w="full" {...d.nearbyList} role="list">
                  {unpaired.map((computer) => (
                    <row key={computer.id} w="full" {...d.nearbyRow} role="listitem">
                      <Icon icon={Icons.stella.Monitor} size={18} color={s.serverListIcon.color} />
                      <text {...d.nearbyName}>{computer.name}</text>
                      <Button size="sm" label={t("devices.nearby.connectTo", { name: computer.name })} onPress={() => ask(computer)} disabled={busy !== null}>{busy === computer.id ? t("devices.enter.connecting") : t("devices.enter.connect")}</Button>
                    </row>
                  ))}
                </col>
              ) : (
                <text w="full" {...d.nearbyEmpty}>
                  {t("devices.nearby.looking")}
                </text>
              )}
              {waitingOn ? (
                <text w="full" {...d.nearbyEmpty} role="status">
                  {t("devices.nearby.waiting", { name: waitingOn.name })}
                </text>
              ) : null}
            </col>
            ) : null}
            <text w="full" {...s.selfHostDialogDescription}>{t(localNetwork ? "devices.enter.introAfterNearby" : "devices.enter.intro")}</text>
            <TextField id="enter-code-text" code value={text} spellcheck={false} placeholder="K7M-Q2X-49P" label={t("devices.enter.label")} hideLabel onValueChange={setText} onSubmit={() => { if (busy === null && text.trim()) pairWithCode(); }} disabled={busy !== null} />
            {error ? (
              <text w="full" {...s.selfHostDialogError} role="alert">
                {error}
              </text>
            ) : null}
            <row {...s.selfHostDialogActions}>
              <Button size="lg" onPress={waitingOn ? stopWaiting : close} disabled={busy !== null && !waitingOn}>{t("common.cancel")}</Button>
              <Button variant="primary" size="lg" onPress={pairWithCode} disabled={busy !== null || !text.trim()}>
                {busy === "code" ? t("devices.enter.connecting") : t("devices.enter.connect")}
              </Button>
            </row>
          </col>
        )}
    </Dialog>
  );
}
