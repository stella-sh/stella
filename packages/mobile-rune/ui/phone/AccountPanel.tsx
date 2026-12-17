import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { resolveThemeColors } from "../../../theme";
import { useTheme } from "@/context/theme-context";
import { useCloudBrowserActions } from "@/features/cloud/use-cloud-browser-interactions";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { secureSignOut } from "@/global/auth/services/auth";
import { deleteAuthUser } from "@/global/auth/services/auth-session";
import { clearCachedToken } from "@/global/auth/services/auth-token";
import { useSelfHostedServer, useServerDiscovery } from "@/platform/backend/server-discovery";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { useT } from "@/shared/i18n";
import { setRealtimeVoiceVisible, useRealtimeVoiceAvailable, useRealtimeVoiceSetting } from "../../js/replace/ui/shared/lib/realtime-voice-visibility";
import { Icon } from "../../../desktop-rune/ui/kit";
import { AiAccountRows } from "./account/AccountRows";
import { AppearancePage } from "./account/AppearancePage";
import { ConnectStep } from "./account/engine-connect";
import { FeedbackSheet } from "./account/FeedbackSheet";
import { AndroidPermissionRow } from "./account/NotificationsPage";
import { MemoryPage } from "./account/MemoryPage";
import { SavedLoginsPage } from "./account/SavedLoginsPage";
import { ServerPage, useServerName } from "./account/ServerPage";
import { savedValuesNeedsAnswer, useSavedValuesTrust } from "../saved-values/trust";
import { leaveAccount } from "../servers/switch";
import { forgetAccountFiles } from "../servers/account-files";
import { diagnosticsSharing } from "../../js/diagnostics";
import { SubscriptionPage } from "./account/SubscriptionPage";
import { PLAN_NAME_KEYS, useAiAccounts, type AiAccounts } from "./account/use-ai-accounts";
import { phoneAlert, phoneSheet } from "./ask";
import { glyph } from "./icons";
import type { PhoneInsets } from "./insets";
import { DISABLED, DrawerPage, DrawerTitle, Hairline, NavRow, PanelPageHeader, PRESS, Rise, RowAction, SectionLabel, SettingsRow, TEXT, tapLight, Toggle, useRn } from "./kit";
import { useWarmMount } from "./stage";
import { takeAccountPage, useAccountPageRequest, useDrawerBack, useDrawerSubpage } from "./nav";
import { radius } from "../../../desktop-rune/ui/theme";

// The left drawer: who is signed in, then Stella and every AI account with what's left of each
// plan, then Appearance and Settings, and Sign out last. Each opens on its own page; a sign-in
// under way takes the page's place. Where Stella works is in Chat settings, on the right.

type Page = "root" | "subscription" | "settings" | "appearance" | "memory" | "saved-logins" | "server";

/** The page a page's back control returns to. */
const PARENT: Record<Page, Page> = { root: "root", subscription: "root", settings: "root", appearance: "root", memory: "settings", "saved-logins": "settings", server: "settings" };

const SITE_URL = ((import.meta.env.VITE_STELLA_WEB_URL as string | undefined)?.trim() || "https://stella.sh").replace(/\/+$/, "");

const initialFor = (name: string, email: string): string => {
  const match = (name || email).trim().match(/[A-Za-z0-9]/u);
  return match ? match[0].toUpperCase() : "S";
};

const errorText = (e: unknown): string => (e instanceof Error && e.message ? e.message : String(e));

const signIn = () => SIGN_IN_TOAST_ACTION.onClick();

export const AccountPanel = memo(function AccountPanel({ showing, open, insets }: { showing: boolean; open: boolean; width: number; insets: PhoneInsets }) {
  const mounted = useWarmMount(showing);
  if (!mounted) return null;
  return <AccountPages showing={showing} open={open} insets={insets} />;
});

