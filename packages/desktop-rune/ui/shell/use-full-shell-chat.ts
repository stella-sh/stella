import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { deriveComposerState, hasAttachedComposerChips } from "@/features/chat/composer-context";
import { canSubmitDraft } from "@/features/chat/chat-column-types";
import { tooManyFiles, useDraftFiles } from "@/features/chat/draft-files";
import { newestSequence, placeInConversation } from "@/features/chat/lib/message-order";
import { useOpeningHistory } from "@/features/cloud/use-opening-history";
import { useConversationDisplayMessages } from "@/features/chat/hooks/use-conversation-display-messages";
import { useLocalConversationFeeds } from "@/features/chat/hooks/use-local-conversation-feeds";
import {
  useComposerMessageSelector,
  useComposerMessageStore,
} from "@/features/chat/hooks/use-composer-message-state";
import { takePendingComposerDraft } from "@/global/onboarding/chat/pending-handoff";
import { CHAT_RESTORED_EVENT } from "@stella/contracts/ui-state";
import { useUnansweredRecovery } from "@/features/chat/hooks/use-unanswered-recovery";
import { useFirstRunWelcome } from "@/features/welcome/first-run";
import { useComposerPrewarm } from "@/features/cloud/use-composer-prewarm";
import { useRuntimePrewarm } from "@/features/chat/pi/use-runtime-prewarm";
import { useStreamingChat } from "@/features/chat/hooks/use-streaming-chat";
import { useThreadActivity } from "@/features/chat/hooks/use-thread-activity";
import { buildActivityTasks } from "@/features/chat/lib/event-transforms";
import { useTaskNeeds } from "@/features/chat/hooks/use-task-needs";
import { useCapturedChatContext } from "./use-captured-chat-context";
import { useTurnHandoff } from "./use-turn-handoff";
import { useChatScrollManagement } from "@/chat/use-chat-scroll-management";
import { sendLift } from "@/chat/send-lift";
import { getResolvedReduceMotion } from "@/shared/lib/interface-preferences";
import { useAgentInputRouting } from "./use-agent-input-routing";
import { useStellaSendMessageBridge } from "./use-stella-send-message-bridge";
import { useChatStore } from "@/context/chat-store-context";
import type { SendMessageArgs } from "@/features/chat/streaming/chat-types";
import { lastShownChat, typedNow, readActiveCloudConversationIdCache } from "@/features/cloud/cloud-conversation-cache";
import { pendingPrompts } from "@/features/cloud/conversation-outbox";
import {
  addWaitingMessage,
  keepForComposer,
  releaseWaitingMessages,
  MAX_WAITING_TEXT,
  waitsFor,
  isAccountScope,
  removeWaitingMessage,
  useWaitingMessages,
} from "@/features/cloud/paused-account";
import { showToast } from "@/kit";
import { useT, useTPlural } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import {
  isPrivateConversationId,
  signedOutMoveTarget,
  useLocalChatSyncPending,
  useSignedOutLocalMode,
} from "@/features/chat/services/chat-storage-preference";
import {
  cancelHeldSend,
  dismissHeldSendNotice,
  hasHeldSend,
  heldSendDraftChanged,
  holdSend,
  presentHeldSendNotice,
  retryHeldSend,
  takeStagedSend,
} from "@/features/chat/held-send";
import { useCloudChatBridge } from "@/features/cloud/use-cloud-chat-bridge";
import { hasUnsentBrowserAttachments, useHasUnsentBrowserAttachments } from "@/features/cloud/browser-chat-attachments";
import {
  useVoiceSends,
  voiceSendEvent,
  voiceSends,
  type VoiceSendTarget,
} from "@/features/dictation/services/voice-sends";
import { localSentMessageShown, type SendPreview } from "@/features/chat/lib/sent-message-content";
import { usePiChat } from "@/features/chat/pi/use-pi-chat";
import { useDesktopSendOutbox, withFailedSends } from "@/features/chat/pi/use-desktop-send-outbox";
import { desktopSendOutbox } from "@/features/chat/pi/desktop-send-outbox";
import { activeCloudUserMessageIds } from "@/features/cloud/journal-message-records";
import { remoteTurnRunning } from "@/features/chat/pi/remote-turn-running";
import { journalWorkingActivity } from "@stella/contracts/journal-working-activity";
import { useTurnHoldStatus } from "@/features/chat/use-turn-hold-status";
import {
  turnActivity,
  turnActivityBusy,
  turnActivityRun,
} from "@stella/contracts/turn-activity";
import {
  journaledPiTurns,
  piAgentActivityEvents,
  piPendingLogRows,
  piPendingRows,
} from "@/features/chat/pi/pi-chat-records";
import {
  mergeEvents,
  replyFileEvents,
} from "@/features/chat/lib/reply-file-events";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { cloudAttachmentsStore } from "@/features/cloud/cloud-composer-store";
import { discardViewState, viewAtom } from "@/platform/view-state/view-state";
import { useShowStellaRecordings, useShowStellaSends } from "@/features/show-stella/use-show-stella";
import { closeOpenItems } from "@/features/workspace-display/open-payload";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import { sidebarSections } from "@/features/workspace-display/sidebar-sections";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { router } from "@/app/route-store";
import {
  composerTabMemory,
  type TabComposerMemory,
} from "./composer-tab-memory";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { acceptedUserMessageIds } from "@/features/chat/lib/accepted-user-message-ids";
import { noteChatHead } from "@stella/contracts/chat-head";
import type { EventRecord } from "@stella/contracts/local-chat";
import type { SpokenEstimate } from "@stella/contracts/dictation-estimate";
import { isSilentAssistantChatEvent } from "@stella/contracts/chat-event-visibility";
import { parseWelcomeMark } from "@stella/contracts/welcome-message";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { markChatScopeSettled } from "./chat-scope-settled";
import { revealChatOverCatalogApp } from "./catalog/catalog-launch";

const composerOwner = viewAtom("composer.owner", "");
const isSignedOutScope = (scope: string | undefined) =>
  scope === "signed-out" || Boolean(scope?.startsWith("anonymous:"));
