import { stellaRefusalText } from "@stella/contracts/stella-usage-limit";
import { isSafeguardBlockText } from "@stella/contracts/safeguard-block";
import { notePairedSendAccepted } from "@/features/anonymous-counts/answered-sends";
import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";

import type { CloudTurnContext } from "@stella/contracts/turn-plane/turn-start";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { backendSocketUrl, backendUrl } from "@/platform/backend/backend-client";
import { useCloudEngines } from "./cloud-engines-api";
import { offeredIn, stopPendingIn, type NotSentReason } from "@stella/contracts/send-state";
import { newCloudConversationId } from "./turn-start-client";
import {
  getCloudExecutionSelectionSnapshot,
  reconcileCloudExecutionSelection,
  subscribeCloudExecutionSelection,
} from "./cloud-execution-store";
import { useI18n } from "../../shared/i18n/I18nProvider";
import {
  cloudAttachmentsStore,
  isWebShell,
  type CloudAttachment,
} from "./cloud-composer-store";
import {
  browserExecutionCancelArgs,
  browserExecutionSubmitArgs,
  BrowserExecutionStillStartingError,
  type BrowserExecutionDispatch,
  sha256Hex,
  waitForBrowserExecutionTurn,
} from "./browser-execution-placement";
import {
  cancelDispatch,
  getDispatchStatus,
  PlacementClientError,
  PlacementTransportError,
  submitDispatch,
  withdrawDispatchKey,
} from "./placement-client";
import { TERMINAL_DISPATCH_STATES } from "@stella/contracts/turn-plane/placement";
import type { ConversationState } from "./conversation-store";
import {
  activateCloudConversationClientAuthority,
  conversationStore,
} from "./conversation-store";
import {
  cloudConversationOutboxStorageKey,
  pendingPrompts,
  remotePendingPrompts,
  REMOTE_OUTBOX_AUTHORITY,
  remoteSendStops,
  withdrawRemoteSend,
  sendKeyOf,
  type CloudConversationOutboxAuthority,
  type PendingCloudTurnSubmission,
  type PendingPrompt,
} from "./conversation-outbox";
import type { SocketStatus } from "./conversation-socket";
import type { QueuedSend } from "@/features/chat/streaming/chat-types";
import {
  isRemoteConversation,
  onRemoteConversationsProvided,
  remoteConversations,
  subscribeRemoteConversations,
  type RemoteTurnFile,
} from "@stella/contracts/remote-conversations";
import { requestRemoteStop } from "./remote-turn-stops";
import { reportCloudReadiness } from "./cloud-readiness-timing";
import { presentCloudUsageLimit } from "./usage-limit-notice";
import { getExecutionTargetSnapshot } from "../execution-placement/execution-target-store";
import { isComputerOnlyProviderId } from "@stella/contracts/backend/providers";
import {
  AttachmentUploadFailedError,
  attachmentOwnerKey,
  browserAttachmentUploads,
  hasUnsentBrowserAttachments,
  setBrowserAttachmentAccount,
  setBrowserAttachmentOwner,
  untilOnline,
  waitForAttachmentUploads,
} from "./browser-chat-attachments";
import { pendingStops } from "./pending-stops";

export type CloudRealtimeConfig = {
  socketBaseUrl: string | null;
  httpOrigin: string | null;
  resolved: boolean;
};

const OFFLINE_CONFIG: CloudRealtimeConfig = {
  socketBaseUrl: null,
  httpOrigin: null,
  resolved: false,
};

/** When the app was last hidden (wall clock: a phone asleep stops the monotonic one), for how long it was away. */
let hiddenAtMs: number | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") hiddenAtMs = Date.now();
  });
}
const awayMs = (): number => (hiddenAtMs === null ? 0 : Math.max(0, Date.now() - hiddenAtMs));

const UNSUPPORTED_CONFIG: CloudRealtimeConfig = {
  socketBaseUrl: null,
  httpOrigin: null,
  resolved: true,
};

export const useCloudRealtimeConfig = (): CloudRealtimeConfig => {
  const { isCloudConversationReady } = useCloudConversationSession();
  const config = useMemo(() => {
    if (!isCloudConversationReady) return OFFLINE_CONFIG;
    if (!backendSocketUrl) return UNSUPPORTED_CONFIG;
    return { socketBaseUrl: backendSocketUrl, httpOrigin: backendUrl, resolved: true };
  }, [isCloudConversationReady]);
  useEffect(() => {
    if (!isCloudConversationReady || !config.resolved) return;
    reportCloudReadiness("cloud.realtime-config", {
      outcome: config.socketBaseUrl ? "success" : "unavailable",
    });
  }, [isCloudConversationReady, config.resolved, config.socketBaseUrl]);
  return config;
};

const IDLE_STATE: ConversationState = {
  conversationId: "",
  status: "idle",
  statusMessage: null,
  statusRetryable: true,
  epoch: null,
  headSeq: -1,
  records: [],
  live: null,
  title: "",
  floorSeq: 0,
  hasOlder: false,
  loadingOlder: false,
  olderNotice: null,
};

const noopSubscribe = (): (() => void) => () => {};
/** The last send to each paired computer's chat: the next one waits for it, so they arrive in order. */
const remoteSendChains = new Map<string, Promise<void>>();
const idleSnapshot = (): ConversationState => IDLE_STATE;
const noLocalExecution = (): null => null;

export type CloudConversationView = {
  state: ConversationState;
  status: SocketStatus;
  pending: readonly PendingPrompt[];
  /** `files` are this device's own files, for a chat on another computer (they go there first). */
  send: (
    prompt: string,
    context?: CloudTurnContext,
    files?: readonly RemoteTurnFile[],
    onQueued?: (queued: QueuedSend | null) => void,
    /** The message's id when its bubble already shows under it (a sent dictation, `voiceSends`). */
    clientMsgId?: string,
    /** When Send was pressed, if that was before now (a sent dictation, once its transcript is in). */
    sentAt?: number,
    /** The tray's files bound to it at Send; left out, the tray's unsent files when it goes. */
    uploadIds?: readonly string[],
  ) => Promise<void>;
  /** The account's outbox has loaded what it kept, so a send made now is kept too. */
  outboxReady: boolean;
  retrySend: (clientMsgId: string) => Promise<void>;
  dismissSend: (clientMsgId: string) => void;
  cancelTurn: (turnId: string) => Promise<boolean>;
  cancelPending: (clientMsgId: string) => Promise<boolean>;
  /** False when no older page was asked for. */
  loadOlder: () => boolean;
  /** Keeps what a focus view reads back until the returned release runs. */
  holdReadBack: () => () => void;
  /** Drops records read back past the usual window (the chat is back at its latest message). */
  releaseReadBack: () => void;
  /** Lets go of the records before `fromSeq` (they page in again); false when that can't happen now. */
  releaseBefore: (fromSeq: number) => boolean;
  retryConnection: () => void;
};

