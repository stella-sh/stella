import { hasAiConsent, requestAiConsent } from "./ai-consent";
import type { ChatThreadId } from "./offline-chat-storage";
import { steadyNow } from "@stella/contracts/server-clock";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  cloudOfflineNoticeDueAt,
  idleCloudOfflineWindow,
  nextCloudOfflineWindow,
  shouldShowCloudOfflineNotice,
  type CloudOfflineWindow,
  type CloudSocketStatus,
} from "@stella/contracts/cloud-connection-notice";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AppState } from "react-native";
import { useChatDraftSelector } from "./chat-draft-store";
import { notifySuccess } from "./haptics";
import { ReplyArrivalHaptics } from "./reply-arrival-haptics";
import { authClient } from "./auth-client";
import { clearCachedToken, getTokenOwnerForSubject } from "./auth-token";
import {
  observeCloudConversationIdentity,
  type CloudConversationIdentity,
} from "./cloud-conversation-auth";
import {
  CloudAuthorityError,
  loadCloudConversationAuthority,
  type CloudAuthorityIssue,
  type CloudChatBootstrap,
  type CloudConversationAuthority,
} from "./cloud-conversation-authority";
import { CloudConversationAuthorityStore } from "./cloud-conversation-authority-store";
import {
  readMobileCloudConversationCache,
  readMobileCloudJournalCache,
  rebuildMobileCloudConversationCache,
} from "./cloud-conversation-cache";
import { cancelCanonicalCloudExecution } from "./cloud-canonical-execution";
import {
  conversationStore,
  holdsReadBack,
  retireCloudConversationClientAuthority,
  setCloudConversationAppActive,
  type ConversationState,
  type ConversationStore,
} from "./cloud-conversation-store";
import {
  activeCloudTurnId,
  canonicalCloudDispatchIdForTurn,
  createRecordedCloudSends,
  mergeCanonicalCloudMessages,
  projectCloudConversationMessages,
  latestJournalDestinationSwitch,
  rebindCanonicalCloudMessages,
  recordedCloudSendIds,
} from "./cloud-journal-projection";
import { journalIndex } from "@stella/contracts/journal-index";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import {
  REMOTE_ACCOUNT_SCOPE,
  REMOTE_OWNER_GENERATION,
  remoteConversations,
} from "@stella/contracts/remote-conversations";
import type { OutboxThreadId } from "./desktop-chat-outbox";
import { getBackendClient, useBackendView } from "./backend";
import { env } from "../config/env";
import {
  AUTOMATIC_EXECUTION_TARGET,
  AutomaticExecutionWaitAbortedError,
  cancelAutomaticExecution,
  getAutomaticExecutionStatus,
  readMainConversationId,
  type AutomaticExecutionDispatch,
  type AutomaticExecutionTarget,
} from "./execution-placement";
import { createActivityHubArtifacts } from "./activity-hub-model";
import { useTurnHandoff } from "./use-turn-handoff";
import { useTurnHoldStatus } from "./use-turn-hold-status";
import { createTurnStatusWake } from "./turn-status-wake";
import {
  canonicalWorkingState,
  localSendTurn,
} from "./canonical-working-state";
import type { WorkingIndicatorState } from "../components/working-indicator-state";
import {
  applyAgentLedger,
  collectJournalTasks,
  JOURNAL_TASK_RECORDS,
  markAuthoritativeRunning,
  settleUnlistedTasks,
} from "./journal-tasks";
import { useConversationAgentLedger } from "./use-conversation-agent-ledger";
import { useComposerPrewarm } from "./use-composer-prewarm";
import { mergeJournalTasks } from "./mobile-task-merge";
import { planCloudTranscriptDisplay } from "./cloud-transcript-display";
import { useChatAttachmentPreviews } from "./use-chat-attachment-previews";
import {
  USAGE_LIMIT_CARDS,
  useClaudeUsageLimitNotice,
} from "./claude-usage-limit-notice";
import { useStellaUsageLimitNotice } from "./stella-usage-limit-notice";
import { safeguardRemovedClientMsgIds } from "@stella/contracts/safeguard-block";
import { useSafeguardNotice } from "./safeguard-notice";
import { reuseEqualChatMessages } from "./structural-sharing";
import { TrailingTask } from "./trailing-task";
import type { ChatMessage } from "../types";
import { noteChatHead } from "@stella/contracts/chat-head";
import type { StoredPhoneAccess } from "./phone-access";
import { useIsOffline } from "./use-network-status";
import {
  useChatThread,
  type ChatThread,
  type ChatTransport,
  type ComposerGate,
  type TurnDispatcher,
} from "./use-chat-thread";


const safeAuthorityIssue = (error: unknown): CloudAuthorityIssue => {
  if (error instanceof CloudAuthorityError) {
    return { message: error.message, retryable: error.retryable };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/sign in|session|authentication|unauthorized/i.test(message)) {
    return {
      message: "Stella could not verify this account. Sign in again.",
      retryable: true,
    };
  }
  if (/transfer|migration|being linked|ownership/i.test(message)) {
    return {
      message:
        "Your cloud conversations are still moving to this account. Try again shortly.",
      retryable: true,
    };
  }
  return {
    message: "Stella could not load this cloud conversation. Try again.",
    retryable: true,
  };
};

export type CloudAuthorityHookState =
  | { status: "loading"; authority: null; issue: null; retry: () => void }
  | {
      status: "failed";
      authority: null;
      issue: CloudAuthorityIssue;
      retry: () => void;
    }
  | {
      status: "ready";
      authority: CloudConversationAuthority;
      issue: null;
      retry: () => void;
    };

