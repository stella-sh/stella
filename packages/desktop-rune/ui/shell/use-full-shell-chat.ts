import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { deriveComposerState } from "@/features/chat/composer-context";
import { canSubmitDraft } from "@/features/chat/chat-column-types";
import { newestSequence, placeInConversation } from "@/features/chat/lib/message-order";
import { useOpeningHistory } from "@/features/cloud/use-opening-history";
import { useConversationDisplayMessages } from "@/features/chat/hooks/use-conversation-display-messages";
import { useLocalConversationFeeds } from "@/features/chat/hooks/use-local-conversation-feeds";
import {
  useComposerMessageSelector,
  useComposerMessageStore,
} from "@/features/chat/hooks/use-composer-message-state";
import { takePendingComposerDraft } from "@/global/onboarding/chat/pending-handoff";
import { useFirstRunWelcome } from "@/features/welcome/first-run";
import { useComposerPrewarm } from "@/features/cloud/use-composer-prewarm";
import { useStreamingChat } from "@/features/chat/hooks/use-streaming-chat";
import { useThreadActivity } from "@/features/chat/hooks/use-thread-activity";
import { buildActivityTasks } from "@/features/chat/lib/event-transforms";
import { useCapturedChatContext } from "./use-captured-chat-context";
import { useTurnHandoff } from "./use-turn-handoff";
import { activeCloudUserMessageIds } from "@/features/cloud/journal-message-records";
import { useChatScrollManagement } from "./use-chat-scroll-management";
import { useAgentInputRouting } from "./use-agent-input-routing";
import { useStellaSendMessageBridge } from "./use-stella-send-message-bridge";
import { useChatStore } from "@/context/chat-store-context";
import type { QueuedSend, SendMessageArgs } from "@/features/chat/streaming/chat-types";
import {
  addWaitingMessage,
  isAccountScope,
  removeWaitingMessage,
  useWaitingMessages,
} from "@/features/cloud/paused-account";
import { showToast } from "@/ui/toast";
import { useT, useTPlural } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import { onPhone } from "./phone";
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
import { cloudSendFromSendArgs, useCloudChatBridge } from "@/features/cloud/use-cloud-chat-bridge";
import { TURN_CONTEXT_TEXT_MAX_CHARS } from "@stella/contracts/turn-plane/turn-start";
import { hasUnsentBrowserAttachments, useHasUnsentBrowserAttachments } from "@/features/cloud/browser-chat-attachments";
import {
  useVoiceSends,
  voiceSendEvent,
  voiceSends,
  type VoiceSendTarget,
} from "@/features/dictation/services/voice-sends";
import { localSentMessageShown, type SendPreview } from "@/features/chat/lib/sent-message-content";
import { usePiChat } from "@/features/chat/pi/use-pi-chat";
import { useDesktopSendOutbox } from "@/features/chat/pi/use-desktop-send-outbox";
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
import { router } from "@/router";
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
import { hasAiConsent, requestAiConsent } from "@/global/ai-consent/ai-consent-gate";

