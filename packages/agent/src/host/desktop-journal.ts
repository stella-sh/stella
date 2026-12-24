import { messageForSyncedHistory } from "@stella/contracts/inline-views";
import { parseClaudeUsageLimitCard, type ClaudeUsageLimitCard, type UsageLimitHold } from "@stella/contracts/claude-usage-limit";
import { parseReminderCard, reminderAssistantMessage } from "@stella/contracts/reminders";
import { parseWelcomeCard, welcomeAssistantMessage, welcomeMarkOf } from "@stella/contracts/welcome-message";
import { parseViewCard, viewRestoreAssistantMessage, type ViewCard } from "@stella/contracts/view-card";
import {
  isSafeguardBlock,
  parseSafeguardBlockInfo,
  safeguardEventOfRecord,
  type SafeguardBlockInfo,
  type SafeguardCard,
  type SafeguardEvent,
} from "@stella/contracts/safeguard-block";
import { serverNow } from "@stella/contracts/server-clock";
import { reactionEntryData, reactionReply } from "@stella/contracts/reply-refs";
import { backoff } from "@stella/contracts/backoff";
import {
  CONVERSATION_GONE_RECHECK_MS,
  CONVERSATION_GONE_REASONS,
  isConversationGone,
} from "@stella/contracts/conversation-gone";
import { sameTurnHold, type TurnHold } from "@stella/contracts/turn-hold";
import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineExtension,
  GenerationTask,
  hook,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  ToolTask,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type HookApi,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  piJournalUserMessage,
  piTerminalNotice,
  piUserView,
  withPiEntry,
  type PiRemoteTurn,
  type PiUserMessage,
} from "@stella/contracts/pi-chat";
import { CLIENT_MSG_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";
import { isStandInSummary } from "@stella/contracts/erased-summary";
import type { JournalCheckpointFirstKept, JournalErased } from "@stella/contracts/journal-checkpoint";
import { PI_BRAIN_ELSEWHERE_CODE, type PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import {
  adoptJournalCheckpoint,
  checkpointToPublish,
  importJournal,
  isSummaryMarker,
  journalImportAfter,
  type JournalTurnSpan,
  noteCheckpointPublished,
  omitErasedMessages,
  journalSeqOf,
  JournalSyncDoc,
  applyMirrorEvents,
  startsJournalTurn,
  mirrorTurnsOf,
  type JournalMessage,
  type JournalStart,
  type MirrorEvent,
  type MirrorTurn,
  type JournalSyncState,
  type StoredImageReader,
  withImageBytes,
} from "../stella/journal-sync.ts";
import { cleanErasedContext, type QuotesHeld } from "../stella/erased-cleanup.ts";
import { capCatchUp } from "../stella/handover.ts";
import { NO_MESSAGE_ID, notifyMessageIds, recordMessageIdsInTx } from "../stella/message-ids.ts";
import { stopStella } from "../stella/stop.ts";
import { noteStepCut } from "../stella/agent-doc.ts";
import { appendedEntries, onConversationChange, runEnded, toolFinished } from "../stella/conversation-events.ts";

export type JournalReadRecord = {
  seq: number;
  kind: string;
  turnId: string;
  createdAtMs?: number;
  phase?: string;
  role?: "user" | "assistant" | "toolResult";
  hidden?: boolean;
  payload?: unknown;
  card?: unknown;
  clientMsgId?: string;
  safeguard?: unknown;
};

const AGENT_OPERATION = /^pia:/;

const CHECKPOINT_PUBLISH_LAG_MS = 10 * 60_000;
const CHECKPOINT_RECHECK_MS = 60_000;
const OPEN_TURN_CACHE_LIMIT = 256;
/** A catch-up shorter than this always fits. */
const CATCH_UP_CHARS = 48_000;

export type DesktopJournal = {
  deviceId: string;
  start(): Promise<JournalStart>;
  publishCheckpoint(checkpoint: { summary: string; firstKept: JournalCheckpointFirstKept; erasedEpoch?: number }): Promise<void>;
  /** `erased`: the last erase that took messages out of this conversation. */
  read(afterSeq: number): Promise<{ records: JournalReadRecord[]; complete: boolean; erased?: JournalErased }>;
  /**
   * The bytes behind a stored-image reference the cloud left in its turns. "missing" when they are gone;
   * "unsupported" when the cloud does not answer image reads yet (the reference then stays, and the model gateway
   * still resolves it for Stella's own models). Throws when the read failed and is worth retrying.
   */
  image?: StoredImageReader;
  usageLimitHolds?(): Promise<UsageLimitHold[]>;
  ownTurn(turnId: string): boolean;
  begin(turn: {
    localTurnId: string;
    clientMsgId: string;
    userMessageJson: string;
    hidden: boolean;
    adopt?: boolean;
    ownerGeneration?: string;
    onLeaseLost?: (reason: string) => void;
  }): Promise<{
    leaseToken: string;
    ownerGeneration: string;
    promptSeq?: number;
  }>;
  finish(turn: {
    localTurnId: string;
    leaseToken: string;
    ownerGeneration: string;
    records: Array<{ ordinal: number; role: "assistant" | "toolResult"; payloadJson: string }>;
    phase: "completed" | "failed" | "canceled";
    notice?: string;
    safeguard?: SafeguardBlockInfo;
    onDeliveryFailure?: () => void;
  }): Promise<void>;
  finishOutcome?(localTurnId: string): { s: "pending" } | { s: "delivered" } | { s: "dead"; reason: string };
  tools?(update: { localTurnId: string; leaseToken: string; tools: JournalTool[] }): void;
  hold?(update: { localTurnId: string; leaseToken: string; hold: TurnHold | null }): void;
  appendVoice(append: { appendId: string; role: "user" | "assistant"; payloadJson: string; hidden: boolean }): Promise<void>;
  appendNote?(append: { appendId: string; payloadJson: string }): Promise<void>;
  appendHistory?(append: {
    appendId: string;
    records: Array<{ role: "user" | "assistant"; payloadJson: string }>;
  }): Promise<void>;
  takeFresh?(): boolean;
  soleWriter?: true;
  relay?(message: RelayedMessage): Promise<void>;
};

export type JournalTool = { toolCallId: string; name: string; phase: "start" | "end"; isError?: boolean };

const toolsOf = (message: Message): JournalTool[] => {
  if (message.role === "toolResult") {
    return message.toolCallId && message.toolName
      ? [{ toolCallId: message.toolCallId, name: message.toolName, phase: "end", isError: message.isError === true }]
      : [];
  }
  if (message.role !== "assistant") return [];
  return message.content.flatMap((block) =>
    block.type === "toolCall" && block.id && block.name
      ? [{ toolCallId: block.id, name: block.name, phase: "start" as const }]
      : [],
  );
};

export type RelayedMessage = {
  clientMsgId: string;
  prompt: string;
  images?: Array<{ mimeType: string; data: string }>;
  files?: Array<{ name?: string; mimeType?: string; path?: string; url?: string }>;
  context?: { text?: string; display?: Record<string, unknown> };
};

const LOCAL_ATTACHMENT_NOTICE =
  /^The user attached (?:(?:a file|an image): |(?:an image|\d+ images) with this message\. The set was too large to inline)/;

const relayedMessage = (clientMsgId: string, message: PiUserMessage): RelayedMessage | undefined => {
  const { text, display } = piUserView(message);
  const parts = typeof message.content === "string" ? [] : message.content;
  const images = parts.flatMap((part) =>
    part.type === "image" && part.data ? [{ mimeType: part.mimeType, data: part.data }] : [],
  );
  const files = (display?.attachments ?? []).flatMap((attachment) =>
    (attachment.kind === "file" && (attachment.path || attachment.url)) ||
    (attachment.kind === "image" && attachment.spilled && attachment.path)
      ? [
          {
            ...(attachment.name ? { name: attachment.name } : {}),
            ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
            ...(attachment.path ? { path: attachment.path } : {}),
            ...(attachment.url && !attachment.spilled ? { url: attachment.url } : {}),
          },
        ]
      : [],
  );
  const contextText = parts
    .flatMap((part) =>
      part.type === "text" && part.stella?.hidden && part.text.trim() && !LOCAL_ATTACHMENT_NOTICE.test(part.text)
        ? [part.text]
        : [],
    )
    .join("\n\n");
  const prompt = text.trim();
  if (!prompt && !contextText && images.length === 0 && files.length === 0) return undefined;
  return {
    clientMsgId,
    prompt,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(contextText || display?.context
      ? {
          context: {
            ...(contextText ? { text: contextText } : {}),
            ...(display?.context ? { display: display.context } : {}),
          },
        }
      : {}),
  };
};

const RELAY_DELAYS_MS = [0, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000];

export type JournalMirror = {
  importNow(options?: { force?: boolean }): Promise<void>;
  remoteTurns(): PiRemoteTurn[];
  turnOpen(): boolean;
  hasPendingWork(): boolean;
  handedOn(clientMsgId: string): Promise<boolean> | undefined;
  relayState(clientMsgId: string): "relaying" | "failed" | undefined;
  adoptCheckpoint(): Promise<boolean>;
  /** Settles once an erase this chat was told about is out of what the model reads, or after a while at most. */
  cleaned(): Promise<void>;
  delivered(withinMs: number): Promise<boolean>;
  hold(hold: TurnHold | null): void;
  standing: Promise<boolean>;
  sync(): void;
  stop(): Promise<void>;
};

const DEFERRED_COMMIT = { persistence: { kind: "deferred", withinMs: 30_000 } } as const;
const cloneMirrorTurns = (turns: readonly MirrorTurn[]): MirrorTurn[] =>
  turns.map((turn) => (turn.s === "held" ? { ...turn, entries: turn.entries.slice() } : { ...turn }));

const PAGE = 100;
const CLEANED_WAIT_MS = 20_000;
const REMOTE_TURN_STALE_MS = 30 * 60_000;
const FINISH_FAILED = "finish:";
const CONFIRM_RETRY_MS = 10_000;
const UNSENT_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

const REFUSED_STOP_WAIT_MS = 30_000;
const GONE_RECHECK_MS = CONVERSATION_GONE_RECHECK_MS;

const abortOf = (signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

export const journalTurnGate = (standing: Promise<boolean>, resumedRun: () => TaskId | undefined): Extension => {
  const proceed = async (api: HookApi, context: Context): Promise<undefined> => {
    if (api.conversationId !== ROOT_CONVERSATION_ID) return undefined;
    const held = resumedRun();
    if (held === undefined) return undefined;
    const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.taskId;
    if (run !== held) return undefined;
    const aborted = abortOf(context.abortSignal);
    if (await Promise.race([standing, aborted.then(() => false)])) return undefined;
    await Promise.race([aborted, new Promise((resolve) => setTimeout(resolve, REFUSED_STOP_WAIT_MS))]);
    throw new Error(
      "Stella restarted while this reply was running, and the reply was closed in the meantime, so it stops here. The next message runs normally.",
    );
  };
  return defineExtension({
    name: "stella-journal-turn-gate",
    hooks: [
      hook(GenerationTask, { beforeRequest: (_request, api, context) => proceed(api, context) }),
      hook(ToolTask, { beforeTool: (_call, api, context) => proceed(api, context) }),
    ],
  });
};

export const placedTaskGate = (
  settled: () => Promise<void>,
  placed: (api: HookApi, context: Context) => Promise<boolean>,
): Extension => {
  let done = false;
  const wait = async (api: HookApi, context: Context): Promise<undefined> => {
    if (done || api.conversationId === ROOT_CONVERSATION_ID) return undefined;
    if (!(await placed(api, context))) return undefined;
    await Promise.race([settled().then(() => (done = true)), abortOf(context.abortSignal)]);
    return undefined;
  };
  return defineExtension({
    name: "stella-placed-task-gate",
    hooks: [
      hook(GenerationTask, { beforeRequest: (_request, api, context) => wait(api, context) }),
      hook(ToolTask, { beforeTool: (_call, api, context) => wait(api, context) }),
    ],
  });
};

const beginningSyncId = (turns: readonly MirrorTurn[]): string | undefined => {
  const beginning = turns.find((turn) => turn.s === "beginning");
  const match = beginning ? /^pi:(.+):\d+$/.exec(beginning.localTurnId) : null;
  return match?.[1];
};

const asJournalMessage = (record: JournalReadRecord): JournalMessage | undefined => {
  if (record.kind !== "message" || !record.role) return undefined;
  const message = record.payload as Message | { $spill?: true } | null;
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== record.role) {
    return undefined;
  }
  const clientMsgId =
    record.role === "user" && record.clientMsgId && CLIENT_MSG_ID_PATTERN.test(record.clientMsgId) ? record.clientMsgId : undefined;
  return {
    seq: record.seq,
    turnId: record.turnId,
    role: record.role,
    hidden: record.hidden === true,
    message,
    ...(clientMsgId ? { clientMsgId } : {}),
  };
};

export async function journalMirror(args: {
  harness: Harness;
  root: Conversation;
  journal: DesktopJournal;
  report: (error: unknown) => void;
  onRemoteTurns?: (turns: PiRemoteTurn[]) => void;
  onUsageLimit?: (card: ClaudeUsageLimitCard, createdAtMs: number) => void;
  account?: () => string | null;
  onAccount?: (inAccount: boolean, account: string | null) => void;
  onViewRestore?: (card: ViewCard) => Promise<void>;
  safeguardInfo?: (blocked: AssistantMessage) => Promise<SafeguardBlockInfo> | SafeguardBlockInfo;
  onSafeguard?: (event: SafeguardEvent) => Promise<void>;
  onSafeguardCard?: (card: SafeguardCard, record: { seq: number; ownPrompts: EntryId[]; own: boolean }) => Promise<void>;
  readBrain?: () => Promise<PiBrainRecord | null>;
  onRelayFailed?: (clientMsgId: string, message: string) => void;
  /** An erase took messages out of this conversation. `cleaning`: this store is being cleaned for it now. */
  onErased?: (erased: JournalErased, cleaning: boolean) => Promise<void>;
  quotesHeld: QuotesHeld;
  /** The context window of the model this conversation is on; 0 when it isn't known. */
  window?: () => Promise<number>;
  resumed: boolean;
  context: Context;
}): Promise<JournalMirror> {
  const { harness, root, journal, report, context } = args;
  const remote = new Map<string, number>();
  const prompts = new Map<string, string>();
  const remoteTurns = (): PiRemoteTurn[] =>
    [...remote].flatMap(([turnId, at]) => {
      const clientMsgId = prompts.get(turnId);
      if (serverNow() - at >= REMOTE_TURN_STALE_MS || AGENT_OPERATION.test(clientMsgId ?? "")) return [];
      return [{ turnId, ...(clientMsgId ? { clientMsgId } : {}) }];
    });
  let remoteSeen = "[]";
  const holder = randomUUID();
  let known = new Map<string, MirrorTurn>();
  let adopting: Promise<"held" | "refused" | "transient"> | undefined;
  let running = false;
  let again = false;
  let stopped = false;
  const relayed = new Set<string>();
  const relaying = new Set<string>();
  const relayFailed = new Set<string>();
  const handedOn = new Map<string, Promise<boolean>>();
  let activeRelays = 0;
  const unsent = new Map<string, { attempts: number; said: string }>();
  let unsentRetry: ReturnType<typeof setTimeout> | undefined;
  const accountNow = () => args.account?.() ?? null;
  let gone: { at: number; account: string | null } | undefined;
  let answeredFor: string | null | undefined;
  /** Something of it is stored there: only then does an answer say whose it is. */
  let stored = false;
  const goneNow = () =>
    gone !== undefined && gone.account === accountNow() && performance.now() - gone.at < GONE_RECHECK_MS;
  const noteGone = (error: unknown, account: string | null = accountNow()) => {
    if (account !== accountNow()) return;
    if (!goneNow()) report(error);
    gone = { at: performance.now(), account };
    answeredFor = undefined;
    args.onAccount?.(false, account);
  };


  const retryUnsent = (localTurnId: string, error: unknown) => {
    const said = error instanceof Error ? error.message : String(error);
    const prior = unsent.get(localTurnId);
    if (prior?.said !== said) report(error);
    const attempts = (prior?.attempts ?? 0) + 1;
    unsent.clear();
    unsent.set(localTurnId, { attempts, said });
    if (stopped) return;
    clearTimeout(unsentRetry);
    unsentRetry = setTimeout(sync, UNSENT_RETRY_MS[Math.min(attempts, UNSENT_RETRY_MS.length) - 1]);
    unsentRetry.unref?.();
  };

  const relayTyped = async (outgoing: RelayedMessage): Promise<boolean> => {
    const relay = journal.relay;
    if (!relay) return false;
    const clientMsgId = outgoing.clientMsgId;
    let failure: unknown;
    relaying.add(clientMsgId);
    try {
      for (const delay of RELAY_DELAYS_MS) {
        if (stopped) return false;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        try {
          await relay(outgoing);
          return true;
        } catch (error) {
          failure = error;
          if (isConversationGone(error) || (error as { retryable?: unknown } | null)?.retryable === false) break;
        }
      }
    } finally {
      relaying.delete(clientMsgId);
    }
    report(failure);
    relayed.delete(clientMsgId);
    relayFailed.add(clientMsgId);
    await save((current) => {
      current.relayed = (current.relayed ?? []).filter((id) => id !== clientMsgId);
      current.relayFailed = [...(current.relayFailed ?? []).filter((id) => id !== clientMsgId), clientMsgId].slice(-50);
    }).catch(report);
    const refused = (failure as { retryable?: unknown } | null)?.retryable === false && failure instanceof Error ? failure.message : "";
    args.onRelayFailed?.(
      clientMsgId,
      refused || "Stella runs on another computer right now, and this message couldn't reach her there.",
    );
    const { model } = await root.agent(context);
    const notice: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Stella runs on another computer right now, and this message couldn't reach her there. Send it again in a moment.",
        },
      ],
      api: "stella-notice",
      provider: model?.provider ?? "stella",
      model: model?.modelId ?? "notice",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    await harness.commit(async (tx) => {
      await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [notice] });
      return undefined;
    }, context);
    return false;
  };

  const doc = async (): Promise<Readonly<JournalSyncState>> =>
    (await harness.snapshot(JournalSyncDoc, root.id, context)) ?? {};
  const save = (patch: (state: JournalSyncState) => void) =>
    harness.commit(
      async (tx) => {
        patch(await tx.doc(JournalSyncDoc, root.id));
        return undefined;
      },
      context,
      DEFERRED_COMMIT,
    );

  const remember = (turns: readonly MirrorTurn[]) => {
    known = new Map(turns.map((turn) => [turn.localTurnId, turn]));
  };

  const unsyncedNotice = async (): Promise<void> => {
    const { model } = await root.agent(context);
    const notice: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Stella's reply above couldn't be saved to your cloud chat, so your other devices won't show it.",
        },
      ],
      api: "stella-notice",
      provider: model?.provider ?? "stella",
      model: model?.modelId ?? "notice",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    await harness.commit(async (tx) => {
      await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [notice], data: { localOnly: true } });
      return undefined;
    }, context);
  };

  const apply = async (
    events: ReadonlyArray<readonly [string, MirrorEvent]>,
    patch?: (state: JournalSyncState) => void,
    messageIds?: ReadonlyArray<readonly [clientMsgId: string, seq: number]>,
  ): Promise<void> => {
    const { before, after, recordedIds } = await harness.commit(
      async (tx) => {
        const state = await tx.doc(JournalSyncDoc, root.id);
        const prior = cloneMirrorTurns(mirrorTurnsOf(state));
        const next = applyMirrorEvents(prior, events);
        state.turns = cloneMirrorTurns(next);
        delete state.open;
        patch?.(state);
        const recordedIds =
          messageIds && messageIds.length > 0 ? await recordMessageIdsInTx(tx, root.id, messageIds) : [];
        return { before: new Map(prior.map((turn) => [turn.localTurnId, turn.s])), after: next, recordedIds };
      },
      context,
      DEFERRED_COMMIT,
    );
    if (recordedIds.length > 0) notifyMessageIds(recordedIds);
    remember(after);
    const unsynced = after.some(
      (turn) =>
        turn.s === "lost" &&
        turn.reason.startsWith(FINISH_FAILED) &&
        (before.get(turn.localTurnId) === "held" || before.get(turn.localTurnId) === "ending"),
    );
    if (unsynced) await unsyncedNotice().catch(report);
  };

  const heldTurn = (): Extract<MirrorTurn, { s: "held" }> | undefined =>
    [...known.values()].reverse().find((turn): turn is Extract<MirrorTurn, { s: "held" }> => turn.s === "held");

  let holdsRebuilt = false;
  const rebuildHolds = async () => {
    if (holdsRebuilt || !journal.usageLimitHolds || !args.onUsageLimit) return;
    holdsRebuilt = true;
    try {
      for (const { createdAtMs, ...hold } of await journal.usageLimitHolds()) {
        args.onUsageLimit({ type: "usage-limit", state: "held", ...hold }, createdAtMs);
      }
    } catch (error) {
      holdsRebuilt = false;
      if (isConversationGone(error)) throw error;
      report(error);
    }
  };

  let importedAt: number | undefined = journal.soleWriter ? undefined : 0;
  let lastCheckpointLookAt = -1;
  let lastImportedSeen = -1;
  const noteImported = () => {
    importedAt = Date.now();
  };
  const adoptCheckpoint = async (): Promise<boolean> => {
    const since = importedAt;
    if (since === undefined) return false;
    const lookedAt = Date.now();
    if (lastImportedSeen === since && lastCheckpointLookAt >= 0 && lookedAt - lastCheckpointLookAt < CHECKPOINT_RECHECK_MS) {
      return false;
    }
    const { checkpoint } = await journal.start();
    const turnAfter = async (throughSeq: number): Promise<JournalTurnSpan | undefined> => {
      const said = (await journal.read(throughSeq)).records.filter((record) => record.kind === "message");
      const first = said[0];
      return first && { turnId: first.turnId, seq: first.seq, end: said.findLast((record) => record.turnId === first.turnId)!.seq };
    };
    const adopted = checkpoint ? await adoptJournalCheckpoint(harness, root, checkpoint, context, turnAfter) : false;
    lastCheckpointLookAt = lookedAt;
    lastImportedSeen = since;
    if (importedAt === since && (adopted || lookedAt - since >= CHECKPOINT_PUBLISH_LAG_MS)) importedAt = undefined;
    return adopted;
  };

  let importing: Promise<void> | undefined;
  let importAgain = false;

  let erasedOmitted = false;
  let erased: JournalErased | undefined;

  let cleaning: Promise<void> | undefined;

  /** Nothing is answered here from what the cloud erased: this runs before any new message is taken in. */
  const cleanFor = (found: JournalErased): Promise<void> => (cleaning = clean(found).finally(() => {
    cleaning = undefined;
  }));
  const cleaned = async (): Promise<void> => {
    if (!cleaning) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      cleaning.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLEANED_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  };
  const clean = async (found: JournalErased) => {
    const { cleaned } = (await doc()) ?? {};
    if ((cleaned?.epoch ?? 0) < found.epoch) {
      if (!(await cleanErasedContext(harness, root, found, async () => await args.onErased?.(found, true), args.quotesHeld, context))) return;
      lastCheckpointLookAt = -1;
      markCheckpointDirty();
      // An idle chat has no other sync coming, and until one it counts as busy.
      sync();
    } else if (erased?.epoch !== found.epoch) {
      await args.onErased?.(found, false);
    }
    erased = found;
  };

  /** Another computer's long stretch arrives whole when its summary didn't: see `capCatchUp`. */
  const capLongCatchUp = async (after: number) => {
    try {
      await adoptCheckpoint();
      const window = (await args.window?.()) ?? 0;
      const capped = await capCatchUp({ conversation: root, erased: erased !== undefined, after, window, context });
      if (capped) console.info("[pi-chat] catch-up capped", { ...capped, erased: erased !== undefined });
    } catch (error) {
      report(error);
    }
  };

  const importOnce = async () => {
    await rebuildHolds();
    if (!erasedOmitted) {
      await omitErasedMessages(root, context);
      erasedOmitted = true;
    }
    const synced = await doc();
    remember(mirrorTurnsOf(synced));
    for (const id of synced.relayed ?? []) relayed.add(id);
    for (const id of synced.relayFailed ?? []) relayFailed.add(id);
    const start = await journalImportAfter(synced, journal.start);
    if (start.seed !== undefined) {
      lastCheckpointLookAt = Date.now();
      if (start.seed.checkpoint) {
        importedAt = undefined;
      } else {
        lastImportedSeen = importedAt ?? 0;
      }
    }
    let after: number = start.after;
    let atPrompt = start.seed === undefined || start.seed.checkpoint !== undefined;
    let stoppedElsewhere = false;
    let seed = start.seed;
    let written = 0;
    let writtenChars = 0;
    const write = async (messages: readonly JournalMessage[], through: number, pending: ReadonlyArray<readonly [string, number]>) => {
      const count = await importJournal(harness, root, await withImageBytes(messages, journal.image), through, context, seed, pending);
      if (count === 0) return;
      noteImported();
      written += count;
      for (const { message } of messages) writtenChars += JSON.stringify(message.content).length;
    };
    for (;;) {
      if (stopped) return;
      const page = await journal.read(after);
      if (after >= 0 || page.records.length > 0) stored = true;
      if (page.erased) await cleanFor(page.erased);
      let messages: JournalMessage[] = [];
      let pendingMsgIds: Array<[string, number]> = [];
      for (const record of page.records) {
        const safeguard = safeguardEventOfRecord({
          kind: record.kind,
          turnId: record.turnId,
          ...(record.phase ? { phase: record.phase } : {}),
          ...(parseSafeguardBlockInfo(record.safeguard) ? { safeguard: parseSafeguardBlockInfo(record.safeguard)! } : {}),
          card: record.card,
        });
        if (safeguard) {
          if (safeguard.e === "card") {
            await write(messages, record.seq - 1, pendingMsgIds);
            seed = undefined;
            messages = [];
            pendingMsgIds = [];
            await args.onSafeguardCard?.(safeguard.card, {
              seq: record.seq,
              ownPrompts: safeguard.card.state === "removed" ? ownPromptsOf(safeguard.card.turnIds) : [],
              own: safeguard.card.state === "switched" && journal.ownTurn(safeguard.card.turnId),
            });
          }
          if (safeguard.e === "card" || !journal.ownTurn(record.turnId)) await args.onSafeguard?.(safeguard);
          if (safeguard.e === "card") continue;
        }
        const usageLimit = record.kind === "card" ? parseClaudeUsageLimitCard(record.card) : null;
        if (usageLimit) {
          args.onUsageLimit?.(usageLimit, record.createdAtMs ?? serverNow());
          continue;
        }
        const reminder = record.kind === "card" ? parseReminderCard(record.card) : null;
        if (reminder) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: reminderAssistantMessage(reminder, record.createdAtMs ?? serverNow()) as JournalMessage["message"],
          });
          continue;
        }
        const welcome = record.kind === "card" ? parseWelcomeCard(record.card) : null;
        if (welcome) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: welcomeAssistantMessage(record.createdAtMs ?? serverNow(), welcomeMarkOf(welcome)) as JournalMessage["message"],
          });
          continue;
        }
        const viewCard = record.kind === "card" ? parseViewCard(record.card) : null;
        if (viewCard?.restoredFrom !== undefined) {
          messages.push({
            seq: record.seq,
            turnId: record.turnId,
            role: "assistant",
            hidden: false,
            message: viewRestoreAssistantMessage(viewCard, record.createdAtMs ?? serverNow()) as JournalMessage["message"],
          });
          await args.onViewRestore?.(viewCard).catch(report);
          continue;
        }
        if (journal.ownTurn(record.turnId)) {
          if (record.kind === "message" && record.role === "user" && record.clientMsgId && !record.hidden) {
            pendingMsgIds.push([record.clientMsgId, record.seq]);
          }
          const open = [...known.values()].find(
            (turn) => turn.s === "held" && record.turnId.endsWith(`:${turn.localTurnId}`),
          );
          if (open && record.kind === "turn" && record.phase === "canceled") stoppedElsewhere = true;
          else if (open && record.kind === "turn" && record.phase && record.phase !== "started") {
            loseTurn(open.localTurnId, `ended_elsewhere:${record.phase}`);
          }
          continue;
        }
        if (record.kind === "turn") {
          if (record.phase === "started") remote.set(record.turnId, record.createdAtMs ?? serverNow());
          else remote.delete(record.turnId);
          continue;
        }
        if (record.role === "user" && record.clientMsgId) {
          prompts.set(record.turnId, record.clientMsgId);
          if (prompts.size > PAGE) prompts.delete(prompts.keys().next().value!);
          if (relayed.has(record.clientMsgId)) {
            if (!record.hidden) pendingMsgIds.push([record.clientMsgId, record.seq]);
            atPrompt = true;
            continue;
          }
        }
        if (AGENT_OPERATION.test(record.clientMsgId ?? "")) continue;
        const message = asJournalMessage(record);
        if (!message) continue;
        if (!atPrompt && message.role !== "user") continue;
        atPrompt = true;
        messages.push(message);
      }
      const through: number = page.records.at(-1)?.seq ?? after;
      if (messages.length > 0 || pendingMsgIds.length > 0 || seed?.checkpoint || through > after) {
        await write(messages, through, pendingMsgIds);
      }
      seed = undefined;
      if (page.complete || through <= after) break;
      after = through;
    }
    if (written > 0 && writtenChars > CATCH_UP_CHARS) await capLongCatchUp(start.after);
    if (stoppedElsewhere) await stopStella(harness, root, context);
    const turns = remoteTurns();
    const seen = JSON.stringify(turns);
    if (seen !== remoteSeen) {
      remoteSeen = seen;
      args.onRemoteTurns?.(turns);
    }
  };

  const importNow = (importOptions?: { force?: boolean }): Promise<void> => {
    if (goneNow()) return Promise.resolve();
    if (importing) {
      if (importOptions?.force) importAgain = true;
      return importing;
    }
    importing = (async () => {
      do {
        importAgain = false;
        const account = accountNow();
        try {
          await importOnce();
        } catch (error) {
          if (!isConversationGone(error)) throw error;
          noteGone(error, account);
          return;
        }
        if (stored && account && answeredFor !== account && account === accountNow()) {
          answeredFor = account;
          gone = undefined;
          args.onAccount?.(true, account);
        }
      } while (importAgain && !stopped);
    })().finally(() => {
      importing = undefined;
    });
    return importing;
  };

  const ownPromptsOf = (turnIds: readonly string[]): EntryId[] =>
    turnIds.flatMap((turnId) => {
      const entryId = journal.ownTurn(turnId) ? Number(turnId.split(":").at(-1)) : Number.NaN;
      return Number.isSafeInteger(entryId) ? [entryId as EntryId] : [];
    });

  let finishRetries = 0;
  let finishRetry: ReturnType<typeof setTimeout> | undefined;
  const retryFinish = () => {
    if (finishRetry || stopped) return;
    finishRetries += 1;
    finishRetry = setTimeout(() => {
      finishRetry = undefined;
      void sync();
    }, backoff(finishRetries, 1_000, 60_000));
  };

  const openTurnEntries = new Map<number, EntryRecord>();
  let checkpointDirty = true;
  let checkpointDirtyGen = 1;
  let checkpointNeedsPublish = false;
  let checkpointRetries = 0;
  let checkpointRetry: ReturnType<typeof setTimeout> | undefined;
  const markCheckpointDirty = () => {
    checkpointDirty = true;
    checkpointDirtyGen += 1;
    checkpointNeedsPublish = true;
    checkpointRetries = 0;
    if (checkpointRetry !== undefined) {
      clearTimeout(checkpointRetry);
      checkpointRetry = undefined;
    }
  };
  const scheduleCheckpointRetry = () => {
    if (checkpointRetry !== undefined || stopped) return;
    checkpointRetries += 1;
    checkpointRetry = setTimeout(() => {
      checkpointRetry = undefined;
      sync();
    }, backoff(checkpointRetries, 1_000, 60_000));
    checkpointRetry.unref?.();
  };

  const finishTurn = async (localTurnId: string, nextPrompt?: EntryId): Promise<boolean> => {
    const open = known.get(localTurnId);
    if (open?.s !== "held" || open.holder !== holder) return true;
    try {
      const missingIds = open.entries.filter((id) => !openTurnEntries.has(id));
      const fetched = new Map<number, EntryRecord>();
      if (missingIds.length > 0) {
        const minEntryId = Math.min(...missingIds) as EntryId;
        const maxEntryId = Math.max(...missingIds) as EntryId;
        const wanted = new Set(missingIds);
        let cursor: Parameters<typeof root.entries>[2];
        do {
          const page = await root.entries(
            { minEntryId, maxEntryId, order: "ascending" },
            PAGE,
            cursor,
            context,
          );
          for (const entry of page.items) {
            if (wanted.has(entry.id)) fetched.set(entry.id, entry);
          }
          cursor = page.next;
        } while (cursor !== undefined && fetched.size < wanted.size);
      }
      const entries: EntryRecord[] = [];
      for (const id of open.entries) {
        const entry = openTurnEntries.get(id) ?? fetched.get(id);
        if (entry?.model?.[0] || (entry && reactionEntryData(entry))) entries.push(entry);
      }
      if (known.get(localTurnId)?.s !== "held") return true;
      const messages: Message[] = [];
      const reactions: Message[] = [];
      let last: Message | undefined;
      for (const entry of entries) {
        const reaction = reactionEntryData(entry);
        if (reaction) {
          reactions.push(reactionReply(reaction, reaction.at) as unknown as Message);
          continue;
        }
        const message = entry.model![0]!;
        messages.push(message.role === "assistant" ? withPiEntry(message, entry.id) : message);
        if (message.role === "assistant") last = message;
        if (message.role === "toolResult") messages.push(...reactions.splice(0));
      }
      messages.push(...reactions);
      // A steer splits one Pi run into two completed journal turns. Identify the exact
      // continuation before publishing the first terminal, even if the next begin is delayed.
      if (nextPrompt !== undefined && last?.role === "assistant" && last.stopReason === "toolUse") {
        const tail = messages.at(-1)!;
        messages[messages.length - 1] = Object.assign({}, tail, { nextPiPrompt: nextPrompt });
      }
      const safeguard =
        last?.role === "assistant" && isSafeguardBlock(last) ? ((await args.safeguardInfo?.(last)) ?? {}) : undefined;
      await journal.finish({
        localTurnId: open.localTurnId,
        leaseToken: open.leaseToken,
        ownerGeneration: open.ownerGeneration,
        records: messages.map((message, ordinal) => ({
          ordinal,
          role: message.role === "assistant" ? "assistant" : "toolResult",
          payloadJson: JSON.stringify(messageForSyncedHistory(message)),
        })),
        ...((last?.role === "assistant" ? piTerminalNotice(last) : undefined) ?? { phase: "completed" as const }),
        ...(safeguard ? { safeguard } : {}),
        onDeliveryFailure: () => sync(),
      });
      openTurnEntries.clear();
      await apply([[open.localTurnId, { e: "ending" }]]);
      finishRetries = 0;
      return true;
    } catch (error) {
      report(error);
      if (journal.soleWriter) {
        retryFinish();
        return false;
      }
      openTurnEntries.clear();
      await apply([[open.localTurnId, { e: "finish_failed", reason: `${FINISH_FAILED}rejected` }]]).catch(report);
      return true;
    }
  };

  const settleEnding = async () => {
    const outcome = journal.finishOutcome;
    if (!outcome) return;
    const events: Array<[string, MirrorEvent]> = [];
    for (const turn of known.values()) {
      if (turn.s !== "ending") continue;
      let settled: ReturnType<typeof outcome>;
      try {
        settled = outcome(turn.localTurnId);
      } catch (error) {
        report(error);
        return;
      }
      if (settled.s === "delivered") events.push([turn.localTurnId, { e: "finished" }]);
      else if (settled.s === "dead") {
        events.push([turn.localTurnId, { e: "finish_failed", reason: `${FINISH_FAILED}${settled.reason}` }]);
      }
    }
    if (events.length > 0) await apply(events);
  };

  const loseTurn = (localTurnId: string | undefined, reason: string) => {
    void (async () => {
      if (localTurnId) await apply([[localTurnId, { e: "lease_lost", reason }]]);
      await stopStella(harness, root, context, "moved");
    })().catch(report);
  };

  const brainHere = (record: PiBrainRecord | null) =>
    !record || (record.host === "device" && record.deviceId === journal.deviceId);

  const leaseLost = (localTurnId: string) => (reason: string) => {
    const turn = known.get(localTurnId);
    if (stopped || (turn?.s !== "held" && turn?.s !== "beginning")) return;
    loseTurn(localTurnId, reason);
  };

  const adoptOnce = async (
    turn: Readonly<Extract<MirrorTurn, { s: "held" }>>,
  ): Promise<"held" | "refused" | "transient"> => {
    const userEntry = await harness.commit(async (tx) => tx.entry(Number(turn.localTurnId.split(":").at(-1)) as EntryId), context);
    const user = userEntry?.model?.[0];
    if (user?.role !== "user") {
      await apply([[turn.localTurnId, { e: "refused", reason: "prompt_missing" }]]);
      return "refused";
    }
    const journaled = piJournalUserMessage(user as PiUserMessage);
    const account = accountNow();
    try {
      const ack = await journal.begin({
        localTurnId: turn.localTurnId,
        clientMsgId: turn.localTurnId,
        userMessageJson: JSON.stringify(journaled.message),
        hidden: journaled.hidden,
        adopt: true,
        ownerGeneration: turn.ownerGeneration,
        onLeaseLost: leaseLost(turn.localTurnId),
      });
      await apply([[turn.localTurnId, { e: "begun", leaseToken: ack.leaseToken, ownerGeneration: turn.ownerGeneration, holder }]]);
      return known.get(turn.localTurnId)?.s === "held" ? "held" : "refused";
    } catch (error) {
      const reason = (error as { reason?: unknown } | null)?.reason;
      if (typeof reason === "string" && CONVERSATION_GONE_REASONS.has(reason)) noteGone(error, account);
      else report(error);
      if ((error as { refused?: unknown } | null)?.refused !== true) return "transient";
      await apply([[turn.localTurnId, { e: "refused", reason: typeof reason === "string" ? reason : "refused" }]]);
      return "refused";
    }
  };

  const promptAfter = async (localTurnId: string): Promise<boolean> => {
    const entryId = Number(localTurnId.split(":").at(-1));
    if (!Number.isFinite(entryId)) return true;
    const later = await harness.commit(
      async (tx) => (await tx.scanEntries({ conversationId: root.id, minEntryId: (entryId + 1) as EntryId, order: "ascending" }, PAGE)).items,
      context,
    );
    return later.length === PAGE || later.some((entry) => entry.kind === "pi.user");
  };

  const adoptHeld = (turn: Readonly<Extract<MirrorTurn, { s: "held" }>>) => {
    adopting ??= adoptOnce(turn).finally(() => {
      adopting = undefined;
    });
    return adopting;
  };

  const confirmResumed = async (): Promise<boolean> => {
    let record: PiBrainRecord | null = null;
    if (args.readBrain) {
      for (;;) {
        if (stopped) return false;
        try {
          record = await args.readBrain();
          break;
        } catch (error) {
          if (isConversationGone(error)) {
            noteGone(error);
            break;
          }
          report(error);
          await new Promise((resolve) => setTimeout(resolve, CONFIRM_RETRY_MS));
        }
      }
    }
    remember(mirrorTurnsOf(await doc()));
    const open = heldTurn();
    if (!brainHere(record)) {
      loseTurn(open?.localTurnId, "brain_elsewhere");
      return false;
    }
    if (!open) {
      const latest = [...known.values()].at(-1);
      if (latest?.s !== "lost" || (await promptAfter(latest.localTurnId))) return true;
      loseTurn(undefined, latest.reason);
      return false;
    }
    for (;;) {
      if (stopped) return false;
      const current = heldTurn();
      if (!current) return false;
      if (current.holder === holder) return true;
      const adopted = await adoptHeld(current);
      if (adopted === "held") return true;
      if (adopted === "refused") {
        loseTurn(undefined, "adopt_refused");
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_RETRY_MS));
    }
  };

  const mirror = async () => {
    if (stopped) return;
    const state = await doc();
    remember(mirrorTurnsOf(state));
    await settleEnding();
    const syncId = state.syncId ?? beginningSyncId(mirrorTurnsOf(state)) ?? randomUUID();
    const orphans = mirrorTurnsOf(state).filter(
      (turn) => turn.s === "beginning" && !turn.localTurnId.startsWith(`pi:${syncId}:`),
    );
    if (orphans.length > 0) {
      await apply(orphans.map((turn) => [turn.localTurnId, { e: "refused", reason: "begin_interrupted" }] as const));
    }
    let mirrored = state.mirrored ?? 0;
    let persistedSyncId = state.syncId;
    let persistedMirrored = state.mirrored ?? 0;
    let open = heldTurn();
    if (open && open.holder !== holder) {
      const adopted = await adoptHeld(open);
      open = adopted === "held" ? heldTurn() : undefined;
      if (adopted === "transient") {
        setTimeout(sync, CONFIRM_RETRY_MS);
        return;
      }
    }
    const idleNow = async () => !(await harness.snapshot(LiveDoc, root.id, context))?.run;
    let idle = await idleNow();
    for (;;) {
      if (stopped) return;
      const openedBefore = open?.localTurnId;
      for (;;) {
        const page = (
          await root.entries({ minEntryId: (mirrored + 1) as EntryId, order: "ascending" }, PAGE + 1, undefined, context)
        ).items;
        const events: Array<[string, MirrorEvent]> = [];
        for (let i = 0; i < Math.min(page.length, PAGE); i++) {
          const entry = page[i]!;
          if (isSummaryMarker(entry)) markCheckpointDirty();
          const message = entry.model?.[0];
          const localOnly = (entry.data as { localOnly?: unknown } | undefined)?.localOnly === true;
          const fromLocalLog = typeof (entry.data as { localLog?: unknown } | undefined)?.localLog === "string";
          if (message && !localOnly && !fromLocalLog && journalSeqOf(entry) === undefined) {
            const said = message as Message & { source?: string; stella?: { hidden?: true } };
            if (said.source === "voice" && (message.role === "user" || message.role === "assistant")) {
              const journaled = message.role === "user" ? piJournalUserMessage(message as PiUserMessage) : undefined;
              await journal.appendVoice({
                appendId: `pi:${syncId}:${entry.id}`,
                role: message.role,
                payloadJson: JSON.stringify(journaled?.message ?? message),
                hidden: journaled?.hidden ?? said.stella?.hidden === true,
              });
            } else if (startsJournalTurn(entry)) {
              if (open) {
                if (events.length > 0) await apply(events.splice(0));
                if (!(await finishTurn(open.localTurnId, entry.id))) {
                  if (persistedSyncId !== syncId || persistedMirrored !== mirrored) {
                    await apply([], (current) => {
                      current.syncId = syncId;
                      current.mirrored = mirrored;
                    });
                    persistedSyncId = syncId;
                    persistedMirrored = mirrored;
                  }
                  return;
                }
              }
              openTurnEntries.clear();
              const journaled = piJournalUserMessage(message as PiUserMessage);
              // Pi places a batch of steers together with one timestamp. Intermediate prompts
              // have no assistant/tool entries to carry the link. Look one past a full page.
              const next = page[i + 1];
              const batched = next && startsJournalTurn(next) && next.model?.[0]?.timestamp === message.timestamp;
              const localTurnId = `pi:${syncId}:${entry.id}`;
              const relayId = journaled.clientMsgId && CLIENT_MSG_ID_PATTERN.test(journaled.clientMsgId)
                ? journaled.clientMsgId
                : localTurnId;
              const typed = journaled.hidden ? undefined : relayedMessage(relayId, message as PiUserMessage);
              await apply([[localTurnId, { e: "begin" }]], (current) => {
                current.syncId = syncId;
              });
              persistedSyncId = syncId;
              let unreachable: unknown;
              const beginAccount = accountNow();
              const ack = goneNow()
                ? (events.push([localTurnId, { e: "refused", reason: "conversation_not_found" }]), undefined)
                : await journal
                .begin({
                  localTurnId,
                  clientMsgId:
                    journaled.clientMsgId && CLIENT_MSG_ID_PATTERN.test(journaled.clientMsgId)
                      ? journaled.clientMsgId
                      : localTurnId,
                  userMessageJson: JSON.stringify(batched ? { ...journaled.message, nextPiPrompt: next.id } : journaled.message),
                  hidden: journaled.hidden,
                  onLeaseLost: leaseLost(localTurnId),
                })
                .catch(async (error: unknown) => {
                  if ((error as { refused?: unknown } | null)?.refused !== true) {
                    unreachable = error;
                    return undefined;
                  }
                  const refusedFor = (error as { reason?: unknown } | null)?.reason;
                  if (typeof refusedFor === "string" && CONVERSATION_GONE_REASONS.has(refusedFor)) noteGone(error, beginAccount);
                  else report(error);
                  if ((error as { code?: unknown } | null)?.code === PI_BRAIN_ELSEWHERE_CODE) {
                    if (typed && journal.relay) {
                      relayed.add(relayId);
                      await save((current) => {
                        current.relayed = [...(current.relayed ?? []).filter((id) => id !== relayId), relayId].slice(-50);
                      });
                      activeRelays += 1;
                      const sent = relayTyped(typed)
                        .catch((failure: unknown) => {
                          report(failure);
                          return false;
                        })
                        .finally(() => {
                          activeRelays = Math.max(0, activeRelays - 1);
                        });
                      handedOn.set(relayId, sent);
                      if (handedOn.size > PAGE) handedOn.delete(handedOn.keys().next().value!);
                      await harness
                        .commit(async (tx) => {
                          await noteStepCut(tx, root.id, "moved");
                          return undefined;
                        }, context)
                        .catch(report);
                      await root.abort(context).catch(report);
                    } else {
                      await stopStella(harness, root, context, "moved").catch(report);
                    }
                  }
                  const reason = (error as { reason?: unknown } | null)?.reason;
                  events.push([localTurnId, { e: "refused", reason: typeof reason === "string" ? reason : "begin_failed" }]);
                  return undefined;
                });
              if (unreachable !== undefined) {
                await apply(events.splice(0), (current) => {
                  current.syncId = syncId;
                  current.mirrored = mirrored;
                });
                persistedSyncId = syncId;
                persistedMirrored = mirrored;
                retryUnsent(localTurnId, unreachable);
                return;
              }
              unsent.delete(localTurnId);
              if (ack) {
                events.push([localTurnId, { e: "begun", leaseToken: ack.leaseToken, ownerGeneration: ack.ownerGeneration, holder }]);
              }
              mirrored = entry.id;
              const msgIds: Array<[string, number]> =
                journaled.clientMsgId && !journaled.hidden
                  ? [[journaled.clientMsgId, ack?.promptSeq ?? NO_MESSAGE_ID]]
                  : [];
              if (msgIds.length > 0) {
                await apply(
                  events.splice(0),
                  (current) => {
                    current.syncId = syncId;
                    current.mirrored = mirrored;
                  },
                  msgIds,
                );
                persistedSyncId = syncId;
                persistedMirrored = mirrored;
              }
              open = ack
                ? { s: "held", localTurnId, leaseToken: ack.leaseToken, ownerGeneration: ack.ownerGeneration, entries: [], holder }
                : undefined;
            } else if (open && (entry.kind === "pi.assistant" || entry.kind === "pi.tool-result")) {
              open = { ...open, entries: [...open.entries, entry.id] };
              if (openTurnEntries.size < OPEN_TURN_CACHE_LIMIT) openTurnEntries.set(entry.id, entry);
              events.push([open.localTurnId, { e: "entry", entryId: entry.id }]);
              const tools = toolsOf(message);
              if (tools.length > 0 && known.get(open.localTurnId)?.s === "held") {
                journal.tools?.({ localTurnId: open.localTurnId, leaseToken: open.leaseToken, tools });
              }
            }
          } else if (open && reactionEntryData(entry) && journalSeqOf(entry) === undefined) {
            open = { ...open, entries: [...open.entries, entry.id] };
            if (openTurnEntries.size < OPEN_TURN_CACHE_LIMIT) openTurnEntries.set(entry.id, entry);
            events.push([open.localTurnId, { e: "entry", entryId: entry.id }]);
          }
          mirrored = entry.id;
        }
        if (events.length > 0 || persistedSyncId !== syncId || persistedMirrored !== mirrored) {
          await apply(events, (current) => {
            current.syncId = syncId;
            current.mirrored = mirrored;
          });
          persistedSyncId = syncId;
          persistedMirrored = mirrored;
        }
        if (open && known.get(open.localTurnId)?.s !== "held") {
          open = undefined;
          openTurnEntries.clear();
        }
        if (page.length < PAGE) break;
      }
      if (!open || !idle) break;
      if (open.localTurnId === openedBefore) {
        await finishTurn(open.localTurnId);
        open = undefined;
        break;
      }
      idle = await idleNow();
    }
    if (checkpointDirty && !stopped) {
      const gen = checkpointDirtyGen;
      try {
        await publishCheckpoint(syncId);
        if (checkpointDirtyGen === gen) {
          checkpointDirty = false;
          checkpointNeedsPublish = false;
          checkpointRetries = 0;
        }
      } catch (error: unknown) {
        if (!stopped) {
          checkpointNeedsPublish = true;
          report(error);
          scheduleCheckpointRetry();
        }
      }
    }
  };

  const publishCheckpoint = async (syncId: string) => {
    const pending = await checkpointToPublish(
      harness,
      root,
      (prompt) => ({ localTurnId: `pi:${syncId}:${prompt.id}` }),
      context,
    );
    const cleaned = (await doc())?.cleaned?.epoch;
    // A placeholder says nothing, and notes written for a capped catch-up know less than the other computer's summary.
    if (!pending || isStandInSummary(pending.summary) || (pending.catchUp && cleaned === undefined)) return;
    await journal.publishCheckpoint({
      summary: pending.summary,
      firstKept: pending.firstKept,
      ...(cleaned !== undefined ? { erasedEpoch: cleaned } : {}),
    });
    await noteCheckpointPublished(harness, root, pending.markerId, context);
  };

  let replyHold: TurnHold | null = null;
  let holdSent: { localTurnId: string; hold: TurnHold | null } | undefined;
  const sendHold = () => {
    const open = heldTurn();
    if (!journal.hold || stopped || !open || open.holder !== holder) return;
    const unchanged = holdSent?.localTurnId === open.localTurnId ? sameTurnHold(holdSent.hold, replyHold) : !replyHold;
    if (unchanged) return;
    holdSent = { localTurnId: open.localTurnId, hold: replyHold };
    journal.hold({ localTurnId: open.localTurnId, leaseToken: open.leaseToken, hold: replyHold });
  };

  const sync = () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      do {
        again = false;
        await mirror().catch(report);
        sendHold();
      } while (again && !stopped);
      running = false;
    })();
  };

  const standing = args.resumed
    ? confirmResumed().catch((error: unknown) => {
        report(error);
        loseTurn(undefined, "confirm_failed");
        return false;
      })
    : Promise.resolve(true);

  const stream = await onConversationChange(
    root,
    context,
    (before, after) => {
      if (appendedEntries(before, after).length > 0 || toolFinished(before, after) || runEnded(before, after)) sync();
    },
    { min: 1, max: 2 },
  );
  sync();

  /** Whether the cloud still has to take this turn's end. `known` says "ending" until the next sync, which an idle chat
   *  never has. */
  const endPending = (localTurnId: string) => {
    try {
      return (journal.finishOutcome?.(localTurnId).s ?? "pending") === "pending";
    } catch {
      return true;
    }
  };

  return {
    importNow,
    cleaned,
    adoptCheckpoint,
    remoteTurns,
    turnOpen: () => [...known.values()].some((turn) => turn.s === "held" || turn.s === "beginning"),
    hasPendingWork: () =>
      !stopped &&
      (activeRelays > 0 ||
        running ||
        again ||
        unsent.size > 0 ||
        unsentRetry !== undefined ||
        finishRetry !== undefined ||
        checkpointNeedsPublish ||
        checkpointRetry !== undefined ||
        [...known.values()].some(
          (turn) =>
            turn.s === "held" ||
            turn.s === "beginning" ||
            (turn.s === "ending" && endPending(turn.localTurnId)),
        )),
    handedOn: (clientMsgId) => handedOn.get(clientMsgId),
    relayState: (clientMsgId) => (relaying.has(clientMsgId) ? "relaying" : relayFailed.has(clientMsgId) ? "failed" : undefined),
    async delivered(withinMs) {
      const deadline = performance.now() + withinMs;
      for (;;) {
        await settleEnding();
        if (![...known.values()].some((turn) => turn.s === "held" || turn.s === "beginning" || turn.s === "ending")) {
          return true;
        }
        if (stopped || performance.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    },
    hold(hold) {
      replyHold = hold;
      sendHold();
    },
    standing,
    sync,
    async stop() {
      stopped = true;
      clearTimeout(unsentRetry);
      clearTimeout(finishRetry);
      clearTimeout(checkpointRetry);
      checkpointRetry = undefined;
      await stream.stop().catch(() => undefined);
    },
  };
}