/** The chat that isn't saved to an account: whoever is here opens the same one. */
const isSharedChat = (id: string | null) => isPrivateConversationId(id) && !isRemoteConversation(id);
const NO_NEWER_CLOUD_MESSAGES = () => false;
const EMPTY_EVENTS: EventRecord[] = [];
const NO_JOURNALED_TURNS: ReturnType<typeof journaledPiTurns> = new Map();
const NO_PI_PENDING_ROWS: ReturnType<typeof piPendingRows> = {
  messages: [],
  journalUserIds: new Map(),
  beforeIds: new Map(),
};
const useOwnDeviceId = (enabled: boolean) => {
  const [deviceId, setDeviceId] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    void getDeviceIdOrNull().then((next) => {
      if (!cancelled) setDeviceId(next);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return enabled ? deviceId : null;
};
const keepDraft = async (): Promise<boolean> => false;
const joinDrafts = (first: string, second: string) =>
  first.trim() && second.trim() ? `${first}\n\n${second}` : first.trim() ? first : second;

export function useFullShellChat({
  activeConversationId,
  cloudSelectionUnconfirmed,
  isOnChatRoute,
}: {
  activeConversationId: string | null;
  cloudSelectionUnconfirmed: boolean;
  isOnChatRoute: boolean;
}) {
  const { cloudFeaturesEnabled, cloudChatPaused, storageMode, isLocalStorage } = useChatStore();
  const remoteChat = isRemoteConversation(activeConversationId);
  const cloudChatShown = remoteChat || cloudFeaturesEnabled || cloudChatPaused;
  const ownConversationId = remoteChat ? null : activeConversationId;
  const t = useT();
  const tPlural = useTPlural();
  const {
    accountScope,
    sessionGate: { sessionIsLoading, authBootstrapReady },
  } = useCloudConversationSession();
  const { store: composerMessageStore, setMessage } =
    useComposerMessageStore();
  const composing = useComposerMessageSelector(
    composerMessageStore,
    (message) => message.trim().length > 0,
  );
  const [composerFocusRequestId, setComposerFocusRequestId] = useState(0);
  const { chatContext, setChatContext, selectedText, setSelectedText } =
    useCapturedChatContext();
  useShowStellaRecordings();
  const composerContextRef = useRef({ chatContext, selectedText });
  composerContextRef.current = { chatContext, selectedText };
  /** Whether the composer had attachments saved from before this start; null until that is read. */
  const [savedAttachments, setSavedAttachments] = useState<boolean | null>(null);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const previousComposerConversationIdRef = useRef<string | null>(null);
  // The account and chat in the launch's last frame, where someone may have typed before this interface showed.
  const [lastFrame] = useState(() => {
    const shown = lastShownChat();
    return { ...shown, draft: (shown.conversationId && composerTabMemory.get(shown.conversationId)?.message) || "" };
  });
  /** Text from that frame that went into the composer, until it is known whose words it may hold. */
  const [handedOver, setHandedOver] = useState("");
  /** Text of Enters in that frame that can't wait in the list, on its way back into the composer. */
  const earlyBackRef = useRef<string[]>([]);
  /** The saved draft that text typed into that frame took the place of in the composer, until it is put back. */
  const replacedDraftRef = useRef("");
  // A queued Enter can approve text only. Until the chat and saved list settle we cannot
  // prove which files were visible. Staged onboarding text has no attachments either.
  const pendingAutoSendRef = useRef<
    | { text: string; whileBusy: false }
    | { text: string; whileBusy: true; scope: string; conversationId: string | null }
    | null
  >(null);
  const scopeSettledRef = useRef(false);
  const signedInFromSignedOutRef = useRef<string | null>(null);
  const heldRetryStateRef = useRef({ settled: false, signedIn: false, remote: false });
  const sendAfterSignInRef = useRef<
    (
      message: { text: string; selectedText: string | null; chatContext: SendMessageArgs["chatContext"] },
      to?: string,
    ) => Promise<boolean>
  >(async () => false);
  useLayoutEffect(() => {
    if (sessionIsLoading) return;
    // Words written before the session settled belong to whoever is at the keyboard, not to the last account.
    const writtenWhileStarting = !scopeSettledRef.current && previousComposerConversationIdRef.current === null;
    scopeSettledRef.current = true;
    const scope = `${accountScope}\0${storageMode}`;
    const previousScope = composerOwner.get();
    if (previousScope === scope) return;
    const previousAccountScope = previousScope.split("\0")[0];
    const keepDraft =
      writtenWhileStarting ||
      (isAccountScope(accountScope) &&
        (isSignedOutScope(previousAccountScope) ||
          (previousAccountScope === accountScope && signedInFromSignedOutRef.current === accountScope)));
    signedInFromSignedOutRef.current = keepDraft && previousAccountScope !== accountScope ? accountScope : null;
    const keptDrafts = !keepDraft && previousAccountScope === accountScope ? composerTabMemory.entries() : null;
    const leaving = previousComposerConversationIdRef.current;
    const leavingDraft = { message: composerMessageStore.getSnapshot(), ...composerContextRef.current };
    if (keptDrafts && leaving && (leavingDraft.message || leavingDraft.selectedText || leavingDraft.chatContext)) {
      keptDrafts.push([leaving, leavingDraft]);
    }
    discardViewState();
    composerOwner.set(scope);
    closeOpenItems();
    if (router.state.location.href !== "/chat") {
      void router.navigate({
        to: "/chat",
        search: ({ dialog }) => (dialog === "auth" ? { dialog } : {}),
      });
    }
    composerTabMemory.clear();
    for (const [conversationId, memory] of keptDrafts ?? []) composerTabMemory.set(conversationId, memory);
    previousComposerConversationIdRef.current = null;
    if (keepDraft) {
      // What was attached before this start isn't theirs, though, when someone else is signed in now.
      if (isAccountScope(accountScope) && isAccountScope(previousAccountScope) && previousAccountScope !== accountScope) {
        setChatContext(null);
        setSelectedText(null);
      }
      return;
    }
    if (previousAccountScope !== accountScope) voiceSends.forgetIn(isSharedChat);
    setMessage("");
    setChatContext(null);
    setSelectedText(null);
    cloudAttachmentsStore.clear();
  }, [
    accountScope,
    composerMessageStore,
    sessionIsLoading,
    storageMode,
    setChatContext,
    setMessage,
    setSelectedText,
  ]);
  // After the layout effect above has had its first settled run (and closed what it closes).
  useEffect(() => {
    if (!sessionIsLoading) markChatScopeSettled();
  }, [sessionIsLoading]);
  useEffect(() => {
    const previousConversationId = previousComposerConversationIdRef.current;
    if (!activeConversationId || previousConversationId === activeConversationId) return;
    if (previousConversationId) {
      composerTabMemory.set(previousConversationId, {
        message: composerMessageStore.getSnapshot(),
        chatContext,
        selectedText,
      });
    }
    const remembered = composerTabMemory.take(activeConversationId);
    const pendingDraft = remembered?.message ? null : takePendingComposerDraft();
    const cameFromAnother = previousConversationId !== null;
    const written = cameFromAnother ? "" : composerMessageStore.getSnapshot();
    const kept = remembered?.message || pendingDraft?.text || "";
    // A send pressed while Stella was starting stands, unless a saved draft joins its words.
    const sendStands = !cameFromAnother && !kept && pendingAutoSendRef.current !== null;
    if (!sendStands) {
      pendingAutoSendRef.current = pendingDraft?.send && !written ? { text: pendingDraft.text, whileBusy: false } : null;
      if (cameFromAnother || kept) setMessage(joinDrafts(kept, written));
    }
    if (cameFromAnother) {
      // Until the kept attachments are read, clearing nothing would clear them.
      const known = savedAttachments !== null || chatContext !== null;
      if (known || remembered?.chatContext) setChatContext(remembered?.chatContext ?? null);
      if (known || remembered?.selectedText) setSelectedText(remembered?.selectedText ?? null);
    } else if (remembered) {
      // Only what the draft really has: setting nothing here would clear the kept files before they've been read back.
      if (remembered.chatContext) setChatContext((current) => current ?? remembered.chatContext);
      if (remembered.selectedText) setSelectedText((current) => current ?? remembered.selectedText);
    }
    composerTabMemory.keepText(activeConversationId, composerMessageStore.getSnapshot());
    previousComposerConversationIdRef.current = activeConversationId;
  }, [
    activeConversationId,
    chatContext,
    composerMessageStore,
    savedAttachments,
    selectedText,
    setChatContext,
    setMessage,
    setSelectedText,
  ]);
  useEffect(() => {
    if (!activeConversationId) return;
    return composerMessageStore.subscribe(() => {
      if (previousComposerConversationIdRef.current !== activeConversationId) return;
      composerTabMemory.keepText(activeConversationId, composerMessageStore.getSnapshot());
    });
  }, [activeConversationId, composerMessageStore]);
  const { localMessageFeed, localActivityFeed, localFileFeed } =
    useLocalConversationFeeds(ownConversationId ?? undefined);
  const { messages: localPersistedMessages } = localMessageFeed;
  const { activities: localActivities } = localActivityFeed;
  const { files: localPersistedFiles } = localFileFeed;
  const { records: threadActivityRecords } = useThreadActivity(
    ownConversationId ?? undefined,
  );
  const {
    optimisticEvents: localOptimisticEvents,
    acknowledgeMessages: acknowledgeLocalMessages,
    sendMessage: localSendMessage,
    isSending: localSending,
    pendingUserMessageId: localPendingUserMessageId,
  } = useStreamingChat({
    conversationId: ownConversationId,
    persistedMessages: localPersistedMessages,
    retryHeld: async (sent, from) => {
      const now = heldRetryStateRef.current;
      if (!now.settled || now.remote) return false;
      if (isRemoteConversation(from.conversationId)) return false;
      const movedBySignIn = from.signedOut && now.signedIn && isPrivateConversationId(from.conversationId);
      const target = movedBySignIn ? signedOutMoveTarget(from.conversationId) : from.conversationId;
      if (!target) return false;
      return await sendAfterSignInRef.current(
        { text: sent.text, selectedText: sent.selectedText, chatContext: sent.chatContext },
        target,
      );
    },
  });
  const localTasks = useMemo(
    () => buildActivityTasks(threadActivityRecords),
    [threadActivityRecords],
  );
  const piChat = usePiChat(ownConversationId);
  useFirstRunWelcome(cloudSelectionUnconfirmed ? null : ownConversationId);
  const cloudChat = useCloudChatBridge({
    conversationId: activeConversationId,
    enabled: cloudChatShown,
    cloudSelectionUnconfirmed,
    localMessages: localPersistedMessages,
    localActivities,
    localFiles: localPersistedFiles,
    localTasks,
  });
  useComposerPrewarm({
    conversationId: activeConversationId,
    composing,
    enabled: cloudFeaturesEnabled && !cloudSelectionUnconfirmed,
  });
  useRuntimePrewarm(composing);
  const isPrivateChat = storageMode === "local" && !remoteChat;
  const journalState = cloudChat.conversation.state;
  const ownDeviceId = useOwnDeviceId(cloudFeaturesEnabled);
  const journaledTurns = useMemo(
    () =>
      cloudChatShown
        ? journaledPiTurns(
            cloudChat.records,
            piChat.projection.turns,
            ownDeviceId,
          )
        : NO_JOURNALED_TURNS,
    [
      cloudChat.records,
      cloudChatShown,
      ownDeviceId,
      piChat.projection.turns,
    ],
  );
  const recordLoaded = cloudChatShown
    ? journalState.recordsSource !== "none"
    : isPrivateChat && !localMessageFeed.isInitialLoading;
  const recordHasOlder = cloudChatShown
    ? journalState.hasOlder
    : localMessageFeed.hasOlderMessages;
  const recordStartSeq = cloudChat.records[0]?.seq ?? null;
  const piPending = useMemo(() => {
    if (!activeConversationId || !recordLoaded) {
      return NO_PI_PENDING_ROWS;
    }
    return cloudChatShown
      ? piPendingRows({
          projection: piChat.projection,
          journaled: journaledTurns,
          canonical: cloudChat.persistedMessages,
          window: { hasOlder: recordHasOlder, startSeq: recordStartSeq },
        })
      : piPendingLogRows({
          projection: piChat.projection,
          log: cloudChat.persistedMessages,
          conversationId: activeConversationId,
          hasOlder: recordHasOlder,
        });
  }, [
    activeConversationId,
    cloudChat.persistedMessages,
    cloudChatShown,
    journaledTurns,
    piChat.projection,
    recordHasOlder,
    recordLoaded,
    recordStartSeq,
  ]);
  const outboxSends = useSyncExternalStore(
    desktopSendOutbox.subscribe,
    desktopSendOutbox.getSnapshot,
    desktopSendOutbox.getSnapshot,
  );
  const persistedMessages = useMemo(() => {
    const placed =
      piPending.messages.length > 0
        ? placeInConversation(
            cloudChat.persistedMessages,
            piPending.messages,
            piPending.beforeIds,
          )
        : cloudChat.persistedMessages;
    const all = cloudChat.sendsThroughJournal ? placed : withFailedSends(placed, outboxSends, activeConversationId);
    return all.some(isSilentAssistantChatEvent)
      ? all.filter((message) => !isSilentAssistantChatEvent(message))
      : all;
  }, [activeConversationId, cloudChat.persistedMessages, cloudChat.sendsThroughJournal, outboxSends, piPending]);
  useEffect(() => {
    acknowledgeLocalMessages(persistedMessages);
  }, [acknowledgeLocalMessages, persistedMessages, localOptimisticEvents]);
  const newestRecordedSequence = cloudChatShown
    ? cloudChat.records.at(-1)?.seq
    : newestSequence(cloudChat.persistedMessages);
  useEffect(() => {
    if (activeConversationId && newestRecordedSequence !== undefined) {
      noteChatHead(activeConversationId, newestRecordedSequence);
    }
  }, [activeConversationId, newestRecordedSequence]);
  const piAgentEvents = useMemo(
    () => piAgentActivityEvents(threadActivityRecords),
    [threadActivityRecords],
  );
  const activities = useMemo(
    () => (piAgentEvents.length === 0 ? cloudChat.activities : mergeEvents(cloudChat.activities, piAgentEvents)),
    [cloudChat.activities, piAgentEvents],
  );
  const replyFiles = useMemo(
    () =>
      cloudChatShown
        ? replyFileEvents(persistedMessages)
        : EMPTY_EVENTS,
    [cloudChatShown, persistedMessages],
  );
  const persistedFiles = useMemo(() => {
    const completedAgents =
      piAgentEvents.length === 0
        ? EMPTY_EVENTS
        : piAgentEvents.filter((event) => event.type === "agent-completed");
    if (replyFiles.length === 0 && completedAgents.length === 0) {
      return cloudChat.files;
    }
    return mergeEvents(cloudChat.files, replyFiles, completedAgents);
  }, [cloudChat.files, piAgentEvents, replyFiles]);
  const tasks = useTaskNeeds(activeConversationId, cloudChat.tasks);
  const desktopOptimisticEvents = useDesktopSendOutbox({
    conversationId: activeConversationId,
    enabled: !cloudChat.sendsThroughJournal,
    optimistic: localOptimisticEvents,
    persisted: persistedMessages,
  });
  const optimisticEvents = cloudChat.sendsThroughJournal
    ? cloudChat.optimisticEvents
    : desktopOptimisticEvents;
  const awaitingLocalAdmission = useMemo(() => {
    if (desktopOptimisticEvents.length === 0) return false;
    const persistedIds = acceptedUserMessageIds(persistedMessages);
    return desktopOptimisticEvents.some(
      (event) =>
        event.type === "user_message" &&
        !persistedIds.has(event._id) &&
        event.payload?.sendFailed === undefined,
    );
  }, [desktopOptimisticEvents, persistedMessages]);
  const awaitingMessageAdmission = cloudChat.sendsThroughJournal
    ? cloudChat.awaitingAdmission
    : awaitingLocalAdmission;
  const runtimeStatusText = piChat.runtimeStatusText;
  const isCompacting = piChat.isCompacting;
  const latestCompletedTool = piChat.latestCompletedTool;
  const elsewhereTurn = useMemo(
    () =>
      remoteTurnRunning({
        socketLive:
          (cloudFeaturesEnabled || (remoteChat && !cloudChat.remoteAway)) &&
          cloudChat.conversation.state.status === "live",
        live: cloudChat.conversation.state.live,
        records: cloudChat.records,
        polled: piChat.remoteTurns,
        ownDeviceId,
        deviceless: cloudChat.isWebShell || remoteChat,
      }),
    [
      cloudChat.conversation.state.live,
      cloudChat.conversation.state.status,
      cloudChat.remoteAway,
      cloudChat.isWebShell,
      cloudChat.records,
      cloudFeaturesEnabled,
      ownDeviceId,
      piChat.remoteTurns,
      remoteChat,
    ],
  );
  const localPrompt = piChat.runningPromptId;
  const localPromptId = localPrompt && (piPending.journalUserIds.get(localPrompt) ?? localPrompt);
  const runningPromptIds = useMemo(() => {
    const ids = activeCloudUserMessageIds(cloudChat.records);
    return localPromptId ? new Set([...ids, localPromptId]) : ids;
  }, [cloudChat.records, localPromptId]);
  const runningElsewhere = elsewhereTurn !== null;
  const elsewhereAnswerLanded = useMemo(
    () => elsewhereTurn !== null && journalWorkingActivity(cloudChat.records, elsewhereTurn).answerLanded,
    [cloudChat.records, elsewhereTurn],
  );
  const heldStatusText = useTurnHoldStatus(
    runningElsewhere && !piChat.isRunningHere ? cloudChat.conversation.state.live?.hold : null,
  );
  const pendingUserMessageId = cloudChat.sendsThroughJournal
    ? cloudChat.pendingUserMessageId
    : localPendingUserMessageId;
  const awaitingTurnHandoff = useTurnHandoff({
    conversationId: activeConversationId,
    sentMessageId: pendingUserMessageId,
    optimisticEvents,
    persistedMessages,
    awaitingAdmission: awaitingMessageAdmission,
    turnRunning: piChat.isRunningHere || runningElsewhere,
    turnKey: piChat.runKey ?? (elsewhereTurn !== null ? `elsewhere:${elsewhereTurn}` : null),
    runningPromptIds,
  });
  const activity = turnActivity({
    admitting: awaitingMessageAdmission,
    handingOff: awaitingTurnHandoff,
    here: piChat.isRunningHere
      ? {
          tool: piChat.activeToolName
            ? { name: piChat.activeToolName, callId: piChat.activeToolCallId }
            : null,
          answerLanded: piChat.answerLanded,
          afterReply: piChat.turnAfterReply,
        }
      : null,
    elsewhere: runningElsewhere
      ? {
          tool: cloudChat.activeToolName
            ? { name: cloudChat.activeToolName, callId: cloudChat.activeToolCallId }
            : null,
          answerLanded: elsewhereAnswerLanded,
          afterReply: !elsewhereAnswerLanded,
        }
      : null,
  });
  const run = turnActivityRun(activity);
  const isStreaming = turnActivityBusy(activity);
  const answerLanded = run?.answerLanded ?? false;
  const turnAfterReply = run?.afterReply ?? false;
  const activeToolName = run?.tool?.name ?? null;
  const activeToolCallId = run?.tool?.callId ?? null;
  const isToolActive = activeToolName !== null;
  const hasToolActivity = piChat.hasToolActivity || isToolActive;
  const queueWhilePaused = useCallback(
    async (args: SendMessageArgs) => {
      const withAttachments =
        hasAttachedComposerChips(args.chatContext, args.selectedText) ||
        (args.uploadIds ? args.uploadIds.length > 0 : hasUnsentBrowserAttachments());
      if (withAttachments || args.text.trim().length > MAX_WAITING_TEXT) {
        showToast({ title: t("global.sessionPaused.signInToSend"), variant: "default" });
        return false;
      }
      const queued = activeConversationId !== null && addWaitingMessage(accountScope, activeConversationId, args.text) !== null;
      if (queued) args.onClear();
      return queued;
    },
    [accountScope, activeConversationId, t],
  );
  const sendWhenSignedIn = cloudSelectionUnconfirmed
    ? keepDraft
    : cloudChat.sendsThroughJournal ? cloudChat.sendMessage : localSendMessage;
  const sendWhenSignedInRef = useRef(sendWhenSignedIn);
  sendWhenSignedInRef.current = sendWhenSignedIn;
  const localSendPreview = useCallback<SendPreview>(
    (sent) => localSentMessageShown(sent.chatContext, sent.selectedText, undefined, isLocalStorage),
    [isLocalStorage],
  );
  const sendPreview = cloudChat.sendsThroughJournal ? cloudChat.previewSend : localSendPreview;
  const signedOutWebsite =
    platformCapabilities.website && !cloudFeaturesEnabled && !cloudChatPaused && !isAccountScope(accountScope);
  const sendAfterSignIn = useCallback(
    async (
      message: { text: string; selectedText: string | null; chatContext: SendMessageArgs["chatContext"] },
      to?: string,
    ) => {
      if (to !== undefined) {
        const open = () => activeConversationIdRef.current === to && !isRemoteConversation(to);
        if (!open()) return false;
      }
      return await sendWhenSignedInRef.current({
        ...message,
        onClear: () => {
          if (composerMessageStore.getSnapshot().trim() !== message.text.trim()) return;
          setMessage("");
          setSelectedText(null);
          setChatContext(null);
        },
        onRestore: () => {
          if (!composerMessageStore.getSnapshot().trim()) setMessage(message.text);
        },
      });
    },
    [composerMessageStore, setChatContext, setMessage, setSelectedText],
  );
  const holdSignedOutWebsiteSend = useCallback(
    async (args: SendMessageArgs) => {
      const message = { text: args.text, selectedText: args.selectedText, chatContext: args.chatContext };
      holdSend({
        conversationId: null,
        draft: args.text,
        message: { text: args.text, selectedText: args.selectedText },
        retry: async () => {
          const to = activeConversationIdRef.current;
          return to && !heldRetryStateRef.current.remote ? await sendAfterSignIn(message, to) : false;
        },
      });
      presentHeldSendNotice(null, { signedOutWebsite: true });
      return false;
    },
    [sendAfterSignIn],
  );
  useEffect(
    () =>
      composerMessageStore.subscribe(() => {
        if (heldSendDraftChanged(activeConversationIdRef.current, composerMessageStore.getSnapshot())) cancelHeldSend();
      }),
    [composerMessageStore],
  );
  const sendMessage = cloudSelectionUnconfirmed
    ? keepDraft
    : cloudChatPaused
      ? queueWhilePaused
      : signedOutWebsite ? holdSignedOutWebsiteSend : sendWhenSignedIn;
  useEffect(() => {
    if (!platformCapabilities.website || !cloudFeaturesEnabled || cloudSelectionUnconfirmed || !activeConversationId) return;
    dismissHeldSendNotice();
    const staged = takeStagedSend();
    if (staged) {
      void sendAfterSignIn({ ...staged, chatContext: null }, activeConversationId);
      return;
    }
    void retryHeldSend();
  }, [activeConversationId, cloudFeaturesEnabled, cloudSelectionUnconfirmed, sendAfterSignIn]);
  sendAfterSignInRef.current = sendAfterSignIn;
  const { hasConnectedAccount } = useAuthSessionState();
  const authVerified = useDesktopAuthSession().status === "authenticated";
  const signedIn = hasConnectedAccount && authVerified && isAccountScope(accountScope);
  const signedOutLocal = useSignedOutLocalMode();
  const localChatMoving = useLocalChatSyncPending();
  const moving = signedIn && (signedOutLocal || (storageMode === "cloud" && localChatMoving));
  const settled = !sessionIsLoading && !cloudSelectionUnconfirmed && Boolean(activeConversationId) && !moving;
  heldRetryStateRef.current = { settled, signedIn, remote: remoteChat };
  const heldWaitsForSignInRef = useRef(!signedIn);
  useEffect(() => {
    if (platformCapabilities.website || sessionIsLoading) return;
    if (!signedIn) {
      heldWaitsForSignInRef.current = true;
      return;
    }
    if (!heldWaitsForSignInRef.current || !settled) return;
    if (!hasHeldSend()) {
      heldWaitsForSignInRef.current = false;
      return;
    }
    void retryHeldSend({ attempts: 4, spacingMs: 1500 }).then(() => {
      if (!hasHeldSend()) heldWaitsForSignInRef.current = false;
    });
  }, [activeConversationId, sessionIsLoading, settled, signedIn]);
  useEffect(() => {
    if (!signedOutWebsite || sessionIsLoading) return;
    const staged = takeStagedSend();
    if (staged && !composerMessageStore.getSnapshot().trim()) setMessage(staged.text);
  }, [composerMessageStore, sessionIsLoading, setMessage, signedOutWebsite]);
  const waitingMessages = useWaitingMessages(accountScope);
  /** Text that comes back into the composer, above what is in it: put in by the field itself, so nothing typed meanwhile is lost. */
  const putAbove = useCallback(
    async (text: string, insteadOf = "", changed?: (all: string) => void) => {
      const join = () => {
        const current = composerMessageStore.getSnapshot();
        const found = current.includes(insteadOf);
        if (!found) changed?.(current);
        if (found) setMessage(joinDrafts(text, current.replace(insteadOf, () => "")));
        else if (changed) setMessage("");
      };
      const field = sendLift.field();
      const { input } = stella.engine;
      const now = field ? await input.get(field).catch(() => null) : null;
      if (!field || !now) return join();
      if (changed && !now.value.includes(insteadOf)) {
        changed(now.value);
        insteadOf = now.value;
      }
      const from = now.value.indexOf(insteadOf);
      if (from < 0) return;
      const put = text && now.value.slice(from + insteadOf.length).trim() ? `${text}\n\n` : text;
      // The caret stays where the person types: behind the last letter, also one typed until this gets there.
      const caret = (at: number) => (at === now.value.length ? Number.MAX_SAFE_INTEGER : at < from ? at : Math.max(from, at - insteadOf.length) + put.length);
      void input.select(field, from, from + insteadOf.length).catch(() => {});
      const done = input.paste(field, put).catch(() => null);
      void input.select(field, caret(now.start), caret(now.end)).catch(() => {});
      if (!(await done)) join();
    },
    [composerMessageStore, setMessage],
  );
  /** Runs `then` once everything the engine handed over from the launch's last frame has arrived: it answers in order. */
  const afterHandover = useCallback((then: () => void) => {
    const field = sendLift.field();
    void (field ? stella.engine.input.get(field) : Promise.resolve()).then(then, then);
  }, []);
  /** Keeps `text`, and with `allFromStart` what was sent at this start, for the composer of the account in the launch's last
   *  frame, which isn't the one here now. */
  const keepForItsAccount = useCallback(
    (text: string, allFromStart = false) => {
      const keep = (again: boolean) => {
        if ((!text.trim() && !allFromStart) || !lastFrame.accountScope || keepForComposer(lastFrame.accountScope, text, allFromStart)) return;
        if (!again) console.warn("[composer] another account's text could not be saved yet; trying again");
        setTimeout(() => keep(true), 5_000);
      };
      keep(false);
    },
    [lastFrame],
  );
  useEffect(() => {
    if (sessionIsLoading || !isAccountScope(accountScope) || !lastFrame.accountScope || lastFrame.accountScope === accountScope) return;
    // They may have written what was sent at the start: that goes into the other account's composer, not out.
    keepForItsAccount("", true);
  }, [accountScope, keepForItsAccount, lastFrame, sessionIsLoading]);
  useEffect(() => {
    if (!handedOver || sessionIsLoading) return;
    setHandedOver("");
    if (!lastFrame.accountScope || lastFrame.accountScope === accountScope) return;
    pendingAutoSendRef.current = null;
    const typed = typedNow(lastFrame.draft, handedOver);
    if (typed === null) keepForItsAccount(handedOver);
    // Changed since: all of it stays with that account.
    void putAbove("", typed === null ? handedOver : lastFrame.draft, keepForItsAccount);
  }, [accountScope, handedOver, keepForItsAccount, lastFrame, putAbove, sessionIsLoading]);
  useEffect(() => {
    const settle = (attached: boolean) => setSavedAttachments((known) => known ?? attached);
    void Promise.resolve(window.desktop?.capture.getContext()).then(
      (context) => settle(hasAttachedComposerChips(context ?? null, null)),
      () => settle(true),
    );
  }, []);
  useEffect(() => {
    if (sessionIsLoading) return undefined;
    // Attachments that can't be read must not hold a message for good. There may be some, so it stays in the composer.
    const timer = setTimeout(() => setSavedAttachments((known) => known ?? true), 5_000);
    return () => clearTimeout(timer);
  }, [sessionIsLoading]);
  useEffect(() => {
    if (sessionIsLoading || cloudSelectionUnconfirmed || !activeConversationId || savedAttachments === null) return;
    // Only what was sent before this waits for them: from here on, the composer shows what is attached.
    setSavedAttachments(false);
    const early = waitingMessages.filter((message) => message.atStart);
    if (!early.length) return;
    // Another chat opened than the one they were written in, or a saved attachment belongs with them: they go back to
    // the composer instead of out.
    const back = early.filter((message) => savedAttachments || !waitsFor(message, activeConversationId));
    releaseWaitingMessages(accountScope, back);
    if (back.length) void putAbove(back.map((message) => message.text).join("\n\n"));
  }, [accountScope, activeConversationId, cloudSelectionUnconfirmed, putAbove, savedAttachments, sessionIsLoading, waitingMessages]);
  const flushingWaitingRef = useRef<string | null>(null);
  const flushedWaitingCountRef = useRef(0);
  const waitedForSignInRef = useRef(false);
  useEffect(() => {
    if (!authBootstrapReady && !sessionIsLoading) waitedForSignInRef.current = true;
    if (!cloudFeaturesEnabled || cloudChatPaused || cloudSelectionUnconfirmed || !activeConversationId) return;
    const next = waitingMessages.find((message) => waitsFor(message, activeConversationId));
    if (!next) {
      if (flushedWaitingCountRef.current > 0) {
        showToast({
          title: tPlural(
            "global.sessionPaused.sent",
            flushedWaitingCountRef.current,
          ),
          variant: "success",
        });
        flushedWaitingCountRef.current = 0;
      }
      waitedForSignInRef.current = false;
      return;
    }
    /** In the chat or on its way there, where it shows: also one the server got just before a crash. */
    const handedIn = (id: string) =>
      pendingPrompts.getSnapshot().some((entry) => entry.clientMsgId === id) ||
      cloudChat.records.some((record) => record.kind === "message" && record.clientMsgId === id);
    if (cloudChat.sendsThroughJournal && handedIn(next.id)) return removeWaitingMessage(accountScope, next.id);
    if (next.atStart || isStreaming || flushingWaitingRef.current) return;
    flushingWaitingRef.current = next.id;
    void sendWhenSignedIn({
      text: next.text,
      selectedText: null,
      chatContext: null,
      // Its own id: sent again after a crash, the server knows it as the same message.
      clientMessageId: next.id,
      onClear: () => {},
    })
      .then((accepted) => {
        if (!accepted) return;
        if (cloudChat.sendsThroughJournal && !remoteChat && !handedIn(next.id)) return;
        removeWaitingMessage(accountScope, next.id);
        if (waitedForSignInRef.current) flushedWaitingCountRef.current += 1;
      })
      .finally(() => {
        flushingWaitingRef.current = null;
      });
  }, [
    accountScope,
    activeConversationId,
    authBootstrapReady,
    cloudChat.records,
    cloudChat.sendsThroughJournal,
    cloudChatPaused,
    cloudFeaturesEnabled,
    cloudSelectionUnconfirmed,
    isStreaming,
    remoteChat,
    savedAttachments,
    sendWhenSignedIn,
    sessionIsLoading,
    tPlural,
    waitingMessages,
  ]);
  const cancelCurrentStream = cloudChat.sendsThroughJournal
    ? cloudChat.cancelCurrentStream
    : piChat.cancelCurrentStream;
  const hasOlderMessages = isPrivateChat
    ? localMessageFeed.hasOlderMessages
    : cloudChat.conversation.state.hasOlder;
  const hasNewerMessages = isPrivateChat
    ? localMessageFeed.hasNewerMessages
    : false;
  const isLoadingOlderMessages = isPrivateChat
    ? localMessageFeed.isLoadingOlder
    : cloudChat.conversation.state.loadingOlder;
  const isLoadingNewerMessages = isPrivateChat
    ? localMessageFeed.isLoadingNewer
    : false;
  const isInitialLoadingMessages =
    !signedOutWebsite &&
    (activeConversationId === null ||
      (isPrivateChat
        ? localMessageFeed.isInitialLoading
        : cloudChat.isInitialLoading));
  const loadOlderMessages = isPrivateChat
    ? localMessageFeed.loadOlder
    : cloudChat.conversation.loadOlder;
  const historyNotice = isPrivateChat
    ? null
    : cloudChat.conversation.state.olderNotice;
  const releaseOlderMessages = isPrivateChat
    ? undefined
    : cloudChat.conversation.releaseReadBack;
  const loadNewerMessages = isPrivateChat
    ? localMessageFeed.loadNewer
    : NO_NEWER_CLOUD_MESSAGES;
  const loadLatestMessages = isPrivateChat
    ? localMessageFeed.loadLatest
    : NO_NEWER_CLOUD_MESSAGES;
  const hasOlderActivity = isPrivateChat
    ? localActivityFeed.hasOlderActivity
    : cloudChat.hasOlderActivity;
  const isLoadingOlderActivity = isPrivateChat
    ? localActivityFeed.isLoadingOlder
    : cloudChat.isLoadingOlderActivity;
  const loadOlderActivity = isPrivateChat
    ? localActivityFeed.loadOlder
    : cloudChat.loadOlderActivity;
  const hasOlderFiles = isPrivateChat
    ? localFileFeed.hasOlderFiles
    : cloudChat.conversation.state.hasOlder;
  const isLoadingOlderFiles = isPrivateChat
    ? localFileFeed.isLoadingOlder
    : cloudChat.conversation.state.loadingOlder;
  const loadOlderFiles = isPrivateChat
    ? localFileFeed.loadOlder
    : cloudChat.conversation.loadOlder;
  const voiceEntries = useVoiceSends();
  const shownOptimisticEvents = useMemo(() => {
    const own = voiceEntries.filter((entry) => entry.conversationId === activeConversationId);
    if (own.length === 0) return optimisticEvents;
    const present = new Set(optimisticEvents.map((event) => event._id));
    for (const message of persistedMessages) present.add(message._id);
    const bubbles = own.filter((entry) => !present.has(entry.id)).map(voiceSendEvent);
    return bubbles.length > 0 ? [...optimisticEvents, ...bubbles] : optimisticEvents;
  }, [activeConversationId, optimisticEvents, persistedMessages, voiceEntries]);
  useEffect(() => {
    if (voiceEntries.length === 0) return;
    const recorded = new Set(persistedMessages.map((message) => message._id));
    const present = new Set(recorded);
    for (const event of optimisticEvents) present.add(event._id);
    for (const entry of voiceEntries) {
      const shownElsewhere = entry.status === "unsent" ? recorded : entry.status === "sending" ? present : null;
      if (shownElsewhere?.has(entry.id)) voiceSends.remove(entry.id);
    }
  }, [optimisticEvents, persistedMessages, voiceEntries]);
  const projectedMessages = useConversationDisplayMessages({
    conversationId: activeConversationId,
    persistedMessages,
    optimisticEvents: shownOptimisticEvents,
  });
  const displayMessages = useOpeningHistory(
    journalState,
    cloudChatShown && !isPrivateChat ? cloudChat.conversation.loadOlder : null,
    projectedMessages,
    shownOptimisticEvents.length > 0,
  );
  const isOpeningHistory = cloudChatShown && !isPrivateChat && (journalState.openingToSeq ?? null) !== null;
  const chatDrawn = !sessionIsLoading && !isInitialLoadingMessages && displayMessages.length > 0;
  useEffect(() => {
    if (chatDrawn) window.dispatchEvent(new Event(CHAT_RESTORED_EVENT));
  }, [chatDrawn]);
  useEffect(() => {
    if (!isOnChatRoute) return;
    if (
      fileViewer.getSnapshot().fileId ||
      (displayTabs.getLayoutSnapshot().panelOpen && sidebarSections.getActiveTab())
    ) return;
    setComposerFocusRequestId((id) => id + 1);
  }, [isOnChatRoute, activeConversationId]);
  const {
    sendContextlessMessage,
    sendAgentInputMessage,
    sendMessageWithContext,
  } = useAgentInputRouting({
    activeConversationId: cloudSelectionUnconfirmed ? null : activeConversationId,
    sendMessage,
  });
  const latestHelperStart = tasks.reduce<number | undefined>(
    (latest, task) => Math.max(latest ?? task.startedAtMs, task.startedAtMs),
    undefined,
  );
  useUnansweredRecovery({
    conversationId: settled && chatDrawn && !cloudChatPaused && !localSending && !awaitingMessageAdmission &&
      !isStreaming && !piChat.isStreaming && !hasNewerMessages && !tasks.some((task) => task.status === "running")
      ? activeConversationId : null,
    messages: displayMessages,
    records: cloudChat.records,
    localEntryId: piChat.projection.turn.entryId,
    helperStartedAt: latestHelperStart,
    send: sendContextlessMessage,
  });
  useStellaSendMessageBridge({
    sendContextlessMessage,
    sendAgentInputMessage,
  });
  useShowStellaSends(sendMessageWithContext);
  const {
    list,
    isPlacingInitialScroll,
    flags: scrollFlags,
    noteManualScroll,
    getIsFollowing,
    scrollToBottom,
    followAfterSend,
    releaseFollow,
    thumbRef,
  } = useChatScrollManagement({
    hasOlderEvents: hasOlderMessages,
    isLoadingOlder: isLoadingOlderMessages,
    onLoadOlder: loadOlderMessages,
    hasNewerEvents: hasNewerMessages,
    isLoadingNewer: isLoadingNewerMessages,
    onLoadNewer: loadNewerMessages,
    onLoadLatest: loadLatestMessages,
    paginationKey: activeConversationId,
  });
  const isOpeningScroll =
    Boolean(activeConversationId) &&
    displayMessages.length > 0 &&
    isPlacingInitialScroll;
  const welcomeOnly =
    !isInitialLoadingMessages &&
    displayMessages.length === 1 &&
    Boolean(
      parseWelcomeMark(
        (displayMessages[0]?.payload?.metadata as { welcome?: unknown } | undefined)?.welcome,
      ),
    );
  useEffect(() => {
    if (!welcomeOnly || isPlacingInitialScroll) return;
    releaseFollow();
    let frames = 0;
    let frame = requestAnimationFrame(function toTop() {
      void list.ref.current?.scrollToOffset({ offset: 0, animated: false });
      frames += 1;
      if (frames < 4) frame = requestAnimationFrame(toTop);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeConversationId, isPlacingInitialScroll, list.ref, releaseFollow, welcomeOnly]);
  const awaitingConversation = !signedOutWebsite && (activeConversationId === null || cloudSelectionUnconfirmed);
  const filesOver = tooManyFiles(useDraftFiles(chatContext));
  /** Puts `text` in the list that waits in chat `to`, and what the composer still holds (`rest`) in the saved draft instead
   *  of it; false if it can't wait there. */
  const letWait = useCallback(
    (text: string, to: string | null, rest = "", scope = accountScope) => {
      const attached = hasAttachedComposerChips(chatContext, selectedText) || hasUnsentBrowserAttachments();
      const queued = (storageMode === "cloud" || scope !== accountScope) && !attached && to ? addWaitingMessage(scope, to, text, awaitingConversation || savedAttachments !== false) : null;
      if (!queued) return false;
      if (previousComposerConversationIdRef.current === to) composerTabMemory.keepText(to!, rest);
      else if (text.startsWith(composerTabMemory.get(to!)?.message || "\0")) composerTabMemory.keepText(to!, "");
      composerTabMemory.flush();
      return true;
    },
    [accountScope, awaitingConversation, chatContext, savedAttachments, selectedText, storageMode],
  );
  /** Enter in the launch's last frame, over a picture of `lastFrame`'s chat; the composer may hold newer words already.
   *  With `sent` false, text typed into that frame went into the composer, in place of the saved draft `text` if there is one. */
  const handleEarlySend = useCallback(
    (text: string, sent: boolean, now = "") => {
      if (!sent) {
        setHandedOver(now);
        // It goes back above what was typed, unless an Enter from that frame, which comes right after this, sent it too.
        replacedDraftRef.current = text;
        if (text) {
          afterHandover(() => {
            if (replacedDraftRef.current) void putAbove(replacedDraftRef.current);
            replacedDraftRef.current = "";
          });
        }
        return;
      }
      if (replacedDraftRef.current && text.startsWith(replacedDraftRef.current)) replacedDraftRef.current = "";
      const picture = lastFrame.conversationId;
      // Until the sign-in is read, whoever types over that frame's chat is its account.
      const scope = (sessionIsLoading && lastFrame.accountScope) || accountScope;
      const own = lastFrame.accountScope === scope && (activeConversationId ?? picture) === picture;
      const rest = joinDrafts(replacedDraftRef.current, composerMessageStore.getSnapshot());
      if (!text.trim() || (own && letWait(text, picture, rest, scope))) return;
      // All of that frame's Enters come together, so their texts go back at once, in the order they were typed.
      if (earlyBackRef.current.push(text) > 1) return;
      const others = lastFrame.accountScope !== null && lastFrame.accountScope !== scope;
      afterHandover(() => {
        const all = earlyBackRef.current.splice(0).join("\n\n");
        // Someone else is here now: what that frame's account had written stays with it.
        if (others) {
          const typed = typedNow(lastFrame.draft, all);
          if (typed === null) keepForItsAccount(all);
          else if (typed.trim()) void putAbove(typed);
          return;
        }
        if (sessionIsLoading) setHandedOver(all);
        // Another chat opened: its picture's saved draft has moved here with the text.
        if (!own && picture && all.startsWith(composerTabMemory.get(picture)?.message || "\0")) composerTabMemory.keepText(picture, "");
        // With nothing typed since, it goes out once the chat is open, as it does without that frame.
        const attached = hasAttachedComposerChips(composerContextRef.current.chatContext, composerContextRef.current.selectedText);
        if ((own || storageMode === "local") && !attached && !hasUnsentBrowserAttachments()) {
          pendingAutoSendRef.current = { text: all, whileBusy: true, scope, conversationId: picture ?? activeConversationId };
        }
        void putAbove(all);
      });
    },
    [accountScope, activeConversationId, afterHandover, composerMessageStore, keepForItsAccount, lastFrame, letWait, putAbove, sessionIsLoading, storageMode],
  );
  const waitsHere = waitingMessages.some((message) => waitsFor(message, activeConversationId));
  const handleSend = useCallback(async () => {
    // Everything stays in the composer, which says why.
    if (filesOver) return;
    // The chat isn't open yet, or earlier words still wait in it: these wait there too, and go out in turn.
    if (awaitingConversation || waitsHere) {
      const text = composerMessageStore.getSnapshot();
      if (letWait(text, activeConversationId ?? readActiveCloudConversationIdCache(accountScope))) {
        setMessage("");
        return;
      }
    }
    if (awaitingConversation || savedAttachments === null) {
      // Never queue a file send on an uncertain destination. Leave the whole draft for a fresh Enter.
      pendingAutoSendRef.current = hasAttachedComposerChips(chatContext, selectedText) || hasUnsentBrowserAttachments()
        ? null
        : { text: composerMessageStore.getSnapshot(), whileBusy: true, scope: accountScope, conversationId: activeConversationId };
      return;
    }
    const submittedConversationId = activeConversationId;
    const submittedMessage = composerMessageStore.getSnapshot();
    const submittedSelectedText = selectedText;
    const submittedChatContext = chatContext;
    if (submittedMessage.trim()) revealChatOverCatalogApp();
    let lifted: string | null = null;
    await sendMessage({
      text: submittedMessage,
      selectedText: submittedSelectedText,
      chatContext: submittedChatContext,
      onClear: (sent) => {
        if (activeConversationIdRef.current !== submittedConversationId) {
          if (submittedConversationId) {
            composerTabMemory.set(submittedConversationId,
              {
                message: "",
                selectedText: null,
                chatContext: null,
              },
            );
          }
          return;
        }
        // The words lift out of the composer into the row's bubble (chat/send-lift.tsx).
        if (sent && !getResolvedReduceMotion()) {
          lifted = sent.id;
          sendLift.begin(sent.id, sent.text);
        }
        setMessage("");
        setSelectedText(null);
        setChatContext(null);
      },
      onOptimisticStart: () => {
        if (activeConversationIdRef.current !== submittedConversationId) return;
        followAfterSend();
      },
      onRestore: () => {
        if (lifted) sendLift.cancel(lifted);
        if (activeConversationIdRef.current !== submittedConversationId) {
          if (submittedConversationId) {
            const remembered: Partial<TabComposerMemory> =
              composerTabMemory.get(
                submittedConversationId,
              ) ?? {};
            composerTabMemory.set(submittedConversationId,
              {
                message: remembered.message || submittedMessage,
                selectedText: remembered.selectedText ?? submittedSelectedText,
                chatContext: remembered.chatContext ?? submittedChatContext,
              },
            );
          }
          return;
        }
        setMessage((current) => current || submittedMessage);
        setSelectedText((current) => current ?? submittedSelectedText);
        setChatContext((current) => current ?? submittedChatContext);
      },
    });
  }, [
    accountScope,
    activeConversationId,
    awaitingConversation,
    chatContext,
    composerMessageStore,
    filesOver,
    followAfterSend,
    selectedText,
    sendMessage,
    setChatContext,
    setMessage,
    setSelectedText,
    letWait,
    savedAttachments,
    waitsHere,
  ]);
  const voiceSendsHere = sendMessage === sendWhenSignedIn && sendMessage !== keepDraft;
  const handleSendVoice = useCallback((spoken: SpokenEstimate): VoiceSendTarget | null => {
    const conversationId = activeConversationId;
    if (!voiceSendsHere || !conversationId || filesOver || hasUnsentBrowserAttachments()) return null;
    const { target } = voiceSends.begin(
      conversationId,
      { text: composerMessageStore.getSnapshot(), selectedText, chatContext },
      spoken,
      sendPreview,
    );
    setMessage("");
    setSelectedText(null);
    setChatContext(null);
    followAfterSend();
    return target;
  }, [
    activeConversationId,
    chatContext,
    composerMessageStore,
    filesOver,
    followAfterSend,
    selectedText,
    sendPreview,
    setChatContext,
    setMessage,
    setSelectedText,
    voiceSendsHere,
  ]);
  const composerDraftRef = useRef({ chatContext, selectedText });
  composerDraftRef.current = { chatContext, selectedText };
  useEffect(() => {
    for (const entry of voiceEntries) {
      if (entry.status !== "ready" || entry.conversationId !== activeConversationId) continue;
      // Forgotten since this was drawn: its account left.
      if (!voiceSends.get(entry.id)) continue;
      const sender = composerOwner.get().split("\0")[0]!;
      voiceSends.sending(entry.id);
      const id = entry.id;
      let settled = false;
      const putBack = () => {
        if (settled) return;
        settled = true;
        const senderLeft = isAccountScope(sender) && composerOwner.get().split("\0")[0] !== sender;
        if (senderLeft && isSharedChat(entry.conversationId)) return;
        const draft = composerDraftRef.current;
        const composerFree =
          !senderLeft &&
          activeConversationIdRef.current === entry.conversationId &&
          !composerMessageStore.getSnapshot().trim() &&
          !draft.chatContext &&
          !draft.selectedText;
        if (!composerFree) {
          voiceSends.unsend(entry, "This message wasn't sent.");
          return;
        }
        voiceSends.remove(id);
        setMessage(entry.text);
        setSelectedText(entry.draft.selectedText);
        setChatContext(entry.draft.chatContext);
      };
      void sendMessage({
        text: entry.text,
        selectedText: entry.draft.selectedText,
        chatContext: entry.sentContext,
        clientMessageId: id,
        sentAt: entry.timestamp,
        uploadIds: [],
        onClear: () => undefined,
        onRestore: putBack,
      }).then(
        (sent) => {
          if (!sent) putBack();
        },
        putBack,
      );
    }
  }, [
    activeConversationId,
    composerMessageStore,
    sendMessage,
    setChatContext,
    setMessage,
    setSelectedText,
    voiceEntries,
  ]);
  const hasUnsentAttachments = useHasUnsentBrowserAttachments();
  const submitWith = (hasMessage: boolean) =>
    deriveComposerState({
      hasMessage,
      chatContext,
      selectedText,
      conversationId: activeConversationId,
      requireConversationId: !signedOutWebsite && !awaitingConversation,
    }).canSubmit;
  const canSubmitWithText = !filesOver && submitWith(true);
  const canSubmitWithoutText = !filesOver && submitWith(hasUnsentAttachments);
  const submittable = useMemo(
    () => ({ withText: canSubmitWithText, withoutText: canSubmitWithoutText }),
    [canSubmitWithText, canSubmitWithoutText],
  );
  const autoSendDraftReady = useComposerMessageSelector(
    composerMessageStore,
    (text) =>
      pendingAutoSendRef.current !== null &&
      text === pendingAutoSendRef.current.text,
  );
  useEffect(() => {
    const pending = pendingAutoSendRef.current;
    if (!pending || awaitingConversation || savedAttachments === null || (pending.whileBusy ? sessionIsLoading : isStreaming)) return;
    pendingAutoSendRef.current = null;
    // Newly revealed files, a failed read or a different destination need another Enter.
    // A text-only Enter before the first chat opens still belongs to that first chat.
    if (savedAttachments || hasAttachedComposerChips(chatContext, selectedText) || hasUnsentBrowserAttachments()) return;
    if (pending.whileBusy && pending.scope !== accountScope) return;
    if (pending.whileBusy && pending.conversationId !== null && pending.conversationId !== activeConversationId) return;
    if (composerMessageStore.getSnapshot() !== pending.text) return;
    if (!canSubmitDraft(submittable, pending.text)) return;
    void handleSend();
  }, [
    autoSendDraftReady,
    sessionIsLoading,
    accountScope,
    activeConversationId,
    awaitingConversation,
    chatContext,
    selectedText,
    savedAttachments,
    submittable,
    handleSend,
    isStreaming,
    composerMessageStore,
  ]);
  const chatColumnConversation = useMemo(
    () => ({
      conversationId: activeConversationId,
      tasks,
      tasksLoaded: cloudChat.tasksLoaded,
      extraTail: cloudChat.extraTail,
      activity: {
        activities,
        hasOlder: hasOlderActivity,
        isLoadingOlder: isLoadingOlderActivity,
        loadOlder: loadOlderActivity,
      },
      files: {
        files: persistedFiles,
        hasOlder: hasOlderFiles,
        isLoadingOlder: isLoadingOlderFiles,
        loadOlder: loadOlderFiles,
      },
      streaming: {
        runningPromptIds,
        isStreaming,
        answerLanded,
        turnAfterReply,
        runtimeStatusText,
        heldStatusText,
        isCompacting,
        activeToolCallId,
        activeToolName,
        latestCompletedTool,
        hasToolActivity,
        isToolActive,
        pendingUserMessageId,
      },
      history: {
        hasOlderMessages,
        hasNewerMessages,
        isLoadingOlder: isLoadingOlderMessages,
        isLoadingNewer: isLoadingNewerMessages,
        isInitialLoading: isInitialLoadingMessages,
        isOpening: isOpeningHistory,
        loadOlder: loadOlderMessages,
        notice: historyNotice,
        releaseOlder: releaseOlderMessages,
      },
    }),
    [
      activeConversationId,
      activities,
      cloudChat.extraTail,
      cloudChat.tasksLoaded,
      activeToolCallId,
      activeToolName,
      latestCompletedTool,
      hasToolActivity,
      hasOlderActivity,
      hasOlderFiles,
      hasOlderMessages,
      hasNewerMessages,
      isInitialLoadingMessages,
      isOpeningHistory,
      isLoadingOlderActivity,
      isLoadingOlderFiles,
      isLoadingOlderMessages,
      isLoadingNewerMessages,
      tasks,
      loadOlderActivity,
      loadOlderFiles,
      loadOlderMessages,
      historyNotice,
      releaseOlderMessages,
      pendingUserMessageId,
      runningPromptIds,
      persistedFiles,
      runtimeStatusText,
      heldStatusText,
      isCompacting,
      isStreaming,
      answerLanded,
      turnAfterReply,
      isToolActive,
    ],
  );
  const chatColumnComposer = useMemo(
    () => ({
      messageStore: composerMessageStore,
      setMessage,
      chatContext,
      setChatContext,
      selectedText,
      setSelectedText,
      submittable,
      focusRequestId: composerFocusRequestId,
      requestFocus: () => setComposerFocusRequestId((id) => id + 1),
      onSend: handleSend,
      onEarlySend: handleEarlySend,
      onSendVoice: handleSendVoice,
      onStop: cancelCurrentStream,
    }),
    [
      composerMessageStore,
      setMessage,
      chatContext,
      setChatContext,
      selectedText,
      setSelectedText,
      submittable,
      composerFocusRequestId,
      handleSend,
      handleEarlySend,
      handleSendVoice,
      cancelCurrentStream,
    ],
  );
  const chatColumnScroll = useMemo(
    () => ({
      list,
      flags: scrollFlags,
      noteManualScroll,
      getIsFollowing,
      scrollToBottom,
      thumbRef,
      isOpeningScroll,
    }),
    [
      isOpeningScroll,
      list,
      scrollFlags,
      noteManualScroll,
      getIsFollowing,
      scrollToBottom,
      thumbRef,
    ],
  );
  const conversation = useMemo(
    () => ({
      ...chatColumnConversation,
      hasOlderMessages,
      hasNewerMessages,
      isLoadingOlder: isLoadingOlderMessages,
      isLoadingNewer: isLoadingNewerMessages,
      isInitialLoading: isInitialLoadingMessages,
      loadOlderMessages,
      loadNewerMessages,
      loadLatestMessages,
      isStreaming,
      pendingUserMessageId,
      sendMessage,
      sendContextlessMessage,
      sendMessageWithContext,
      cancelCurrentStream,
    }),
    [
      chatColumnConversation,
      hasOlderMessages,
      hasNewerMessages,
      isLoadingOlderMessages,
      isLoadingNewerMessages,
      isInitialLoadingMessages,
      loadOlderMessages,
      loadNewerMessages,
      loadLatestMessages,
      isStreaming,
      pendingUserMessageId,
      sendMessage,
      sendContextlessMessage,
      sendMessageWithContext,
      cancelCurrentStream,
    ],
  );
  const composer = useMemo(
    () => ({
      ...chatColumnComposer,
      handleSend,
      handleStop: cancelCurrentStream,
    }),
    [chatColumnComposer, handleSend, cancelCurrentStream],
  );
  const runtime = useMemo(
    () => ({
      conversation,
      composer,
      scroll: chatColumnScroll,
    }),
    [conversation, composer, chatColumnScroll],
  );
  return { runtime, messages: displayMessages };
}
