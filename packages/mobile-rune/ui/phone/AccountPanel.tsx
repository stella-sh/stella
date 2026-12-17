import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { resolveThemeColors } from "../../../theme";
import { useTheme } from "@/context/theme-context";
import { useCloudBrowserActions } from "@/features/cloud/use-cloud-browser-interactions";
import { accountHintChanged } from "@/global/auth/hooks/use-account-hint";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { secureSignOut } from "@/global/auth/services/auth";
import { deleteAuthUser } from "@/global/auth/services/auth-session";
import { clearCachedToken } from "@/global/auth/services/auth-token";
import { useSelfHostedServer, useServerDiscovery, useServerFeature } from "@/platform/backend/server-discovery";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { useT } from "@/shared/i18n";
import { setRealtimeVoiceVisible, useRealtimeVoiceAvailable, useRealtimeVoiceSetting } from "../../js/replace/ui/shared/lib/realtime-voice-visibility";
import { Icon } from "../../../desktop-rune/ui/kit";
import { AiPlansPage, useAiPlansSummary } from "./account/AiPlansPage";
import { AppearancePage } from "./account/AppearancePage";
import { FeedbackSheet } from "./account/FeedbackSheet";
import { AndroidPermissionRow } from "./account/NotificationsPage";
import { MemoryPage } from "./account/MemoryPage";
import { SavedLoginsPage } from "./account/SavedLoginsPage";
import { ServerPage, useServerName } from "./account/ServerPage";
import { savedValuesNeedsAnswer, useSavedValuesTrust } from "../saved-values/trust";
import { leaveAccount } from "../servers/switch";
import { forgetAccountFiles } from "../servers/account-files";
import { diagnosticsSharing } from "../../js/diagnostics";
import { SubscriptionPage, SubscriptionSummaryCard } from "./account/SubscriptionPage";
import { phoneAlert, phoneSheet } from "./ask";
import { glyph } from "./icons";
import type { PhoneInsets } from "./insets";
import { Button, DISABLED, DrawerPage, DrawerTitle, Hairline, NavRow, PanelPageHeader, PRESS, Rise, SectionLabel, SettingsRow, TEXT, tapLight, Toggle, useRn } from "./kit";
import { useWarmMount } from "./stage";
import { takeAccountPage, useAccountPageRequest, useDrawerBack, useDrawerSubpage } from "./nav";
import { radius } from "../../../desktop-rune/ui/theme";

// packages/mobile's SettingsContent in the left drawer: who is signed in, the plan, Appearance and
// Voice up front, then a "More" fold (collapsed on every opening) holding the technical rows
// (Memory, Saved logins, Server, Saved sign-ins, Share diagnostics), About and Delete account,
// and Sign out last. Each setting opens on its own page.

type Page = "root" | "subscription" | "ai-plans" | "appearance" | "memory" | "saved-logins" | "server";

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
  const [moved, setMoved] = useState(false);
  /** Subscription opened from AI plans goes back to it. */
  const [viaPlans, setViaPlans] = useState<"there" | "back" | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [firstMount] = useState(open);
  if (!showing && (page !== "root" || moved || more)) {
    setPage("root");
    setMoved(false);
    setMore(false);
  }

  const { user, hasConnectedAccount } = useAuthSessionState();
  const signedIn = Boolean(user) && hasConnectedAccount;

  const asked = useAccountPageRequest();
  useEffect(() => {
    if (!asked || !showing) return;
    const next = takeAccountPage();
    if (!next) return;
    setMoved(true);
    setPage(next);
  }, [asked, showing]);

  const go = (next: Page) => {
    tapLight();
    setViaPlans(page === "ai-plans" && next === "subscription" ? "there" : page === "subscription" && next === "ai-plans" ? "back" : null);
    setMoved(true);
    setPage(next);
  };

  const back = () => go(viaPlans === "there" ? "ai-plans" : "root");

  useDrawerBack("account", open && page !== "root", back);
  useDrawerSubpage("account", page !== "root");

  const pageTitle =
    page === "subscription"
      ? t("billing.mobile.sectionTitle")
      : page === "ai-plans"
        ? t("settings.tabs.ai")
      : page === "appearance"
        ? t("mobile.settings.appearanceSection")
        : page === "saved-logins"
          ? t("mobile.savedLogins.section")
          : page === "server"
            ? t("mobile.selfHost.serverSection")
            : t("settings.memory.title");

  return (
    <col grow={1} minH={0} w="full">
      {/* Stays mounted under a sub-page, so coming back finds it where it was scrolled to. */}
      <DrawerPage key="root" id="phone-account-root" insets={insets} hidden={page !== "root"}>
        <AccountRoot
          open={open}
          fromClosed={firstMount}
          more={more}
          onMore={() => {
            tapLight();
            setMore((m) => !m);
          }}
          onOpen={go}
          onFeedback={() => setFeedbackOpen(true)}
        />
      </DrawerPage>
      {page === "root" ? null : (
        <DrawerPage key={`sub:${page}`} id={`phone-account-${page}`} insets={insets} enter={viaPlans === "back" ? "left" : "right"}>
          <PanelPageHeader backLabel={t("mobile.common.back")} onBack={back} title={pageTitle} />
          {page === "subscription" ? <SubscriptionPage /> : null}
          {page === "ai-plans" ? <AiPlansPage onPlans={() => go("subscription")} /> : null}
          {page === "appearance" ? <AppearancePage /> : null}
          {page === "memory" ? <MemoryPage signedIn={signedIn} onSignIn={signIn} /> : null}
          {page === "saved-logins" ? <SavedLoginsPage /> : null}
          {page === "server" ? <ServerPage shown={showing} /> : null}
        </DrawerPage>
      )}
      <FeedbackSheet open={feedbackOpen} insets={insets} onClose={() => setFeedbackOpen(false)} />
    </col>
  );
}