const noRelease = (): void => {};
const EMPTY_PENDING_PROMPTS: readonly PendingPrompt[] = [];

export const newClientMsgId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

type RenderedAcceptanceBrowserDispatchMetadata = {
  authoritySha256: string;
  clientMsgIdSha256: string;
  conversationIdSha256: string;
  outboxKeySha256: string;
};

type RenderedAcceptanceBrowserDispatchOutcome = {
  clientMsgIdSha256: string;
  outcome: "accepted" | "owner_generation_rejected" | "other_rejected";
  errorCodeSha256: string;
};

type RenderedAcceptanceAuthorityMetadata = {
  authoritySha256: string;
  ownerGenerationSha256: string;
};

declare global {
  interface Window {
    __STELLA_RENDERED_ACCEPTANCE_BEFORE_BROWSER_DISPATCH__?: (
      metadata: RenderedAcceptanceBrowserDispatchMetadata,
    ) => Promise<void>;
    __STELLA_RENDERED_ACCEPTANCE_AFTER_BROWSER_DISPATCH__?: (
      metadata: RenderedAcceptanceBrowserDispatchOutcome,
    ) => void;
    __STELLA_RENDERED_ACCEPTANCE_AUTHORITY__?: (
      metadata: RenderedAcceptanceAuthorityMetadata,
    ) => void;
  }
}

const hashCloudOutboxAuthority = async (
  authority: CloudConversationOutboxAuthority,
): Promise<string> =>
  await sha256Hex(
    JSON.stringify([authority.accountScope, authority.ownerGeneration]),
  );

const waitForRenderedAcceptanceBrowserDispatch = async (
  entry: PendingPrompt,
  barrier: (
    metadata: RenderedAcceptanceBrowserDispatchMetadata,
  ) => Promise<void>,
): Promise<void> => {
  const requestedConversationId = entry.submission.requestedConversationId;
  const [
    authoritySha256,
    clientMsgIdSha256,
    conversationIdSha256,
    outboxKeySha256,
  ] = await Promise.all([
    hashCloudOutboxAuthority(entry),
    sha256Hex(entry.clientMsgId),
    sha256Hex(requestedConversationId ?? "<new-conversation>"),
    sha256Hex(cloudConversationOutboxStorageKey(entry)),
  ]);
  await barrier(
    Object.freeze({
      authoritySha256,
      clientMsgIdSha256,
      conversationIdSha256,
      outboxKeySha256,
    }),
  );
};