function AccountPages({ showing, open, insets }: { showing: boolean; open: boolean; insets: PhoneInsets }) {
  const t = useT();
  const [page, setPage] = useState<Page>("root");
  const [forward, setForward] = useState(true);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [firstMount] = useState(open);
  if (!showing && page !== "root") {
    setPage("root");
    setForward(true);
  }

  const { user, hasConnectedAccount } = useAuthSessionState();
  const signedIn = Boolean(user) && hasConnectedAccount;

  const asked = useAccountPageRequest();
  useEffect(() => {
    if (!asked || !showing) return;
    const next = takeAccountPage();
    if (!next) return;
    setForward(true);
    setPage(next);
  }, [asked, showing]);

  const go = (next: Page, ahead = true) => {
    tapLight();
    setForward(ahead);
    setPage(next);
  };
  const ai = useAiAccounts();
  const connecting = ai.connecting;
  const back = () => {
    if (connecting) ai.connect.cancel();
    else go(PARENT[page], false);
  };
  const sub = connecting ?? (page === "root" ? null : page);

  useDrawerBack("account", open && sub !== null, back);
  useDrawerSubpage("account", sub !== null);

  const titles: Record<Exclude<Page, "root">, string> = {
    subscription: t("billing.mobile.sectionTitle"),
    settings: t("mobile.settings.title"),
    appearance: t("mobile.settings.appearanceSection"),
    memory: t("settings.memory.title"),
    "saved-logins": t("mobile.savedLogins.section"),
    server: t("mobile.selfHost.serverSection"),
  };

  return (
    <col grow={1} minH={0} w="full">
      {/* Stays mounted under a sub-page, so coming back finds it where it was scrolled to. */}
      <DrawerPage key="root" id="phone-account-root" insets={insets} hidden={sub !== null}>
        <AccountRoot open={open} fromClosed={firstMount} ai={ai} onOpen={go} />
      </DrawerPage>
      {sub === null ? null : (
        <DrawerPage key={`sub:${sub}`} id={`phone-account-${sub}`} insets={insets} enter={forward ? "right" : "left"}>
          <PanelPageHeader backLabel={t("mobile.common.back")} onBack={back} title={connecting ? t(PLAN_NAME_KEYS[connecting]) : titles[page as Exclude<Page, "root">]} />
          {connecting ? <ConnectStep plan={connecting} connect={ai.connect} placeName={ai.connectPlace} /> : null}
          {sub === "subscription" ? <SubscriptionPage /> : null}
          {sub === "settings" ? <SettingsPage onOpen={go} onFeedback={() => setFeedbackOpen(true)} /> : null}
          {sub === "appearance" ? <AppearancePage /> : null}
          {sub === "memory" ? <MemoryPage signedIn={signedIn} onSignIn={signIn} /> : null}
          {sub === "saved-logins" ? <SavedLoginsPage /> : null}
          {sub === "server" ? <ServerPage shown={showing} /> : null}
        </DrawerPage>
      )}
      <FeedbackSheet open={feedbackOpen} insets={insets} onClose={() => setFeedbackOpen(false)} />
    </col>
  );
}

/** Signing out of this phone. Shared by the drawer's foot and a deletion whose session has expired. */
function useSignOut() {
  const t = useT();
  const [signingOut, setSigningOut] = useState(false);
  const signOut = async () => {
    setSigningOut(true);
    try {
      await leaveAccount();
      await secureSignOut("current_device");
      // Once more now the session is gone: anything the account's work made between leaving and
      // signing out (a thumbnail, a media job's file) goes too.
      forgetAccountFiles();
      accountHintChanged();
    } catch (e) {
      void phoneAlert(t("mobile.settings.signOutLabel"), errorText(e), t("common.gotIt"));
    } finally {
      setSigningOut(false);
    }
  };
  return { signingOut, signOut };
}