function AccountRoot({
  open,
  fromClosed,
  more,
  onMore,
  onOpen,
  onFeedback,
}: {
  open: boolean;
  fromClosed: boolean;
  more: boolean;
  onMore: () => void;
  onOpen: (page: Page) => void;
  onFeedback: () => void;
}) {
  const c = useRn();
  const t = useT();
  const { user, isLoading } = useAuthSessionState();
  const theme = useTheme();
  const discovery = useServerDiscovery();
  const selfHosted = useSelfHostedServer();
  const billing = useServerFeature("billing");
  const voiceAvailable = useRealtimeVoiceAvailable();
  const voiceOn = useRealtimeVoiceSetting();
  const sharingDiagnostics = useSyncExternalStore(diagnosticsSharing.subscribe, () => diagnosticsSharing.get());
  const { resetProfile } = useCloudBrowserActions();
  const [resetting, setResetting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const signedIn = Boolean(user);
  const userName = user?.name?.trim() ?? "";
  const email = selfHosted ? t("mobile.selfHost.ownerOf", { name: discovery?.name ?? "" }) : (user?.email ?? "");
  const activeTheme = theme.themes.find((th) => th.id === theme.selectedThemeId) ?? theme.themes[0];
  const activePrimary = activeTheme ? resolveThemeColors(activeTheme, theme.resolvedColorMode === "dark").colors.primary : null;
  const appearanceValue = t(`mobile.settings.appearance.${theme.colorMode}`);
  const busy = signingOut || deleting;
  const savedLogins = useSavedValuesTrust();
  const serverName = useServerName();
  const aiPlans = useAiPlansSummary(signedIn);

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

      {signedIn && billing ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <SubscriptionSummaryCard onPress={() => onOpen("subscription")} />
        </Rise>
      ) : null}

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <NavRow id="phone-account-ai-plans" label={t("settings.tabs.ai")} trailing={aiPlans} chevron onPress={() => onOpen("ai-plans")} />
        </Rise>
      ) : null}

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={20} />
        <SectionLabel>{t("settings.groups.app")}</SectionLabel>
        <col gap={2} mt={2}>
          <NavRow
            id="phone-account-appearance"
            label={t("mobile.settings.appearanceSection")}
            trailing={appearanceValue}
            trailingDot={activePrimary ? <box w={10} h={10} radius={radius.full} fill={activePrimary} shrink={false} /> : undefined}
            onPress={() => onOpen("appearance")}
          />
          {voiceAvailable ? (
            <SettingsRow label={t("settings.voiceAgent.title")}>
              <Toggle id="phone-account-voice" label={t("settings.voiceAgent.title")} value={voiceOn} onChange={(next) => void setRealtimeVoiceVisible(next)} />
            </SettingsRow>
          ) : null}
        </col>
      </Rise>

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={20} />
        <MoreToggle open={more} label={t("settings.nav.more")} onPress={onMore} />
        <Fold open={more}>
          <col gap={2} mt={2}>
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
                <Button
                  id="phone-account-reset-browser"
                  size="sm"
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

          <Hairline space={20} />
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
        </Fold>
      </Rise>

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={20} />
          <row
            id="phone-account-sign-out"
            role="button"
            label={t("mobile.settings.signOutLabel")}
            focusable={!busy}
            disabled={busy}
            minH={50}
            align="center"
            opacity={busy ? DISABLED : 1}
            {...PRESS}
            onPress={busy ? undefined : () => void confirmSignOut()}
          >
            <text {...TEXT.navLabel} color={c.text} grow={1} maxLines={1}>
              {signingOut ? t("mobile.settings.signingOut") : t("mobile.settings.signOut")}
            </text>
          </row>
        </Rise>
      ) : null}
    </>
  );
}

const FOLD_S = 0.26;

/** The "More" fold's header: a quiet label and a chevron that turns as it opens. */
function MoreToggle({ open, label, onPress }: { open: boolean; label: string; onPress: () => void }) {
  const c = useRn();
  return (
    <row id="phone-account-more" role="button" label={label} expanded={open} focusable minH={50} align="center" gap={8} {...PRESS} onPress={onPress}>
      <text {...TEXT.navLabel} color={c.textMuted} grow={1} maxLines={1}>
        {label}
      </text>
      <box shrink={false} rotate={open ? Math.PI : 0} motion={{ dur: FOLD_S, bounce: 0 }}>
        <Icon icon={glyph("chevron-down")} size={15} color={c.textMuted} />
      </box>
    </row>
  );
}

/**
 * Opens in place: the height eases between 0 and the rows' own (`layout`) while they fade in.
 * Mounted on first open and kept, so closing it again plays the same ease back.
 */
function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return (
    <col w="full" minW={0} h={open ? undefined : 0} clip={0} layout={FOLD_S} inert={!open}>
      {mounted ? (
        <col w="full" minW={0} opacity={open ? 1 : 0} motion={{ dur: open ? FOLD_S : FOLD_S * 0.6 }} enter={{ opacity: 0, dur: FOLD_S }}>
          {children}
        </col>
      ) : null}
    </col>
  );
}