const serializedErrorPayload = (
  error: unknown,
): Record<string, unknown> | null => {
  if (error instanceof PlacementClientError) return { code: error.code };
  const data = (error as { data?: unknown })?.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  if (!(error instanceof Error)) return null;
  const first = error.message.indexOf("{");
  const last = error.message.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    const parsed: unknown = JSON.parse(error.message.slice(first, last + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const classifyBrowserDispatchRejection = async (
  error: unknown,
): Promise<
  Pick<RenderedAcceptanceBrowserDispatchOutcome, "outcome" | "errorCodeSha256">
> => {
  const payload = serializedErrorPayload(error);
  const code = typeof payload?.code === "string" ? payload.code : "";
  return {
    outcome:
      code === "generation_stale" || code === "OWNER_DATA_GENERATION_STALE"
        ? "owner_generation_rejected"
        : "other_rejected",
    errorCodeSha256: await sha256Hex(code || "<no-error-code>"),
  };
};

const browserDispatchRejectionReceipt = async (
  entry: PendingPrompt,
  error: unknown,
): Promise<RenderedAcceptanceBrowserDispatchOutcome> => {
  const classification = await classifyBrowserDispatchRejection(error);
  return {
    clientMsgIdSha256: await sha256Hex(entry.clientMsgId),
    ...classification,
  };
};

const reportRenderedAcceptanceAuthority = (
  authority: CloudConversationOutboxAuthority,
  hook: (metadata: RenderedAcceptanceAuthorityMetadata) => void,
): void => {
  void Promise.all([
    hashCloudOutboxAuthority(authority),
    sha256Hex(authority.ownerGeneration),
  ])
    .then(([authorityHash, ownerGenerationSha256]) => {
      hook({ authoritySha256: authorityHash, ownerGenerationSha256 });
    })
    .catch(() => {});
};

const imagePathsOf = (attachments: readonly CloudAttachment[]): string[] =>
  attachments
    .filter(
      (entry) =>
        entry.contentType?.toLowerCase().startsWith("image/") ||
        /\.(png|jpe?g|gif|webp)$/i.test(entry.path),
    )
    .slice(0, 4)
    .map((entry) => entry.path);

const admissionTails = new Map<string, Promise<void>>();

const admissionOrder = (authorityKey: string) => {
  const previous = admissionTails.get(authorityKey) ?? Promise.resolve();
  let release!: () => void;
  const admitted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => admitted);
  admissionTails.set(authorityKey, tail);
  void tail.then(() => {
    if (admissionTails.get(authorityKey) === tail) {
      admissionTails.delete(authorityKey);
    }
  });
  return { previous, release };
};

const WITHDRAW_RETRY_MS = 5_000;
/** How often waiting sends are looked at again while any wait. */
const PUMP_INTERVAL_MS = 4_000;

const stopsUnderWay = new Set<string>();

/**
 * Carries out each Stop the server hasn't confirmed for this account, until the server reports its
 * dispatch canceled or ended; a failed attempt is tried again after a pause by the same loop.
 */
const settlePendingStops = (
  authority: CloudConversationOutboxAuthority,
  httpOrigin: string,
  isCurrent: () => boolean,
): void => {
  const getToken = (options?: { forceRefresh?: boolean }) => getAuthToken(options ?? {});
  for (const stop of pendingStops.list(authority)) {
    const key = `${stop.accountScope}\u0000${stop.ownerGeneration}\u0000${stop.clientMsgId}`;
    if (stopsUnderWay.has(key)) continue;
    stopsUnderWay.add(key);
    void (async () => {
      let dispatchId = stop.dispatchId;
      try {
        while (isCurrent()) {
          try {
            if (!dispatchId) {
              const withdrawn = await withdrawDispatchKey({
                httpOrigin,
                idempotencyKey: stop.clientMsgId,
                conversationId: stop.conversationId!,
                getToken,
              });
              if (TERMINAL_DISPATCH_STATES.includes(withdrawn.state)) break;
              dispatchId = withdrawn.dispatchId;
            } else {
              const status = await getDispatchStatus({ httpOrigin, dispatchId, getToken });
              if (!status || TERMINAL_DISPATCH_STATES.includes(status.state)) break;
            }
            const canceled = await cancelDispatch({
              httpOrigin,
              getToken,
              ...browserExecutionCancelArgs(dispatchId),
            });
            if (TERMINAL_DISPATCH_STATES.includes(canceled.state)) break;
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, WITHDRAW_RETRY_MS));
        }
        if (isCurrent()) pendingStops.remove(authority, stop.clientMsgId);
      } finally {
        stopsUnderWay.delete(key);
      }
    })();
  }
};

export const useConversation = (
  conversationId: string | null,
  cloudSelectionUnconfirmed: boolean,
  decoratePrompt: (
    prompt: string,
    attachments: readonly CloudAttachment[],
  ) => string = (prompt) => prompt,
  onSent: (submittedAttachments: readonly CloudAttachment[]) => void = () => {},
): CloudConversationView => {
  const config = useCloudRealtimeConfig();
  const { locale } = useI18n();
  const {
    isCloudConversationReady: authCloudReady,
    isCloudConversationPaused,
    accountScope,
    ownerGeneration: liveOwnerGeneration,
    pausedOwnerGeneration,
    authBootstrapStatus,
  } = useCloudConversationSession();
  const storageMode = useChatStorageMode();
  const remote = isRemoteConversation(conversationId);
  const isCloudConversationReady = authCloudReady && storageMode === "cloud";
  const paused =
    !remote &&
    storageMode === "cloud" &&
    (cloudSelectionUnconfirmed || (!isCloudConversationReady && isCloudConversationPaused));
  // Paused only until the live checks pass, with a live session: the chat's cached window catches up
  // over its socket now (the store opens it only for a window cached on this device); sends wait.
  const readsAhead = paused && authBootstrapStatus === "ready" && Boolean(backendSocketUrl);
  const ownerGeneration = isCloudConversationReady
    ? liveOwnerGeneration
    : paused
      ? pausedOwnerGeneration
      : null;
  const webShell = isWebShell();
  const queue = remote ? remotePendingPrompts : pendingPrompts;
  const authority = useMemo<CloudConversationOutboxAuthority | null>(() => {
    if (remote) return REMOTE_OUTBOX_AUTHORITY;
    if ((!isCloudConversationReady && !paused) || !ownerGeneration) return null;
    return { accountScope, ownerGeneration };
  }, [accountScope, isCloudConversationReady, ownerGeneration, paused, remote]);
  const activeAuthorityKey = authority
    ? `${authority.accountScope}\u0000${authority.ownerGeneration}`
    : null;
  const activeAuthorityKeyRef = useRef(activeAuthorityKey);
  activeAuthorityKeyRef.current = activeAuthorityKey;
  const dispatchAllowedRef = useRef(!paused);
  dispatchAllowedRef.current = !paused;
  const attachmentOwner =
    webShell && !remote && authority
      ? attachmentOwnerKey(authority.accountScope, conversationId)
      : null;
  useEffect(() => {
    setBrowserAttachmentOwner(attachmentOwner);
  }, [attachmentOwner]);
  // Uploads go to the Drive only under the account whose session is confirmed live now.
  const liveAttachmentAccount = webShell && isCloudConversationReady ? accountScope : null;
  useEffect(() => {
    setBrowserAttachmentAccount(liveAttachmentAccount);
  }, [liveAttachmentAccount]);
  useEffect(() => {
    if (!webShell || remote || !authority) return;
    const releaseSent = () => {
      if (!pendingPrompts.isAuthorityReady(authority)) return;
      const waiting = new Set(
        pendingPrompts.getSnapshot().map((entry) => entry.clientMsgId),
      );
      browserAttachmentUploads.releaseSent(authority.accountScope, waiting);
    };
    releaseSent();
    const offPending = pendingPrompts.subscribe(releaseSent);
    const offUploads = browserAttachmentUploads.subscribe(releaseSent);
    return () => {
      offPending();
      offUploads();
    };
  }, [authority, remote, webShell]);
  const activatedAuthorityKeyRef = useRef<string | null>(null);
  const dispatchByTurnRef = useRef(new Map<string, string>());
  const cloudEngine = useCloudEngines(isCloudConversationReady);
  const cloudSelection = cloudEngine?.selection ?? cloudEngine?.execution;
  const localExecution = useSyncExternalStore(
    subscribeCloudExecutionSelection,
    getCloudExecutionSelectionSnapshot,
    noLocalExecution,
  );
  const store =
    (remote || isCloudConversationReady || paused) && conversationId && authority
      ? conversationStore(
          conversationId,
          authority.accountScope,
          authority.ownerGeneration,
        )
      : null;

  useEffect(() => {
    reconcileCloudExecutionSelection(cloudSelection);
  }, [cloudSelection, localExecution]);

  useEffect(() => {
    if (!authority) return;
    const changed = activatedAuthorityKeyRef.current !== activeAuthorityKey;
    const ready = remote
      ? remotePendingPrompts.activateAuthority(authority)
      : activateCloudConversationClientAuthority(authority);
    if (changed) dispatchByTurnRef.current.clear();
    activatedAuthorityKeyRef.current = activeAuthorityKey;
    const renderedAcceptanceAuthority =
      import.meta.env.DEV && typeof window !== "undefined"
        ? window.__STELLA_RENDERED_ACCEPTANCE_AUTHORITY__
        : undefined;
    if (ready && renderedAcceptanceAuthority) {
      reportRenderedAcceptanceAuthority(authority, renderedAcceptanceAuthority);
    }
  }, [activeAuthorityKey, authority, remote]);

  useEffect(() => {
    store?.setPaused(paused, readsAhead);
    if (!paused) store?.setConfig(config.socketBaseUrl, config.resolved);
    else if (readsAhead) store?.setConfig(backendSocketUrl, true);
  }, [store, paused, readsAhead, config.socketBaseUrl, config.resolved]);

  const state = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? idleSnapshot,
    idleSnapshot,
  );
  const allPending = useSyncExternalStore(
    queue.subscribe,
    queue.getSnapshot,
    queue.getServerSnapshot,
  );

  useEffect(() => {
    if (!store) return;
    const wake = () => store.wake();
    const onVisible = () => {
      if (document.visibilityState === "visible") store.wake(awayMs());
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [store]);

  const pending = useMemo(() => {
    if (!authority || allPending.length === 0) return EMPTY_PENDING_PROMPTS;
    const filtered = allPending.filter(
      (entry) =>
        entry.accountScope === authority.accountScope &&
        entry.ownerGeneration === authority.ownerGeneration &&
        (entry.conversationId === null ||
          entry.conversationId === conversationId),
    );
    return filtered.length === 0 ? EMPTY_PENDING_PROMPTS : filtered;
  }, [allPending, authority, conversationId]);

  const dispatch = useCallback(
    async (entry: PendingPrompt): Promise<void> => {
      if (!dispatchAllowedRef.current) return;
      if (entry.accountScope === REMOTE_OUTBOX_AUTHORITY.accountScope) {
        await dispatchToComputer(entry);
        return;
      }
      const sendAuthority: CloudConversationOutboxAuthority = {
        accountScope: entry.accountScope,
        ownerGeneration: entry.ownerGeneration,
      };
      const sendAuthorityKey = `${entry.accountScope}\u0000${entry.ownerGeneration}`;
      const clientMsgId = entry.clientMsgId;
      // What Stella knows it by: a Retry after its dispatch ended gives it a fresh one (`prepareRetry`).
      const sendKey = sendKeyOf(entry);
      if (!pendingPrompts.claimDispatch(sendAuthority, clientMsgId)) return;
      const isCurrentAuthority = () =>
        activeAuthorityKeyRef.current === sendAuthorityKey;
      const turnOrder = admissionOrder(sendAuthorityKey);
      let submission = entry.submission;
      const stoppingNow = () => {
        const send = pendingPrompts.find(sendAuthority, clientMsgId)?.send;
        return (send?.kind === "admitting" || send?.kind === "dispatched") && send.cancelRequested ? send : null;
      };
      try {
        if (!isCurrentAuthority()) return;
        const stoppedBefore = stoppingNow();
        if (stoppedBefore && !offeredIn(stoppedBefore)) {
          pendingPrompts.drop(sendAuthority, clientMsgId);
          return;
        }
        // A stopped send is settled by its key alone: its files aren't needed, and after a reload
        // they may no longer be known here.
        if (!stoppedBefore && submission.uploadIds?.length) {
          for (const id of submission.uploadIds) browserAttachmentUploads.retry(id);
          const uploaded = await waitForAttachmentUploads(submission.uploadIds);
          const attachments = [...submission.attachments, ...uploaded];
          submission = {
            ...submission,
            prompt: decoratePrompt(submission.prompt, attachments),
            imagePaths: imagePathsOf(attachments),
            attachments,
          };
        }
        await untilOnline();
        await turnOrder.previous;
        if (!isCurrentAuthority()) return;
        const claimed = pendingPrompts.find(sendAuthority, clientMsgId)?.send;
        const stopped = stoppingNow();
        if (stopped && !offeredIn(stopped)) {
          pendingPrompts.drop(sendAuthority, clientMsgId);
          return;
        }
        const stopping = stopped !== null;
        const requestedConversationId = submission.requestedConversationId;
        if (!requestedConversationId) {
          throw new SendFailure(
            "rejected",
            "Open a cloud conversation before sending.",
          );
        }
        const placementOrigin = config.httpOrigin;
        if (!placementOrigin) {
          throw new SendFailure(
            "network",
            "Stella's cloud isn't reachable yet. Try again in a moment.",
          );
        }
        let result: BrowserExecutionDispatch;
        if (stopping) {
          // Its submit may have reached Stella before the page lost the answer: settle that send there instead of
          // forgetting the stop, and keep the stop until Stella answers.
          // A failure goes through the catch below, which puts it back to withdrawing after a pause.
          result = await withdrawDispatchKey({
            httpOrigin: placementOrigin,
            idempotencyKey: sendKey,
            conversationId: requestedConversationId,
            getToken: (options) => getAuthToken(options ?? {}),
          });
          if (!isCurrentAuthority()) return;
          if (TERMINAL_DISPATCH_STATES.includes(result.state)) {
            pendingPrompts.drop(sendAuthority, clientMsgId);
            return;
          }
        } else {
          if (
            claimed?.kind === "admitting" &&
            pendingPrompts.transition(sendAuthority, clientMsgId, { type: "offered" })?.send.kind !== "admitting"
          ) {
            return;
          }
          const submitArgs = await browserExecutionSubmitArgs({
            clientMsgId: sendKey,
            conversationId: requestedConversationId,
            submission,
          });
          if (!isCurrentAuthority()) return;
          const renderedAcceptanceBarrier =
            import.meta.env.DEV && typeof window !== "undefined"
              ? window.__STELLA_RENDERED_ACCEPTANCE_BEFORE_BROWSER_DISPATCH__
              : undefined;
          if (renderedAcceptanceBarrier) {
            await waitForRenderedAcceptanceBrowserDispatch(
              entry,
              renderedAcceptanceBarrier,
            );
          }
          const mutationOutcome = await (async () => {
            try {
              return {
                accepted: true as const,
                result: await submitDispatch({
                  httpOrigin: placementOrigin,
                  request: submitArgs,
                  getToken: (options) => getAuthToken(options ?? {}),
                }),
              };
            } catch (error) {
              return { accepted: false as const, error };
            }
          })();
          const renderedAcceptanceOutcome =
            import.meta.env.DEV && typeof window !== "undefined"
              ? window.__STELLA_RENDERED_ACCEPTANCE_AFTER_BROWSER_DISPATCH__
              : undefined;
          if (renderedAcceptanceOutcome) {
            const receipt = mutationOutcome.accepted
              ? {
                  clientMsgIdSha256: await sha256Hex(entry.clientMsgId),
                  outcome: "accepted" as const,
                  errorCodeSha256: await sha256Hex("<accepted>"),
                }
              : await browserDispatchRejectionReceipt(
                  entry,
                  mutationOutcome.error,
                );
            try {
              renderedAcceptanceOutcome(Object.freeze(receipt));
            } catch {}
          }
          if (!mutationOutcome.accepted) {
            // Stella already holds a dispatch under this key with other bytes (its files uploaded again
            // after an answer was lost): that dispatch is this send, so it follows that one's outcome,
            // and only one that ended without running is sent again (under a fresh key, on Retry).
            if (!(mutationOutcome.error instanceof PlacementClientError && mutationOutcome.error.code === "conflict")) {
              throw mutationOutcome.error;
            }
            result = await withdrawDispatchKey({
              httpOrigin: placementOrigin,
              idempotencyKey: sendKey,
              conversationId: requestedConversationId,
              getToken: (options) => getAuthToken(options ?? {}),
            });
          } else {
            result = mutationOutcome.result;
          }
        }
        if (!isCurrentAuthority()) return;
        pendingPrompts.transition(
          sendAuthority,
          clientMsgId,
          { type: "dispatched" },
          { dispatchId: result.dispatchId },
        );
        turnOrder.release();
        if (!stopping) onSent(submission.attachments);

        const current = pendingPrompts.find(sendAuthority, clientMsgId)?.send;
        if (current?.kind === "dispatched" && current.cancelRequested) {
          const canceled = await cancelDispatch({
            httpOrigin: placementOrigin,
            getToken: (options) => getAuthToken(options ?? {}),
            ...browserExecutionCancelArgs(result.dispatchId),
          });
          if (!isCurrentAuthority()) return;
          if (canceled.state === "canceled") {
            pendingPrompts.drop(sendAuthority, clientMsgId);
            return;
          }
        }

        const settled = await waitForBrowserExecutionTurn({
          dispatchId: result.dispatchId,
          queryStatus: (dispatchId) =>
            getDispatchStatus({
              httpOrigin: placementOrigin,
              dispatchId,
              getToken: (options) => getAuthToken(options ?? {}),
            }),
          isCurrentAccount: isCurrentAuthority,
        });
        if (settled.status === "stale") return;
        // Turned away (failed, or blocked: the computer it has to run on is away or starting up) is not
        // sent, and says why. It goes straight there: settling first would drop its saved copy.
        const turnedAway =
          settled.status === "terminal" &&
          (settled.dispatch.state === "blocked" ||
            (settled.dispatch.state === "failed" && !isSafeguardBlockText(settled.dispatch.errorMessage)));
        if (settled.status === "computer") {
          pendingPrompts.transition(sendAuthority, clientMsgId, { type: "settled" });
          return;
        }
        if (settled.dispatch.cloudTurnId) {
          dispatchByTurnRef.current.set(
            settled.dispatch.cloudTurnId,
            result.dispatchId,
          );
          if (settled.dispatch.conversationId === requestedConversationId && !turnedAway) {
            pendingPrompts.transition(
              sendAuthority,
              clientMsgId,
              { type: "settled" },
              {
                conversationId: settled.dispatch.conversationId,
                turnId: settled.dispatch.cloudTurnId,
              },
            );
          }
        }
        if (settled.status !== "terminal" && stoppingNow()) {
          // Its Stop couldn't be saved apart from it, so the send stays and withdraws again itself.
          throw new SendFailure("network", "Stella couldn't confirm the stop yet.");
        }
        if (settled.status === "terminal") {
          if (!turnedAway) pendingPrompts.transition(sendAuthority, clientMsgId, { type: "settled" });
          if (
            settled.dispatch.state === "canceled" ||
            (settled.dispatch.state === "failed" &&
              isSafeguardBlockText(settled.dispatch.errorMessage))
          ) {
            pendingPrompts.drop(sendAuthority, clientMsgId);
          } else if (turnedAway) {
            // Stella's own plan refusal is known by its code alone, never by its words.
            const failure = stellaRefusalText(
              settled.dispatch.errorCode,
              settled.dispatch.errorMessage,
            );
            pendingPrompts.transition(sendAuthority, clientMsgId, {
              type: "failed",
              reason: "turn_failed",
              message:
                failure ||
                (settled.dispatch.state === "blocked" ? "Stella couldn't take that message right now." : "That cloud turn failed."),
            });
            presentCloudUsageLimit(failure, settled.dispatch.conversationId || null);
          }
        }
      } catch (error) {
        if (!isCurrentAuthority()) return;
        const failure = classifySendFailure(error);
        const stopped = stoppingNow();
        if (stopped && !offeredIn(stopped)) {
          pendingPrompts.drop(sendAuthority, clientMsgId);
          return;
        }
        if (stopped) {
          // It goes back to withdrawing (see transitionSend's failed): after a pause, so a server that
          // keeps failing isn't asked in a loop, and out of the way of later sends meanwhile.
          turnOrder.release();
          await new Promise((resolve) => setTimeout(resolve, WITHDRAW_RETRY_MS));
          if (!isCurrentAuthority()) return;
          pendingPrompts.releaseDispatch(sendAuthority, clientMsgId);
        }
        pendingPrompts.transition(sendAuthority, clientMsgId, {
          type: "failed",
          ...failure,
        });
        presentCloudUsageLimit(
          failure.message,
          entry.conversationId ?? submission.requestedConversationId ?? null,
        );
      } finally {
        turnOrder.release();
        pendingPrompts.releaseDispatch(sendAuthority, clientMsgId);
      }
    },
    [config.httpOrigin, decoratePrompt, onSent],
  );

  useEffect(() => {
    const httpOrigin = config.httpOrigin;
    if (paused || remote || !authority || !httpOrigin) return;
    const authorityKey = `${authority.accountScope}\u0000${authority.ownerGeneration}`;
    const run = () =>
      settlePendingStops(authority, httpOrigin, () => dispatchAllowedRef.current && activeAuthorityKeyRef.current === authorityKey);
    run();
    return pendingStops.subscribe(run);
  }, [authority, config.httpOrigin, paused, remote]);

  // Sends that should be going but that nothing is sending (a hand-off that lost its place, a saved
  // copy gone) are put back in line, then every one waiting goes: on each change, and every few
  // seconds while any wait, so a message shown as sent never just sits there.
  const pumpRef = useRef<() => void>(() => {});
  useEffect(() => {
    pumpRef.current = () => {};
    if (paused) return;
    if (!authority || !queue.isAuthorityReady(authority)) return;
    if (!remote && !config.resolved) return;
    pumpRef.current = () => {
      if (queue.recover(authority)) return;
      for (const entry of queue.getSnapshot()) {
        if (
          entry.accountScope === authority.accountScope &&
          entry.ownerGeneration === authority.ownerGeneration &&
          entry.send.kind === "queued" &&
          (entry.conversationId === null || entry.conversationId === conversationId)
        ) {
          void dispatch(entry);
        }
      }
    };
    if (queue.recover(authority)) return;
    for (const entry of allPending) {
      if (
        entry.accountScope !== authority.accountScope ||
        entry.ownerGeneration !== authority.ownerGeneration ||
        (entry.send.kind !== "queued" && entry.send.kind !== "dispatched") ||
        (entry.conversationId !== null &&
          entry.conversationId !== conversationId)
      ) {
        continue;
      }
      void dispatch(entry);
    }
  }, [
    allPending,
    authority,
    config.resolved,
    conversationId,
    dispatch,
    paused,
    queue,
    remote,
    webShell,
  ]);

  const waiting = pending.some((entry) => entry.send.kind === "queued" || entry.send.kind === "admitting");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => pumpRef.current(), PUMP_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const sendNow = useCallback(
    async (
      prompt: string,
      context: CloudTurnContext | undefined,
      files: readonly RemoteTurnFile[] | undefined,
      tell: (queued: QueuedSend | null) => void,
      requestedClientMsgId?: string,
      sentAt?: number,
      /** The tray's files bound to this message at Send; left out, the tray's unsent files now. */
      boundUploadIds?: readonly string[],
    ): Promise<void> => {
      if (cloudSelectionUnconfirmed) return;
      if (remote) {
        if (!authority || !conversationId) return;
        const text = prompt.trim();
        if (!text && !files?.length) return;
        const clientMsgId = requestedClientMsgId ?? newClientMsgId();
        const entry = remotePendingPrompts.add(authority, clientMsgId, text, conversationId, {
          requestedConversationId: conversationId,
          prompt: text,
          imagePaths: [],
          attachments: (files ?? []).map((file) => ({
            path: file.path,
            name: file.name,
            sizeBytes: 0,
            ...(file.mimeType ? { contentType: file.mimeType } : {}),
          })),
          ...(context ? { context } : {}),
          locale: locale !== "en" ? locale : null,
          execution: null,
        }, sentAt);
        tell({ clientMsgId, durable: entry.durable });
        if (entry.durable && entry.send.kind === "queued") await dispatch(entry);
        return;
      }
      const text = prompt.trim();
      const attachments = cloudAttachmentsStore.getSnapshot();
      if (
        !text &&
        !attachments.length &&
        !(webShell && attachmentOwner && (boundUploadIds ? boundUploadIds.length > 0 : hasUnsentBrowserAttachments(attachmentOwner)))
      ) {
        return;
      }
      const clientMsgId = requestedClientMsgId ?? newClientMsgId();
      const selectedExecution =
        getCloudExecutionSelectionSnapshot() ?? cloudSelection ?? null;
      if (!authority) return;
      const uploadIds =
        webShell && attachmentOwner
          ? boundUploadIds
            ? [...boundUploadIds]
            : browserAttachmentUploads.unsentIds(attachmentOwner)
          : [];
      const requestedConversationId =
        conversationId ?? (webShell ? null : newCloudConversationId());
      const submission: PendingCloudTurnSubmission = {
        requestedConversationId,
        prompt: uploadIds.length ? text : decoratePrompt(text, attachments),
        imagePaths: imagePathsOf(attachments),
        attachments,
        ...(uploadIds.length ? { uploadIds } : {}),
        ...(context ? { context } : {}),
        locale: locale !== "en" ? locale : null,
        execution:
          selectedExecution && !isComputerOnlyExecution(selectedExecution)
            ? { ...selectedExecution }
            : null,
        executionTarget: getExecutionTargetSnapshot(),
      };
      const entry = pendingPrompts.add(
        authority,
        clientMsgId,
        text,
        conversationId,
        submission,
        sentAt,
      );
      browserAttachmentUploads.claimForMessage(clientMsgId, uploadIds);
      tell({ clientMsgId, durable: entry.durable });
      if (paused) return;
      if (entry.durable && entry.send.kind === "queued") await dispatch(entry);
    },
    [
      paused,
      authority,
      cloudSelection,
      cloudSelectionUnconfirmed,
      conversationId,
      decoratePrompt,
      dispatch,
      locale,
      remote,
      webShell,
    ],
  );

  const send = useCallback(
    async (
      prompt: string,
      context?: CloudTurnContext,
      files?: readonly RemoteTurnFile[],
      onQueued?: (queued: QueuedSend | null) => void,
      clientMsgId?: string,
      sentAt?: number,
      uploadIds?: readonly string[],
    ): Promise<void> => {
      let told = false;
      const tell = (queued: QueuedSend | null) => {
        if (told) return;
        told = true;
        onQueued?.(queued);
      };
      try {
        await sendNow(prompt, context, files, tell, clientMsgId, sentAt, uploadIds);
      } finally {
        tell(null);
      }
    },
    [sendNow],
  );

  const retrySend = useCallback(
    async (clientMsgId: string): Promise<void> => {
      if (!dispatchAllowedRef.current) return;
      const entry = pending.find(
        (candidate) => candidate.clientMsgId === clientMsgId,
      );
      if (!entry || !authority) return;
      const retry = queue.prepareRetry(authority, clientMsgId);
      if (!retry) return;
      await dispatch(retry);
      // Offered again under its old id, Stella answered with how that dispatch ended (it failed, or
      // was turned away while the computer restarted, say): that id is spent, so the Retry goes on
      // under a fresh one now rather than needing a second tap to get past the old ending.
      const after = queue.find(authority, clientMsgId);
      const sameKey = sendKeyOf(retry) === sendKeyOf(entry);
      if (
        !sameKey ||
        !after ||
        sendKeyOf(after) !== sendKeyOf(retry) ||
        after.send.kind !== "not_sent" ||
        after.send.reason !== "turn_failed" ||
        !dispatchAllowedRef.current
      ) {
        return;
      }
      const fresh = queue.prepareRetry(authority, clientMsgId);
      if (fresh) await dispatch(fresh);
    },
    [authority, dispatch, pending, queue],
  );
  const dismissSend = useCallback(
    (clientMsgId: string) => {
      if (remote) {
        // A "Not sent" the computer may hold after all (its answer was lost) isn't just forgotten
        // here: the computer is asked to withdraw it, and it goes once it answers.
        const entry = authority ? queue.find(authority, clientMsgId) : null;
        if (authority && entry?.send.kind === "not_sent" && entry.send.offered) {
          queue.transition(authority, clientMsgId, { type: "retry" });
          queue.transition(authority, clientMsgId, { type: "persisted" });
          queue.transition(authority, clientMsgId, { type: "cancel_requested" });
          return;
        }
        remoteSendStops.get(clientMsgId)?.abort();
      }
      if (authority) queue.drop(authority, clientMsgId);
    },
    [authority, queue, remote],
  );
  const cancelPending = useCallback(
    async (clientMsgId: string): Promise<boolean> => {
      if (!dispatchAllowedRef.current || !authority) return false;
      const entry = queue.find(authority, clientMsgId);
      if (!entry) return false;
      if (entry.send.kind === "queued" && !entry.send.offered) {
        queue.drop(authority, clientMsgId);
        return true;
      }
      if (remote) return withdrawRemoteSend(clientMsgId);
      // Recorded first, so a cancel whose answer is lost is still asked for after a reload.
      queue.transition(authority, clientMsgId, {
        type: "cancel_requested",
      });
      if (!entry.dispatchId) return true;
      const dispatchId = entry.dispatchId;
      const placementOrigin = config.httpOrigin;
      if (!placementOrigin) return true;
      const stillStopping = () => {
        const send = pendingPrompts.find(authority, clientMsgId)?.send;
        return send?.kind === "dispatched" && send.cancelRequested;
      };
      const cancelOnce = async (): Promise<void> => {
        const canceled = await cancelDispatch({
          httpOrigin: placementOrigin,
          getToken: (options) => getAuthToken(options ?? {}),
          ...browserExecutionCancelArgs(dispatchId),
        });
        if (canceled.state === "canceled") pendingPrompts.drop(authority, clientMsgId);
      };
      try {
        await cancelOnce();
        return true;
      } catch {
        if (!stillStopping()) return false;
      }
      void (async () => {
        while (stillStopping()) {
          await new Promise((resolve) => setTimeout(resolve, WITHDRAW_RETRY_MS));
          try {
            if (stillStopping()) await cancelOnce();
            return;
          } catch {}
        }
      })();
      return true;
    },
    [authority, config.httpOrigin, queue, remote],
  );
  const cancelTurn = useCallback(
    async (turnId: string): Promise<boolean> => {
      if (!dispatchAllowedRef.current) return false;
      // Saved until the computer takes it: a link that drops before then sends it again when it's back.
      if (remote) return conversationId ? requestRemoteStop(conversationId, { turnId }) : false;
      const records = store?.getSnapshot().records ?? IDLE_STATE.records;
      const journalDispatchId = records.find(
        (record) =>
          record.kind === "message" &&
          record.role === "user" &&
          record.turnId === turnId &&
          record.clientMsgId?.startsWith("exec:"),
      );
      const dispatchId =
        dispatchByTurnRef.current.get(turnId) ??
        (journalDispatchId?.kind === "message"
          ? journalDispatchId.clientMsgId
          : undefined);
      const placementOrigin = config.httpOrigin;
      if (dispatchId && placementOrigin) {
        try {
          await cancelDispatch({
            httpOrigin: placementOrigin,
            getToken: (options) => getAuthToken(options ?? {}),
            ...browserExecutionCancelArgs(dispatchId),
          });
          return true;
        } catch {
          return false;
        }
      }
      return store?.cancelTurn(turnId) ?? false;
    },
    [config.httpOrigin, conversationId, remote, store],
  );
  const loadOlder = useCallback(() => store?.loadOlder() ?? false, [store]);
  const holdReadBack = useCallback(() => store?.holdReadBack() ?? noRelease, [store]);
  const releaseReadBack = useCallback(() => store?.releaseReadBack(), [store]);
  const releaseBefore = useCallback((fromSeq: number) => store?.releaseBefore(fromSeq) ?? false, [store]);
  const retryConnection = useCallback(() => store?.retry(), [store]);

  return {
    state,
    status: state.status,
    pending,
    send,
    outboxReady:
      remote || (authority !== null && queue.isAuthorityReady(authority)),
    retrySend,
    dismissSend,
    cancelTurn,
    cancelPending,
    loadOlder,
    holdReadBack,
    releaseReadBack,
    releaseBefore,
    retryConnection,
  };
};

/**
 * A model that runs only on a computer (Antigravity) can't be a cloud turn's execution override:
 * the outbox refuses to store one (its provider isn't an account provider), which left every send
 * "Not sent" before it reached the network. The turn goes without it, as packages/mobile's
 * `parseCloudModelSelection` does, and runs on the account's cloud selection.
 */
export const isComputerOnlyExecution = (execution: { engine: string; provider: string }): boolean =>
  execution.engine === "provider" && isComputerOnlyProviderId(execution.provider);

class SendFailure extends Error {
  constructor(
    readonly reason: NotSentReason,
    message: string,
  ) {
    super(message);
    this.name = "SendFailure";
  }
}

const classifySendFailure = (
  error: unknown,
): { reason: NotSentReason; message: string } => {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "That didn't send. Try again.";
  if (error instanceof SendFailure) return { reason: error.reason, message };
  if (
    error instanceof PlacementTransportError ||
    error instanceof BrowserExecutionStillStartingError ||
    error instanceof TypeError
  ) {
    return { reason: "network", message };
  }
  if (error instanceof AttachmentUploadFailedError) {
    return { reason: "attachment", message };
  }
  return { reason: "rejected", message };
};

/**
 * Sends one saved message to the paired computer whose chat it was written in, after every earlier
 * message to that chat. Nothing here depends on which chat is on screen.
 */
const dispatchToComputer = async (entry: PendingPrompt): Promise<void> => {
  const sendAuthority = REMOTE_OUTBOX_AUTHORITY;
  const clientMsgId = entry.clientMsgId;
  // Only a send still waiting to go, as it is now (not as the caller last saw it): one the computer
  // took (dispatched) waits for its record, and a stopped one that may have reached it is withdrawn
  // (withdrawFromComputer), never offered again.
  const current = remotePendingPrompts.find(sendAuthority, clientMsgId)?.send;
  if (current?.kind !== "queued" || current.cancelRequested) return;
  if (!remotePendingPrompts.claimDispatch(sendAuthority, clientMsgId)) return;
  const stop = new AbortController();
  remoteSendStops.set(clientMsgId, stop);
  const chainKey = entry.submission.requestedConversationId ?? "";
  const before = remoteSendChains.get(chainKey) ?? Promise.resolve();
  let done = () => {};
  const gate = new Promise<void>((resolve) => { done = resolve; });
  const chained = before.then(() => gate);
  remoteSendChains.set(chainKey, chained);
  const stopped = (): boolean => {
    if (stop.signal.aborted) return true;
    const send = remotePendingPrompts.find(sendAuthority, clientMsgId)?.send;
    return send?.kind === "admitting" && send.cancelRequested === true;
  };
  try {
    const claimed = remotePendingPrompts.find(sendAuthority, clientMsgId)?.send;
    if (claimed?.kind === "admitting" && claimed.cancelRequested) {
      remotePendingPrompts.drop(sendAuthority, clientMsgId);
      return;
    }
    // An earlier message to this chat goes first; Stop doesn't wait for it.
    await Promise.race([
      before,
      new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve(), { once: true })),
    ]);
    const target = entry.submission.requestedConversationId;
    const link = remoteConversations();
    if (!target || !link) {
      throw new SendFailure("rejected", "That computer isn't paired with this device anymore.");
    }
    await link.startTurn(target, {
      clientMsgId,
      prompt: entry.submission.prompt,
      files: entry.submission.attachments.map((file) => ({
        path: file.path,
        name: file.name,
        ...(file.contentType ? { mimeType: file.contentType } : {}),
      })),
      ...(entry.submission.context ? { context: entry.submission.context } : {}),
      ...(entry.submission.locale ? { locale: entry.submission.locale } : {}),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }, stop.signal, () => {
      // Saved before the request leaves: whatever happens to its answer, it may be on the computer now.
      remotePendingPrompts.transition(sendAuthority, clientMsgId, { type: "offered" });
    });
    notePairedSendAccepted(clientMsgId);
    remotePendingPrompts.transition(
      sendAuthority,
      clientMsgId,
      { type: "dispatched" },
      { dispatchId: clientMsgId },
    );
  } catch (error) {
    // Stopped before it left (while the computer was away, say): it never reached it, so it goes.
    // One that left may be on the computer whatever the error: failing keeps its Stop (stopPendingIn),
    // and withdrawFromComputer asks the computer for its real outcome.
    const now = remotePendingPrompts.find(sendAuthority, clientMsgId)?.send;
    if (stopped() && !(now && offeredIn(now))) {
      remotePendingPrompts.drop(sendAuthority, clientMsgId);
      return;
    }
    remotePendingPrompts.transition(sendAuthority, clientMsgId, {
      type: "failed",
      ...classifySendFailure(error),
    });
  } finally {
    if (remoteSendStops.get(clientMsgId) === stop) remoteSendStops.delete(clientMsgId);
    done();
    // The chain's tail goes only once everything before it settled too: a stopped send finishing
    // ahead of the one it waited on mustn't let a newer message start before that one.
    void chained.then(() => {
      if (remoteSendChains.get(chainKey) === chained) remoteSendChains.delete(chainKey);
    });
    remotePendingPrompts.releaseDispatch(sendAuthority, clientMsgId);
  }
};

