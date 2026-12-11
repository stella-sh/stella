import { useChatStorageMode, selectPrivateConversation } from "@/features/chat/services/chat-storage-preference";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { isChatCovered, onPhone, subscribeChatCovered, usePhoneSafeTop } from "../../shell/phone";
import { ChatRuntimeProvider } from "@/context/chat-runtime";
import { ChatMessageAlerts } from "@/features/chat-alerts/ChatMessageAlerts";
import { UsageNudges } from "@/features/nudges/UsageNudges";
import { useChatComposer, useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { OPEN_CONNECT_DIALOG_EVENT } from "@/global/integrations/connect-action";
import { setNotificationAccountScope } from "@/features/notifications/notification-store";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useShellConversationSource } from "@/global/auth/hooks/use-shell-conversation-source";
import { cloudConversationBelongsToOwnerSubject, resolveCloudConversationForShell, resolveCloudConversationRoute } from "@/features/cloud/cloud-conversation-selection";
import { readActiveCloudConversationIdCache, writeActiveCloudConversationIdCache } from "@/features/cloud/cloud-conversation-cache";
import { readOwnerGeneration } from "@/features/cloud/paused-account";
import { cloudConversationCacheClient } from "@/features/cloud/cloud-conversation-cache-client";
import { retireCloudConversationClientAuthority } from "@/features/cloud/conversation-store";
import { provideRemoteConversations } from "@stella/contracts/remote-conversations";
import { cloudAttachmentsStore } from "@/features/cloud/cloud-composer-store";
import { retireCloudExecutionClientAuthority } from "@/features/cloud/cloud-execution-store";
import type { WorkspaceStageHandle } from "@/shell/workspace-stage/WorkspaceStage";
import { useFileViewer, useFileViewerStageOpen } from "@/features/workspace-display/file-viewer-store";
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
import { SavedValuesNotifications } from "@/features/saved-values/SavedValuesNotifications";
import { useDisplayPayloadRouting } from "@/shell/root-chrome/use-display-payload-routing";
import { useLastLocationRestore } from "../../shell/root-chrome/use-last-location-restore";
import { usePersistLastLocation } from "../../shell/root-chrome/use-persist-last-location";
import { platformCapabilities } from "@/platform/capabilities";
import { dismissLaunchSplash } from "../../shell/launch-splash";
import { ShellTopBarFull } from "../../shell/ShellTopBarFull";
import { ChatReach } from "../../looks/chat-reach";
import { useLook } from "../../looks/seams";
import { WorkspaceStage } from "../../shell/workspace-stage/WorkspaceStage";
import { CloudStartupFailure } from "../../shell/CloudStartupFailure";
import { SHELL_TOPBAR_HEIGHT } from "../../shell/metrics";
import { TopInsetContext } from "../../shell/top-inset";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { CoveredSurface, IconButton, Icons } from "../../kit";
import { useT } from "@/shared/i18n";
import { Outlet, useNavigate, useRouter, useRouterState } from "../route-store";
import { ChatColumn } from "../../chat/ChatColumn";
import { SelfHostPairScreen } from "../../global/self-host/SelfHostPairScreen";
import { SignedOutLocalSync } from "../../global/local-mode/SignedOutLocalSync";
import { SignOutDialog } from "../../global/auth/SignOutDialog";
import { AccountSwitchGuard } from "../../global/local-mode/AccountSwitchGuard";
import { FullShellDialogs } from "../../shell/full-shell-dialogs";
import { SettingsDialogHost } from "../../shell/SettingsDialogHost";
import { WhatsNewDialogHost } from "../../features/whats-new/WhatsNewDialog";
import { FeedbackDialogHost } from "../../shell/FeedbackDialogHost";
import { PlanUsageDialogHost } from "../../shell/PlanUsageDialogHost";
import { ContextMenuHost } from "../../platform/context-menu/ContextMenuHost";
import { ProviderConnectedDialog } from "../../global/settings/ProviderConnectedDialog";
import { DictationKeyDialog } from "../../features/dictation/components/DictationKeyDialog";
import { SubscriptionUpgradeDialog } from "../../global/billing/SubscriptionUpgradeDialog";

// Chats on paired computers go through the same conversation client as cloud chats, over the device link.
// Provided once the host is (this module is read before the host installs `stella.host`): the outbox
// starts sending saved messages to paired computers as soon as it is, so it must reach a real link.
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
    cancelTurn: (conversationId, stop, signal) => pairedComputers().cancelTurn(conversationId, stop, signal),
    localCopy: async (conversationId, path) => (await pairedComputers().localCopy(conversationId, path)) ?? null,
    away: (conversationId) => pairedComputers().away(conversationId),
    subscribe: (listener) => globalThis.stella!.host!.p2p.subscribe(listener),
    drive: (conversationId) => pairedComputers().owner(conversationId)?.client ?? null,
  });
};