const composerOwner = viewAtom("composer.owner", "");
const isSignedOutScope = (scope: string | undefined) =>
  scope === "signed-out" || Boolean(scope?.startsWith("anonymous:"));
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
    sessionGate: { sessionIsLoading },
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
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  // Null at first, so the open chat's kept draft comes back when Stella starts.
  const previousComposerConversationIdRef = useRef<string | null>(null);
  const pendingAutoSendTextRef = useRef<string | null>(null);
  const signedInFromSignedOutRef = useRef<string | null>(null);
  // Set once `sendAfterSignIn` exists below: a held message goes out through it.
  const heldRetryStateRef = useRef({ settled: false, signedIn: false, remote: false });
  const sendAfterSignInRef = useRef<
    (
      message: { text: string; selectedText: string | null; chatContext: SendMessageArgs["chatContext"] },
      to?: string,
    ) => Promise<boolean>
  >(async () => false);
  useLayoutEffect(() => {
    if (sessionIsLoading) return;
    const scope = `${accountScope}\0${storageMode}`;
    const previousScope = composerOwner.get();
    if (previousScope === scope) return;
    // Signing in from a signed-out (or trial) chat is the same person: what they were typing stays,
    // through the sign-in and the storage switch that follows it.
    const previousAccountScope = previousScope.split("\0")[0];
    const keepDraft =
      isAccountScope(accountScope) &&
      (isSignedOutScope(previousAccountScope) ||
        (previousAccountScope === accountScope && signedInFromSignedOutRef.current === accountScope));
    signedInFromSignedOutRef.current = keepDraft && previousAccountScope !== accountScope ? accountScope : null;
    // The same account's chats in another place (a phone moving between its account and a paired
    // computer, a computer turning sync on or off) is a switch of chats, not of person: the open
    // chat's draft is kept under it and every chat's kept draft stays, for the next chat to restore
    // only its own.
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
    if (keepDraft) return;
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
    pendingAutoSendTextRef.current = pendingDraft?.send ? pendingDraft.text : null;
    const cameFromAnother = previousConversationId !== null;
    if (cameFromAnother || remembered || pendingDraft) {
      setMessage(remembered?.message ?? pendingDraft?.text ?? "");
    }
    // On relaunch the capture service restores attachments separately from draft text.
    if (cameFromAnother || remembered?.chatContext) setChatContext(remembered?.chatContext ?? null);
    if (cameFromAnother || remembered?.selectedText) setSelectedText(remembered?.selectedText ?? null);
    composerTabMemory.keepText(activeConversationId, composerMessageStore.getSnapshot());
    previousComposerConversationIdRef.current = activeConversationId;
  }, [
    activeConversationId,
    chatContext,
    composerMessageStore,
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
    pendingUserMessageId: localPendingUserMessageId,
  } = useStreamingChat({
    conversationId: ownConversationId,
    persistedMessages: localPersistedMessages,
    retryHeld: async (sent, from) => {
      // Every retry (a sign-in, an engine change, the core's own) asks here, so none goes into a chat
      // that is being swapped away or to a chat it wasn't written in. Not now = it stays held.
      const now = heldRetryStateRef.current;
      if (!now.settled || now.remote) return false;
      // Never into or out of a chat on another device (a paired phone driving its computer's chat).
      if (isRemoteConversation(from.conversationId)) return false;
      // Only signing in moves it, and only into the one account chat the signed-out chat moved to
      // (`SignedOutLocalSync`); otherwise only back into the chat it was written in. With neither,
      // it stays held as the composer's draft, to send by hand.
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
  const persistedMessages = useMemo(() => {
    const all =
      piPending.messages.length > 0
        ? placeInConversation(
            cloudChat.persistedMessages,
            piPending.messages,
            piPending.beforeIds,
          )
        : cloudChat.persistedMessages;
    return all.some(isSilentAssistantChatEvent)
      ? all.filter((message) => !isSilentAssistantChatEvent(message))
      : all;
  }, [cloudChat.persistedMessages, piPending]);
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
  const tasks = cloudChat.tasks;
  const desktopOptimisticEvents = useDesktopSendOutbox({
    conversationId: activeConversationId,
    enabled: !cloudChat.sendsThroughJournal,
    optimistic: localOptimisticEvents,
    persisted: persistedMessages,
  });
  const optimisticEvents = cloudChat.sendsThroughJournal
    ? cloudChat.optimisticEvents
    : desktopOptimisticEvents;
  // A send marked not sent isn't being taken in, so it doesn't keep the chat working.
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
        // A computer that's away runs nothing anyone can see: its chat says so instead.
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
  const runningElsewhere = elsewhereTurn !== null;
  // The turn running elsewhere, read from its own journal records: a reply that landed for an earlier turn
  // isn't its answer (`afterReply`, as `piChat.turnAfterReply`).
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
  const runningPromptIds = useMemo(() => activeCloudUserMessageIds(cloudChat.records), [cloudChat.records]);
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
      if (!(await requestAiConsent({ route: remoteChat ? "computer" : "cloud" }))) return false;
      const { context } = cloudSendFromSendArgs(args);
      if (context?.text && context.text.length > TURN_CONTEXT_TEXT_MAX_CHARS) {
        showToast({
          title: t("global.sessionPaused.tooLong"),
          variant: "error",
        });
        return false;
      }
      const queued = addWaitingMessage(accountScope, {
        text: args.text,
        conversationId: activeConversationId,
        selectedText: args.selectedText,
        chatContext: args.chatContext,
        ...(args.metadata ? { metadata: args.metadata } : {}),
      });
      if (queued === "queued") {
        args.onClear();
        return true;
      }
      if (queued !== "empty") {
        showToast({
          title: t(
            queued === "full"
              ? "global.sessionPaused.full"
              : "global.sessionPaused.tooLarge",
          ),
          variant: "error",
        });
      }
      return false;
    },
    [accountScope, activeConversationId, remoteChat, t],
  );
  const sendWhenSignedIn = cloudSelectionUnconfirmed
    ? keepDraft
    : cloudChat.sendsThroughJournal ? cloudChat.sendMessage : localSendMessage;
  // What the bubble of a message sent by `sendWhenSignedIn` shows: a dictation's bubble shows it too.
  const localSendPreview = useCallback<SendPreview>(
    (sent) => localSentMessageShown(sent.chatContext, sent.selectedText, undefined, isLocalStorage),
    [isLocalStorage],
  );
  const sendPreview = cloudChat.sendsThroughJournal ? cloudChat.previewSend : localSendPreview;
  // Nothing goes to a model before the user has agreed to it (the phone asks once; elsewhere it is already given).
  const sendWithConsent = useCallback(
    async (args: SendMessageArgs) =>
      (await requestAiConsent({ route: remoteChat ? "computer" : "cloud" })) ? sendWhenSignedIn(args) : false,
    [sendWhenSignedIn, remoteChat],
  );
  const sendWhenSignedInRef = useRef(sendWithConsent);
  sendWhenSignedInRef.current = sendWithConsent;
  // The phone app is built as a web bundle too, but signs in natively and sends signed out to Starter
  // AI or its paired computer: only the website in a browser holds a signed-out send for its sign-in.
  // A chat on a paired computer never waits for (or is routed to) an account.
  const browserWebsite = platformCapabilities.website && !onPhone();
  const signedOutWebsite =
    browserWebsite && !remoteChat && !cloudFeaturesEnabled && !cloudChatPaused && !isAccountScope(accountScope);
  // A message sent once someone signs in, from wherever the composer is by then (the account's chat):
  // the composer empties only if it still holds that message, and gets it back if it didn't go.
  // With `to`, it goes only while that very chat is open, checked again after any consent prompt,
  // so a retry already on its way never lands in a chat opened meanwhile.
  const sendAfterSignIn = useCallback(
    async (
      message: { text: string; selectedText: string | null; chatContext: SendMessageArgs["chatContext"] },
      to?: string,
    ) => {
      if (to !== undefined) {
        const open = () => activeConversationIdRef.current === to && !isRemoteConversation(to);
        if (!open() || !(await requestAiConsent({ route: "cloud" })) || !open()) return false;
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
        // Only into the account chat open when it goes, never into another device's chat.
        retry: async () => {
          const to = activeConversationIdRef.current;
          return to && !heldRetryStateRef.current.remote ? await sendAfterSignIn(message, to) : false;
        },
      });
      presentHeldSendNotice(null);
      return false;
    },
    [sendAfterSignIn],
  );
  // A held message is the draft as it was sent: editing or clearing the draft lets it go.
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
      : signedOutWebsite ? holdSignedOutWebsiteSend : sendWithConsent;
  useEffect(() => {
    if (!browserWebsite || remoteChat || !cloudFeaturesEnabled || cloudSelectionUnconfirmed || !activeConversationId) return;
    dismissHeldSendNotice();
    // Back from a sign-in that left the page (Google): the message it held was staged for this tab.
    const staged = takeStagedSend();
    if (staged) {
      void sendAfterSignIn({ ...staged, chatContext: null }, activeConversationId);
      return;
    }
    void retryHeldSend();
  }, [activeConversationId, browserWebsite, cloudFeaturesEnabled, cloudSelectionUnconfirmed, remoteChat, sendAfterSignIn]);
  sendAfterSignInRef.current = sendAfterSignIn;
  // Signing in on the desktop: a message held for it goes once the account's chat is open. The
  // signed-out chat is moved into the account first (SignedOutLocalSync), so sending earlier would
  // go to the chat being swapped away, or land above the messages being moved.
  // Verified, not just a remembered account: an expired session keeps its account until it signs in again.
  const { hasConnectedAccount } = useAuthSessionState();
  const authVerified = useDesktopAuthSession().status === "authenticated";
  const signedIn = hasConnectedAccount && authVerified && isAccountScope(accountScope);
  const signedOutLocal = useSignedOutLocalMode();
  const localChatMoving = useLocalChatSyncPending();
  // The signed-out chat is still being moved into the account (kept-local chats never move).
  const moving = signedIn && (signedOutLocal || (storageMode === "cloud" && localChatMoving));
  const settled = !sessionIsLoading && !cloudSelectionUnconfirmed && Boolean(activeConversationId) && !moving;
  heldRetryStateRef.current = { settled, signedIn, remote: remoteChat };
  const heldWaitsForSignInRef = useRef(!signedIn);
  useEffect(() => {
    // A paired phone driving another device's chat never retries a message held here into it.
    if (platformCapabilities.website || remoteChat || sessionIsLoading) return;
    if (!signedIn) {
      heldWaitsForSignInRef.current = true;
      return;
    }
    if (!heldWaitsForSignInRef.current || !settled) return;
    if (!hasHeldSend()) {
      heldWaitsForSignInRef.current = false;
      return;
    }
    // Tried again whenever the open chat changes: the signed-out chat's id can stay selected for a
    // moment after the move, and the retry turns that chat down (`retryHeld`).
    void retryHeldSend({ attempts: 4, spacingMs: 1500 }).then(() => {
      if (!hasHeldSend()) heldWaitsForSignInRef.current = false;
    });
  }, [activeConversationId, remoteChat, sessionIsLoading, settled, signedIn]);
  // Back signed out (the sign-in was left unfinished): the staged message goes back in the composer
  // to send again, never waiting unseen for a later sign-in.
  useEffect(() => {
    if (!signedOutWebsite || sessionIsLoading) return;
    const staged = takeStagedSend();
    if (staged && !composerMessageStore.getSnapshot().trim()) setMessage(staged.text);
  }, [composerMessageStore, sessionIsLoading, setMessage, signedOutWebsite]);
  const waitingMessages = useWaitingMessages(accountScope);
  const flushingWaitingRef = useRef<string | null>(null);
  const flushedWaitingCountRef = useRef(0);
  const stalledWaitingRef = useRef<string | null>(null);
  const outboxReady = cloudChat.conversation.outboxReady;
  useEffect(() => {
    if (!cloudFeaturesEnabled || cloudChatPaused || cloudSelectionUnconfirmed || !activeConversationId) return;
    if (!hasAiConsent()) return;
    if (cloudChat.sendsThroughJournal && !outboxReady) return;
    const next = waitingMessages.find(
      (message) =>
        message.conversationId === null ||
        message.conversationId === activeConversationId,
    );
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
      return;
    }
    if (isStreaming || flushingWaitingRef.current) return;
    if (stalledWaitingRef.current === next.id) return;
    flushingWaitingRef.current = next.id;
    const journal = cloudChat.sendsThroughJournal;
    let resolveQueued: (queued: QueuedSend | null) => void = () => {};
    const queued = new Promise<QueuedSend | null>((resolve) => {
      resolveQueued = resolve;
    });
    void sendWhenSignedIn({
      text: next.text,
      selectedText: next.selectedText,
      chatContext: next.chatContext,
      ...(next.metadata ? { metadata: next.metadata } : {}),
      onClear: () => {},
      ...(journal ? { onQueued: resolveQueued } : {}),
    })
      .then(async (accepted) => {
        if (!accepted) return;
        if (journal) {
          const kept = await queued;
          if (!kept) return;
          if (!kept.durable) {
            // Only in memory: the outbox shows it as not sent, and this copy stays until it can be kept.
            cloudChat.conversation.dismissSend(kept.clientMsgId);
            stalledWaitingRef.current = next.id;
            return;
          }
        }
        removeWaitingMessage(accountScope, next.id);
        flushedWaitingCountRef.current += 1;
      })
      .finally(() => {
        flushingWaitingRef.current = null;
      });
  }, [
    accountScope,
    activeConversationId,
    cloudChat.conversation,
    cloudChat.sendsThroughJournal,
    cloudChatPaused,
    cloudFeaturesEnabled,
    cloudSelectionUnconfirmed,
    isStreaming,
    outboxReady,
    sendWhenSignedIn,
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
  // No conversation yet: the shell is still finding the one to open (the session, the account's
  // main conversation, the chat picked locally). That is loading too, not an empty chat, so a
  // reload never flashes "Start a conversation" before the history arrives.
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
  const boundHistory = isPrivateChat ? undefined : cloudChat.boundHistory;
  const holdHistory = isPrivateChat ? undefined : cloudChat.holdHistory;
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
  // Dictations sent before their transcript is in show as sent bubbles after the chat's own sends,
  // each until the message sent under its id (`clientMessageId`) is there to take its place.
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
      // One shown as not sent goes only once it is recorded after all, never for the optimistic
      // message its failed send is taking away.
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
  );
  useEffect(() => {
    if (!isOnChatRoute) return;
    // A restored viewer or workspace section is in front. Focusing the chat input here
    // steals its first Escape; explicit composer focus requests can still come from a viewer.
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
    getShouldFollowSend,
    scrollToBottom,
    releaseFollow,
    followAfterSend,
    thumbRef,
  } = useChatScrollManagement({
    hasOlderEvents: hasOlderMessages,
    isLoadingOlder: isLoadingOlderMessages,
    onLoadOlder: loadOlderMessages,
    hasNewerEvents: hasNewerMessages,
    isLoadingNewer: isLoadingNewerMessages,
    onLoadNewer: loadNewerMessages,
    onLoadLatest: loadLatestMessages,
    onHoldHistory: holdHistory,
    paginationKey: activeConversationId,
  });
  const isOpeningScroll =
    Boolean(activeConversationId) &&
    displayMessages.length > 0 &&
    isPlacingInitialScroll;
  // A chat holding only Stella's welcome opens on its first line, not its
  // end; the first message sent from there follows as usual. Only once its
  // history is in: a chat still loading may show the welcome before the rest.
  const welcomeOnly =
    !isInitialLoadingMessages &&
    displayMessages.length === 1 &&
    Boolean(
      parseWelcomeMark(
        (displayMessages[0]?.payload?.metadata as { welcome?: unknown } | undefined)?.welcome,
      ),
    );
  const welcomeOnlyRef = useRef(welcomeOnly);
  welcomeOnlyRef.current = welcomeOnly;
  // History can arrive a record at a time (the phone replays it), so a chat may hold only the
  // welcome for a moment while it opens. Once more than the welcome is there, it follows the end
  // again, unless the person has scrolled since.
  const releasedForWelcomeRef = useRef(false);
  useEffect(() => {
    if (welcomeOnly || !releasedForWelcomeRef.current) return;
    releasedForWelcomeRef.current = false;
    if (!scrollFlags.get().isUserScrolling) scrollToBottom("instant");
  }, [scrollFlags, scrollToBottom, welcomeOnly]);
  useEffect(() => {
    if (!welcomeOnly || isPlacingInitialScroll) return;
    releasedForWelcomeRef.current = true;
    releaseFollow();
    let frames = 0;
    let frame = requestAnimationFrame(function toTop() {
      void list.ref.current?.scrollToOffset({ offset: 0, animated: false });
      frames += 1;
      if (frames < 4) frame = requestAnimationFrame(toTop);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeConversationId, isPlacingInitialScroll, list.ref, releaseFollow, welcomeOnly]);
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const handleSend = useCallback(async () => {
    // Only a reader at or near the end goes down with their send (`shouldFollowSend`); one scrolled up
    // is reading and stays put.
    const shouldFollowSend = welcomeOnlyRef.current || getShouldFollowSend();
    const submittedConversationId = activeConversationId;
    const submittedMessage = composerMessageStore.getSnapshot();
    const submittedSelectedText = selectedText;
    const submittedChatContext = chatContext;
    await sendMessage({
      text: submittedMessage,
      selectedText: submittedSelectedText,
      chatContext: submittedChatContext,
      onClear: () => {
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
        setMessage("");
        setSelectedText(null);
        setChatContext(null);
      },
      onOptimisticStart: () => {
        if (activeConversationIdRef.current !== submittedConversationId) return;
        if (shouldFollowSend) {
          followAfterSend();
        } else if (!isStreamingRef.current) {
          releaseFollow();
        }
      },
      onRestore: () => {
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
    activeConversationId,
    chatContext,
    getIsFollowing,
    getShouldFollowSend,
    composerMessageStore,
    followAfterSend,
    releaseFollow,
    selectedText,
    sendMessage,
    setChatContext,
    setMessage,
    setSelectedText,
  ]);
  // Send pressed on a dictation: the draft leaves the composer now, as a sent bubble that shows a
  // waveform until the transcript is in (`voiceSends`), and the composer is ready for the next
  // message. Only where a send goes straight out: a held, queued or signed-out send waits for the
  // transcript in the composer as before, and so does one with browser uploads still in its tray.
  const voiceSendsHere = sendMessage === sendWithConsent;
  const handleSendVoice = useCallback((spoken: SpokenEstimate): VoiceSendTarget | null => {
    const conversationId = activeConversationId;
    if (!voiceSendsHere || !conversationId || hasUnsentBrowserAttachments()) return null;
    const shouldFollowSend = welcomeOnlyRef.current || getShouldFollowSend();
    const { target } = voiceSends.begin(
      conversationId,
      { text: composerMessageStore.getSnapshot(), selectedText, chatContext },
      spoken,
      sendPreview,
    );
    setMessage("");
    setSelectedText(null);
    setChatContext(null);
    if (shouldFollowSend) followAfterSend();
    else if (!isStreamingRef.current) releaseFollow();
    return target;
  }, [
    activeConversationId,
    chatContext,
    composerMessageStore,
    followAfterSend,
    getShouldFollowSend,
    releaseFollow,
    selectedText,
    sendPreview,
    setChatContext,
    setMessage,
    setSelectedText,
    voiceSendsHere,
  ]);
  const composerDraftRef = useRef({ chatContext, selectedText });
  composerDraftRef.current = { chatContext, selectedText };
  // A sent dictation whose transcript is in goes out from its own chat, under the bubble's id, so
  // the bubble grows into the message in place. One that doesn't go returns to the composer.
  useEffect(() => {
    for (const entry of voiceEntries) {
      if (entry.status !== "ready" || entry.conversationId !== activeConversationId) continue;
      voiceSends.sending(entry.id);
      const id = entry.id;
      // A send that didn't go, before or after its message showed (which lets the entry go): back
      // in the composer when it's free, else kept in its place as not sent, with Retry. Never lost,
      // and never over a newer draft.
      let settled = false;
      const putBack = () => {
        if (settled) return;
        settled = true;
        const draft = composerDraftRef.current;
        const composerFree =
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
        // Its tray files were bound at Send: none (a dictation with files in the tray waits in the
        // composer), so files picked for the next message since then stay with that one.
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
  // The draft's text is left to the composer (it follows the draft anyway): following it here
  // would re-render the whole chat on the first character and on clearing the draft.
  const submitWith = (hasMessage: boolean) =>
    !cloudSelectionUnconfirmed && deriveComposerState({
      hasMessage,
      chatContext,
      selectedText,
      conversationId: activeConversationId,
      requireConversationId: !signedOutWebsite,
    }).canSubmit;
  const canSubmitWithText = submitWith(true);
  const canSubmitWithoutText = submitWith(hasUnsentAttachments);
  const submittable = useMemo(
    () => ({ withText: canSubmitWithText, withoutText: canSubmitWithoutText }),
    [canSubmitWithText, canSubmitWithoutText],
  );
  const autoSendDraftReady = useComposerMessageSelector(
    composerMessageStore,
    (text) =>
      pendingAutoSendTextRef.current !== null &&
      text === pendingAutoSendTextRef.current,
  );
  useEffect(() => {
    const text = pendingAutoSendTextRef.current;
    if (!text || isStreaming) return;
    if (composerMessageStore.getSnapshot() !== text) return;
    if (!canSubmitDraft(submittable, text)) return;
    pendingAutoSendTextRef.current = null;
    void handleSend();
  }, [
    autoSendDraftReady,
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
        loadOlder: loadOlderMessages,
        notice: historyNotice,
        releaseOlder: releaseOlderMessages,
        bound: boundHistory,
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
      boundHistory,
      pendingUserMessageId,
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
