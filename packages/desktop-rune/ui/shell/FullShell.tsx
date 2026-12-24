import { useCallback, useEffect, useState, type ReactNode } from "react";
import { readLocalOnboardingCompleted, useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import { setPendingComposerDraft } from "@/global/onboarding/chat/pending-handoff";
import type { OnboardingChatHandoff } from "@/global/onboarding/chat/use-onboarding-chat";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { beginFirstRun } from "@/features/welcome/first-run";
import { chooseFirstRunEngine } from "@/features/welcome/first-run-engine";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { startUsageNudges } from "@/features/nudges/usage-nudges-store";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { platformCapabilities } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { reportFirstAppPaint } from "@/shell/app-paint";
import { LookBackdrop, LookDock, LookOverlay, LookSideDock } from "../looks/LookRuntime";
import { reportStageBand } from "./workspace-stage/viewer-geometry";
import { appRouter } from "../app/routes";
import { RouterProvider } from "../app/route-store";
import { lazyScreen, useLazyReady } from "../kit/lazy";
import { dismissLaunchSplash, holdLaunchSplashUntilLive } from "./launch-splash";
import { isAccountScope } from "@/features/cloud/cloud-conversation-cache";
import { AskStellaSelectionChip } from "./selection/AskStellaSelectionChip";
import { openPendingCatalogApp, useCatalogLaunch } from "./catalog/catalog-launch";
import { openPendingSharedView } from "./catalog/shared-view-open";
import { SharedViewRunCard } from "./catalog/SharedViewRunCard";

const OnboardingChatView = lazyScreen(() => import("../global/onboarding/chat/OnboardingChat"), (module) => module.OnboardingChat);

function OnboardingExperience({ onEnteredApp }: { onEnteredApp: () => void }) {
  const { completed: onboardingDone, complete: completeOnboarding } = useOnboardingState();
  const { hasConnectedAccount } = useAuthSessionState();

  useEffect(() => dismissLaunchSplash(), []);

  useEffect(() => {
    const api = window.desktop?.website;
    if (!api?.takeAsk) return;
    const take = () => {
      void api
        .takeAsk()
        .then((text) => {
          if (text) setPendingComposerDraft({ text, send: false });
        })
        .catch(() => undefined);
    };
    take();
    return api.onAsk(take);
  }, []);

  useEffect(() => {
    if (!onboardingDone) return;
    onEnteredApp();
  }, [onEnteredApp, onboardingDone]);

  const handleComplete = useCallback(
    (handoff: OnboardingChatHandoff) => {
      if (handoff.composerDraft) setPendingComposerDraft(handoff.composerDraft);
      completeOnboarding();
    },
    [completeOnboarding],
  );

  return <OnboardingChatView isAuthenticated={hasConnectedAccount} onComplete={handleComplete} />;
}

/** Longer than anything takes to fade out. */
const LAST_ACCOUNT_GONE_MS = 400;

/** True for a moment when the last account goes and when another one comes: what the last one had on screen mustn't fade out in front of the next. */
function useLastAccountLeaving(): boolean {
  const { cacheScope } = useAuthSessionState();
  // `account` outlasts the time nobody is signed in: a note naming it can still be on screen then.
  const [seen, setSeen] = useState({ scope: cacheScope, account: cacheScope });
  useEffect(() => {
    if (cacheScope === seen.scope) return;
    const settle = () => setSeen({ scope: cacheScope, account: isAccountScope(cacheScope) ? cacheScope : seen.account });
    const timer = setTimeout(settle, isAccountScope(seen.account) ? LAST_ACCOUNT_GONE_MS : 0);
    return () => clearTimeout(timer);
  }, [cacheScope, seen]);
  return isAccountScope(seen.account) && cacheScope !== seen.account && cacheScope !== seen.scope;
}

function ShellChrome({ windowMode, children }: { windowMode: "app" | "onboarding"; children: ReactNode }) {
  const t = useT();
  const lastAccountLeaving = useLastAccountLeaving();
  return (
    <col id="window-shell" w="full" h="full" grow={1} minH={0} clip={0} instant={lastAccountLeaving} label={windowMode === "onboarding" ? t("shell.onboardingLabel") : undefined}>
      <LookBackdrop />
      {windowMode === "app" ? <LookSideDock side="top" /> : null}
      <row id="full-body" w="full" grow={1} minH={0} onLayout={(r) => reportStageBand(r.y, r.h)}>
        {windowMode === "app" ? <LookDock /> : null}
        {children}
        {windowMode === "app" ? <LookSideDock side="end" /> : null}
      </row>
      {windowMode === "app" ? <LookSideDock side="bottom" /> : null}
      {windowMode === "app" ? <LookOverlay /> : null}
    </col>
  );
}

/** A catalog App waiting for the panel (a new install's first launch, a `stella://app` link) opens once the app is up. */
function CatalogAppOpener() {
  useEffect(() => {
    void openPendingCatalogApp();
    return window.desktop?.catalog?.onChanged?.(() => void openPendingCatalogApp());
  }, []);
  useEffect(() => {
    void openPendingSharedView();
    return window.desktop?.sharedViews?.onPending?.(() => void openPendingSharedView());
  }, []);
  return <SharedViewRunCard />;
}

const HostedChatSurface = () => (
  <>
    <RouterProvider router={appRouter()} />
    <AskStellaSelectionChip />
    {platformCapabilities.onboarding ? <CatalogAppOpener /> : null}
  </>
);

const WebsiteShell = () => (
  <ShellChrome windowMode="app">
    <HostedChatSurface />
  </ShellChrome>
);

const DesktopFullShell = () => {
  const { completed: onboardingDone, hydrated: onboardingHydrated, complete: completeOnboarding } = useOnboardingState();
  const [hasEnteredApp, setHasEnteredApp] = useState(() => readLocalOnboardingCompleted());

  // A new install opens straight into its chat, where the welcome makes the first move; known at the first frame,
  // so no frame of setup comes first. Only a self-hosted server's install still walks through pairing.
  const catalog = useCatalogLaunch();
  const selfHosted = useSelfHostedServer();
  const skipSetup = !onboardingDone && (catalog?.mode === "first" || !selfHosted);

  const onboardingResolved = onboardingHydrated || onboardingDone;
  const appReady = onboardingResolved && onboardingDone && hasEnteredApp;
  const needsOnboarding = onboardingHydrated && !onboardingDone;
  const onboardingReady = useLazyReady(needsOnboarding, OnboardingChatView);

  useEffect(() => {
    if (!needsOnboarding) return;
    beginFirstRun();
    if (!skipSetup) return;
    startUsageNudges(false);
    recordAnonymousCount({ type: "setup_step", step: "chat" });
    void chooseFirstRunEngine().finally(() => recordAnonymousCount({ type: "engine_chosen" }));
    completeOnboarding();
  }, [needsOnboarding, skipSetup, completeOnboarding]);

  useEffect(() => {
    if (!onboardingResolved || !onboardingDone) return;
    const timer = window.setTimeout(() => setHasEnteredApp(true), 0);
    return () => window.clearTimeout(timer);
  }, [onboardingDone, onboardingResolved]);

  useEffect(() => reportFirstAppPaint(), []);

  useEffect(() => {
    window.desktop?.ui.setAppReady?.(appReady);
  }, [appReady]);

  useEffect(() => {
    if (appReady) holdLaunchSplashUntilLive();
  }, [appReady]);

  return (
    <ShellChrome windowMode={needsOnboarding && !skipSetup ? "onboarding" : "app"}>
      {appReady ? (
        <HostedChatSurface />
      ) : needsOnboarding && !skipSetup && onboardingReady ? (
        <OnboardingExperience onEnteredApp={() => setHasEnteredApp(true)} />
      ) : null}
    </ShellChrome>
  );
};

export const FullShell = () => (platformCapabilities.onboarding ? <DesktopFullShell /> : <WebsiteShell />);
