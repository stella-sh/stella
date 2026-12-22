import { useChatStorageMode, peekPrivateConversation, selectPrivateConversation } from "@/features/chat/services/chat-storage-preference";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChatRuntimeProvider } from "@/context/chat-runtime";
import { ChatMessageAlerts } from "@/features/chat-alerts/ChatMessageAlerts";
import { UsageNudges } from "@/features/nudges/UsageNudges";
import { MultiPlanTipDialog } from "@/features/multi-plan/MultiPlanTipDialog";
import { SelfModTipDialog } from "@/features/self-mod-tip/SelfModTipDialog";
import { useChatComposer, useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { translateNow, useT } from "@/shared/i18n";
import { setNotificationAccountScope } from "@/features/notifications/notification-store";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useShellConversationSource } from "@/global/auth/hooks/use-shell-conversation-source";
import { cloudConversationBelongsToOwnerSubject, resolveCloudConversationForShell, resolveCloudConversationRoute } from "@/features/cloud/cloud-conversation-selection";
import { readActiveCloudConversationIdCache, writeActiveCloudConversationIdCache } from "@/features/cloud/cloud-conversation-cache";
import { readOwnerGeneration } from "@/features/cloud/paused-account";
import { retireCloudConversationClientAuthority } from "@/features/cloud/conversation-store";
import { provideRemoteConversations } from "@stella/contracts/remote-conversations";
import { cloudAttachmentsStore } from "@/features/cloud/cloud-composer-store";
import { retireCloudExecutionClientAuthority } from "@/features/cloud/cloud-execution-store";
import type { WorkspaceStageHandle } from "@/shell/workspace-stage/WorkspaceStage";
import { useFileViewerStageOpen } from "@/features/workspace-display/file-viewer-store";
import { useTabStageVisible } from "@/features/workspace-display/tab-stage-visible";
import { STELLA_COMPOSE_TEXT_EVENT, type StellaComposeTextDetail } from "@/shared/lib/stella-orb-chat";
import { MobileActivityNotificationsBridge } from "@/global/mobile/MobileActivityNotificationsBridge";
import { ScheduleZoneReporter } from "@/features/schedule/use-schedule-zone";
import { useDictationToggleBridge } from "@/shell/root-chrome/use-dictation-toggle-bridge";
import { CompanionBridge } from "@/shell/companion/use-companion-bridge";
import { AppSourceNotifications } from "../../features/app-source/AppSourceNotifications";
import { EmailNotifications } from "@/features/email/EmailNotifications";
import { MeetingTranscriber } from "@/features/meetings/MeetingTranscriber";
import { MemorySyncNotifications } from "@/features/cloud/MemorySyncNotifications";
import { DriveLocalOnlyNotifications } from "@/features/cloud/DriveLocalOnlyNotifications";
import { SavedValuesNotifications } from "@/features/saved-values/SavedValuesNotifications";
import { useDisplayPayloadRouting } from "@/shell/root-chrome/use-display-payload-routing";
import { useLastLocationRestore } from "../../shell/root-chrome/use-last-location-restore";
import { usePersistLastLocation } from "../../shell/root-chrome/use-persist-last-location";
import { platformCapabilities } from "@/platform/capabilities";
import { dismissLaunchSplash } from "../../shell/launch-splash";
import { ShellTopBarFull } from "../../shell/ShellTopBarFull";
import { ChatReach } from "../../looks/chat-reach";
import { useLook } from "../../looks/seams";
import { FileAudioHost } from "../../shell/display/media-tab/FileAudio";
import { WorkspaceStage, useSidePane } from "../../shell/workspace-stage/WorkspaceStage";
import { ChatWidthContext } from "../../shell/workspace-stage/page-state";
import { useSplitMoving } from "../../shell/workspace-stage/side-split";
import { CloudStartupFailure } from "../../shell/CloudStartupFailure";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { TopInsetContext } from "../../shell/top-inset";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { CoveredSurface } from "../../kit";
import { Outlet, useNavigate, useRouter, useRouterState } from "../route-store";
import { ChatColumn } from "../../chat/ChatColumn";
import { SelfHostPairScreen } from "../../global/self-host/SelfHostPairScreen";
import { SignedOutLocalSync } from "../../global/local-mode/SignedOutLocalSync";
import { SignOutDialog } from "../../global/auth/SignOutDialog";
import { TelemetryOptInDialog } from "../../global/telemetry/TelemetryOptInDialog";
import { UpkeepOptInDialog } from "../../features/upkeep/UpkeepOptInDialog";
import { ShowStellaIntroDialog } from "../../features/show-stella/ShowStellaIntroDialog";
import { AlwaysOnOptInDialog } from "../../features/always-on/AlwaysOnOptInDialog";
import { AccountSwitchGuard } from "../../global/local-mode/AccountSwitchGuard";
import { FullShellDialogs } from "../../shell/full-shell-dialogs";
import { SettingsDialogHost } from "@/settings/SettingsDialogHost";
import { WhatsNewDialogHost } from "../../features/whats-new/WhatsNewDialog";
import { FeedbackDialogHost } from "../../shell/FeedbackDialogHost";
import { PlanUsageDialogHost } from "../../shell/PlanUsageDialogHost";
import { AiSignInHost } from "../../global/ai-accounts/AiSignInHost";
import { ContextMenuHost } from "../../platform/context-menu/ContextMenuHost";
import { ProviderConnectedDialog } from "@/settings/ProviderConnectedDialog";
import { DictationKeyDialog } from "@/chat/DictationKeyDialog";
import { SubscriptionUpgradeDialog } from "../../global/billing/SubscriptionUpgradeDialog";
import { noteSignInFrom } from "@/global/auth/sign-in-from";