// Only signed-out launches show it.
const SignInScreen = lazyScreen(() => import("../../global/auth/SignInScreen"), (module) => module.SignInScreen);

const SHOWN_AT_ONCE = { dur: 0 };

/** desktop-ui's `RootLayout` (routes/__root.tsx): which conversation the shell shows, and its startup failures. */
export function RootLayout() {
  providePairedComputers();
  const { state, setConversationId } = useUiState();
  const storageMode = useChatStorageMode();
  const isPrivate = storageMode === "local";
  const [privateSelectionError, setPrivateSelectionError] = useState<
    string | null
  >(null);
  const [privateSelectionAttempt, setPrivateSelectionAttempt] = useState(0);
  const [privateSelection, setPrivateSelection] = useState<{
    intent: string;
    id: string;
  } | null>(null);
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
              : "Couldn’t open chat history on this computer.",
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
  // Wherever chats are cached on the device (a computer's store, the phone's own), the chat that was
  // open stays open while the live owner's list of chats loads, rather than the shell dropping it for
  // an empty timeline and a spinner until that list arrives (the phone builds as a web build, so
  // `nativeBridges` alone left it out).
  const canResumeSavedConversation =
    !isPrivate &&
    (cloudSession.isCloudConversationPaused ||
      ((platformCapabilities.nativeBridges || cloudConversationCacheClient.available()) &&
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
  // The website opens signed out on Starter AI. The phone (built like it) signs in natively: its "Sign
  // in" (`?dialog=auth`) shows its own screen (Apple, Google, email, pairing a computer or server) in
  // place of the shell, and closing it goes back to where it was.
  const phone = onPhone();
  const signInAsked = useRouterState({ select: (s) => (s.location.search as { dialog?: string }).dialog === "auth" });
  const phoneSignIn =
    phone && signInAsked && (authBootstrapStatus === "signed_out" || authBootstrapStatus === "reauth_required");
  // Signed out and using no computer, the phone has nothing to talk to (no runtime of its own), so it
  // opens on that sign-in screen, as before the merge, rather than a chat it can't send from. A phone
  // using a paired computer (its chats installed, chat storage "local") opens that computer's chat
  // signed out, loading while the computer names it, and never falls into the sign-in.
  const phoneSignedOutAlone = phone && authBootstrapStatus === "signed_out" && !isPrivate;
  const wantsSignIn =
    phoneSignIn ||
    phoneSignedOutAlone ||
    (authBootstrapStatus === "signed_out" && !isPrivate && !platformCapabilities.website);
  const signInReady = useLazyReady(wantsSignIn, SignInScreen);
  const phoneSignInShown = useRef(false);
  useEffect(() => {
    if (phoneSignIn) {
      phoneSignInShown.current = true;
      return;
    }
    if (!signInAsked) {
      phoneSignInShown.current = false;
      return;
    }
    // Signed in from it: the request is done, so the shell doesn't open the desktop's dialog for it.
    if (!phoneSignInShown.current || authBootstrapStatus !== "ready") return;
    phoneSignInShown.current = false;
    void router.navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, dialog: undefined }) });
  }, [authBootstrapStatus, phoneSignIn, router, signInAsked]);
  const shouldDismissLaunchSplash =
    shellIsLive ||
    Boolean(authBootstrapError) ||
    showsMainConversationFailure ||
    // A chat that couldn't open shows why, with Retry, rather than a splash that never lifts.
    (isPrivate && Boolean(privateSelectionError)) ||
    authBootstrapStatus === "reauth_required" ||
    (authBootstrapStatus === "signed_out" &&
      (signInReady || isPrivate || (platformCapabilities.website && !phoneSignedOutAlone))) ||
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

  if (phoneSignIn) {
    return signInReady ? <PhoneSignIn /> : null;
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
        message="Stella couldn't open your conversation."
        onRetry={retryMainConversation}
      />
    );
  }

  return (
    <>
      <SignOutDialog />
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
        {platformCapabilities.nativeBridges ? (
          <ChatMessageAlerts conversationId={confirmedConversationId} isOnChatRoute={isOnChatRoute} />
        ) : null}
        {platformCapabilities.nativeBridges && platformCapabilities.onboarding ? (
          <UsageNudges />
        ) : null}
        <RootChrome conversationId={conversationId} confirmedConversationId={confirmedConversationId} />
      </ChatRuntimeProvider>
    </>
  );
}

const PHONE_SIGN_IN_CLOSE_TOP = 6;
const PHONE_SIGN_IN_CLOSE_LEFT = 12;

