import { stripStellaUsageLimitMark } from "@stella/contracts/stella-usage-limit";
import { codeShownCalls } from "@stella/contracts/code-nested-tools";
import { safeguardCardLabel } from "@stella/contracts/safeguard-block";
import { SAFEGUARD_ENTRY_KIND, type SafeguardEntryData } from "../stella/safeguard.ts";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TextContent } from "@earendil-works/pi-ai";
import {
  defineDoc,
  InboxDoc,
  LiveDoc,
  type Conversation,
  type Cursor,
  type EntryDraft,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  piJournalUserMessage,
  piMessageText,
  piTerminalNotice,
  piUserHidden,
  piUserView,
  type PiEntry,
  type PiUserDisplay,
  type PiUserMessage,
} from "@stella/contracts/pi-chat";
import { reactionEntryData, splitMessageReplyRefs } from "@stella/contracts/reply-refs";
import { wakePromptOf } from "@stella/contracts/agent-wake-prompt";
import { NO_MESSAGE_ID, recordMessageId } from "../stella/message-ids.ts";
import { appendedEntries, onConversationChange, runEnded } from "../stella/conversation-events.ts";
import { boundedReplay } from "../stella/doc-checkpoint.ts";
import { parseWelcomeMark, type WelcomeMark } from "@stella/contracts/welcome-message";
import { CLIENT_MSG_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";

const DEFERRED_COMMIT = { persistence: { kind: "deferred", withinMs: 30_000 } } as const;
const MID_RUN_MIRROR_DEBOUNCE_MS = 250;

const spawnedThreadId = (details: unknown, text: string): string | undefined => {
  const fromDetails = (details as { thread_id?: unknown } | undefined)?.thread_id;
  if (typeof fromDetails === "string" && fromDetails) return fromDetails;
  try {
    const parsed = (JSON.parse(text) as { thread_id?: unknown } | null)?.thread_id;
    return typeof parsed === "string" && parsed ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export type LocalLogMessage = { id: string; seq: number; role: "user" | "assistant"; text: string; timestamp: number };

export type DesktopLocalLog = {
  read(afterSeq: number, limit: number): Promise<{ messages: LocalLogMessage[]; throughSeq: number; complete: boolean }>;
  readTail?(
    afterSeq: number,
    limit: number,
  ): Promise<{ messages: LocalLogMessage[]; throughSeq: number; hasOlder: boolean }>;
  write(message: LocalLogWrite): Promise<{ id: string; seq?: number }>;
  writeBatch?(messages: readonly LocalLogWrite[]): Promise<Array<{ id: string; seq?: number }>>;
  hide(rows: { keys: string[]; clientMsgIds: string[] }): Promise<void>;
};

export type LocalLogWrite =
  | {
      key: string;
      role: "user";
      text: string;
      timestamp: number;
      clientMsgId?: string;
      display?: PiUserDisplay;
      continuesRun?: true;
    }
  | {
      key: string;
      role: "assistant";
      text: string;
      timestamp: number;
      replyTo?: string;
      followedByToolCall?: boolean;
      notice?: true;
      welcome?: WelcomeMark;
    }
  | {
      key: string;
      role: "reaction";
      timestamp: number;
      sequence: number;
      emoji: string;
      clientMsgId?: string;
    }
  | {
      key: string;
      role: "tool_request";
      timestamp: number;
      toolCallId: string;
      toolName: string;
      args?: Record<string, unknown>;
    }
  | {
      key: string;
      role: "lifecycle";
      type: "agent-started" | "agent-completed" | "agent-failed" | "agent-canceled";
      timestamp: number;
      agentId: string;
      payload: Record<string, unknown>;
    }
  | {
      key: string;
      role: "tool_result";
      timestamp: number;
      toolCallId: string;
      toolName: string;
      text: string;
      details?: unknown;
      isError?: boolean;
    };

export type LocalLogMirror = {
  importNow(): Promise<void>;
  hasPendingImport?(): boolean;
  readTailPreview?(limit: number): { entries: PiEntry[]; hasOlder: boolean } | null;
  stop(): Promise<void>;
};

const LocalLogSyncDoc = defineDoc<{ importedSeq?: number; mirrored?: number; replyTo?: string }>({
  kind: "stella.local-log",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: boundedReplay,
});

const PAGE = 200;

const endsOnTools = (message: AssistantMessage): boolean =>
  message.content.some((part) => part.type === "toolCall") && piTerminalNotice(message) === undefined;
const RELAY_SCAN_PAGE = 4;
const IMPORT_PAGE = 10_000;
const IMPORT_COMMIT_MAX_BYTES = 8 * 1024 * 1024;
type Imported = { message: LocalLogMessage; text: string };
const fromLog = (entry: { data?: unknown }): boolean =>
  typeof (entry.data as { localLog?: unknown } | undefined)?.localLog === "string";

export const writtenReply = (text: string, timestamp: number, model: string): AssistantMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "stella",
    provider: "stella",
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  }) as AssistantMessage;

const userPart = (text: string, seq: number): TextContent => {
  const part = { type: "text" as const, text, stella: { seq } };
  return part;
};

export async function localLogMirror(args: {
  harness: Harness;
  root: Conversation;
  log: DesktopLocalLog;
  report: (error: unknown) => void;
  context: Context;
  deferWhileRunning?: boolean;
}): Promise<LocalLogMirror> {
  const { harness, root, log, report, context, deferWhileRunning = false } = args;
  let stopped = false;

  const doc = async () => (await harness.snapshot(LocalLogSyncDoc, root.id, context)) ?? {};
  const save = (patch: (state: { importedSeq?: number; mirrored?: number; replyTo?: string }) => void) =>
    harness.commit(
      async (tx) => {
        patch(await tx.doc(LocalLogSyncDoc, root.id));
        return undefined;
      },
      context,
      DEFERRED_COMMIT,
    );

  const entryOf = ({ message, text }: Imported): EntryDraft => ({
    kind: message.role === "user" ? "pi.user" : "pi.assistant",
    model: [
      message.role === "user"
        ? ({ role: "user", content: [userPart(text, message.seq)], timestamp: message.timestamp } as Message)
        : writtenReply(text, message.timestamp, "legacy"),
    ],
    data: { localLog: message.id },
  });
  const requestOf = (message: LocalLogMessage) => `legacy:${message.id}`;

  const importPage = (page: Imported[], through: number) =>
    harness.commit(async (tx): Promise<{ imported: boolean; upToDate: boolean }> => {
      const last = (await tx.scanEntries({ conversationId: root.id, order: "descending" }, 1)).items[0]?.id ?? 0;
      if ((await tx.doc(LiveDoc, root.id)).run !== undefined || (await tx.doc(InboxDoc, root.id)).items.length > 0) {
        return { imported: false, upToDate: false };
      }
      const state = await tx.doc(LocalLogSyncDoc, root.id);
      const imported = state.importedSeq ?? -1;
      const written = new Set<string>();
      if (last > 0 && page[0] && (await tx.submissionByRequest(root.id, requestOf(page[0].message)))) {
        for (const { message } of page) {
          if (await tx.submissionByRequest(root.id, requestOf(message))) written.add(message.id);
        }
      }
      let newest: number = last;
      const drafts: EntryDraft[] = [];
      for (let i = 0; i < page.length; i += 1) {
        const item = page[i]!;
        if (item.message.seq <= imported || written.has(item.message.id)) continue;
        drafts.push(entryOf(item));
      }
      if (drafts.length > 0) {
        const appended = await tx.appendEntries(root.id, drafts);
        newest = appended[appended.length - 1]!.id;
      }
      if (state.mirrored === undefined || state.mirrored >= last) state.mirrored = newest;
      state.importedSeq = Math.max(imported, through);
      return { imported: true, upToDate: state.mirrored >= newest };
    }, context);

  const advance = (through: number, initMirrored: boolean) =>
    harness.commit(
      async (tx): Promise<boolean> => {
        const last = initMirrored
          ? ((await tx.scanEntries({ conversationId: root.id, order: "descending" }, 1)).items[0]?.id ?? 0)
          : undefined;
        const state = await tx.doc(LocalLogSyncDoc, root.id);
        if (state.mirrored === undefined && last !== undefined) state.mirrored = last;
        if (through >= 0) state.importedSeq = Math.max(state.importedSeq ?? -1, through);
        return last !== undefined ? (state.mirrored ?? 0) >= last : false;
      },
      context,
      DEFERRED_COMMIT,
    );

  const submitPage = async (page: Imported[], through: number) => {
    for (const item of page) {
      await root.submit({ type: "write", requestId: requestOf(item.message), entry: entryOf(item) }, context);
    }
    await advance(through, false);
  };

  let importing: Promise<boolean> | undefined;
  const importOnce = async (): Promise<boolean> => {
    const initial = await doc();
    let after = initial.importedSeq ?? -1;
    let mirroredInitialized = initial.mirrored !== undefined;
    let upToDate = false;
    for (;;) {
      const read = await log.read(after, IMPORT_PAGE);
      if (read.throughSeq > after) {
        const page: Imported[] = [];
        for (let i = 0; i < read.messages.length; i += 1) {
          const message = read.messages[i]!;
          const text = message.text.trim();
          if (text) page.push({ message, text });
        }
        if (page.length === 0) {
          upToDate = await advance(read.throughSeq, !mirroredInitialized);
          mirroredInitialized = true;
        } else {
          let offset = 0;
          while (offset < page.length) {
            let end = offset;
            let bytes = 0;
            while (end < page.length) {
              const size = page[end]!.text.length * 2 + 256;
              if (end > offset && bytes + size > IMPORT_COMMIT_MAX_BYTES) break;
              bytes += size;
              end += 1;
            }
            const chunk = offset === 0 && end === page.length ? page : page.slice(offset, end);
            const chunkThrough = end === page.length ? read.throughSeq : chunk[chunk.length - 1]!.message.seq;
            const res = await importPage(chunk, chunkThrough);
            if (res.imported) {
              mirroredInitialized = true;
              upToDate = res.upToDate;
            } else {
              await submitPage(chunk, chunkThrough);
              upToDate = false;
            }
            offset = end;
          }
        }
      }
      if (read.complete || read.throughSeq <= after) break;
      after = read.throughSeq;
      if (backgroundImporting) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (stopped) break;
      }
    }
    if (!mirroredInitialized && !stopped) {
      upToDate = await advance(-1, true);
    }
    return upToDate;
  };
  let backgroundImporting = false;
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTail: { messages: LocalLogMessage[]; hasOlder: boolean } | undefined;
  const clearBackgroundTimer = () => {
    if (backgroundTimer !== undefined) {
      clearTimeout(backgroundTimer);
      backgroundTimer = undefined;
    }
  };
  const importNowWithStatus = () => {
    clearBackgroundTimer();
    return (importing ??= importOnce().finally(() => {
      importing = undefined;
      backgroundImporting = false;
      pendingTail = undefined;
    }));
  };
  const importNow = async () => {
    await importNowWithStatus();
  };

  let running = false;
  let again = false;
  const spawned = new Map<string, string>();
  const unfinishedReplyEnding = (entryId: EntryId) =>
    harness.commit(async (tx): Promise<"pending" | "superseded" | "stands"> => {
      if ((await tx.doc(LiveDoc, root.id)).run !== undefined) return "pending";
      const later = await tx.scanEntries(
        { conversationId: root.id, minEntryId: (entryId + 1) as EntryId, order: "ascending" },
        PAGE,
      );
      for (const next of later.items) {
        if (next.kind === "pi.user") break;
        if (next.kind === "pi.assistant") return "superseded";
      }
      return "stands";
    }, context);
  const taskEnded = (entry: Pick<EntryRecord, "id" | "kind" | "model">): LocalLogWrite | undefined => {
    const message = entry.model?.[0];
    if (entry.kind !== "pi.user" || message?.role !== "user" || !piUserHidden(message as PiUserMessage)) return undefined;
    const wake = wakePromptOf(piJournalUserMessage(message as PiUserMessage).message);
    if (!wake) return undefined;
    return {
      key: `${root.id}:${entry.id}:agent-${wake.outcome}`,
      role: "lifecycle",
      type: wake.outcome === "completed" ? "agent-completed" : wake.outcome === "failed" ? "agent-failed" : "agent-canceled",
      timestamp: message.timestamp,
      agentId: wake.threadId,
      payload: {
        agentId: wake.threadId,
        ...(wake.description ? { description: wake.description } : {}),
        ...(wake.outcome === "completed" ? { result: wake.body } : wake.body ? { error: wake.body } : {}),
      },
    };
  };
  const isReply = (entry: Pick<EntryRecord, "kind" | "model">): boolean => {
    const message = entry.model?.[0];
    return (
      entry.kind === "pi.assistant" &&
      message?.role === "assistant" &&
      splitMessageReplyRefs(message).text.trim().length > 0
    );
  };
  const relayOf = (entryId: EntryId) =>
    harness.commit(async (tx): Promise<"pending" | "relayed" | "none"> => {
      if ((await tx.doc(LiveDoc, root.id)).run !== undefined) return "pending";
      const later = await tx.scanEntries(
        { conversationId: root.id, minEntryId: (entryId + 1) as EntryId, order: "ascending" },
        PAGE,
      );
      for (const next of later.items) {
        if (next.kind === "pi.user") return "none";
        if (isReply(next)) return "relayed";
      }
      return "none";
    }, context);
  const relayedReport = (entryId: EntryId) =>
    harness.commit(async (tx): Promise<LocalLogWrite | undefined> => {
      let cursor: Cursor | undefined;
      let scanned = 0;
      do {
        const earlier = await tx.scanEntries(
          { conversationId: root.id, maxEntryId: (entryId - 1) as EntryId, order: "descending" },
          RELAY_SCAN_PAGE,
          cursor,
        );
        for (const previous of earlier.items) {
          if (previous.kind === "pi.user") return taskEnded(previous);
          if (isReply(previous)) return undefined;
        }
        scanned += earlier.items.length;
        cursor = earlier.next;
      } while (cursor !== undefined && scanned < PAGE);
      return undefined;
    }, context);
  const mirrorOnce = async () => {
    const state = await doc();
    let replyTo = state.replyTo;
    const initialMirrored = state.mirrored ?? 0;
    const initialReplyTo = state.replyTo;
    let mirrored = initialMirrored;
    let held = false;
    let lastPreceding: { kind: "user"; ended: LocalLogWrite | undefined } | { kind: "reply" } | undefined;
    let midRun: boolean | undefined;
    const midRunBefore = async (entryId: number): Promise<boolean> => {
      const items = await harness.commit(
        async (tx) =>
          (await tx.scanEntries({ conversationId: root.id, maxEntryId: (entryId - 1) as EntryId, order: "descending" }, 20))
            .items,
        context,
      );
      for (const earlier of items) {
        const said = earlier.model?.[0];
        if (!said || fromLog(earlier)) continue;
        if (earlier.kind === "pi.tool-result") return true;
        if (earlier.kind === "pi.assistant" && said.role === "assistant") return endsOnTools(said);
      }
      return false;
    };
    for (;;) {
      const page = await harness.commit(
        async (tx) =>
          (await tx.scanEntries({ conversationId: root.id, minEntryId: (mirrored + 1) as EntryId, order: "ascending" }, PAGE)).items,
        context,
      );
      if (page.length === 0) break;
      const pendingWrites: LocalLogWrite[] = [];
      const pendingUsers: Array<{ index: number; clientMsgId?: string }> = [];
      const flushWrites = async () => {
        if (pendingWrites.length === 0) return;
        const batch = pendingWrites.splice(0, pendingWrites.length);
        const users = pendingUsers.splice(0, pendingUsers.length);
        let results: Array<{ id: string; seq?: number }>;
        if (log.writeBatch) {
          results = await log.writeBatch(batch);
        } else {
          results = new Array(batch.length);
          for (let i = 0; i < batch.length; i += 1) {
            results[i] = await log.write(batch[i]!);
          }
        }
        for (let i = 0; i < users.length; i += 1) {
          const u = users[i]!;
          const row = results[u.index]!;
          replyTo = row.id;
          if (u.clientMsgId) await recordMessageId(harness, root.id, u.clientMsgId, row.seq ?? NO_MESSAGE_ID, context);
        }
      };
      for (const entry of page) {
        const message = entry.model?.[0];
        const reaction = reactionEntryData(entry);
        if (entry.kind === SAFEGUARD_ENTRY_KIND && !fromLog(entry)) {
          const choice = entry.data as SafeguardEntryData;
          const label = safeguardCardLabel(choice);
          if (choice.state === "removed") {
            await flushWrites();
            const clientMsgIds = await harness.commit(async (tx) => {
              const ids: string[] = [];
              for (const target of choice.targets) {
                const removed = (await tx.entry(target as EntryId))?.model?.[0];
                const clientMsgId = removed?.role === "user" ? piJournalUserMessage(removed as PiUserMessage).clientMsgId : undefined;
                if (clientMsgId) ids.push(clientMsgId);
              }
              return ids;
            }, context);
            await log.hide({ keys: choice.targets.map((target) => `${root.id}:${target}`), clientMsgIds });
          } else if (label) {
            pendingWrites.push({
              key: `${root.id}:${entry.id}:safeguard`,
              role: "assistant",
              text: label,
              timestamp: choice.at,
              notice: true,
            });
          }
        } else if (reaction) {
          pendingWrites.push({
            key: `${root.id}:${entry.id}:react`,
            role: "reaction",
            timestamp: reaction.at,
            sequence: reaction.sequence,
            emoji: reaction.emoji,
            ...(reaction.clientMsgId ? { clientMsgId: reaction.clientMsgId } : {}),
          });
        } else if (message && !fromLog(entry)) {
          const key = `${root.id}:${entry.id}`;
          if (entry.kind === "pi.user" && message.role === "user") {
            const { text, display } = piUserView(message as PiUserMessage);
            const hidden = piUserHidden(message as PiUserMessage);
            const ended = taskEnded(entry);
            if (ended) {
              const relay = await relayOf(entry.id);
              if (relay === "pending") {
                held = true;
                break;
              }
              if (relay === "none") pendingWrites.push(ended);
            }
            if (!text.trim() && !hidden) {
              const { clientMsgId } = piJournalUserMessage(message as PiUserMessage);
              if (clientMsgId) await recordMessageId(harness, root.id, clientMsgId, NO_MESSAGE_ID, context);
            }
            if (text.trim() && !hidden) {
              const { clientMsgId } = piJournalUserMessage(message as PiUserMessage);
              const continuesRun = (midRun ??= await midRunBefore(entry.id));
              const index = pendingWrites.length;
              pendingWrites.push({
                key,
                role: "user",
                text: text.trim(),
                timestamp: message.timestamp,
                ...(clientMsgId ? { clientMsgId } : {}),
                ...(display ? { display } : {}),
                ...(continuesRun ? { continuesRun: true as const } : {}),
              });
              pendingUsers.push({ index, ...(clientMsgId ? { clientMsgId } : {}) });
              if (log.writeBatch) {
                replyTo = clientMsgId && CLIENT_MSG_ID_PATTERN.test(clientMsgId) ? clientMsgId : key;
              }
            }
            lastPreceding = { kind: "user", ended };
            midRun ??= await midRunBefore(entry.id);
          } else if (entry.kind === "pi.assistant" && message.role === "assistant") {
            midRun = endsOnTools(message);
            const text = splitMessageReplyRefs(message).text.trim();
            const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
            const welcome = parseWelcomeMark((message as { welcome?: unknown }).welcome);
            const terminal = piTerminalNotice(message);
            if (!log.writeBatch && (text || terminal) && pendingUsers.length > 0) {
              await flushWrites();
            }
            if (text) {
              pendingWrites.push({
                key,
                role: "assistant",
                text,
                timestamp: message.timestamp,
                ...(replyTo ? { replyTo } : {}),
                ...(calls.length > 0 ? { followedByToolCall: true } : {}),
                ...(welcome ? { welcome } : {}),
              });
              const relayed =
                lastPreceding !== undefined
                  ? lastPreceding.kind === "user"
                    ? lastPreceding.ended
                    : undefined
                  : await relayedReport(entry.id);
              if (relayed) pendingWrites.push({ ...relayed, timestamp: Math.max(relayed.timestamp, message.timestamp + 1) });
              lastPreceding = { kind: "reply" };
            }
            for (const [index, call] of calls.entries()) {
              const description = (call.arguments as { description?: unknown } | undefined)?.description;
              if (call.name === "spawn_agent" && typeof description === "string") spawned.set(call.id, description.trim());
              pendingWrites.push({
                key: `${key}:tool:${index}`,
                role: "tool_request",
                timestamp: message.timestamp + index + 1,
                toolCallId: call.id,
                toolName: call.name,
                ...(call.arguments ? { args: call.arguments } : {}),
              });
            }
            const ending = terminal ? await unfinishedReplyEnding(entry.id) : "stands";
            if (ending === "pending") {
              held = true;
              break;
            }
            if (terminal && ending === "stands") {
              pendingWrites.push({
                key: `${key}:notice`,
                role: "assistant",
                text: stripStellaUsageLimitMark(terminal.notice),
                timestamp: message.timestamp + calls.length + 1,
                ...(replyTo ? { replyTo } : {}),
                notice: true,
              });
            }
          } else if (entry.kind === "pi.tool-result" && message.role === "toolResult") {
            midRun = true;
            const text = piMessageText(message);
            pendingWrites.push({
              key,
              role: "tool_result",
              timestamp: message.timestamp,
              toolCallId: message.toolCallId,
              toolName: message.toolName,
              text,
              ...(message.details !== undefined ? { details: message.details } : {}),
              ...(message.isError ? { isError: true } : {}),
            });
            for (const [index, call] of codeShownCalls(message.toolName, message.details).entries()) {
              pendingWrites.push({
                key: `${key}:shown:${index}`,
                role: "tool_request",
                timestamp: message.timestamp + index * 2 + 1,
                toolCallId: call.id,
                toolName: call.toolName,
                args: call.args,
              });
              pendingWrites.push({
                key: `${key}:shown:${index}:result`,
                role: "tool_result",
                timestamp: message.timestamp + index * 2 + 2,
                toolCallId: call.id,
                toolName: call.toolName,
                text: call.text,
                ...(call.details !== undefined ? { details: call.details } : {}),
                ...(call.isError ? { isError: true } : {}),
              });
            }
            const threadId = message.toolName === "spawn_agent" && !message.isError ? spawnedThreadId(message.details, text) : undefined;
            if (threadId) {
              const description =
                spawned.get(message.toolCallId) ??
                (message.details as { description?: unknown } | undefined)?.description;
              spawned.delete(message.toolCallId);
              pendingWrites.push({
                key: `${key}:agent-started`,
                role: "lifecycle",
                type: "agent-started",
                timestamp: message.timestamp + 1,
                agentId: threadId,
                payload: {
                  agentId: threadId,
                  agentType: "general",
                  ...(typeof description === "string" && description ? { description } : {}),
                },
              });
            }
          }
        } else if (entry.kind === "pi.user") {
          lastPreceding = { kind: "user", ended: taskEnded(entry) };
        } else if (isReply(entry)) {
          lastPreceding = { kind: "reply" };
        }
        mirrored = entry.id;
      }
      await flushWrites();
      const through = mirrored;
      const reply = replyTo;
      if (through > initialMirrored || reply !== initialReplyTo) {
        await save((current) => {
          current.mirrored = Math.max(current.mirrored ?? 0, through);
          if (reply) current.replyTo = reply;
        });
      }
      if (held || page.length < PAGE) break;
    }
  };
  let runTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRunTimer = () => {
    if (runTimer !== undefined) {
      clearTimeout(runTimer);
      runTimer = undefined;
    }
  };
  const sync = () => {
    clearRunTimer();
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      do {
        again = false;
        await mirrorOnce().catch(report);
      } while (again && !stopped);
      running = false;
    })();
  };
  const scheduleMidRunSync = () => {
    if (stopped || runTimer !== undefined) return;
    runTimer = setTimeout(() => {
      runTimer = undefined;
      sync();
    }, MID_RUN_MIRROR_DEBOUNCE_MS);
    runTimer.unref?.();
  };

  const TAIL_FAST_LIMIT = 128;
  let importUpToDate = true;
  if (log.readTail) {
    try {
      const initial = await doc();
      const tail = await log.readTail(initial.importedSeq ?? -1, TAIL_FAST_LIMIT);
      if (tail.hasOlder) {
        pendingTail = { messages: tail.messages, hasOlder: true };
        backgroundImporting = true;
        backgroundTimer = setTimeout(() => {
          backgroundTimer = undefined;
          if (stopped) return;
          void importNowWithStatus()
            .then((upToDate) => {
              if (!upToDate && !stopped) sync();
            })
            .catch(report);
        }, 25);
        backgroundTimer.unref?.();
      } else {
        importUpToDate = await importNowWithStatus().catch((error) => {
          report(error);
          return false;
        });
      }
    } catch (error) {
      report(error);
      importUpToDate = await importNowWithStatus().catch((inner) => {
        report(inner);
        return false;
      });
    }
  } else {
    importUpToDate = await importNowWithStatus().catch((error) => {
      report(error);
      return false;
    });
  }

  const stream = await onConversationChange(root, context, (before, after) => {
    const prevRun = (before.docs["pi.live"] as { run?: { inputs?: readonly number[] } } | undefined)?.run;
    const liveRun = (after.docs["pi.live"] as { run?: { inputs?: readonly number[] } } | undefined)?.run;
    const ended =
      runEnded(before, after) && (liveRun === undefined || liveRun.inputs?.[0] !== prevRun?.inputs?.[0]);
    if (ended || (appendedEntries(before, after).length > 0 && (!deferWhileRunning || liveRun === undefined))) {
      sync();
    } else if (appendedEntries(before, after).length > 0) {
      scheduleMidRunSync();
    }
  });
  if (!importUpToDate && !backgroundImporting) sync();

  return {
    importNow,
    hasPendingImport: () => backgroundImporting || pendingTail !== undefined,
    readTailPreview: (limit: number) => {
      if (!pendingTail) return null;
      const slice = pendingTail.messages.slice(-Math.max(1, limit));
      const entries: PiEntry[] = [];
      for (const message of slice) {
        const text = message.text.trim();
        if (!text) continue;
        const draft = entryOf({ message, text });
        entries.push({
          id: message.seq,
          conversationId: root.id,
          kind: draft.kind,
          ...(draft.model ? { model: draft.model } : {}),
          ...(draft.data ? { data: draft.data } : {}),
        } as unknown as PiEntry);
      }
      return { entries, hasOlder: pendingTail.hasOlder || pendingTail.messages.length > slice.length };
    },
    async stop() {
      const hadPending = runTimer !== undefined;
      clearRunTimer();
      clearBackgroundTimer();
      stopped = true;
      await stream.stop().catch(() => undefined);
      if (hadPending && !running) {
        await mirrorOnce().catch(report);
      }
    },
  };
}