function AccountRoot({ open, fromClosed, ai, onOpen }: { open: boolean; fromClosed: boolean; ai: AiAccounts; onOpen: (page: Page) => void }) {
  const c = useRn();
  const t = useT();
  const { user, isLoading } = useAuthSessionState();
  const theme = useTheme();
  const discovery = useServerDiscovery();
  const selfHosted = useSelfHostedServer();
  const savedLogins = useSavedValuesTrust();
  const { signingOut, signOut } = useSignOut();

  const signedIn = Boolean(user);
  const userName = user?.name?.trim() ?? "";
  const email = selfHosted ? t("mobile.selfHost.ownerOf", { name: discovery?.name ?? "" }) : (user?.email ?? "");
  const activeTheme = theme.themes.find((th) => th.id === theme.selectedThemeId) ?? theme.themes[0];
  const activePrimary = activeTheme ? resolveThemeColors(activeTheme, theme.resolvedColorMode === "dark").colors.primary : null;

  const confirmSignOut = async () => {
    const choice = await phoneSheet({
      title: t("mobile.settings.signOutLabel"),
      actions: [{ id: "sign-out", label: t("mobile.settings.signOut") }],
      destructive: "sign-out",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (choice === "sign-out") await signOut();
  };

  let i = 0;

  return (
    <>
      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <DrawerTitle>{t("mobile.nav.account")}</DrawerTitle>
      </Rise>

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <box h={22} />
        {signedIn ? (
          <row id="phone-account-identity" minH={48} py={4} gap={12} align="center">
            <box w={38} h={38} radius={radius.full} fill={c.surfaceInset} center shrink={false}>
              <text {...TEXT.monogram} color={c.text} maxLines={1}>
                {initialFor(userName, email)}
              </text>
            </box>
            <col grow={1} minW={0} gap={2}>
              {userName ? (
                <text {...TEXT.identityPrimary} color={c.text} maxLines={1}>
                  {userName}
                </text>
              ) : null}
              {email ? (
                <text {...(userName ? TEXT.identitySecondary : TEXT.identityPrimary)} color={userName ? c.textMuted : c.text} nowrap truncate="middle" selectable>
                  {email}
                </text>
              ) : null}
            </col>
          </row>
        ) : isLoading ? (
          <text {...TEXT.hint} color={c.textMuted}>
            {t("mobile.settings.loadingSession")}
          </text>
        ) : (
          <row
            id="phone-account-sign-in"
            role="button"
            label={t("mobile.settings.signInTitle")}
            focusable
            minH={48}
            py={4}
            gap={12}
            align="center"
            {...PRESS}
            onPress={() => {
              tapLight();
              signIn();
            }}
          >
            <box w={38} h={38} radius={radius.full} fill={c.surfaceInset} center shrink={false}>
              <Icon icon={glyph("person-circle")} size={18} color={c.accent} />
            </box>
            <text {...TEXT.navLabel} color={c.accent} grow={1} maxLines={1}>
              {t("mobile.settings.signIn")}
            </text>
            <Icon icon={glyph("chevron-right")} size={15} color={c.textMuted} />
          </row>
        )}
      </Rise>

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <SectionLabel>{t("settings.tabs.ai")}</SectionLabel>
          <AiAccountRows ai={ai} onPlans={() => onOpen("subscription")} />
        </Rise>
      ) : null}

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={18} />
        <col gap={2}>
          <NavRow
            id="phone-account-appearance"
            label={t("mobile.settings.appearanceSection")}
            trailing={t(`mobile.settings.appearance.${theme.colorMode}`)}
            trailingDot={activePrimary ? <box w={10} h={10} radius={radius.full} fill={activePrimary} shrink={false} /> : undefined}
            onPress={() => onOpen("appearance")}
          />
          <NavRow id="phone-account-settings" label={t("mobile.settings.title")} attention={signedIn && savedValuesNeedsAnswer(savedLogins)} onPress={() => onOpen("settings")} />
        </col>
      </Rise>

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <row id="phone-account-sign-out" role="button" label={t("mobile.settings.signOutLabel")} focusable={!signingOut} disabled={signingOut} minH={50} align="center" opacity={signingOut ? DISABLED : 1} {...PRESS} onPress={signingOut ? undefined : () => void confirmSignOut()}>
            <text {...TEXT.navLabel} color={c.text} grow={1} maxLines={1}>
              {signingOut ? t("mobile.settings.signingOut") : t("mobile.settings.signOut")}
            </text>
          </row>
        </Rise>
      ) : null}
    </>
  );
}

