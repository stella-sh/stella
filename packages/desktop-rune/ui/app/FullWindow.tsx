import { LookRuntime } from "../looks/LookRuntime";
import { memo, useEffect, type ReactNode } from "react";
import { BackendAuthProvider } from "@/global/auth/BackendAuthProvider";
import { I18nProvider } from "@/shared/i18n/RemoteI18nProvider";
import { engine } from "../kit/engine";
import { useLocale } from "@/shared/i18n/I18nProvider";
import { localeDir } from "@stella/contracts/locales";
import { BootstrapStateProvider } from "@/bootstrap/bootstrap-state";
import { UiStateProvider } from "@/context/ui-state";
import { CanvasShareProvider } from "@/features/canvas-share/canvas-share-context";
import { VoiceErrorToastListener } from "@/features/voice/runtime/VoiceErrorToastListener";
import { CaptureErrorToastListener } from "@/shell/CaptureErrorToastListener";
import { ChatStoreProvider } from "@/context/chat-store";
import { AppBootstrap } from "@/bootstrap/AppBootstrap";
import { UserAskEventsLayer } from "@/features/user-ask/UserAskEventsLayer";
import { CloudHomeSyncBridge } from "@/features/cloud/CloudHomeSyncBridge";
import { CloudMemoryPreferenceBridge } from "@/features/cloud/CloudMemoryPreferenceBridge";
import { CloudModelSelectionBridge } from "@/features/cloud/CloudModelSelectionBridge";
import { TelemetryPreferenceBridge } from "@/features/cloud/TelemetryPreferenceBridge";
import { PlanStartedBridge } from "@/features/anonymous-counts/PlanStartedBridge";
import { AccountUsageCountsBridge } from "@/features/anonymous-counts/account-usage-counts";
import { EmotesPreferenceBridge } from "@/features/emotes/EmotesPreferenceBridge";
import { SelfHostLayer } from "@/global/self-host/SelfHostLayer";
import { NearbyRequestLayer } from "../global/devices/NearbyRequestLayer";
import { platformCapabilities } from "@/platform/capabilities";
import { prefetchAuthSessionBeforeRender } from "@/global/auth/services/auth-session";
import { seedBackendAccountBeforeRender } from "@/global/auth/hooks/use-cloud-conversation-session";
import { installRendererErrorReporting } from "@/platform/diagnostics/report-error";
import { ThemeProvider, useTokens } from "../theme";
import { ToastRegion } from "../kit";
import { ErrorBoundary } from "./ErrorBoundary";
import { FullShell } from "../shell/FullShell";
import { LaunchSplash } from "../shell/LaunchSplash";
import { useNotificationToastSpace } from "../features/notifications/NotificationBell";
import { UpdateTransitionLayer, useUpdateTransitionAppLook } from "../shell/update-transition/UpdateTransitionLayer";
import { ViewsAccountBridge } from "../views/ViewsAccountBridge";
import { ViewShots } from "../views/ViewShots";
import { RemoteExecutionConsentLayer } from "../global/execution/RemoteExecutionConsentLayer";
import { DeviceWorkOfferLayer } from "../global/execution/DeviceWorkOfferLayer";
import { PresenceBridge } from "../features/presence/PresenceBridge";
import { SavedValuesDeviceLayer } from "@/global/saved-values/SavedValuesDeviceLayer";

function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <AppToastRegion />
    </>
  );
}

function AppToastRegion() {
  return <ToastRegion top={48 + useNotificationToastSpace()} />;
}

const AUTO_REPAIR_SIGNATURE_KEY = "stella:auto-repair:last-signature";

let booted = false;
function bootOnce() {
  if (booted) return;
  booted = true;
  document.documentElement.dataset.stellaWindow = "full";
  installRendererErrorReporting();
  prefetchAuthSessionBeforeRender();
  seedBackendAccountBeforeRender();
}

function AppProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider>
      <ThemeProvider>
        <ToastProvider>
          {platformCapabilities.nativeBridges ? (
            <>
                <VoiceErrorToastListener />
                <CaptureErrorToastListener />
            </>
          ) : null}
          <BootstrapStateProvider>
            <UiStateProvider>
              <CanvasShareProvider>{children}</CanvasShareProvider>
            </UiStateProvider>
          </BootstrapStateProvider>
        </ToastProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

function App() {
  const t = useTokens();
  useEffect(() => {
    if (!platformCapabilities.nativeBridges) return;
    const timer = window.setTimeout(() => window.sessionStorage.removeItem(AUTO_REPAIR_SIGNATURE_KEY), 20_000);
    return () => window.clearTimeout(timer);
  }, []);
  const transitionLook = useUpdateTransitionAppLook();
  const locale = useLocale();
  const dir = localeDir(locale);
  // The engine's text takes the interface language too: Han text in a Japanese interface draws in Japanese fonts.
  useEffect(() => engine.locale(locale, dir), [locale, dir]);
  return (
    <>
    <col id="app" w="full" h="full" fill={t.c.background} dir={dir} {...transitionLook}>
      <ChatStoreProvider>
        <AppBootstrap />
        <PresenceBridge />
        <CloudMemoryPreferenceBridge />
        <EmotesPreferenceBridge />
        {platformCapabilities.nativeBridges ? <CloudModelSelectionBridge /> : null}
        {platformCapabilities.nativeBridges ? <TelemetryPreferenceBridge /> : null}
        {platformCapabilities.nativeBridges ? <PlanStartedBridge /> : null}
        {platformCapabilities.nativeBridges ? <AccountUsageCountsBridge /> : null}
        <CloudHomeSyncBridge />
        <UserAskEventsLayer />
        <ViewsAccountBridge />
        <ViewShots />
        {platformCapabilities.nativeBridges ? <RemoteExecutionConsentLayer /> : null}
        {platformCapabilities.nativeBridges ? <DeviceWorkOfferLayer /> : null}
        {platformCapabilities.nativeBridges ? <SavedValuesDeviceLayer /> : null}
        {platformCapabilities.nativeBridges ? <SelfHostLayer /> : null}
        {platformCapabilities.nativeBridges ? <NearbyRequestLayer /> : null}
        <FullShell />
      </ChatStoreProvider>
      <LookRuntime />
      <LaunchSplash />
    </col>
    <UpdateTransitionLayer />
    </>
  );
}

export const FullWindow = memo(function FullWindow() {
  bootOnce();
  return (
    <ErrorBoundary>
      <BackendAuthProvider enableRuntimeEffects>
        <AppProviders>
          <App />
        </AppProviders>
      </BackendAuthProvider>
    </ErrorBoundary>
  );
});
