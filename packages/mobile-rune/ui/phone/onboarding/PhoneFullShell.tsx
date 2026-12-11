import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { RouterProvider } from "../../../../desktop-rune/ui/app/route-store";
import { useTheme } from "@/context/theme-context";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { refreshAuthSession, useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { beginFirstRun } from "@/features/welcome/first-run";
import { useT } from "@/shared/i18n";
import { ThemeBackdrop, alpha } from "../../../../desktop-rune/ui/theme";
import { appRouter } from "../../../../desktop-rune/ui/app/routes";
import { dismissLaunchSplash } from "../../../../desktop-rune/ui/shell/launch-splash";
import { AskStellaSelectionChip } from "../../../../desktop-rune/ui/shell/selection/AskStellaSelectionChip";
import { connectComputer } from "../../computer/ConnectComputer";
import { useComputerMode } from "../../computer/computer-mode";
import { connectServer } from "../../servers/ConnectServer";
import { CARD_TEXT, useOnboardingColors } from "./card";
import { OnboardingScreen } from "./OnboardingScreen";
import { Button } from "../kit";
import { phoneOnboarding, usePhoneOnboardingPending } from "./state";

/** Wait before showing neutral slow-startup feedback on a fresh signed-out launch. */
const SLOW_STARTUP_MS = 2_500;
/** Minimum gap between automatic foreground-return retries while on the startup fallback. */
const MIN_VISIBLE_RETRY_GAP_MS = 3_000;

type StartupFallbackMode = "none" | "slow" | "offline";

/** Planned client deadlines/aborts are slow/unanswered, not definitive offline transport failures. */
const isPlannedTimeoutMessage = (message: string | undefined): boolean =>
  typeof message === "string" && /did not answer within|stopped responding for|timed out|timeout|aborted/i.test(message);

/** desktop-rune's ShellChrome: the theme's gradient behind `full-body`. Past onboarding it doesn't
 * clip: the chat list runs up out of it, past the status bar's foot to the screen's top edge, under
 * its fade (PhoneChatColumn's lift), and a clip here would cut it flat at the safe top. */
function ShellChrome({ onboarding, children }: { onboarding: boolean; children: ReactNode }) {
  const { gradientMode, gradientColor } = useTheme();
  return (
    <col id="window-shell" w="full" h="full" grow={1} minH={0} clip={onboarding ? 0 : undefined} label={onboarding ? "Onboarding" : undefined}>
      <ThemeBackdrop mode={gradientMode} colorMode={gradientColor} />
      <row id="full-body" w="full" grow={1} minH={0}>
        {children}
      </row>
    </col>
  );
}

function Onboarding() {
  useEffect(() => {
    beginFirstRun();
    dismissLaunchSplash();
  }, []);
  return <OnboardingScreen />;
}

/**
 * Startup-only fallback for a genuinely absent session (fresh install, no cached session,
 * no connected identityIntent, no paired computer) when initial auth hits a definitive local
 * transport failure ("offline") or stalls past SLOW_STARTUP_MS ("slow", neutral copy).
 * Dismisses launch splash promptly, sends zero extra probes, never mutates global connectivity
 * or adds fake entitlements, and offers Retry, direct P2P computer pairing, or self-hosted server.
 */
function StartupFallback({ mode }: { mode: Exclude<StartupFallbackMode, "none"> }) {
  const t = useT();
  const c = useOnboardingColors();
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const lastAttemptAtRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    dismissLaunchSplash();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRetry = useCallback((force: boolean) => {
    if (retryingRef.current) return;
    if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const now = Date.now();
    if (!force && now - lastAttemptAtRef.current < MIN_VISIBLE_RETRY_GAP_MS) return;
    lastAttemptAtRef.current = now;
    retryingRef.current = true;
    setRetrying(true);
    void refreshAuthSession().finally(() => {
      retryingRef.current = false;
      if (mountedRef.current) setRetrying(false);
    });
  }, []);

  // Bounded foreground-only recheck when the user returns to the app; never hammers background.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") runRetry(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [runRetry]);

  const isOffline = mode === "offline";
  const heading = isOffline ? t("app.chat.activityPill.offline") : t("mobile.selfHost.checking");

  return (
    <col id="phone-offline-start" label={heading} w="full" h="full" grow={1} minH={0} px={24} py={24} justify="center" gap={20}>
      <col w="full" gap={8}>
        <text id="phone-offline-heading" role="heading" {...CARD_TEXT.title} size={26} lineHeight={32 / 26} color={c.text}>
          {heading}
        </text>
        <text {...CARD_TEXT.body} color={c.textMuted}>
          {t("app.apps.loadErrorBody")}
        </text>
      </col>
      <col w="full" gap={12}>
        <Button variant="primary"
          id="phone-offline-retry"
          label={retrying ? t("mobile.selfHost.checking") : t("mobile.desktop.retryLabel")}
          busy={retrying}
          
          onPress={() => runRetry(true)}
        />
        <col
          id="phone-offline-pair-computer"
          role="button"
          label={t("mobile.selfHost.pairTitle")}
          focusable
          w="full"
          px={16}
          py={14}
          gap={4}
          radius={18}
          fill={c.surface}
          border={c.border}
          borderWidth={0.5}
          pressFill={alpha(c.text, 0.06)}
          onPress={() => connectComputer.open()}
        >
          <text {...CARD_TEXT.rowTitle} color={c.text}>
            {t("mobile.selfHost.pairTitle")}
          </text>
          <text {...CARD_TEXT.rowDesc} color={c.textMuted}>
            {t("mobile.selfHost.pairBody")}
          </text>
        </col>
        <col
          id="phone-offline-connect-server"
          role="button"
          label={t("mobile.selfHost.serverTitle")}
          focusable
          w="full"
          px={16}
          py={14}
          gap={4}
          radius={18}
          fill={c.surface}
          border={c.border}
          borderWidth={0.5}
          pressFill={alpha(c.text, 0.06)}
          onPress={() => connectServer.open()}
        >
          <text {...CARD_TEXT.rowTitle} color={c.text}>
            {t("mobile.selfHost.serverTitle")}
          </text>
          <text {...CARD_TEXT.rowDesc} color={c.textMuted}>
            {t("mobile.selfHost.serverBody")}
          </text>
        </col>
      </col>
    </col>
  );
}

/**
 * A new install meets Stella in the onboarding once it has someone to talk to: signed in (the
 * sign-in screen comes first) or using a paired computer. Then the chat, with her welcome in it.
 */
export function FullShell() {
  const pending = usePhoneOnboardingPending();
  const session = useDesktopAuthSession();
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const computer = useComputerMode();
  const onboarding = pending && (hasConnectedAccount || computer !== null);

  // Only a genuinely absent fresh-install session (never cached, never connected intent,
  // never reauth_required, never paired computer, never onboarding-complete) may show startup fallback.
  const eligibleForFallback =
    pending &&
    !hasConnectedAccount &&
    !session.data &&
    computer === null &&
    session.status === "unknown" &&
    session.snapshot.identityIntent !== "connected";

  // Ordinary pending sentinel (kind: "ipc"), app-level HTTP errors (kind: "http"), and planned
  // request timeouts are NOT definitive offline transport failures.
  const hasDefinitiveAuthNetworkError =
    eligibleForFallback &&
    session.snapshot.status === "unknown" &&
    session.snapshot.error.kind === "network" &&
    !isPlannedTimeoutMessage(session.snapshot.error.message);

  const [slowTimedOut, setSlowTimedOut] = useState(false);

  useEffect(() => {
    if (!eligibleForFallback || hasDefinitiveAuthNetworkError) {
      setSlowTimedOut(false);
      return;
    }
    const timer = setTimeout(() => setSlowTimedOut(true), SLOW_STARTUP_MS);
    return () => clearTimeout(timer);
  }, [eligibleForFallback, hasDefinitiveAuthNetworkError, session.identityRevision]);

  const fallbackMode: StartupFallbackMode = !eligibleForFallback
    ? "none"
    : hasDefinitiveAuthNetworkError
      ? "offline"
      : slowTimedOut
        ? "slow"
        : "none";

  const waiting = pending && !onboarding && fallbackMode === "none" && isLoading;

  useLayoutEffect(() => {
    phoneOnboarding.setShown(onboarding);
  }, [onboarding]);
  useEffect(() => () => phoneOnboarding.setShown(false), []);

  return (
    <ShellChrome onboarding={onboarding}>
      {onboarding ? (
        <Onboarding />
      ) : fallbackMode !== "none" ? (
        <StartupFallback mode={fallbackMode} />
      ) : waiting ? null : (
        <>
          <RouterProvider router={appRouter()} />
          <AskStellaSelectionChip />
        </>
      )}
    </ShellChrome>
  );
}