const readChatBootstrap = async (): Promise<CloudChatBootstrap> => {
  const bootstrap = await getBackendClient().call("conversations.bootstrap", {});
  return {
    status: "ready",
    ownerId: bootstrap.ownerId,
    ownerGeneration: bootstrap.ownerGeneration,
    conversationId: bootstrap.conversationId,
    realtime: {
      httpOrigin: env.backendUrl || null,
      socketOrigin: env.backendUrl ? env.backendUrl.replace(/^http/, "ws") : null,
      protocol: 1,
    },
  };
};

const resolveMobileCloudConversationAuthority = async (
  identity: CloudConversationIdentity,
): Promise<CloudConversationAuthority> => {
  const tokenOwner = await getTokenOwnerForSubject(
    identity.expectedSubject,
  );
  const ownerSubject = tokenOwner.subject;
  return loadCloudConversationAuthority(identity, ownerSubject, {
    getBootstrap: () => readChatBootstrap(),
  });
};

const authorityStore = new CloudConversationAuthorityStore({
  resolve: resolveMobileCloudConversationAuthority,
  describeFailure: safeAuthorityIssue,
  onIdentityChange: (identity) => {
    clearCachedToken();
    retireCloudConversationClientAuthority(identity.accountScope);
  },
});

export const primeCloudConversationAuthority = (
  identity: CloudConversationIdentity,
): void => {
  void authorityStore.ensure(identity);
};

export const resetCloudConversationAuthority = (): void => {
  authorityStore.reset();
};

export const useCloudConversationAuthoritySettled = (
  identityKey: string | null,
): boolean => {
  const entry = useSyncExternalStore(
    authorityStore.subscribe,
    authorityStore.getSnapshot,
    authorityStore.getSnapshot,
  );
  if (!identityKey) return true;
  return entry?.identityKey === identityKey && entry.status !== "loading";
};

const retryCloudConversationAuthority = (): void => {
  void authorityStore.retry();
};

export const useCloudConversationAuthority = (): CloudAuthorityHookState => {
  const session = authClient.useSession();
  const identity = useMemo(
    () => observeCloudConversationIdentity(session.data),
    [session.data],
  );
  const pending = session.isPending;

  useLayoutEffect(() => {
    if (pending || !identity) return;
    void authorityStore.ensure(identity);
  }, [identity, pending]);

  const entry = useSyncExternalStore(
    authorityStore.subscribe,
    authorityStore.getSnapshot,
    authorityStore.getSnapshot,
  );

  if (pending || !identity) {
    return {
      status: "loading",
      authority: null,
      issue: null,
      retry: retryCloudConversationAuthority,
    };
  }
  if (!entry || entry.identityKey !== identity.identityKey) {
    return {
      status: "loading",
      authority: null,
      issue: null,
      retry: retryCloudConversationAuthority,
    };
  }
  if (entry.status === "failed") {
    return {
      status: "failed",
      authority: null,
      issue: entry.issue,
      retry: retryCloudConversationAuthority,
    };
  }
  if (entry.status === "loading") {
    return {
      status: "loading",
      authority: null,
      issue: null,
      retry: retryCloudConversationAuthority,
    };
  }
  return {
    status: "ready",
    authority: entry.authority,
    issue: null,
    retry: retryCloudConversationAuthority,
  };
};

const EMPTY_STATE: ConversationState = {
  conversationId: "",
  status: "idle",
  statusMessage: null,
  statusRetryable: true,
  epoch: null,
  headSeq: -1,
  records: [],
  live: null,
  activity: "idle",
  runningAgents: [],
  runningAgentsAtMs: 0,
  title: "",
  floorSeq: 0,
  hasOlder: false,
  loadingOlder: false,
  olderNotice: null,
};

const emptySnapshot = () => EMPTY_STATE;

const CACHE_WRITE_SETTLE_MS = 1_500;
const CACHE_WRITE_MAX_DELAY_MS = 10_000;

const useStableChatMessages = (messages: ChatMessage[]): ChatMessage[] => {
  const previousRef = useRef<readonly ChatMessage[] | null>(null);
  const stable = useMemo(
    () => reuseEqualChatMessages(previousRef.current, messages),
    [messages],
  );
  useEffect(() => {
    previousRef.current = stable;
  }, [stable]);
  return stable;
};

const useSustainedCloudOffline = (status: CloudSocketStatus): boolean => {
  const [offlineWindow, setOfflineWindow] = useState<CloudOfflineWindow>(
    idleCloudOfflineWindow,
  );
  const [nowMs, setNowMs] = useState(() => steadyNow());
  useEffect(() => {
    setOfflineWindow((current) =>
      nextCloudOfflineWindow(current, status, steadyNow()),
    );
  }, [status]);
  useEffect(() => {
    const dueAt = cloudOfflineNoticeDueAt(offlineWindow, status);
    if (dueAt === null) return;
    const now = steadyNow();
    if (now >= dueAt) {
      setNowMs((current) => (current >= dueAt ? current : now));
      return;
    }
    const timer = setTimeout(() => setNowMs(steadyNow()), dueAt - now + 1);
    return () => clearTimeout(timer);
  }, [offlineWindow, status]);
  return shouldShowCloudOfflineNotice(offlineWindow, status, nowMs);
};