function SettingsPage({ onOpen, onFeedback }: { onOpen: (page: Page) => void; onFeedback: () => void }) {
  const c = useRn();
  const t = useT();
  const signedIn = Boolean(useAuthSessionState().user);
  const selfHosted = useSelfHostedServer();
  const voiceAvailable = useRealtimeVoiceAvailable();
  const voiceOn = useRealtimeVoiceSetting();
  const sharingDiagnostics = useSyncExternalStore(diagnosticsSharing.subscribe, () => diagnosticsSharing.get());
  const { resetProfile } = useCloudBrowserActions();
  const savedLogins = useSavedValuesTrust();
  const serverName = useServerName();
  const [resetting, setResetting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { signingOut, signOut } = useSignOut();
  const busy = signingOut || deleting;

  const resetCloudBrowser = async () => {
    const choice = await phoneSheet({
      title: t("cloudBrowser.settings.confirmTitle"),
      message: t("cloudBrowser.settings.confirmBody"),
      actions: [{ id: "reset", label: t("cloudBrowser.settings.reset") }],
      destructive: "reset",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (choice !== "reset") return;
    setResetting(true);
    let done = true;
    try {
      await resetProfile();
    } catch {
      done = false;
    } finally {
      setResetting(false);
    }
    void phoneAlert(t("cloudBrowser.settings.title"), t(done ? "cloudBrowser.settings.resetComplete" : "cloudBrowser.settings.resetFailed"), t("common.gotIt"));
  };

  const runDelete = async (): Promise<void> => {
    setDeleting(true);
    let scheduled: boolean;
    let appleManual: boolean;
    try {
      // Nothing on the phone changes until the server has recorded the deletion: a failed
      // request leaves the account, its saved-logins keys and its chats exactly as they were.
      ({ scheduled, appleManual } = await deleteAuthUser());
    } catch (e) {
      setDeleting(false);
      // An expired session can't ask for deletion: signing in again is the way forward.
      const expired = (e as { status?: unknown } | null)?.status === 401;
      const next = await phoneSheet({
        title: t("mobile.settings.deleteFailedTitle"),
        message: `${t("mobile.settings.deleteFailedBody")}\n\n${errorText(e)}`,
        actions: [expired ? { id: "signIn", label: t("mobile.settings.signIn") } : { id: "retry", label: t("mobile.settings.deleteRetry") }],
        ...(expired ? {} : { destructive: "retry" }),
        cancel: t("mobile.common.cancel"),
        alert: true,
      });
      if (next === "retry") await runDelete();
      if (next === "signIn") await signOut();
      return;
    }
    // Recorded: the server has signed every device out and dropped its push sessions. What's
    // left is this phone's own copy: saved-logins keys, the push token and cached chats.
    await leaveAccount().catch(() => undefined);
    clearCachedToken();
    forgetAccountFiles();
    accountHintChanged();
    setDeleting(false);
    void phoneAlert(
      t(scheduled ? "mobile.settings.deletionScheduledTitle" : "mobile.settings.deleteConfirmTitle"),
      [
        t(scheduled ? "settings.account.toasts.deletionScheduled" : "settings.account.toasts.accountDeleted"),
        ...(appleManual ? [t("settings.account.toasts.appleRevokeManual")] : []),
      ].join("\n\n"),
      t("common.gotIt"),
    );
  };

  const confirmDelete = async () => {
    const choice = await phoneSheet({
      title: t("mobile.settings.deleteConfirmTitle"),
      message: t("mobile.settings.deleteConfirmBody"),
      actions: [{ id: "delete", label: t("mobile.common.delete") }],
      destructive: "delete",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (choice === "delete") await runDelete();
  };

  return (
    <col w="full">
      <col gap={2}>
          {voiceAvailable ? (
            <SettingsRow label={t("settings.voiceAgent.title")}>
              <Toggle id="phone-account-voice" label={t("settings.voiceAgent.title")} value={voiceOn} onChange={(next) => void setRealtimeVoiceVisible(next)} />
            </SettingsRow>
          ) : null}
            {__native.env.platform === "android" ? <AndroidPermissionRow /> : null}
            {signedIn ? <NavRow id="phone-account-memory" label={t("settings.memory.title")} chevron onPress={() => onOpen("memory")} /> : null}
            {signedIn && savedLogins.standing !== "off" ? (
              <NavRow
                id="phone-account-saved-logins"
                label={t("mobile.savedLogins.section")}
                trailing={savedLogins.standing === "member" ? String(savedLogins.devices.length) : undefined}
                attention={savedValuesNeedsAnswer(savedLogins)}
                onPress={() => onOpen("saved-logins")}
              />
            ) : null}
            <NavRow id="phone-account-server" label={t("mobile.selfHost.serverSection")} trailing={serverName} onPress={() => onOpen("server")} />
            {signedIn ? (
              <SettingsRow label={t("cloudBrowser.settings.defaultProfile")} sub={t("cloudBrowser.settings.description")} labelLines={1} subLines={2}>
                <RowAction
                  id="phone-account-reset-browser"
                  label={resetting ? t("cloudBrowser.settings.resetting") : t("cloudBrowser.settings.reset")}
                  busy={resetting}
                  onPress={() => void resetCloudBrowser()}
                />
              </SettingsRow>
            ) : null}
            {signedIn && diagnosticsSharing.available() ? (
              <SettingsRow label={t("mobile.settings.shareDiagnostics")} sub={t("mobile.settings.shareDiagnosticsSub")}>
                <Toggle id="phone-account-diagnostics" label={t("mobile.settings.shareDiagnostics")} value={sharingDiagnostics} onChange={(next) => diagnosticsSharing.set(next)} />
              </SettingsRow>
            ) : null}
      </col>

      <Hairline space={18} />
      <SectionLabel>{t("mobile.settings.aboutSection")}</SectionLabel>
      <col gap={2} mt={2}>
        {signedIn && !selfHosted ? (
          <NavRow
            id="phone-account-feedback"
            label={t("sidebar.feedback")}
            onPress={() => {
              tapLight();
              onFeedback();
            }}
          />
        ) : null}
        <NavRow id="phone-account-terms" label={t("mobile.settings.termsOfService")} external onPress={() => openExternalUrl(`${SITE_URL}/terms`)} />
        <NavRow id="phone-account-privacy" label={t("mobile.settings.privacyPolicy")} external onPress={() => openExternalUrl(`${SITE_URL}/privacy`)} />
      </col>
          {signedIn && !selfHosted ? (
            <row
              id="phone-account-delete"
              role="button"
              label={t("mobile.settings.deleteAccountLabel")}
              focusable={!busy}
              disabled={busy}
              minH={50}
              mt={10}
              align="center"
              opacity={busy ? DISABLED : 1}
              {...PRESS}
              onPress={busy ? undefined : () => void confirmDelete()}
            >
              <text {...TEXT.navLabel} color={c.text} grow={1} maxLines={1}>
                {deleting ? t("mobile.settings.deletingAccount") : t("mobile.settings.deleteAccount")}
              </text>
            </row>
          ) : null}
    </col>
  );
}
