import { parseClaudeUsageLimitCard, type ClaudeUsageLimitCard } from "@stella/contracts/claude-usage-limit";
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
import type { JournalCheckpointFirstKept } from "@stella/contracts/journal-checkpoint";
import { PI_BRAIN_ELSEWHERE_CODE, type PiBrainRecord } from "@stella/contracts/turn-plane/pi-brain";
import {
  adoptJournalCheckpoint,
  checkpointToPublish,
  importJournal,
  isSummaryMarker,
  journalImportAfter,
  noteCheckpointPublished,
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
} from "../stella/journal-sync.ts";
import { NO_MESSAGE_ID, notifyMessageIds, recordMessageIdsInTx } from "../stella/message-ids.ts";
import { stopStella } from "../stella/stop.ts";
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

/** How long after another computer's turns its context checkpoint may still be published (a compaction's summary). */
const CHECKPOINT_PUBLISH_LAG_MS = 10 * 60_000;
/** Minimum gap between repeat checkpoint polls when no new remote turns arrived since the last look. */
const CHECKPOINT_RECHECK_MS = 60_000;
const OPEN_TURN_CACHE_LIMIT = 256;

export type DesktopJournal = {
  deviceId: string;
  start(): Promise<JournalStart>;
  publishCheckpoint(checkpoint: { summary: string; firstKept: JournalCheckpointFirstKept }): Promise<void>;
  read(afterSeq: number): Promise<{ records: JournalReadRecord[]; complete: boolean }>;
  usageLimitHolds?(): Promise<
    Array<{ threadId?: string; until?: number; deviceId?: string; monthly?: true; createdAtMs: number }>
  >;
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
  /** True once for a journal begun just now, while its chat may hold history from before it: that history goes in first. */
  takeFresh?(): boolean;
  /** Only this computer writes this journal (a chat kept here): there is never anything to catch up on before a turn. */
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
  if (!prompt && images.length === 0 && files.length === 0) return undefined;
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
  /** True while this mirror owns unfinished background work (relays, retries, open turns, or unpublished checkpoints). */
  hasPendingWork(): boolean;
  /**
   * A message Stella runs elsewhere for: this computer stopped its own run and sent the message on.
   * Resolves true once it reached her there, false if it couldn't; undefined for a message it kept.
   */
  handedOn(clientMsgId: string): Promise<boolean> | undefined;
  /**
   * Takes the newest checkpoint another computer published (its compaction or handoff) as this context's boundary,
   * when other computers' turns came in since the last look. Run before a turn here, so a chat that moves to this
   * computer starts from that boundary instead of everything since this computer's own last one.
   */
  adoptCheckpoint(): Promise<boolean>;
  delivered(withinMs: number): Promise<boolean>;
  /** What this computer's reply in the chat waits on now; devices show it on the open turn. */
  hold(hold: TurnHold | null): void;
  standing: Promise<boolean>;
  sync(): void;
  stop(): Promise<void>;
};