const STOP_CONFIRM_MS = 15_000;
const SETTLED_SEND_RELEASE_MS = 10_000;
const PLACEMENT_RECHECK_MS = 10_000;
const STOP_UNREACHABLE_MESSAGE =
  "Couldn’t stop this reply. Stella isn’t connected right now.";
const STOP_UNCONFIRMED_MESSAGE =
  "This reply is still running. Stella hasn’t confirmed the stop yet.";

const draftHasText = (draft: string): boolean => draft.trim().length > 0;

/** A chat on a paired computer, read and sent to over the device link with no account. */
export const computerConversationAuthority = (
  conversationId: string,
): CloudConversationAuthority => ({
  identityKey: REMOTE_ACCOUNT_SCOPE,
  accountScope: REMOTE_ACCOUNT_SCOPE,
  ownerGeneration: REMOTE_OWNER_GENERATION,
  conversationId,
  socketOrigin: "",
});

const computerDispatch = (
  dispatchId: string,
  conversationId: string,
  state: string,
  errorMessage?: string,
): AutomaticExecutionDispatch => ({
  dispatchId,
  idempotencyKey: dispatchId,
  kind: "chat",
  ingress: "mobile",
  subject: "computer",
  conversationId,
  state,
  placement: "computer",
  revision: 0,
  ...(errorMessage ? { errorMessage } : {}),
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

const TURN_STATE: Record<string, string> = {
  completed: "completed",
  canceled: "canceled",
  failed: "failed",
  timeout: "failed",
};

/** The end of the turn a send started, read from the computer's journal as it arrives. */
const computerTurnEnd = (
  records: readonly JournalRecord[],
  clientMsgId: string,
): { phase: string; notice?: string } | null => {
  const turnId = records.find(
    (record) => record.kind === "message" && record.role === "user" && record.clientMsgId === clientMsgId,
  )?.turnId;
  if (!turnId) return null;
  for (const record of records) {
    if (record.kind === "turn" && record.turnId === turnId && record.phase !== "started") {
      return { phase: record.phase, ...(record.notice ? { notice: record.notice } : {}) };
    }
  }
  return null;
};

const AWAY_INDICATOR: WorkingIndicatorState = { active: false, exitImmediately: true };

export const useCloudCanonicalChatThread = (
  authority: CloudConversationAuthority,
  options?: {
    reloadAuthority?: () => void;
    access?: StoredPhoneAccess | null;
    executionTarget?: AutomaticExecutionTarget;
    execution?: CloudExecutionSelection;
    threadId?: OutboxThreadId;
    /** For a computer's chat: whether that computer is reachable now. Sends made while it's away wait for it. */
    computerOnline?: boolean;
  },
): ChatThread => {
  const remote = authority.accountScope === REMOTE_ACCOUNT_SCOPE;
  const computerOnline = options?.computerOnline ?? false;
  const reloadAuthority = options?.reloadAuthority;
  const access = options?.access ?? null;
  const executionTarget =
    options?.executionTarget ?? AUTOMATIC_EXECUTION_TARGET;
  const execution = options?.execution;
  const threadId = options?.threadId ?? (remote ? "p2p" : "cloud");
  // The chat's last-known journal is kept on the phone: the account's chat, or the last-open
  // computer's chat in its own place (shown while that computer is away).
  const cacheThread: ChatThreadId = remote ? "p2p" : "cloud";
  const [dispatchBindings, setDispatchBindings] = useState<
    ReadonlyMap<string, string | null>
  >(() => new Map());
  const [placementIssue, setPlacementIssue] =
    useState<CloudAuthorityIssue | null>(null);
  const onAdmission = useCallback(
    (event: {
      localMessageId: string;
      dispatchId: string;
      conversationId: string;
    }) => {
      if (event.conversationId !== authority.conversationId) {
        setPlacementIssue({
          message:
            "Stella placed this turn in a different conversation. Reconnect before sending again.",
          retryable: true,
        });
        return;
      }
      setDispatchBindings((current) => {
        if (current.get(event.localMessageId) === event.dispatchId) {
          return current;
        }
        const next = new Map(current);
        next.set(event.localMessageId, event.dispatchId);
        return next;
      });
    },
    [authority.conversationId],
  );
  useEffect(() => {
    if (!placementIssue) return;
    let active = true;
    const check = () => {
      void readMainConversationId().then(
        (mainConversationId) => {
          if (!active) return;
          if (mainConversationId === authority.conversationId) {
            setPlacementIssue(null);
          } else {
            reloadAuthority?.();
          }
        },
        () => undefined,
      );
    };
    const timer = setInterval(check, PLACEMENT_RECHECK_MS);
    check();
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [authority.conversationId, placementIssue, reloadAuthority]);
  const store = useMemo(
    () =>
      conversationStore(
        authority.conversationId,
        authority.accountScope,
        authority.ownerGeneration,
      ),
    [
      authority.accountScope,
      authority.conversationId,
      authority.ownerGeneration,
    ],
  );

  useLayoutEffect(() => {
    setDispatchBindings(new Map());
    setPlacementIssue(null);
    retireCloudConversationClientAuthority(
      authority.accountScope,
      authority.ownerGeneration,
    );
  }, [
    authority.accountScope,
    authority.conversationId,
    authority.ownerGeneration,
  ]);

  useLayoutEffect(() => {
    store.hydrate(() =>
      readMobileCloudJournalCache(
        {
          accountScope: authority.accountScope,
          ownerGeneration: authority.ownerGeneration,
          conversationId: authority.conversationId,
          socketOrigin: authority.socketOrigin,
        },
        cacheThread,
      ),
    );
  }, [
    authority.accountScope,
    authority.conversationId,
    authority.ownerGeneration,
    authority.socketOrigin,
    cacheThread,
    store,
  ]);

  useEffect(() => {
    store.setConfig(authority.socketOrigin, true);
    store.wake();
  }, [authority.socketOrigin, store]);

  useEffect(() => {
    const active =
      AppState.currentState === "active" || AppState.currentState === "unknown";
    setCloudConversationAppActive(active);
    const subscription = AppState.addEventListener("change", (next) => {
      setCloudConversationAppActive(next === "active" || next === "unknown");
    });
    return () => subscription.remove();
  }, []);

  const replyHaptics = useMemo(() => new ReplyArrivalHaptics(), [store, threadId]);
  useEffect(() => {
    const retireDuringReplay = () => {
      replyHaptics.observeConnection(store.getSnapshot());
    };
    const unsubscribe = store.subscribe(retireDuringReplay);
    const appState = AppState.addEventListener("change", (next) => {
      if (next !== "active" && next !== "unknown") replyHaptics.reset();
    });
    return () => {
      unsubscribe();
      appState.remove();
      replyHaptics.reset();
    };
  }, [replyHaptics, store]);

  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    emptySnapshot,
  );
  const journalWindow = useMemo(
    () => journalIndex(authority.conversationId, state.records),
    [authority.conversationId, state.records],
  );
  const lastSeq = state.records.at(-1)?.seq ?? -1;
  const caughtUp =
    state.epoch !== null && (state.headSeq < 0 || lastSeq >= state.headSeq);
  const authorityReady = !placementIssue && state.status === "live" && caughtUp;
  const networkOffline = useIsOffline();
  const pauseStatusInBackground = threadId !== "carplay";
  const [statusWake] = useState(() => createTurnStatusWake());
  useEffect(() => {
    if (!pauseStatusInBackground) {
      statusWake.setPaused(false);
      return;
    }
    statusWake.setPaused(
      AppState.currentState !== "active" && AppState.currentState !== "unknown",
    );
    const subscription = AppState.addEventListener("change", (next) => {
      statusWake.setPaused(next !== "active" && next !== "unknown");
    });
    return () => subscription.remove();
  }, [pauseStatusInBackground, statusWake]);
  const turnSignal = useMemo(() => {
    for (let index = state.records.length - 1; index >= 0; index -= 1) {
      const record = state.records[index]!;
      if (record.kind === "turn") {
        return `${record.turnId}:${record.phase}:${state.live?.turnId ?? ""}`;
      }
    }
    return `:${state.live?.turnId ?? ""}`;
  }, [state.live?.turnId, state.records]);
  useEffect(() => {
    if (caughtUp) statusWake.nudge();
  }, [caughtUp, statusWake, turnSignal]);
  const dispatcher = useMemo<TurnDispatcher | undefined>(() => {
    if (!remote) return undefined;
    const conversationId = authority.conversationId;
    return {
      submit: async ({ dispatchId, prompt, context, files, signal }) => {
        const link = remoteConversations();
        if (!link) throw new Error("That computer isn't paired with this phone anymore.");
        await link.startTurn(
          conversationId,
          {
            clientMsgId: dispatchId,
            prompt,
            files: files.map((file) => ({ path: file.path, name: file.name })),
            ...(context ? { context } : {}),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
          signal,
        );
        return computerDispatch(dispatchId, conversationId, "running");
      },
      wait: ({ dispatchId, signal }) =>
        new Promise<AutomaticExecutionDispatch>((done, fail) => {
          const check = () => {
            const end = computerTurnEnd(store.getSnapshot().records, dispatchId);
            if (!end) return false;
            finish();
            done(computerDispatch(dispatchId, conversationId, TURN_STATE[end.phase] ?? "failed", end.notice));
            return true;
          };
          const unsubscribe = store.subscribe(() => void check());
          const abort = () => {
            finish();
            fail(new AutomaticExecutionWaitAbortedError());
          };
          function finish() {
            unsubscribe();
            signal.removeEventListener("abort", abort);
          }
          if (signal.aborted) return abort();
          signal.addEventListener("abort", abort, { once: true });
          check();
        }),
      cancel: async ({ dispatchId }) => {
        const records = store.getSnapshot().records;
        const turnId = records.find(
          (record) => record.kind === "message" && record.role === "user" && record.clientMsgId === dispatchId,
        )?.turnId;
        if (turnId) store.cancelTurn(turnId);
      },
    };
  }, [authority.conversationId, remote, store]);
  const transport = useMemo<ChatTransport>(
    () => ({
      ...(dispatcher ? { dispatcher } : {}),
      accountScope: authority.accountScope,
      ownerGeneration: authority.ownerGeneration,
      conversationId: authority.conversationId,
      admissionOpen: remote || authorityReady,
      access,
      executionTarget,
      ...(execution ? { execution } : {}),
      onAdmission,
      statusWake,
    }),
    [
      access,
      executionTarget,
      execution,
      authority.accountScope,
      authority.conversationId,
      authority.ownerGeneration,
      authorityReady,
      dispatcher,
      onAdmission,
      remote,
      statusWake,
    ],
  );
  const newestSeq = state.records.at(-1)?.seq;
  useEffect(() => {
    if (newestSeq !== undefined) noteChatHead(authority.conversationId, newestSeq);
  }, [authority.conversationId, newestSeq]);
  const local = useChatThread({ threadId, transport });
  const clientAuthorityReady = authorityReady && !local.authorityIssue;

  const composing = useChatDraftSelector(local.draftStore, draftHasText);

  const pendingSendIds = local.pendingSendIds;
  useEffect(() => {
    const activeIds = pendingSendIds ?? [];
    if (!activeIds.some((id) => !dispatchBindings.has(id))) return;
    setDispatchBindings((current) => {
      let changed = false;
      const next = new Map(current);
      for (const id of activeIds) {
        if (next.has(id)) continue;
        changed = true;
        next.set(id, null);
      }
      return changed ? next : current;
    });
  }, [dispatchBindings, pendingSendIds]);

  const destinationSwitch = useMemo(
    () => latestJournalDestinationSwitch(journalWindow),
    [journalWindow],
  );

  useClaudeUsageLimitNotice(
    threadId === "cloud" ? authority.conversationId : null,
    journalWindow.view(USAGE_LIMIT_CARDS),
  );
  useSafeguardNotice(
    threadId === "cloud" ? authority.conversationId : null,
    state.records,
  );
  useStellaUsageLimitNotice(
    threadId === "cloud" ? authority.conversationId : null,
    state.records,
  );

  const projected = useMemo(
    () =>
      projectCloudConversationMessages({
        conversationId: authority.conversationId,
        records: state.records,
        hasOlder: state.hasOlder,
      }),
    [authority.conversationId, state.hasOlder, state.records],
  );

  const cacheAuthority = useMemo(
    () => ({
      accountScope: authority.accountScope,
      ownerGeneration: authority.ownerGeneration,
      conversationId: authority.conversationId,
      socketOrigin: authority.socketOrigin,
    }),
    [
      authority.accountScope,
      authority.conversationId,
      authority.ownerGeneration,
      authority.socketOrigin,
    ],
  );
  const [cachedProjection, setCachedProjection] = useState<{
    store: ConversationStore;
    messages: ChatMessage[];
  } | null>(null);
  useEffect(() => {
    if (threadId === "carplay") return;
    const snapshot = store.getSnapshot();
    if (snapshot.epoch !== null || snapshot.records.length > 0) return;
    let active = true;
    void readMobileCloudConversationCache(cacheAuthority, cacheThread).then(
      (messages) => {
        if (!active || !messages) return;
        setCachedProjection({ store, messages });
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [cacheAuthority, cacheThread, store, threadId]);
  const cacheVisible =
    cachedProjection !== null &&
    cachedProjection.store === store &&
    state.epoch === null &&
    state.records.length === 0;
  const settledFailure =
    state.status === "blocked" || state.status === "offline";
  const paintedRef = useRef<{
    store: ConversationStore;
    messages: readonly ChatMessage[] | null;
    everShown: boolean;
  }>({ store, messages: null, everShown: false });
  const painted =
    paintedRef.current.store === store
      ? paintedRef.current
      : { store, messages: null, everShown: false };
  // A window can hold nothing to show: after a long background the socket
  // reloads only the newest records, and they may all sit inside one long
  // turn whose prompt is earlier. Page back until a turn can be shown (or
  // history runs out) instead of painting an empty chat nobody can scroll.
  const oldestSeq = state.records[0]?.seq;
  const needsEarlier =
    projected.length === 0 &&
    state.hasOlder &&
    oldestSeq !== undefined &&
    caughtUp &&
    state.status === "live";
  const [earlierRequest, setEarlierRequest] = useState<{
    store: ConversationStore;
    oldestSeq: number;
  } | null>(null);
  const earlierRequestedHere =
    earlierRequest?.store === store && earlierRequest.oldestSeq === oldestSeq;
  const fillingEarlier =
    needsEarlier && (!earlierRequestedHere || state.loadingOlder);
  useEffect(() => {
    if (!needsEarlier || earlierRequestedHere || state.loadingOlder) return;
    if (store.loadOlder()) setEarlierRequest({ store, oldestSeq: oldestSeq! });
  }, [earlierRequestedHere, needsEarlier, oldestSeq, state.loadingOlder, store]);
  const display = planCloudTranscriptDisplay({
    caughtUp,
    fillingEarlier,
    settledFailure,
    cacheVisible,
    cached: cachedProjection?.messages ?? null,
    projected,
    lastShown: painted.messages,
    everShown: painted.everShown,
  });
  useEffect(() => {
    paintedRef.current = {
      store,
      messages: display.messages.length > 0 ? display.messages : painted.messages,
      everShown: painted.everShown || display.shown,
    };
  });
  const displayedProjection = display.messages;

  const [recordSends] = useState(createRecordedCloudSends);
  const recordedSendIds = useMemo(
    () => recordSends(recordedCloudSendIds(journalWindow, dispatchBindings)),
    [dispatchBindings, journalWindow, recordSends],
  );
  const canonical = useMemo(
    () => rebindCanonicalCloudMessages(displayedProjection, dispatchBindings),
    [dispatchBindings, displayedProjection],
  );
  const localMessages = useMemo(() => {
    const removed = safeguardRemovedClientMsgIds(state.records);
    if (removed.size === 0) return local.messages;
    const gone = new Set<string>();
    for (const [localId, dispatchId] of dispatchBindings) {
      if (removed.has(localId) || (dispatchId && removed.has(dispatchId))) gone.add(localId);
    }
    return gone.size === 0
      ? local.messages
      : local.messages.filter((message) => !gone.has(message.id) && !(message.requestId && gone.has(message.requestId)));
  }, [dispatchBindings, local.messages, state.records]);
  const mergedMessages = useMemo(
    () =>
      mergeCanonicalCloudMessages({
        canonical,
        local: localMessages,
        dispatchBindings,
        recordedSendIds,
      }),
    [
      canonical,
      dispatchBindings,
      localMessages,
      recordedSendIds,
    ],
  );
  const messages = useStableChatMessages(
    useChatAttachmentPreviews(mergedMessages, JSON.stringify(cacheAuthority)),
  );

  useEffect(() => {
    if (!clientAuthorityReady || cacheVisible || threadId !== "cloud" ||
      (AppState.currentState !== "active" && AppState.currentState !== "unknown")) {
      replyHaptics.reset();
      return;
    }
    for (const _requestId of replyHaptics.take(messages, journalWindow)) notifySuccess();
  }, [cacheVisible, clientAuthorityReady, journalWindow, messages, replyHaptics, threadId]);

  const cacheWriteGenerationRef = useRef(0);
  const cacheWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [cacheWriteTask] = useState(
    () => new TrailingTask(CACHE_WRITE_SETTLE_MS, CACHE_WRITE_MAX_DELAY_MS),
  );
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") cacheWriteTask.flush();
    });
    return () => {
      subscription.remove();
      cacheWriteTask.cancel();
    };
  }, [cacheWriteTask]);
  const records = state.records;
  useEffect(() => {
    if (!authorityReady || state.epoch === null) return;
    // What is read back past the usual window isn't kept: the cache catches up once it's let go.
    if (holdsReadBack(records)) return;
    const generation = ++cacheWriteGenerationRef.current;
    const metadata = {
      version: 1 as const,
      accountScope: authority.accountScope,
      ownerGeneration: authority.ownerGeneration,
      socketOrigin: authority.socketOrigin,
      conversationId: authority.conversationId,
      epoch: state.epoch,
      headSeq: state.headSeq,
      floorSeq: state.floorSeq,
    };
    cacheWriteTask.schedule(() => {
      cacheWriteQueueRef.current = cacheWriteQueueRef.current
        .catch(() => undefined)
        .then(() =>
          rebuildMobileCloudConversationCache({
            thread: cacheThread,
            metadata,
            messages: projected,
            records,
            isCurrent: () => generation === cacheWriteGenerationRef.current,
          }),
        );
    });
  }, [
    authority.accountScope,
    authority.conversationId,
    authority.ownerGeneration,
    authority.socketOrigin,
    authorityReady,
    cacheThread,
    cacheWriteTask,
    projected,
    records,
    state.epoch,
    state.floorSeq,
    state.headSeq,
  ]);
  useEffect(
    () => () => {
      cacheWriteGenerationRef.current += 1;
    },
    [authority.accountScope, authority.conversationId],
  );
  const activeTurnId = useMemo(
    () => activeCloudTurnId(journalWindow, state.live),
    [journalWindow, state.live],
  );
  const runningDispatchId = useMemo(
    () => canonicalCloudDispatchIdForTurn(journalWindow, activeTurnId),
    [activeTurnId, journalWindow],
  );
  const [stopIssue, setStopIssue] = useState<{
    turnId: string;
    message: string;
  } | null>(null);
  const stopRef = useRef<(options?: { direct?: boolean }) => void>(
    () => undefined,
  );
  const retryStop = useCallback(() => stopRef.current({ direct: true }), []);
  const sustainedOffline = useSustainedCloudOffline(state.status);
  const socketIssue = useMemo<CloudAuthorityIssue | null>(() => {
    if (remote) return null;
    if (state.status === "blocked") {
      return {
        message:
          state.statusMessage ??
          "Stella could not verify this cloud conversation.",
        retryable: state.statusRetryable,
      };
    }
    if (state.status === "offline" && sustainedOffline) {
      return {
        message:
          state.statusMessage ??
          "Cloud conversation history is offline. Reconnect to continue.",
        retryable: true,
      };
    }
    return null;
  }, [
    remote,
    state.status,
    state.statusMessage,
    state.statusRetryable,
    sustainedOffline,
  ]);
  const retryAuthority = useCallback(() => {
    setPlacementIssue(null);
    local.authorityIssue?.retry();
    store.retry();
    reloadAuthority?.();
  }, [local.authorityIssue, reloadAuthority, store]);
  const blockingIssue = placementIssue ?? local.authorityIssue ?? socketIssue;
  const composerGate = useMemo<ComposerGate>(() => {
    if (blockingIssue) {
      return {
        kind: "blocked",
        issue: {
          message: blockingIssue.message,
          retryable: blockingIssue.retryable,
          retry: retryAuthority,
        },
      };
    }
    if (remote) return local.storageLoaded ? { kind: "ready" } : { kind: "connecting" };
    if (networkOffline) return { kind: "offline" };
    if (state.status !== "live" || !display.shown || !local.storageLoaded) {
      return { kind: "connecting" };
    }
    if (!caughtUp) return { kind: "catching_up" };
    return { kind: "ready" };
  }, [
    blockingIssue,
    caughtUp,
    display.shown,
    local.storageLoaded,
    networkOffline,
    remote,
    retryAuthority,
    state.status,
  ]);
  const authorityIssue: ChatThread["authorityIssue"] =
    composerGate.kind === "blocked"
      ? { ...composerGate.issue, blocksSending: true }
      : stopIssue && stopIssue.turnId === activeTurnId
        ? {
            message: stopIssue.message,
            retryable: true,
            blocksSending: false,
            retry: retryStop,
          }
        : null;
  const storageLoaded = (display.shown || (remote && !computerOnline)) && !local.authorityIssue;
  const sendOpen = composerGate.kind === "ready";

  const trackSend = useCallback(
    (send: () => { userMessageId: string } | null) => {
      if (!sendOpen) return null;
      const result = send();
      if (!result) return null;
      if (threadId === "cloud") replyHaptics.arm(result.userMessageId);
      setDispatchBindings((current) => {
        if (current.has(result.userMessageId)) return current;
        const next = new Map(current);
        next.set(result.userMessageId, null);
        return next;
      });
      return result;
    },
    [replyHaptics, sendOpen, threadId],
  );
  const localSend = local.send;
  // The local thread's own sendPrompt answers at once; only this hook's waits on consent.
  const localSendPrompt = local.sendPrompt as ((prompt: string) => { userMessageId: string } | null) | undefined;
  const localStop = local.stop;
  const send = useCallback(() => trackSend(localSend), [localSend, trackSend]);
  const sendPromptNow = useCallback(
    (prompt: string) =>
      localSendPrompt ? trackSend(() => localSendPrompt(prompt)) : null,
    [localSendPrompt, trackSend],
  );
  const sendPromptNowRef = useRef(sendPromptNow);
  sendPromptNowRef.current = sendPromptNow;
  // A prompt handed in (a view's send to chat) before AI consent waits for it, so its caller
  // learns once whether it went: sent when consent is given, not sent when it's declined.
  const sendPrompt = useCallback(
    (prompt: string): { userMessageId: string } | null | Promise<{ userMessageId: string } | null> =>
      hasAiConsent()
        ? sendPromptNow(prompt)
        : new Promise((resolve) =>
            requestAiConsent(
              () => resolve(sendPromptNowRef.current(prompt)),
              () => resolve(null),
              remote ? "computer" : "cloud",
            ),
          ),
    [sendPromptNow, remote],
  );
  const loadOlderMessages = useCallback(async () => {
    store.loadOlder();
  }, [store]);
  const readOlderPage = useCallback(() => store.loadOlder(), [store]);
  const holdHistory = useCallback(() => store.holdReadBack(), [store]);
  const loadNewerMessages = useCallback(async () => undefined, []);
  const turnRunning = useMemo(
    () =>
      caughtUp === false
        ? state.activity === "running"
        : activeTurnId !== null,
    [activeTurnId, caughtUp, state.activity],
  );
  const handoffMessageId = useTurnHandoff({
    conversationId: authority.conversationId ?? null,
    sentMessageId: local.activeSendMessageId ?? null,
    sending: local.sending,
    turnRunning,
    records: state.records,
  });
  const sendMessageId = local.activeSendMessageId ?? handoffMessageId;
  const holdStatus = useTurnHoldStatus(state.live?.hold);
  const { sending, workingIndicator: canonicalIndicator } = useMemo(
    () => canonicalWorkingState({
      index: journalWindow,
      live: state.live,
      holdStatus,
      localSending: local.sending || handoffMessageId !== null,
      localIndicator: local.workingIndicator,
      caughtUp,
      authoritativeActivity: state.activity,
      hasQueuedSend: local.hasQueuedSend === true,
      activeSendMessageId: sendMessageId,
      activeDispatchId: sendMessageId
        ? dispatchBindings.get(sendMessageId) ?? null
        : null,
    }),
    [caughtUp, dispatchBindings, handoffMessageId, holdStatus, local.sending, sendMessageId,
      local.workingIndicator, local.hasQueuedSend, state.activity, state.live,
      journalWindow],
  );
  // A computer that's away runs nothing: a send made meanwhile waits for it (the chat's notice
  // says so), and no working indicator stands in for a turn that hasn't started.
  const computerAway = remote && !computerOnline;
  const workingIndicator = computerAway ? AWAY_INDICATOR : canonicalIndicator;
  const heldForComputer =
    computerAway &&
    (local.hasQueuedSend === true ||
      (local.sending &&
        localSendTurn(
          journalWindow,
          sendMessageId ? dispatchBindings.get(sendMessageId) ?? null : null,
          sendMessageId,
        ).turnId === null));
  const localActiveSendId = local.sending ? local.activeSendMessageId ?? null : null;
  const localSendSettled = useMemo(
    () =>
      localActiveSendId !== null &&
      localSendTurn(
        journalWindow,
        dispatchBindings.get(localActiveSendId) ?? null,
        localActiveSendId,
      ).terminal,
    [dispatchBindings, journalWindow, localActiveSendId],
  );
  const releaseSettledSend = local.releaseSettledSend;
  useEffect(() => {
    if (
      !localActiveSendId ||
      !localSendSettled ||
      turnRunning ||
      !releaseSettledSend
    ) {
      return;
    }
    const timer = setTimeout(
      () => releaseSettledSend(localActiveSendId),
      SETTLED_SEND_RELEASE_MS,
    );
    return () => clearTimeout(timer);
  }, [localActiveSendId, localSendSettled, releaseSettledSend, turnRunning]);
  const [activityHubArtifacts] = useState(createActivityHubArtifacts);
  const conversationArtifacts = useMemo(
    () => activityHubArtifacts(messages),
    [activityHubArtifacts, messages],
  );
  const runningAgents = state.runningAgents;
  const taskRecords = journalWindow.view(JOURNAL_TASK_RECORDS);
  const journalTasks = useMemo(
    () => collectJournalTasks(taskRecords, runningAgents),
    [taskRecords, runningAgents],
  );
  const localConversationTasks = local.conversationTasks;
  const foldedTasks = useMemo(
    () =>
      settleUnlistedTasks(
        markAuthoritativeRunning(
          mergeJournalTasks(journalTasks, localConversationTasks),
          runningAgents,
        ),
        runningAgents,
        state.runningAgentsAtMs,
      ),
    [journalTasks, localConversationTasks, runningAgents, state.runningAgentsAtMs],
  );
  const ledgerCheckIds = useMemo(
    () => [
      ...foldedTasks.filter((task) => task.status === "running").map((task) => task.id),
      ...runningAgents.map((agent) => agent.agentId),
    ],
    [foldedTasks, runningAgents],
  );
  const agentLedger = useConversationAgentLedger(
    remote ? null : authority.conversationId || null,
    ledgerCheckIds,
  );
  const devices = useBackendView(
    "devices.list",
    authority.conversationId && !remote ? {} : "skip",
  ).value?.devices;
  useComposerPrewarm({
    conversationId: remote ? "" : authority.conversationId,
    composing,
    executionTarget,
    access,
    devices,
    execution:
      execution && executionTarget.mode !== "device" ? execution : undefined,
    usageLimitRecords: journalWindow.view(USAGE_LIMIT_CARDS),
  });
  const conversationTasks = useMemo(
    () => applyAgentLedger(foldedTasks, agentLedger, devices),
    [agentLedger, devices, foldedTasks],
  );
  const canonicalCancellationRef = useRef<{
    dispatchId: string;
    controller: AbortController;
  } | null>(null);
  useEffect(
    () => () => {
      canonicalCancellationRef.current?.controller.abort();
      canonicalCancellationRef.current = null;
    },
    [authority.accountScope, authority.conversationId],
  );
  const activeTurnRef = useRef(activeTurnId);
  activeTurnRef.current = activeTurnId;
  const stopWatchRef = useRef<{
    turnId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearStopWatch = useCallback(() => {
    if (stopWatchRef.current) clearTimeout(stopWatchRef.current.timer);
    stopWatchRef.current = null;
  }, []);
  useEffect(() => clearStopWatch, [clearStopWatch, store]);
  useEffect(() => {
    if (stopWatchRef.current && stopWatchRef.current.turnId !== activeTurnId) {
      clearStopWatch();
    }
    if (stopIssue && stopIssue.turnId !== activeTurnId) setStopIssue(null);
  }, [activeTurnId, clearStopWatch, stopIssue]);
  const stopTurnNow = useCallback((options?: { direct?: boolean }) => {
    replyHaptics.reset();
    localStop();
    const turnId = activeTurnId;
    if (!turnId) return;
    setStopIssue(null);
    const watch = () => {
      clearStopWatch();
      const timer = setTimeout(() => {
        stopWatchRef.current = null;
        if (activeTurnRef.current !== turnId) return;
        setStopIssue({ turnId, message: STOP_UNCONFIRMED_MESSAGE });
      }, STOP_CONFIRM_MS);
      stopWatchRef.current = { turnId, timer };
    };
    const stopTurn = () => {
      if (store.cancelTurn(turnId)) {
        watch();
        return;
      }
      setStopIssue({ turnId, message: STOP_UNREACHABLE_MESSAGE });
    };
    const dispatchId = runningDispatchId
      ? dispatchBindings.get(runningDispatchId) ?? runningDispatchId
      : null;
    if (!dispatchId || options?.direct || remote) {
      stopTurn();
      return;
    }
    if (canonicalCancellationRef.current?.dispatchId === dispatchId) {
      return;
    }
    canonicalCancellationRef.current?.controller.abort();
    const controller = new AbortController();
    canonicalCancellationRef.current = {
      dispatchId,
      controller,
    };
    void cancelCanonicalCloudExecution({
      dispatchId,
      conversationId: authority.conversationId,
      readStatus: (dispatchId) =>
        getAutomaticExecutionStatus(dispatchId, {
          signal: controller.signal,
          builderOrigin: authority.socketOrigin,
        }),
      cancel: (command) =>
        cancelAutomaticExecution({
          ...command,
          signal: controller.signal,
          builderOrigin: authority.socketOrigin,
        }),
    })
      .then(
        () => {
          if (!controller.signal.aborted) watch();
        },
        () => {
          if (!controller.signal.aborted) stopTurn();
        },
      )
      .finally(() => {
        if (canonicalCancellationRef.current?.controller === controller) {
          canonicalCancellationRef.current = null;
        }
      });
  }, [
    activeTurnId,
    authority.conversationId,
    authority.socketOrigin,
    clearStopWatch,
    dispatchBindings,
    localStop,
    remote,
    replyHaptics,
    runningDispatchId,
    store,
  ]);
  stopRef.current = stopTurnNow;
  const stop = useCallback(() => stopTurnNow(), [stopTurnNow]);

  return {
    ...local,
    conversationId: authority.conversationId,
    messages,
    sending,
    workingIndicator,
    storageLoaded,
    composerGate,
    authorityIssue,
    hasOlderMessages: state.hasOlder,
    hasNewerMessages: false,
    historyPageLoading: state.loadingOlder,
    historyNotice: state.olderNotice,
    loadOlderMessages,
    readOlderPage,
    holdHistory,
    loadNewerMessages,
    conversationArtifacts,
    conversationTasks,
    send,
    sendPrompt,
    stop,
    catchingUp: state.status === "connecting" && !computerAway,
    heldForComputer,
    destinationSwitch,
  };
};
