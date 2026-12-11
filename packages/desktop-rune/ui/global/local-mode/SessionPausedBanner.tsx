import { memo } from "react";
import { Notice } from "../../kit";
import { useLocalMode } from "./local-mode.styles";
import { useT } from "@/shared/i18n";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { useChatStore } from "@/context/chat-store-context";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { accountLabel } from "@/global/auth/hooks/use-account-hint";

/** "Session paused": a kit Notice on a small floating surface over the chat, with Sign in. */
export const SessionPausedBanner = memo(function SessionPausedBanner() {
  const s = useLocalMode();
  const t = useT();
  const { storageMode } = useChatStore();
  const { status } = useAuthBootstrapState();
  const { user } = useAuthSessionState();
  if (status !== "reauth_required" || storageMode !== "cloud") return null;
  const account = accountLabel(user);
  return (
    <row {...s.localModeBanner}>
      <Notice size="sm" actions={[{ label: t("common.signIn"), variant: "primary", onPress: () => SIGN_IN_TOAST_ACTION.onClick() }]}>
        <text {...s.localModeBannerText} spans={[{ t: t("global.sessionPaused.title"), w: 600, c: s.localModeBannerLead.color }, { t: ` ${account ? t("global.sessionPaused.bodyAs", { account }) : t("global.sessionPaused.body")}` }]} />
      </Notice>
    </row>
  );
});