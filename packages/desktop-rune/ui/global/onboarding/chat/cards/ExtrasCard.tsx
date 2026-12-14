import { Button, Icon, Icons } from "../../../../kit";
import extensionIcon from "../../../../../public/stella-extension-icon-128.png";
import { useOnboardingChat } from "../onboarding-chat.styles";
import { useCallback, useEffect, useState } from "react";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { getPlatform } from "@/platform/desktop/platform";
import { useT } from "@/shared/i18n";
import {
  useDesktopPermissions,
  type DesktopPermissionKind,
  type DesktopPermissionStatus,
} from "@/global/permissions/use-desktop-permissions";
import { STELLA_BROWSER_EXTENSION_STORE_URL } from "@stella/contracts/browser-extension";
import type { OnboardingChatAnswer } from "@/global/onboarding/chat/onboarding-chat-flow";

const PERMISSION_POLL_MS = 3000;
const GMAIL_CONNECTOR_ID = "gmail";

const INITIAL_PERMISSION_STATUS: DesktopPermissionStatus = {
  accessibility: false,
  screen: false,
  microphone: false,
  microphoneStatus: "unknown",
};

const PERMISSION_ROWS: {
  kind: Exclude<DesktopPermissionKind, "microphone">;
  titleKey: string;
  descKey: string;
}[] = [
  {
    kind: "accessibility",
    titleKey: "onboarding.chat.extras.accessibilityTitle",
    descKey: "onboarding.chat.extras.accessibilityDesc",
  },
  {
    kind: "screen",
    titleKey: "onboarding.chat.extras.screenTitle",
    descKey: "onboarding.chat.extras.screenDesc",
  },
];

type GmailPhase = "idle" | "connecting" | "connected" | "error";

const GMAIL_SVG =
  '<g transform="translate(0 3) scale(0.272727) translate(-52 -42)"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"/><path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"/><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"/><path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"/><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"/></g>';

function GmailMark({ size }: { size: number }) {
  return <icon svg={GMAIL_SVG} name="obc/gmail" view={24} size={size} inert />;
}

