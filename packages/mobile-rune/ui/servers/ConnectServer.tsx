/// <reference path="../../js/natives.d.ts" />
// packages/mobile's app/connect-server: pairs the phone with a self-hosted Stella server by
// scanning the pairing code it shows (in its setup output, or in Stella on a computer), opening
// its `stella://pair?…` link, or pasting that link; then shows the server's name, address and
// version to confirm before connecting, and starts the app again on it.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { parsePairingLink, type PairingLink, type ServerCompatibility, type ServerDiscovery } from "@stella/contracts/self-host";
import { useT } from "@/shared/i18n";
import { I18nProviderBase } from "@/shared/i18n/I18nProvider";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { Icon } from "../../../desktop-rune/ui/kit";
import { alpha, font, look, radius, sheet, ThemeProvider, useTokens } from "../../../desktop-rune/ui/theme";
import { BackButton, Button, DISABLED, disabledPrimary, Field, PrimaryButton } from "../phone/kit";
import { onEngineEvent } from "../../../desktop-rune/host/bridge";
import { PhoneRequestError } from "../native/app";
import { scanQrCode } from "../native/scanner";
import { usePhoneInsets } from "../phone/insets";
import { glyph } from "../phone/icons";
import { HOSTED_SERVER_ID, launchServer } from "../../js/servers";
import { claimPairingAndSwitch, compatibilityOf, DiscoveryError, fetchServerDiscovery, PairingError, switchToServer } from "./switch";

const SIDE = 28;
const CONTROL_H = 54;
/** Every control here is a pill (the phone kit's buttons and fields). */
const CONTROL_RADIUS = radius.full;
/** Cards and notices keep a soft corner. */
const CARD_RADIUS = radius["2xl"];

const SCAN_ICON =
  '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5V6.5A2.5 2.5 0 0 1 6.5 4h2M15.5 4h2A2.5 2.5 0 0 1 20 6.5v2M20 15.5v2a2.5 2.5 0 0 1-2.5 2.5h-2M8.5 20h-2A2.5 2.5 0 0 1 4 17.5v-2M7.5 12h9"/></g>';
const GLOBE_ICON =
  '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5Z"/></g>';

type Layer = { open: boolean; link: string | null };
let state: Layer = { open: false, link: null };
const listeners = new Set<() => void>();
const set = (next: Layer) => {
  state = next;
  for (const listener of listeners) listener();
};

/** Opens the screen; with a pairing link (opened or scanned elsewhere) it checks that server at once. */
export const connectServer = {
  open: (link: string | null = null) => set({ open: true, link }),
  close: () => set({ open: false, link: null }),
};

const useLayer = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );

/** A server's pairing link opened the app (its QR code read by the system camera, or a tap). */
export function listenForServerPairingLinks() {
  onEngineEvent("open-url", ({ url }) => {
    if (typeof url === "string" && parsePairingLink(url)) connectServer.open(url);
  });
}

type Step =
  | { kind: "input"; error: string | null }
  | { kind: "checking"; link: PairingLink }
  | { kind: "confirm"; link: PairingLink; discovery: ServerDiscovery; compatibility: ServerCompatibility; error: string | null }
  | { kind: "connecting"; link: PairingLink; discovery: ServerDiscovery };

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

const useLook = sheet((c, t) => ({
  primary: { w: "full", h: CONTROL_H, radius: CONTROL_RADIUS, fill: c.primary, align: "center", justify: "center", gap: 10 },
  secondary: { w: "full", h: CONTROL_H, radius: CONTROL_RADIUS, fill: c.overlaySurface, border: c.border, align: "center", justify: "center", gap: 10 },
  notice: { w: "full", gap: 10, align: "start", fill: alpha(t.c.textWeak, 0.08), radius: CARD_RADIUS, pad: 14 },
  card: { w: "full", gap: 12, radius: CARD_RADIUS, border: c.border, pad: 16 },
}));