const PAGE = 100;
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
  /** The account signed in here (its owner id), null signed out: what the cloud's answers below are about. */
  account?: () => string | null;
  /** The cloud answered for this chat under `account` (the one signed in when it was asked): true it has it, false not (404/410). */
  onAccount?: (inAccount: boolean, account: string | null) => void;
  /** The user restored an earlier version of a view (on any device); Stella reads it in the conversation. */
  onViewRestore?: (card: ViewCard) => Promise<void>;
  safeguardInfo?: (blocked: AssistantMessage) => Promise<SafeguardBlockInfo> | SafeguardBlockInfo;
  onSafeguard?: (event: SafeguardEvent) => Promise<void>;
  onSafeguardCard?: (card: SafeguardCard, record: { seq: number; ownPrompts: EntryId[]; own: boolean }) => Promise<void>;
  readBrain?: () => Promise<PiBrainRecord | null>;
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
  const handedOn = new Map<string, Promise<boolean>>();
  let activeRelays = 0;
  const unsent = new Map<string, { attempts: number; said: string }>();
  let unsentRetry: ReturnType<typeof setTimeout> | undefined;
  /**
   * When the server said this chat's conversation isn't there for the signed-in account (404/410): reads and turn
   * begins stop asking until GONE_RECHECK_MS later (a sign-in to the account that has it makes the next look work),
   * and new turns here stay on this computer.
   */
  // Kept per account: another sign-in here asks again at once.
  const accountNow = () => args.account?.() ?? null;
  let gone: { at: number; account: string | null } | undefined;
  let answeredFor: string | null | undefined;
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
    for (const delay of RELAY_DELAYS_MS) {
      if (stopped) return false;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await relay(outgoing);
        return true;
      } catch (error) {
        failure = error;
        if (isConversationGone(error)) break;
      }
    }
    report(failure);
    relayed.delete(clientMsgId);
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
    harness.commit(async (tx) => {
      patch(await tx.doc(JournalSyncDoc, root.id));
      return undefined;
    }, context);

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
    const { before, after, recordedIds } = await harness.commit(async (tx) => {
      const state = await tx.doc(JournalSyncDoc, root.id);
      const prior = JSON.parse(JSON.stringify(mirrorTurnsOf(state))) as MirrorTurn[];
      const next = applyMirrorEvents(prior, events);
      state.turns = JSON.parse(JSON.stringify(next)) as MirrorTurn[];
      delete state.open;
      patch?.(state);
      const recordedIds =
        messageIds && messageIds.length > 0 ? await recordMessageIdsInTx(tx, root.id, messageIds) : [];
      return { before: new Map(prior.map((turn) => [turn.localTurnId, turn.s])), after: next, recordedIds };
    }, context);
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
      for (const hold of await journal.usageLimitHolds()) {
        args.onUsageLimit(
          {
            type: "usage-limit",
            state: "held",
            ...(hold.threadId ? { threadId: hold.threadId } : {}),
            ...(hold.until !== undefined ? { until: hold.until } : {}),
            ...(hold.deviceId ? { deviceId: hold.deviceId } : {}),
            ...(hold.monthly ? { monthly: true as const } : {}),
          },
          hold.createdAtMs,
        );
      }
    } catch (error) {
      holdsRebuilt = false;
      if (isConversationGone(error)) throw error;
      report(error);
    }
  };

  // Another computer's turns came in since this one last looked: it may have handed its context on, and its checkpoint
  // is what keeps this computer's context as short as its own. That checkpoint can land a while after its turns (it is
  // published once its summary is written), so a look that finds none soon after an import looks again on a later
  // turn (throttled to CHECKPOINT_RECHECK_MS when no new remote turns arrived), until one comes far enough after the
  // import that it would be in. Starts at 0 for shared journals so a chat opened here looks once; sole-writer chats
  // never have another computer's checkpoint.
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
    const adopted = checkpoint ? await adoptJournalCheckpoint(harness, root, checkpoint, context) : false;
    lastCheckpointLookAt = lookedAt;
    lastImportedSeen = since;
    if (importedAt === since && (adopted || lookedAt - since >= CHECKPOINT_PUBLISH_LAG_MS)) importedAt = undefined;
    return adopted;
  };

  let importing: Promise<void> | undefined;
  let importAgain = false;

  const importOnce = async () => {
    await rebuildHolds();
    const synced = await doc();
    remember(mirrorTurnsOf(synced));
    for (const id of synced.relayed ?? []) relayed.add(id);
    const start = await journalImportAfter(synced, journal.start);
    if (start.seed !== undefined) {
      // Cold seed just called journal.start(); avoid an immediate duplicate start() call in adoptCheckpoint.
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
    for (;;) {
      if (stopped) return;
      const page = await journal.read(after);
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
            if ((await importJournal(harness, root, messages, record.seq - 1, context, seed, pendingMsgIds)) > 0) noteImported();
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
        if ((await importJournal(harness, root, messages, through, context, seed, pendingMsgIds)) > 0) noteImported();
      }
      seed = undefined;
      if (page.complete || through <= after) break;
      after = through;
    }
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
          // The server's final word for this chat: nothing to take in, and asking again gets the same answer.
          if (!isConversationGone(error)) throw error;
          noteGone(error, account);
          return;
        }
        if (account && answeredFor !== account && account === accountNow()) {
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

  /** A finish this computer's own journal couldn't write yet: tried again, later each time. */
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

  /** Writes a held turn's answer and end to the journal; false while that couldn't happen yet. */
  const finishTurn = async (localTurnId: string): Promise<boolean> => {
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
        if (entry?.model?.[0]) entries.push(entry);
      }
      if (known.get(localTurnId)?.s !== "held") return true;
      const messages = entries.map((entry) => {
        const message = entry.model![0]!;
        return message.role === "assistant" ? withPiEntry(message, entry.id) : message;
      });
      const last = [...messages].reverse().find((message) => message.role === "assistant");
      const safeguard =
        last?.role === "assistant" && isSafeguardBlock(last) ? ((await args.safeguardInfo?.(last)) ?? {}) : undefined;
      await journal.finish({
        localTurnId: open.localTurnId,
        leaseToken: open.leaseToken,
        ownerGeneration: open.ownerGeneration,
        records: messages.map((message, ordinal) => ({
          ordinal,
          role: message.role === "assistant" ? "assistant" : "toolResult",
          payloadJson: JSON.stringify(message),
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
        // This computer's own journal: nothing refuses a finish, so this was a write that failed
        // (a full disk, say). The turn stays held with its entries, which is everything the finish
        // needs: it is written again later, or after a restart, rather than given up as lost.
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
      await stopStella(harness, root, context);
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
    // No shortcut on a "gone" chat here: this turn may be another account's, whose begin waits for that account.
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
          // Not there for this account: no other computer holds it either, and the held turn's begin says so next.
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
    // A turn left beginning by an earlier run is begun again under its own id; before its id was kept, the id came
    // from the turn itself, and one under another id is never begun again, so it ends here instead of staying open.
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
          await root.entries({ minEntryId: (mirrored + 1) as EntryId, order: "ascending" }, PAGE, undefined, context)
        ).items;
        const events: Array<[string, MirrorEvent]> = [];
        for (const entry of page) {
          if (isSummaryMarker(entry)) markCheckpointDirty();
          const message = entry.model?.[0];
          const localOnly = (entry.data as { localOnly?: unknown } | undefined)?.localOnly === true;
          if (message && !localOnly && journalSeqOf(entry) === undefined) {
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
                // The turn before goes into the journal whole before the next one starts after it.
                if (!(await finishTurn(open.localTurnId))) {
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
              const localTurnId = `pi:${syncId}:${entry.id}`;
              const relayId = journaled.clientMsgId && CLIENT_MSG_ID_PATTERN.test(journaled.clientMsgId)
                ? journaled.clientMsgId
                : localTurnId;
              const typed = journaled.hidden ? undefined : relayedMessage(relayId, message as PiUserMessage);
              await apply([[localTurnId, { e: "begin" }]], (current) => {
                // The id this turn is begun under: one interrupted by a restart is begun again under the same id.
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
                  userMessageJson: JSON.stringify(journaled.message),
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
                      await root.abort(context).catch(report);
                    } else {
                      await stopStella(harness, root, context).catch(report);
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
    if (!pending) return;
    await journal.publishCheckpoint({ summary: pending.summary, firstKept: pending.firstKept });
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

  return {
    importNow,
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
        [...known.values()].some((turn) => turn.s === "held" || turn.s === "beginning" || turn.s === "ending")),
    handedOn: (clientMsgId) => handedOn.get(clientMsgId),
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