function useGmailConnect(enabled: boolean) {
  const [phase, setPhase] = useState<GmailPhase>("idle");

  useEffect(() => {
    if (!enabled) return;
    const api = window.desktop?.nativeIntegrations;
    if (!api?.list) return;
    let cancelled = false;
    void api
      .list()
      .then((list) => {
        if (cancelled) return;
        if (list.some((entry) => entry.id === GMAIL_CONNECTOR_ID && entry.enabled && entry.accounts?.some((account) => account.connected))) {
          setPhase((current) => (current === "idle" ? "connected" : current));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const connect = useCallback(async () => {
    const api = window.desktop?.nativeIntegrations;
    if (!api?.enable) {
      setPhase("error");
      return;
    }
    setPhase("connecting");
    try {
      const updated = await api.enable({ id: GMAIL_CONNECTOR_ID });
      setPhase(updated.enabled ? "connected" : "error");
    } catch (error) {
      console.warn("[onboarding-chat] Gmail connect failed", error);
      setPhase("error");
    }
  }, []);

  return { phase, connect };
}

type ExtrasCardProps = {
  active: boolean;
  answered: OnboardingChatAnswer | undefined;
  canConnectGmail: boolean;
  onAnswer: (answer: OnboardingChatAnswer) => void;
};

export function ExtrasCard({ active, answered, canConnectGmail, onAnswer }: ExtrasCardProps) {
  const s = useOnboardingChat();
  const t = useT();
  const isMac = getPlatform() === "darwin";
  const open = answered === undefined;
  const permissions = useDesktopPermissions({
    enabled: isMac && open,
    pollMs: PERMISSION_POLL_MS,
    initialStatus: INITIAL_PERMISSION_STATUS,
    restartKinds: ["screen"],
  });
  const gmail = useGmailConnect(canConnectGmail && open);
  const [extensionOpened, setExtensionOpened] = useState(false);

  const handleEnable = useCallback(
    (kind: DesktopPermissionKind) => {
      void permissions.requestWithSettingsFallback(kind).catch((error) => {
        console.warn("[onboarding-chat] Permission request failed", error);
      });
    },
    [permissions],
  );

  if (!open) {
    return (
      <row {...s.obcCard} {...s.obcCardSettled}>
        <row {...s.obcCardSettledIcon}>
          <Icon icon={Icons.stella.Check} size={15} color={s.obcCardSettledIcon.color} />
        </row>
        <col {...s.obcCardSettledText}>
          <text {...s.obcCardSettledTitle}>
            {t("onboarding.chat.extras.settledTitle")}
          </text>
        </col>
      </row>
    );
  }

  return (
    <col {...s.obcCard}>
      <col {...s.obcCardSection}>
        <text role="heading" {...s.obcCardTitle}>{t("onboarding.chat.extras.heading")}</text>
        <text w="full" {...s.obcCardBody}>{t("onboarding.chat.extras.lead")}</text>
      </col>

      <col>
        {canConnectGmail ? (
          <row {...s.obcRowItem}>
            <row {...s.obcRowItemIcon}>
              <GmailMark size={20} />
            </row>
            <col {...s.obcRowItemText}>
              <text {...s.obcRowItemTitle}>{t("onboarding.chat.gmail.title")}</text>
              <text {...s.obcRowItemDesc}>{t("onboarding.chat.gmail.body")}</text>
            </col>
            {gmail.phase === "connected" ? (
              <row {...s.obcRowItemDone}>
                <Icon icon={Icons.stella.Check} size={14} color={s.obcRowItemDone.color} />
                <text {...s.obcRowItemDone}>{t("onboarding.chat.gmail.connected")}</text>
              </row>
            ) : (
              <Button size="sm" busy={gmail.phase === "connecting"} icon={gmail.phase === "connecting" ? Icons.stella.LoaderCircle : undefined} disabled={!active} onPress={() => void gmail.connect()}>
                {gmail.phase === "connecting" ? t("onboarding.chat.gmail.connecting") : t("onboarding.chat.gmail.connect")}
              </Button>
            )}
          </row>
        ) : null}

        <row {...s.obcRowItem}>
          <row {...s.obcRowItemIcon}>
            <image src={extensionIcon} label="" w={26} h={26} />
          </row>
          <col {...s.obcRowItemText}>
            <text {...s.obcRowItemTitle}>
              {t("onboarding.chat.extras.extensionTitle")}
            </text>
            <text {...s.obcRowItemDesc}>
              {t("onboarding.chat.extras.extensionDesc")}
            </text>
          </col>
          {extensionOpened ? (
            <row {...s.obcRowItemDone}>
              <Icon icon={Icons.stella.Globe} size={14} color={s.obcRowItemDone.color} />
              <text {...s.obcRowItemDone}>{t("onboarding.chat.extras.extensionOpened")}</text>
            </row>
          ) : (
            <Button size="sm" disabled={!active} onPress={() => {
                openExternalUrl(STELLA_BROWSER_EXTENSION_STORE_URL);
                setExtensionOpened(true);
              }}>{t("onboarding.chat.extras.getExtension")}</Button>
          )}
        </row>

        {isMac
          ? PERMISSION_ROWS.map((row) => {
              const granted = permissions.status[row.kind];
              const busy = permissions.activeAction === row.kind;
              return (
                <row {...s.obcRowItem} key={row.kind}>
                  <row {...s.obcRowItemIcon}>
                    <Icon icon={row.kind === "screen" ? Icons.stella.AppWindowMac : Icons.stella.Eye} size={16} color={s.obcRowItemIcon.color} />
                  </row>
                  <col {...s.obcRowItemText}>
                    <text {...s.obcRowItemTitle}>{t(row.titleKey)}</text>
                    <text {...s.obcRowItemDesc}>{t(row.descKey)}</text>
                  </col>
                  {granted ? (
                    <row {...s.obcRowItemDone}>
                      <Icon icon={Icons.stella.Check} size={14} color={s.obcRowItemDone.color} />
                      <text {...s.obcRowItemDone}>{t("onboarding.chat.extras.enabled")}</text>
                    </row>
                  ) : (
                    <Button size="sm" disabled={!active || busy} onPress={() => handleEnable(row.kind)}>{busy ? t("common.loading") : t("onboarding.chat.extras.enable")}</Button>
                  )}
                </row>
              );
            })
          : null}
      </col>

      {gmail.phase === "error" ? (
        <text w="full" {...s.obcCardFine} {...s.obcCardFineError} role="alert">
          {t("onboarding.chat.gmail.error")}
        </text>
      ) : null}

      {isMac && permissions.restartRecommended ? (
        <row {...s.obcActions}>
          <text {...s.obcActionsHint}>{t("onboarding.chat.extras.restartHint")}</text>
          <row {...s.obcActionsSpacer} />
          <Button variant="ghost" size="sm" disabled={permissions.isRestarting} onPress={() => void permissions.restart()}>{t("onboarding.chat.extras.restart")}</Button>
        </row>
      ) : null}

      <row {...s.obcActions}>
        <Button variant="primary" size="lg" disabled={!active} onPress={() => onAnswer("done")}>{t("onboarding.chat.extras.start")}</Button>
        <row {...s.obcActionsSpacer} />
        <text {...s.obcActionsHint}>{t("onboarding.chat.extras.hint")}</text>
      </row>
    </col>
  );
}
