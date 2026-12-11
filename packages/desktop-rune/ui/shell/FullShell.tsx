import { useCallback, useEffect, useState, type ReactNode } from "react";
import { readLocalOnboardingCompleted, useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import { setPendingComposerDraft } from "@/global/onboarding/chat/pending-handoff";
import type { OnboardingChatHandoff } from "@/global/onboarding/chat/use-onboarding-chat";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { beginFirstRun } from "@/features/welcome/first-run";
import { platformCapabilities } from "@/platform/capabilities";
import { reportFirstAppPaint } from "@/shell/app-paint";
import { LookBackdrop, LookDock, LookOverlay, LookSideDock } from "../looks/LookRuntime";
import { reportStageBand } from "./workspace-stage/viewer-geometry";
import { appRouter } from "../app/routes";
import { RouterProvider } from "../app/route-store";
import { lazyScreen, useLazyReady } from "../kit/lazy";
import { dismissLaunchSplash, holdLaunchSplashUntilLive } from "./launch-splash";
import { AskStellaSelectionChip } from "./selection/AskStellaSelectionChip";

// First run only: every later launch skips it.
const OnboardingChatView = lazyScreen(() => import("../global/onboarding/chat/OnboardingChat"), (module) => module.OnboardingChat);

function OnboardingExperience({ onEnteredApp }: { onEnteredApp: () => void }) {
  const { completed: onboardingDone, complete: completeOnboarding } = useOnboardingState();
  const { hasConnectedAccount } = useAuthSessionState();

  useEffect(() => dismissLaunchSplash(), []);

  // A `stella://ask` request that comes before setup is done waits for the first chat's composer.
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

/** `.window-shell.full`: the shifting gradient behind `.full-body`. */
function ShellChrome({ windowMode, children }: { windowMode: "app" | "onboarding"; children: ReactNode }) {
  return (
    <col id="window-shell" w="full" h="full" grow={1} minH={0} clip={0} label={windowMode === "onboarding" ? "Onboarding" : undefined}>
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

const HostedChatSurface = () => (
  <>
    <RouterProvider router={appRouter()} />
    <AskStellaSelectionChip />
  </>
);

const WebsiteShell = () => (
  <ShellChrome windowMode="app">
    <HostedChatSurface />
  </ShellChrome>
);

const DesktopFullShell = () => {
  const { completed: onboardingDone, hydrated: onboardingHydrated } = useOnboardingState();
  const [hasEnteredApp, setHasEnteredApp] = useState(() => readLocalOnboardingCompleted());

  const onboardingResolved = onboardingHydrated || onboardingDone;
  const appReady = onboardingResolved && onboardingDone && hasEnteredApp;
  const needsOnboarding = onboardingHydrated && !onboardingDone;
  const onboardingReady = useLazyReady(needsOnboarding, OnboardingChatView);

  // A new install gets Stella's welcome in its chat once setup is done.
  useEffect(() => {
    if (needsOnboarding) beginFirstRun();
  }, [needsOnboarding]);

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
    <ShellChrome windowMode={needsOnboarding ? "onboarding" : "app"}>
      {appReady ? <HostedChatSurface /> : needsOnboarding && onboardingReady ? <OnboardingExperience onEnteredApp={() => setHasEnteredApp(true)} /> : null}
    </ShellChrome>
  );
};

export const FullShell = () => (platformCapabilities.onboarding ? <DesktopFullShell /> : <WebsiteShell />);