/** Stopped sends being withdrawn from their computer now, by clientMsgId. */
const remoteWithdrawals = new Set<string>();

/**
 * A stopped send that may have reached its computer (offered, or taken with its Stop pressed since)
 * is withdrawn there: the computer refuses it from now on if it never took it, or stops the turn
 * holding it. The send stays until the computer answers, waiting while it is away.
 */
const withdrawFromComputer = async (entry: PendingPrompt): Promise<void> => {
  const clientMsgId = entry.clientMsgId;
  const target = entry.submission.requestedConversationId;
  const link = remoteConversations();
  if (!link || remoteWithdrawals.has(clientMsgId)) return;
  const drop = () => remotePendingPrompts.drop(REMOTE_OUTBOX_AUTHORITY, clientMsgId);
  // Nothing can be asked (no chat, or a link from before withdrawing): it goes, as it did before.
  if (!target || !link.withdrawTurn) {
    drop();
    return;
  }
  remoteWithdrawals.add(clientMsgId);
  let again = false;
  try {
    await link.withdrawTurn(target, clientMsgId);
    drop();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // An older computer may know how to stop the message but not how to withdraw it. Only a
    // definite "unknown request" uses that fallback, and it stays on the same computer and chat.
    if (/^Unknown request\.?$/i.test(message) && link.cancelTurn) {
      try {
        await link.cancelTurn(target, { clientMsgId });
        drop();
      } catch {
        again = true;
      }
    } else if (/^Unknown request\.?$|isn't paired/i.test(message)) drop();
    else again = true;
  } finally {
    remoteWithdrawals.delete(clientMsgId);
  }
  if (again) setTimeout(schedulePump, WITHDRAW_RETRY_MS);
};

/**
 * Every message saved for a paired computer goes once that computer can take it, whichever chat
 * is on screen: at launch (a restored outbox), when a computer comes or goes, and when the outbox
 * changes. Each goes to the chat it was written in, after the earlier ones to that chat; a
 * computer that is away holds up only its own chats. Never through the account.
 */
const pumpRemoteOutbox = (): void => {
  if (!remoteConversations()) return;
  if (!remotePendingPrompts.isAuthorityReady(REMOTE_OUTBOX_AUTHORITY)) {
    remotePendingPrompts.activateAuthority(REMOTE_OUTBOX_AUTHORITY);
    if (!remotePendingPrompts.isAuthorityReady(REMOTE_OUTBOX_AUTHORITY)) return;
  }
  // In send order, so each chat's chain is laid down oldest first. A dispatched one the computer
  // already holds; a queued one (new, or restored at launch) is waiting to be sent.
  for (const entry of remotePendingPrompts.getSnapshot()) {
    if (
      entry.accountScope !== REMOTE_OUTBOX_AUTHORITY.accountScope ||
      entry.ownerGeneration !== REMOTE_OUTBOX_AUTHORITY.ownerGeneration
    ) {
      continue;
    }
    if (stopPendingIn(entry.send) && entry.send.kind !== "admitting") void withdrawFromComputer(entry);
    else if (entry.send.kind === "queued") void dispatchToComputer(entry);
  }
};

let pumpScheduled = false;
const schedulePump = (): void => {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    pumpRemoteOutbox();
  });
};

let offPairedComputers: (() => void) | null = null;
const watchPairedComputers = (): void => {
  offPairedComputers?.();
  offPairedComputers = remoteConversations() ? subscribeRemoteConversations(schedulePump) : null;
  schedulePump();
};
onRemoteConversationsProvided(watchPairedComputers);
remotePendingPrompts.subscribe(schedulePump);
watchPairedComputers();