const pairedComputers = () => globalThis.stella!.host!.p2p.conversations;
let pairedProvided = false;
const providePairedComputers = () => {
  if (pairedProvided || !globalThis.stella?.host?.p2p) return;
  pairedProvided = true;
  provideRemoteConversations({
    owns: (conversationId) => pairedComputers().owns(conversationId),
    channel: (conversationId) => pairedComputers().channel(conversationId),
    startTurn: (conversationId, turn, signal, onOffer) =>
      pairedComputers().startTurn(conversationId, turn, signal, onOffer),
    withdrawTurn: (conversationId, clientMsgId, signal) =>
      pairedComputers().withdrawTurn(conversationId, clientMsgId, signal),
    localCopy: async (conversationId, path) => (await pairedComputers().localCopy(conversationId, path)) ?? null,
    away: (conversationId) => pairedComputers().away(conversationId),
    subscribe: (listener) => globalThis.stella!.host!.p2p.subscribe(listener),
    drive: (conversationId) => pairedComputers().owner(conversationId)?.client ?? null,
  });
};

const SignInScreen = lazyScreen(() => import("../../global/auth/SignInScreen"), (module) => module.SignInScreen);

export function RootLayout() {
  providePairedComputers();
  const t = useT();
  const { state, setConversationId } = useUiState();
  const storageMode = useChatStorageMode();
  const isPrivate = storageMode === "local";
  const [privateSelectionError, setPrivateSelectionError] = useState<
    string | null
  >(null);
  const [privateSelectionAttempt, setPrivateSelectionAttempt] = useState(0);
  const cloudSession = useCloudConversationSession();
  const {
    error: authBootstrapError,
    authBootstrapStatus,
    accountScope,
    ownerSubject,
    retryAuthBootstrap,
    refreshMainConversation,
  } = cloudSession;
  const isOnChatRoute = useRouterState({ select: (s) => s.location.pathname === "/chat" });
  const routerConversationId = useRouterState({
    select: (s) =>
      s.location.pathname === "/chat"
        ? ((s.location.search as { c?: string }).c ?? null)
        : null,
  });
  const router = useRouter();
  const routeIntent = `${isOnChatRoute ? "chat" : "other"}:${routerConversationId ?? ""}`;
  const [privateSelection, setPrivateSelection] = useState<{
    intent: string;
    id: string;
  } | null>(() => {
    const known = isPrivate ? peekPrivateConversation(routerConversationId) : null;
    return known ? { intent: routeIntent, id: known } : null;
  });
  useEffect(() => {
    if (!isPrivate) {
      setPrivateSelection(null);
      return;
    }
    let canceled = false;
    setPrivateSelectionError(null);
    void selectPrivateConversation(routerConversationId)
      .then((id) => {
        if (canceled) return;
        setPrivateSelection({ intent: routeIntent, id });
        if (isOnChatRoute && routerConversationId !== id) {
          void router.navigate({
            to: "/chat",
            search: (prev) => ({ ...prev, c: id }),
            replace: true,
          });
        }
      })
      .catch((error) => {
        if (!canceled)
          setPrivateSelectionError(
            error instanceof Error
              ? error.message
              : translateNow("shell.startup.openLocalHistoryFailed"),
          );
      });
    return () => {
      canceled = true;
    };
  }, [
    isPrivate,
    routeIntent,
    routerConversationId,
    isOnChatRoute,
    router,
    privateSelectionAttempt,
  ]);
  const {
    isCloudConversationReady,
    isLoading: isAuthLoading,
    cloudConversations,
    scopedCloudConversations,
    mainCloudConversationId,
    routeIsListedOrPendingCloudConversation,
    exactCloudConversation,
    mainConversationIsListed,
    exactMainCloudConversation,
  } = useShellConversationSource({
    session: cloudSession,
    isPrivate,
    routeConversationId: routerConversationId,
  });
  const refreshedMainConversationRef = useRef<string | null>(null);
  const [mainConversationFailure, setMainConversationFailure] = useState<{
    accountScope: string;
    conversationId: string;
  } | null>(null);

  const routeOwnershipIsLoading = Boolean(
    isCloudConversationReady &&
      routerConversationId &&
      !routeIsListedOrPendingCloudConversation &&
      exactCloudConversation === undefined,
  );
  const mainOwnershipIsLoading = Boolean(
    isCloudConversationReady &&
      mainCloudConversationId &&
      mainCloudConversationId !== routerConversationId &&
      !mainConversationIsListed &&
      exactMainCloudConversation === undefined,
  );
  const routeIsOwnedCloudConversation =
    routeIsListedOrPendingCloudConversation ||
    (exactCloudConversation?.conversationId === routerConversationId &&
      cloudConversationBelongsToOwnerSubject(
        exactCloudConversation,
        ownerSubject,
      ));
  const scopedExactCloudConversation =
    exactCloudConversation &&
    cloudConversationBelongsToOwnerSubject(exactCloudConversation, ownerSubject)
      ? exactCloudConversation
      : null;
  const scopedExactMainCloudConversation =
    exactMainCloudConversation &&
    cloudConversationBelongsToOwnerSubject(
      exactMainCloudConversation,
      ownerSubject,
    )
      ? exactMainCloudConversation
      : null;
  const ownedCloudConversationCandidates = useMemo(
    () => [
      ...(scopedExactCloudConversation ? [scopedExactCloudConversation] : []),
      ...(scopedExactMainCloudConversation
        ? [scopedExactMainCloudConversation]
        : []),
      ...scopedCloudConversations,
    ],
    [
      scopedCloudConversations,
      scopedExactCloudConversation,
      scopedExactMainCloudConversation,
    ],
  );
  const shellConversationSelectionIsLoading =
    cloudConversations === undefined ||
    (isOnChatRoute ? routeOwnershipIsLoading : mainOwnershipIsLoading);
  const awaitingCloudSelection = isAuthLoading || shellConversationSelectionIsLoading;
  const cloudSelectionUnconfirmed =
    !isPrivate &&
    authBootstrapStatus === "ready" &&
    cloudSession.sessionGate.hasSession &&
    (!isCloudConversationReady || awaitingCloudSelection);
  const canResumeSavedConversation =
    !isPrivate &&
    (cloudSession.isCloudConversationPaused ||
      (platformCapabilities.nativeBridges &&
        isCloudConversationReady &&
        awaitingCloudSelection &&
        cloudSession.ownerGeneration === readOwnerGeneration(accountScope)));
  const savedConversationId = canResumeSavedConversation
    ? readActiveCloudConversationIdCache(accountScope)
    : null;
  const cachedConversationId =
    authBootstrapStatus === "reauth_required" ||
    !routerConversationId ||
    routerConversationId === savedConversationId
      ? savedConversationId
      : null;
  const conversationId = isPrivate
    ? privateSelection?.intent === routeIntent
      ? privateSelection.id
      : null
    : isCloudConversationReady && !awaitingCloudSelection
      ? resolveCloudConversationForShell({
          isOnChatRoute,
          conversations: ownedCloudConversationCandidates,
          routeConversationId: routerConversationId,
          mainConversationId: mainCloudConversationId,
          ownerSubject,
        })
      : cachedConversationId;
  const confirmedConversationId = cloudSelectionUnconfirmed ? null : conversationId;

  const settledAccountScope = cloudSession.sessionGate.sessionIsLoading
    ? null
    : accountScope;
  useLayoutEffect(() => {
    setNotificationAccountScope(settledAccountScope);
  }, [settledAccountScope]);
  useLayoutEffect(() => {
    refreshedMainConversationRef.current = null;
    setMainConversationFailure(null);
    if (settledAccountScope !== null) {
      retireCloudConversationClientAuthority(settledAccountScope);
      retireCloudExecutionClientAuthority(settledAccountScope);
    }
    cloudAttachmentsStore.clear();
    setConversationId(null);
  }, [
    accountScope,
    settledAccountScope,
    isPrivate,
    isCloudConversationReady,
    cloudSession.isCloudConversationPaused,
    setConversationId,
  ]);

  useLayoutEffect(() => {
    if (state.conversationId !== confirmedConversationId) {
      setConversationId(confirmedConversationId);
    }
  }, [confirmedConversationId, setConversationId, state.conversationId]);

  const retryMainConversation = useCallback(() => {
    refreshedMainConversationRef.current = null;
    setMainConversationFailure(null);
    refreshMainConversation();
  }, [refreshMainConversation]);

  useEffect(() => {
    if (isAuthLoading || !isOnChatRoute || !isCloudConversationReady) return;
    if (cloudConversations === undefined || routeOwnershipIsLoading) return;
    if (routeIsOwnedCloudConversation && routerConversationId) return;
    if (mainOwnershipIsLoading || !mainCloudConversationId) return;
    const fallbackConversationId = resolveCloudConversationRoute({
      conversations: ownedCloudConversationCandidates,
      routeConversationId: routerConversationId,
      mainConversationId: mainCloudConversationId,
      ownerSubject,
    });
    if (fallbackConversationId) {
      refreshedMainConversationRef.current = null;
      setMainConversationFailure(null);
      void router.navigate({
        to: "/chat",
        search: { c: fallbackConversationId },
        replace: true,
      });
      return;
    }
    if (refreshedMainConversationRef.current === mainCloudConversationId) {
      setMainConversationFailure({
        accountScope,
        conversationId: mainCloudConversationId,
      });
      return;
    }
    refreshedMainConversationRef.current = mainCloudConversationId;
    refreshMainConversation();
  }, [
    accountScope,
    cloudConversations,
    isAuthLoading,
    isCloudConversationReady,
    isOnChatRoute,
    mainCloudConversationId,
    mainOwnershipIsLoading,
    ownedCloudConversationCandidates,
    ownerSubject,
    refreshMainConversation,
    routeIsOwnedCloudConversation,
    routeOwnershipIsLoading,
    router,
    routerConversationId,
    scopedCloudConversations,
  ]);

  useEffect(() => {
    if (!confirmedConversationId || !isCloudConversationReady) return;
    writeActiveCloudConversationIdCache(accountScope, confirmedConversationId);
  }, [accountScope, isCloudConversationReady, confirmedConversationId]);

  useLastLocationRestore(router);
  usePersistLastLocation(router);

  const showsMainConversationFailure = Boolean(
    isOnChatRoute &&
      !conversationId &&
      mainConversationFailure?.accountScope === accountScope &&
      mainConversationFailure.conversationId === mainCloudConversationId,
  );
  const shellIsLive =
    conversationId !== null || (!isOnChatRoute && isCloudConversationReady);
  const wantsSignIn = authBootstrapStatus === "signed_out" && !isPrivate && !platformCapabilities.website;
  const signInReady = useLazyReady(wantsSignIn, SignInScreen);
  const shouldDismissLaunchSplash =
    shellIsLive ||
    Boolean(authBootstrapError) ||
    showsMainConversationFailure ||
    authBootstrapStatus === "reauth_required" ||
    (authBootstrapStatus === "signed_out" && (signInReady || isPrivate || platformCapabilities.website)) ||
    authBootstrapStatus === "needs_pairing";
  useEffect(() => {
    if (shouldDismissLaunchSplash) dismissLaunchSplash();
  }, [shouldDismissLaunchSplash]);

  if (isPrivate && privateSelectionError) {
    return (
      <CloudStartupFailure
        message={privateSelectionError}
        onRetry={() => setPrivateSelectionAttempt((attempt) => attempt + 1)}
      />
    );
  }

  if (authBootstrapStatus === "needs_pairing") {
    return <SelfHostPairScreen />;
  }

  if (wantsSignIn) {
    return signInReady ? <SignInScreen /> : null;
  }

  if (!isPrivate && authBootstrapError) {
    return (
      <CloudStartupFailure
        message={authBootstrapError}
        onRetry={retryAuthBootstrap}
      />
    );
  }

  if (showsMainConversationFailure) {
    return (
      <CloudStartupFailure
        message={t("shell.startup.openConversationFailed")}
        onRetry={retryMainConversation}
      />
    );
  }

  return (
    <>
      <SignOutDialog />
      <ShowStellaIntroDialog />
      <AccountSwitchGuard />
      <SignedOutLocalSync
        signedIn={authBootstrapStatus === "ready"}
        isPrivate={isPrivate}
        conversationId={confirmedConversationId}
      />
      <ChatRuntimeProvider
        activeConversationId={conversationId}
        cloudSelectionUnconfirmed={cloudSelectionUnconfirmed}
        isOnChatRoute={isOnChatRoute}
      >
        {/* Inside the chat's provider: once answered, they put the keyboard in the composer. */}
        <TelemetryOptInDialog />
        <UpkeepOptInDialog />
        <AlwaysOnOptInDialog />
        {platformCapabilities.nativeBridges ? (
          <ChatMessageAlerts conversationId={confirmedConversationId} isOnChatRoute={isOnChatRoute} />
        ) : null}
        {platformCapabilities.nativeBridges && platformCapabilities.onboarding ? (
          <>
            <UsageNudges />
            {/* Inside the chat's provider: a tip waits while the composer holds words not yet sent. */}
            <MultiPlanTipDialog />
            <SelfModTipDialog />
          </>
        ) : null}
        <FileAudioHost>
          <RootChrome conversationId={conversationId} confirmedConversationId={confirmedConversationId} />
        </FileAudioHost>
      </ChatRuntimeProvider>
    </>
  );
}