/** The phone's own sign-in screen over everything, with a way back to Starter AI. */
function PhoneSignIn() {
  const t = useT();
  const safeTop = usePhoneSafeTop();
  const router = useRouter();
  const close = useCallback(() => {
    void router.navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, dialog: undefined }) });
  }, [router]);
  return (
    <>
      <SignInScreen />
      <box id="phone-sign-in-close" fixed absolute={{ left: PHONE_SIGN_IN_CLOSE_LEFT, top: safeTop + PHONE_SIGN_IN_CLOSE_TOP }} raise={1}>
        <IconButton icon={Icons.stella.X} label={t("common.close")} size={44} iconSize={20} round onPress={close} />
      </box>
    </>
  );
}

/** How long a cover's entrance runs (the viewer's expand, the stage's fade) before what it covers counts as hidden. */
const COVER_SETTLE_MS = 320;

/** The chat column is out of sight while another route shows, a stage tab covers it or the viewer is expanded
 *  over it; its live content (View cards) then pauses. It counts as covered once the cover has finished
 *  arriving, and as shown again the moment the cover starts to leave, so nothing freezes in view. */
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

/** desktop-ui's `RootChrome`: the chat surface and route outlet under the top bar, the stage, and the shell's dialogs. */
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
  // A look may say where the content region sits (margins, a width, a frame); the element stays the same one.
  const stage = useLook()?.layout?.stage;

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.shellPanelChrome = "true";
    return () => {
      delete root.dataset.shellPanelChrome;
    };
  }, []);

  const setDialogSearch = useCallback(
    (next: "auth" | "connect" | undefined) => {
      void navigate({
        to: ".",
        search: (prev) => ({ ...prev, dialog: next }),
      });
    },
    [navigate],
  );

  const showAuthDialog = useCallback(
    () => setDialogSearch("auth"),
    [setDialogSearch],
  );
  const showConnectDialog = useCallback(
    () => setDialogSearch("connect"),
    [setDialogSearch],
  );
  const closeDialog = useCallback(
    () => setDialogSearch(undefined),
    [setDialogSearch],
  );

  useEffect(() => {
    const handler = () => showConnectDialog();
    window.addEventListener(OPEN_CONNECT_DIALOG_EVENT, handler);
    return () => window.removeEventListener(OPEN_CONNECT_DIALOG_EVENT, handler);
  }, [showConnectDialog]);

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

  const chatCovered = useSyncExternalStore(subscribeChatCovered, isChatCovered, isChatCovered);
  // The phone's one composer lives in the chat: a file or view opened over another tab keeps the
  // chat drawn (under the viewer) so its composer paints over the viewer. Shown and hidden at once,
  // or the composer would fade in over a viewer that is already there.
  const phone = onPhone();
  const composerOverViewer = phone && Boolean(useFileViewer().fileId);
  return (
    <>
      <CompanionBridge conversationId={confirmedConversationId} />
      <AppSourceNotifications conversationId={confirmedConversationId} />
      <EmailNotifications />
      <MeetingTranscriber />
      <MemorySyncNotifications />
      <SavedValuesNotifications />
      <ScheduleZoneReporter />
      {platformCapabilities.phoneAccess ? <MobileActivityNotificationsBridge /> : null}

      <col id="content-area" grow={1} minW={0} h="full" {...stage}>
        <box absolute={{ left: 0, top: 0, right: 0 }} h={SHELL_TOPBAR_HEIGHT} windowDrag />
        <col id="persistent-chat-surface" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={!isOnChatRoute || (chatCovered && !composerOverViewer)} motion={phone ? SHOWN_AT_ONCE : undefined}>
          <ChatCover isOnChatRoute={isOnChatRoute}>
            <RuntimeChatColumn conversationId={conversationId} />
          </ChatCover>
        </col>
        <col id="route-outlet-surface" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={isOnChatRoute}>
          <TopInsetContext.Provider value={SHELL_TOPBAR_HEIGHT}>{isOnChatRoute ? null : <Outlet />}</TopInsetContext.Provider>
        </col>
      </col>

      <ShellTopBarFull onSignIn={showAuthDialog} />
      <ChatReach />

      <WorkspaceStage ref={workspaceStageRef} />

      {/* The phone signs in on its own screen (RootLayout), never the web dialog. */}
      <FullShellDialogs activeDialog={phone && activeDialog === "auth" ? null : (activeDialog ?? null)} onDialogOpenChange={handleDialogOpenChange} />
      <SettingsDialogHost />
      <WhatsNewDialogHost />
      <FeedbackDialogHost />
      <ContextMenuHost />
      <PlanUsageDialogHost />
      <ProviderConnectedDialog />
      <DictationKeyDialog />
      <SubscriptionUpgradeDialog />
    </>
  );
}