/** `signedOutHost`: the self-hosted server the app runs on, which has no session (or lost it). */
function ConnectServerScreen({ initialLink, signedOutHost = null }: { initialLink: string | null; signedOutHost?: string | null }) {
  const t = useT();
  const tokens = useTokens();
  const insets = usePhoneInsets();
  const s = useLook();
  const offLook = disabledPrimary(tokens);
  const [step, setStep] = useState<Step>({ kind: "input", error: null });
  const [pasted, setPasted] = useState("");
  const handled = useRef<string | null>(null);

  const errorFor = useCallback(
    (error: unknown, host: string): string => {
      if (error instanceof PairingError) {
        switch (error.reason) {
          case "expired":
            return t("mobile.selfHost.errorExpired");
          case "invalid":
            return t("mobile.selfHost.errorInvalid");
          case "too_many_attempts":
            return t("mobile.selfHost.errorAttempts");
          case "rate_limited":
            return t("mobile.selfHost.errorRateLimited");
          case "unreachable":
            return t("mobile.selfHost.unreachable", { host });
          default:
            return t("mobile.selfHost.errorServer");
        }
      }
      if (error instanceof DiscoveryError && error.reason === "not_stella") return t("mobile.selfHost.notStella", { host });
      return t("mobile.selfHost.unreachable", { host });
    },
    [t],
  );

  const startWithLink = useCallback(
    async (raw: string) => {
      const link = parsePairingLink(raw);
      if (!link) {
        setStep({ kind: "input", error: t("mobile.selfHost.invalidLink") });
        return;
      }
      setStep({ kind: "checking", link });
      try {
        const discovery = await fetchServerDiscovery(link.server);
        setStep({ kind: "confirm", link, discovery, compatibility: compatibilityOf(discovery), error: null });
      } catch (error) {
        setStep({ kind: "input", error: errorFor(error, hostOf(link.server)) });
      }
    },
    [errorFor, t],
  );

  useEffect(() => {
    if (!initialLink || handled.current === initialLink) return;
    handled.current = initialLink;
    void startWithLink(initialLink);
  }, [initialLink, startWithLink]);

  const scan = async () => {
    try {
      const code = await scanQrCode(t("mobile.selfHost.cameraHint"));
      if (code) await startWithLink(code);
    } catch (failure) {
      const code = failure instanceof PhoneRequestError ? failure.code : null;
      setStep({ kind: "input", error: code === "denied" ? t("mobile.selfHost.cameraDenied") : failure instanceof Error ? failure.message : String(failure) });
    }
  };

  const paste = async () => {
    const text = (await navigator.clipboard.readText().catch(() => "")).trim();
    if (!text) return;
    setPasted(text);
    if (parsePairingLink(text)) void startWithLink(text);
  };

  const connect = async () => {
    if (step.kind !== "confirm") return;
    const { link, discovery } = step;
    setStep({ kind: "connecting", link, discovery });
    try {
      await claimPairingAndSwitch(link, discovery);
    } catch (error) {
      setStep({ kind: "confirm", link, discovery, compatibility: compatibilityOf(discovery), error: errorFor(error, hostOf(link.server)) });
    }
  };

  const checking = step.kind === "checking";
  const connecting = step.kind === "connecting";
  const ink = tokens.c.primaryForeground;
  const title = look(32, 600, { lh: 38 / 32, em: -1.6 / 32, family: font.display });
  const body = look(17, 400, { lh: 24 / 17, em: -0.3 / 17 });
  const noticeText = look(15, 400, { lh: 21 / 15 });

  return (
    <col id="phone-connect-server" role="dialog" fixed inset={0} raise={200} fill={tokens.c.background} pt={insets.top} pb={insets.bottom + 16} keyboard={{ pad: [insets.bottom, 16] }} px={SIDE}>
      <row w="full" h={52} align="center" ml={-10}>
        {signedOutHost ? null : <BackButton id="phone-connect-server-back" label={t("mobile.selfHost.back")} onPress={() => {
          if (!connecting) connectServer.close();
        }} />}
      </row>
      {step.kind === "confirm" || step.kind === "connecting" ? (
        <col w="full" grow={1} shrink minH={0} gap={16} pt={8}>
          <col w="full" grow={1} shrink minH={0} gap={16} scrollY>
            <text role="heading" {...title} color={tokens.c.textStrong}>
              {t("mobile.selfHost.confirmTitle", { name: step.discovery.name?.trim() || hostOf(step.link.server) })}
            </text>
            <row {...s.notice}>
              <icon svg={GLOBE_ICON} name="self-host/globe" view={24} size={18} color={tokens.c.textStrong} inert />
              <text id="phone-connect-server-confirm-body" grow={1} shrink {...noticeText} color={tokens.c.textStrong}>
                {t("mobile.selfHost.confirmBody", { host: hostOf(step.link.server) })}
              </text>
            </row>
            <col {...s.card}>
              <Detail label={t("mobile.selfHost.serverName")} value={step.discovery.name} />
              <Detail label={t("mobile.selfHost.serverAddress")} value={hostOf(step.link.server)} />
              <Detail label={t("mobile.selfHost.serverVersion")} value={step.discovery.version ?? t("mobile.selfHost.unknownVersion")} />
            </col>
            {step.kind === "confirm" && step.compatibility !== "ok" ? (
              <row {...s.notice}>
                <Icon icon={glyph("alert-circle")} size={18} color={tokens.c.destructive} />
                <text grow={1} shrink {...noticeText} color={tokens.c.textStrong}>
                  {step.compatibility === "server_too_old" ? t("mobile.selfHost.confirmServerTooOld") : t("mobile.selfHost.confirmAppTooOld")}
                </text>
              </row>
            ) : null}
            {step.kind === "confirm" && step.error ? (
              <text role="alert" {...noticeText} color={tokens.c.destructive}>
                {step.error}
              </text>
            ) : null}
          </col>
          <col w="full" gap={6}>
            {(() => {
              const blocked = connecting || (step.kind === "confirm" && step.compatibility !== "ok");
              return (
                <box id="phone-connect-server-confirm" role="button" label={t("mobile.selfHost.connectButton")} {...s.primary} fill={blocked ? offLook.fill : s.primary.fill} disabled={blocked} pressScale={0.98} onPress={blocked ? undefined : () => void connect()}>
                  <text {...look(17, 600, { em: -0.3 / 17 })} color={blocked ? offLook.text : ink}>
                    {connecting ? t("mobile.selfHost.connecting") : t("mobile.selfHost.connectButton")}
                  </text>
                </box>
              );
            })()}
            <PrimaryButton id="phone-connect-server-cancel" variant="ghost" label={t("mobile.common.cancel")} disabled={connecting} onPress={() => setStep({ kind: "input", error: null })} />
          </col>
        </col>
      ) : (
        <col w="full" grow={1} shrink minH={0} gap={14} pt={8} scrollY>
          <text role="heading" {...title} color={tokens.c.textStrong}>
            {t("mobile.selfHost.connectOwn")}
          </text>
          {signedOutHost ? (
            <row {...s.notice}>
              <Icon icon={glyph("alert-circle")} size={18} color={tokens.c.textStrong} />
              <text id="phone-connect-server-session-ended" grow={1} shrink {...noticeText} color={tokens.c.textStrong}>
                {t("mobile.selfHost.sessionEnded", { host: signedOutHost })}
              </text>
            </row>
          ) : null}
          <text {...body} color={tokens.c.mutedForeground}>
            {t("mobile.selfHost.connectBody")}
          </text>
          <col w="full" gap={12} mt={10}>
            <box id="phone-connect-server-scan" role="button" label={t("mobile.selfHost.scanQr")} {...s.primary} fill={checking ? offLook.fill : s.primary.fill} disabled={checking} pressScale={0.98} onPress={checking ? undefined : () => void scan()}>
              <icon svg={SCAN_ICON} name="p2p/scan" view={24} size={20} color={checking ? offLook.text : ink} inert />
              <text {...look(17, 600, { em: -0.3 / 17 })} color={checking ? offLook.text : ink}>
                {t("mobile.selfHost.scanQr")}
              </text>
            </box>
            <text {...look(11, 600, { em: 0.6 / 11 })} textCase="upper" color={tokens.c.mutedForeground} mt={8}>
              {t("mobile.selfHost.pasteLabel")}
            </text>
            <col w="full" gap={10}>
              <Field
                frameId="phone-connect-server-link-field"
                id="phone-connect-server-link"
                label={t("mobile.selfHost.pasteLabel")}
                placeholder="stella://pair?…"
                inputMode="url"
                value={pasted}
                h={CONTROL_H}
                error={step.kind === "input" && !!step.error}
                disabled={checking}
                onChange={setPasted}
                onSubmit={() => void startWithLink(pasted)}
                trailing={<Button id="phone-connect-server-paste" size="sm" icon={glyph("copy")} label={t("mobile.selfHost.paste")} onPress={() => void paste()} />}
              />
              {(() => {
                const off = !pasted.trim() || checking;
                return (
                  <box id="phone-connect-server-continue" role="button" label={t("mobile.common.continue")} {...s.secondary} disabled={off} opacity={off ? DISABLED : 1} pressScale={0.98} onPress={off ? undefined : () => void startWithLink(pasted)}>
                    <text {...look(17, 600, { em: -0.3 / 17 })} color={tokens.c.textStrong}>
                      {checking ? t("mobile.selfHost.checking") : t("mobile.common.continue")}
                    </text>
                  </box>
                );
              })()}
            </col>
            {step.kind === "input" && step.error ? (
              <text id="phone-connect-server-error" role="alert" {...noticeText} color={tokens.c.destructive}>
                {step.error}
              </text>
            ) : null}
            {signedOutHost ? (
              <box id="phone-connect-server-use-stella" role="button" label={t("mobile.selfHost.useStellaInstead")} selfAlign="start" minH={40} justify="center" pressScale={0.97} onPress={() => void switchToServer(HOSTED_SERVER_ID)}>
                <text {...look(15, 600)} color={tokens.c.textInteractive}>
                  {t("mobile.selfHost.useStellaInstead")}
                </text>
              </box>
            ) : null}
            <Button id="phone-connect-server-how-to" size="sm" selfAlign="start" icon={glyph("arrow-up-right")} label={t("mobile.selfHost.howToSelfHost")} onPress={() => openExternalUrl("https://stella.sh/self-host.md")} />
          </col>
        </col>
      )}
    </col>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  const tokens = useTokens();
  return (
    <row w="full" justify="between" gap={16}>
      <text {...look(15, 400)} color={tokens.c.textWeak}>
        {label}
      </text>
      <text {...look(15, 500)} color={tokens.c.textStrong} maxLines={1} shrink textAlign="end">
        {value}
      </text>
    </row>
  );
}

/** Over the whole app while open (signed out or in), as the connect-a-computer screen is. */
export function ConnectServerLayer() {
  const { open, link } = useLayer();
  return open ? (
    <I18nProviderBase>
      <ThemeProvider>
        <ConnectServerScreen initialLink={link} />
      </ThemeProvider>
    </I18nProviderBase>
  ) : null;
}

/** In place of the sign-in screen while the app runs on a self-hosted server without a session, as
 * packages/mobile sends it to app/connect-server with `reason: "signed-out"`. */
export function SignedOutOfServer() {
  return <ConnectServerScreen initialLink={null} signedOutHost={launchServer.kind === "self-hosted" ? hostOf(launchServer.origin) : ""} />;
}