const COVER_SETTLE_MS = 320;

function ChatCover({ isOnChatRoute, children }: { isOnChatRoute: boolean; children: ReactNode }) {
  const viewerExpanded = useFileViewerStageOpen();
  const stageShown = useTabStageVisible();
  const hidden = !isOnChatRoute || viewerExpanded || stageShown;
  const [covered, setCovered] = useState(hidden);
  useEffect(() => {
    if (!hidden) {
      setCovered(false);
      return;
    }
    const timer = setTimeout(() => setCovered(true), COVER_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [hidden]);
  return <CoveredSurface covered={covered && hidden}>{children}</CoveredSurface>;
}

function RuntimeChatColumn({ conversationId }: { conversationId: string | null }) {
  const chat = useChatRuntime();
  return (
    <ChatColumn
      conversation={chat.conversation}
      composer={chat.composer}
      scroll={chat.scroll}
      conversationId={conversationId}
    />
  );
}

/** The chat's side of the window: it glides when something opens or closes beside it, and stays on the edge while that is dragged. */
function ChatSurface({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  const { width, chatW } = useSidePane();
  const dragged = useSplitMoving();
  return (
    <col id="persistent-chat-surface" absolute={{ left: 0, top: 0, right: width, bottom: 0 }} motion={{ dur: 0.28 }} instant={dragged} hidden={hidden}>
      <ChatWidthContext.Provider value={chatW}>{children}</ChatWidthContext.Provider>
    </col>
  );
}

function RootChrome({ conversationId, confirmedConversationId }: {
  conversationId: string | null;
  confirmedConversationId: string | null;
}) {
  const navigate = useNavigate();
  const activeDialog = useRouterState({ select: (s) => (s.location.search as { dialog?: "auth" | "connect" }).dialog });
  const composer = useChatComposer();

  const workspaceStageRef = useRef<WorkspaceStageHandle>(null) as RefObject<WorkspaceStageHandle | null>;

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isOnChatRoute = pathname === "/chat";
  const stage = useLook()?.layout?.stage;

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.shellPanelChrome = "true";
    return () => {
      delete root.dataset.shellPanelChrome;
    };
  }, []);

  const setDialogSearch = useCallback(
    (next: "auth" | undefined) => {
      void navigate({
        to: ".",
        search: (prev) => ({ ...prev, dialog: next }),
      });
    },
    [navigate],
  );

  const showAuthDialog = useCallback(() => {
    noteSignInFrom("top_bar");
    setDialogSearch("auth");
  }, [setDialogSearch]);
  const closeDialog = useCallback(
    () => setDialogSearch(undefined),
    [setDialogSearch],
  );

  const handleDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open) closeDialog();
    },
    [closeDialog],
  );

  useEffect(() => {
    const handleComposeText = (event: Event) => {
      const detail = (event as CustomEvent<StellaComposeTextDetail>).detail;
      const text = typeof detail?.text === "string" ? detail.text : "";
      const hasPrefillText = Boolean(text.trim());
      const hasChatContext = Object.prototype.hasOwnProperty.call(
        detail,
        "chatContext",
      );
      const hasSelectedText = Object.prototype.hasOwnProperty.call(
        detail,
        "selectedText",
      );
      if (!hasPrefillText && !hasChatContext && !hasSelectedText) return;

      const selectedTextContext =
        hasSelectedText && detail.selectedText
          ? {
              window: null,
              browserUrl: null,
              selectedText: detail.selectedText,
              regionScreenshots: [],
            }
          : null;
      const nextChatContext = hasChatContext
        ? (detail.chatContext ?? null)
        : selectedTextContext;

      if (hasPrefillText) {
        composer.setMessage(text);
      }
      if (hasChatContext || selectedTextContext) {
        composer.setChatContext(nextChatContext);
      }
      if (hasSelectedText) {
        composer.setSelectedText(detail.selectedText ?? null);
      }
      if (!isOnChatRoute) void navigate({ to: "/chat" });
      composer.requestFocus?.();
    };

    window.addEventListener(STELLA_COMPOSE_TEXT_EVENT, handleComposeText);
    return () => {
      window.removeEventListener(STELLA_COMPOSE_TEXT_EVENT, handleComposeText);
    };
  }, [composer, isOnChatRoute, navigate]);

  useDisplayPayloadRouting({
    workspaceStageRef,
  });

  useDictationToggleBridge();

  return (
    <>
      <CompanionBridge conversationId={confirmedConversationId} />
      <AppSourceNotifications conversationId={confirmedConversationId} />
      <EmailNotifications />
      <MeetingTranscriber />
      <MemorySyncNotifications />
      <DriveLocalOnlyNotifications />
      <SavedValuesNotifications />
      <ScheduleZoneReporter />
      {platformCapabilities.phoneAccess ? <MobileActivityNotificationsBridge /> : null}

      <col id="content-area" grow={1} minW={0} h="full" {...stage}>
        <box absolute={{ left: 0, top: 0, right: 0 }} h={SHELL_TOPBAR_HEIGHT} windowDrag />
        <ChatSurface hidden={!isOnChatRoute}>
          <ChatCover isOnChatRoute={isOnChatRoute}>
            <RuntimeChatColumn conversationId={conversationId} />
          </ChatCover>
        </ChatSurface>
        <col id="route-outlet-surface" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={isOnChatRoute}>
          <TopInsetContext.Provider value={SHELL_TOPBAR_HEIGHT}>{isOnChatRoute ? null : <Outlet />}</TopInsetContext.Provider>
        </col>
      </col>

      <ShellTopBarFull onSignIn={showAuthDialog} />
      <ChatReach />

      <WorkspaceStage ref={workspaceStageRef} />

      <FullShellDialogs activeDialog={activeDialog ?? null} onDialogOpenChange={handleDialogOpenChange} />
      <SettingsDialogHost />
      <WhatsNewDialogHost />
      <FeedbackDialogHost />
      <ContextMenuHost />
      <PlanUsageDialogHost />
      <AiSignInHost />
      <ProviderConnectedDialog />
      <DictationKeyDialog />
      <SubscriptionUpgradeDialog />
    </>
  );
}
