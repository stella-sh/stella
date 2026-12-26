import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  defineDoc,
  defineExtension,
  GenerationTask,
  hook,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  AGENT_LOG_INLINE_LIMIT,
  AGENT_LOG_LARGE_LIMIT,
  AGENT_LOG_MOVED_REASON,
  AGENT_LOG_OWNERSHIP_CONFLICT_REASON,
  AGENT_LOG_RECORD_MAX_BYTES,
  agentLogCheckpointJson,
  agentLogFirstProvisional,
  agentLogMessageJson,
  agentLogWireBytes,
  type AgentLogCalls,
  type AgentLogRecordDraft,
} from "@stella/contracts/backend/agent-logs";
import { StellaAgentDoc } from "./agent-doc.ts";
import {
  importJournal,
  isSummaryMarker,
  journalSeqOf,
  JournalSyncDoc,
  withImageBytes,
  type JournalMessage,
  type JournalSeed,
  type StoredImageReader,
} from "./journal-sync.ts";
import { boundedReplay } from "./doc-checkpoint.ts";

export type AgentLogState = {
  syncId?: string;
  mirrored?: number;
  ackedSeq?: number;
  released?: true;
};

export const AgentLogDoc = defineDoc<AgentLogState>({
  kind: "stella.agent-log",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: boundedReplay,
});

export type AgentLogTransport = {
  holder: string;
  conversationId: string;
  append(args: { threadId: string; records: AgentLogRecordDraft[]; cwd?: string }): Promise<AgentLogCalls["agentLogs.append"]["result"]>;
  read(args: { threadId: string; afterSeq: number }): Promise<AgentLogCalls["agentLogs.read"]["result"]>;
  /** Bytes for the stored-image references a cloud agent's turns hold, for an agent moving onto this computer. */
  image?: StoredImageReader;
};

export type AgentLogAppendStat = { threadId: string; records: number; bytes: number; ms: number };

const ROLE_OF_KIND: Record<string, "user" | "assistant" | "toolResult" | undefined> = {
  "pi.user": "user",
  "pi.assistant": "assistant",
  "pi.tool-result": "toolResult",
};

const PAGE = 100;
const APPEND_BATCH_BYTES = 768 * 1024;
const RETRY_MS = [1_000, 5_000, 15_000, 60_000];
const REFUSED_RETRY_MS = 10 * 60_000;
const LARGE_REFUSED_MS = 60 * 60_000;
const KICK_DEBOUNCE_MS = 5_000;

const recordKey = (syncId: string, entry: EntryId | number) => `${syncId}:${entry}`;

type Pending = { draft: AgentLogRecordDraft; bytes: number; fallback?: () => AgentLogRecordDraft };

const pendingOf = (draft: AgentLogRecordDraft, fallback?: () => AgentLogRecordDraft): Pending => ({
  draft,
  bytes: agentLogWireBytes(draft.payloadJson) + draft.key.length + 32,
  ...(fallback && draft.payloadJson.length > AGENT_LOG_RECORD_MAX_BYTES ? { fallback } : {}),
});

const refusedAsInvalid = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === "BAD_REQUEST";

const refusedForGood = (error: unknown): boolean =>
  refusedAsInvalid(error) || (error as { retryable?: unknown } | null)?.retryable === false;

const refusedBecause = (error: unknown, reason: string): boolean =>
  (error as { reason?: unknown } | null)?.reason === reason ||
  (error as { data?: { reason?: unknown } } | null)?.data?.reason === reason ||
  String((error as { message?: unknown } | null)?.message ?? "").includes(reason);

export function agentLogSync(options: {
  harness: () => Harness | undefined;
  transport: () => AgentLogTransport | undefined;
  report: (error: unknown) => void;
  onAppend?: (stat: AgentLogAppendStat) => void;
  prepare?: (message: Message) => Promise<Message>;
  context: Context;
}) {
  const { context } = options;
  let stopped = false;
  const running = new Map<ConversationId, Promise<void>>();
  /** Another account's chat: the answer stays the same until the account changes, and then the chat is opened anew. */
  const foreign = new Set<ConversationId>();
  const again = new Set<ConversationId>();
  const retries = new Map<ConversationId, number>();
  const lastFlushAt = new Map<ConversationId, number>();
  const pendingTimers = new Map<ConversationId, ReturnType<typeof setTimeout>>();
  const retryTimers = new Map<ConversationId, ReturnType<typeof setTimeout>>();
  const cancelRetry = (conversationId: ConversationId) => {
    const timer = retryTimers.get(conversationId);
    if (timer === undefined) return;
    clearTimeout(timer);
    retryTimers.delete(conversationId);
  };

  let largeRefusedAt: number | undefined;
  const largeAccepted = () => largeRefusedAt === undefined || Date.now() - largeRefusedAt > LARGE_REFUSED_MS;

  const syncOnce = async (harness: Harness, transport: AgentLogTransport, conversationId: ConversationId): Promise<void> => {
    const role = await harness.snapshot(StellaAgentDoc, conversationId, context);
    if (role?.agentType !== "general" || !role.threadId) return;
    const threadId = role.threadId;
    const state = (await harness.snapshot(AgentLogDoc, conversationId, context)) ?? {};
    if (state.released) return;
    let mirrored = state.mirrored ?? 0;
    let acked = state.ackedSeq;
    const syncId = state.syncId ?? crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const save = () =>
      harness.commit(async (tx) => {
        const doc = await tx.doc(AgentLogDoc, conversationId);
        doc.syncId ??= syncId;
        doc.mirrored = Math.max(doc.mirrored ?? 0, mirrored);
        if (acked !== undefined) doc.ackedSeq = Math.max(doc.ackedSeq ?? -1, acked);
        return undefined;
      }, context);
    if (!state.syncId) await save();
    const cwd = (await harness.snapshot(AgentDoc, conversationId, context).catch(() => undefined))?.cwd ?? undefined;
    const send = (records: AgentLogRecordDraft[]) => transport.append({ threadId, records, ...(cwd ? { cwd } : {}) });
    const appended = (result: AgentLogCalls["agentLogs.append"]["result"]) => {
      acked = Math.max(acked ?? -1, result.throughSeq);
    };
    const appendOne = async (record: Pending, refused?: unknown): Promise<void> => {
      if (refused === undefined && (!record.fallback || largeAccepted())) {
        try {
          appended(await send([record.draft]));
          return;
        } catch (error) {
          if (!refusedAsInvalid(error)) throw error;
          refused = error;
        }
      }
      if (!record.fallback) throw refused;
      if (refused !== undefined) largeRefusedAt = Date.now();
      appended(await send([record.fallback()]));
    };
    const appendBatch = async (batch: Pending[]): Promise<void> => {
      try {
        const records = batch.map((record) => (record.fallback && !largeAccepted() ? record.fallback() : record.draft));
        appended(await send(records));
        return;
      } catch (error) {
        if (!refusedAsInvalid(error)) throw error;
        if (batch.length === 1) return await appendOne(batch[0]!, error);
      }
      for (const record of batch) await appendOne(record);
    };
    for (;;) {
      const page = await harness.commit(
        async (tx) => (await tx.scanEntries({ conversationId, minEntryId: (mirrored + 1) as EntryId, order: "ascending" }, PAGE)).items,
        context,
      );
      if (page.length === 0) break;
      let batch: Pending[] = [];
      let bytes = 0;
      let through = mirrored;
      const send = async () => {
        if (batch.length > 0) {
          const started = performance.now();
          await appendBatch(batch);
          options.onAppend?.({ threadId, records: batch.length, bytes, ms: Math.round(performance.now() - started) });
        }
        mirrored = through;
        batch = [];
        bytes = 0;
        await save();
      };
      for (const entry of page) {
        const record = await draftOf(harness, entry, syncId, context, largeAccepted(), options.prepare);
        if (record) {
          if (batch.length > 0 && bytes + record.bytes > APPEND_BATCH_BYTES) await send();
          batch.push(record);
          bytes += record.bytes;
        }
        through = entry.id;
      }
      await send();
      if (page.length < PAGE) break;
    }
  };

  const run = (conversationId: ConversationId): Promise<void> => {
    if (stopped || foreign.has(conversationId)) return Promise.resolve();
    const current = running.get(conversationId);
    if (current) {
      again.add(conversationId);
      return current;
    }
    const work = (async () => {
      try {
        do {
          if (stopped) return;
          again.delete(conversationId);
          const harness = options.harness();
          const transport = options.transport();
          if (!harness || !transport) return;
          try {
            lastFlushAt.set(conversationId, Date.now());
            await syncOnce(harness, transport, conversationId);
            retries.delete(conversationId);
          } catch (error) {
            if (stopped) return;
            if (refusedBecause(error, AGENT_LOG_OWNERSHIP_CONFLICT_REASON)) {
              foreign.add(conversationId);
              console.info("[agent-log] the server says this task's log is another account's; it stays here", { conversationId });
              return;
            }
            if (refusedBecause(error, AGENT_LOG_MOVED_REASON)) {
              await harness.commit(async (tx) => {
                (await tx.doc(AgentLogDoc, conversationId)).released = true;
                return undefined;
              }, context);
              return;
            }
            const attempt = retries.get(conversationId) ?? 0;
            retries.set(conversationId, attempt + 1);
            cancelRetry(conversationId);
            if (!stopped) {
              const timer = setTimeout(() => {
                retryTimers.delete(conversationId);
                if (stopped) return;
                void run(conversationId).catch(() => undefined);
              }, refusedForGood(error) ? REFUSED_RETRY_MS : RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
              if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") timer.unref();
              retryTimers.set(conversationId, timer);
            }
            throw error;
          }
        } while (again.has(conversationId) && !stopped);
      } finally {
        running.delete(conversationId);
      }
    })();
    running.set(conversationId, work);
    return work;
  };

  const cancelPending = (conversationId: ConversationId) => {
    const timer = pendingTimers.get(conversationId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(conversationId);
    }
  };

  const isTerminalAssistantMessage = (message: unknown): boolean => {
    if (!message || typeof message !== "object") return false;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== "assistant") return false;
    if (!Array.isArray(record.content)) return true;
    return !record.content.some(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        ((part as { type?: unknown }).type === "toolCall" || (part as { type?: unknown }).type === "tool_use"),
    );
  };

  const kick = (conversationId: ConversationId, kickOptions?: { immediate?: boolean }) => {
    if (stopped || conversationId === ROOT_CONVERSATION_ID) return;
    if (kickOptions?.immediate) {
      cancelPending(conversationId);
      cancelRetry(conversationId);
      const timer = setTimeout(() => {
        pendingTimers.delete(conversationId);
        if (stopped) return;
        lastFlushAt.set(conversationId, Date.now());
        void run(conversationId).catch(options.report);
      }, 0);
      if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
        timer.unref();
      }
      pendingTimers.set(conversationId, timer);
      return;
    }
    if (pendingTimers.has(conversationId) || retryTimers.has(conversationId)) return;
    const now = Date.now();
    const last = lastFlushAt.get(conversationId) ?? 0;
    const elapsed = now - last;
    // Leading-edge flush: sync first/idle step immediately while keeping the 5s steady-state ceiling.
    if (elapsed >= KICK_DEBOUNCE_MS && !running.has(conversationId)) {
      lastFlushAt.set(conversationId, now);
      void run(conversationId).catch(options.report);
      return;
    }
    const delay = Math.max(50, KICK_DEBOUNCE_MS - elapsed);
    const timer = setTimeout(() => {
      pendingTimers.delete(conversationId);
      if (stopped || retryTimers.has(conversationId)) return;
      lastFlushAt.set(conversationId, Date.now());
      void run(conversationId).catch(options.report);
    }, delay);
    if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
    pendingTimers.set(conversationId, timer);
  };

  const flush = async (conversationId: ConversationId): Promise<void> => {
    if (stopped) return;
    cancelPending(conversationId);
    cancelRetry(conversationId);
    for (let pass = 0; pass < 3; pass += 1) {
      await running.get(conversationId)?.catch(() => undefined);
      if (stopped) return;
      await run(conversationId);
      if (!running.has(conversationId) && !again.has(conversationId)) return;
    }
  };

  const flushAll = async (): Promise<void> => {
    const ids = new Set<ConversationId>([
      ...running.keys(),
      ...again.values(),
      ...pendingTimers.keys(),
      ...retryTimers.keys(),
    ]);
    await Promise.all([...ids].map((id) => flush(id).catch(() => undefined)));
  };

  const hasPendingWork = (): boolean =>
    !stopped && (running.size > 0 || again.size > 0 || pendingTimers.size > 0 || retryTimers.size > 0);

  const stop = (): void => {
    stopped = true;
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    lastFlushAt.clear();
    again.clear();
  };

  const extension = (): Extension =>
    defineExtension({
      name: "stella-agent-log-sync",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: (_request, api) => {
            kick(api.conversationId);
            return undefined;
          },
          afterResponse: (message, api) => {
            kick(api.conversationId, isTerminalAssistantMessage(message) ? { immediate: true } : undefined);
          },
          afterTools: (_assistant, _results, api) => {
            kick(api.conversationId);
          },
        }),
      ],
    });

  return { kick, flush, flushAll, hasPendingWork, stop, extension };
}

const draftOf = async (
  harness: Harness,
  entry: EntryRecord,
  syncId: string,
  context: Context,
  large: boolean,
  prepare?: (message: Message) => Promise<Message>,
): Promise<Pending | undefined> => {
  if (journalSeqOf(entry) !== undefined) return undefined;
  const message = entry.model?.[0] as Message | undefined;
  const role = ROLE_OF_KIND[entry.kind];
  const key = recordKey(syncId, entry.id);
  if (role && message) {
    const ready = prepare ? await prepare(message) : message;
    return pendingOf(
      { key, role, payloadJson: agentLogMessageJson(ready, large ? AGENT_LOG_LARGE_LIMIT : AGENT_LOG_INLINE_LIMIT) },
      () => ({ key, role, payloadJson: agentLogMessageJson(ready, AGENT_LOG_INLINE_LIMIT) }),
    );
  }
  if (!isSummaryMarker(entry) || !message || message.role !== "user") return undefined;
  if ((entry.data as { journalCheckpoint?: unknown } | undefined)?.journalCheckpoint !== undefined) return undefined;
  const summary = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  if (!summary.trim() || entry.head === undefined) return undefined;
  const kept = await harness.commit(async (tx) => tx.entry(entry.head as EntryId), context);
  const keptSeq = journalSeqOf(kept);
  return pendingOf({
    key,
    role: "checkpoint",
    payloadJson: agentLogCheckpointJson({
      summary,
      ...(keptSeq !== undefined ? { firstKeptSeq: keptSeq } : { firstKeptKey: recordKey(syncId, entry.head) }),
    }),
  });
};

export async function importAgentLog(
  harness: Harness,
  conversation: Conversation,
  transport: AgentLogTransport,
  threadId: string,
  context: Context,
): Promise<{ imported: number; cwd?: string; holder?: string }> {
  const state = (await harness.snapshot(AgentLogDoc, conversation.id, context)) ?? {};
  const synced = await harness.snapshot(JournalSyncDoc, conversation.id, context);
  const fresh = synced?.importedSeq === undefined && state.ackedSeq === undefined;
  let after = Math.max(synced?.importedSeq ?? -1, state.ackedSeq ?? -1);
  const own = state.syncId ? `${state.syncId}:` : undefined;
  let imported = 0;
  let cwd: string | undefined;
  let holder: string | undefined;
  let seed: JournalSeed | undefined;
  for (let first = true; ; first = false) {
    const page = await transport.read({ threadId, afterSeq: after });
    cwd ??= page.cwd;
    holder ??= page.holder;
    if (first && fresh && page.checkpoint) {
      seed = {
        fromSeq: page.checkpoint.throughSeq + 1,
        checkpoint: { summary: page.checkpoint.summary, throughSeq: page.checkpoint.throughSeq },
      };
    }
    const messages: JournalMessage[] = [];
    const unsealed = agentLogFirstProvisional(page.records);
    const sealed = unsealed === undefined ? page.records : page.records.filter((record) => record.seq < unsealed);
    for (const record of sealed) {
      if (record.role === "checkpoint" || (own && record.key.startsWith(own))) continue;
      let message: Message;
      try {
        message = JSON.parse(record.payloadJson) as Message;
      } catch {
        continue;
      }
      messages.push({ seq: record.seq, turnId: "", role: record.role, hidden: false, message });
    }
    const through = unsealed !== undefined ? Math.max(after, unsealed - 1) : (page.records.at(-1)?.seq ?? (seed ? seed.fromSeq - 1 : after));
    if (messages.length > 0 || seed || through > after) {
      imported += await importJournal(harness, conversation, await withImageBytes(messages, transport.image), through, context, seed);
    }
    seed = undefined;
    if (unsealed !== undefined) {
      console.info(`[agent-log] import of ${threadId} stops before provisional record ${unsealed}`);
      break;
    }
    if (page.complete || through <= after) break;
    after = through;
  }
  if (state.released && holder === transport.holder) {
    await harness.commit(async (tx) => {
      delete (await tx.doc(AgentLogDoc, conversation.id)).released;
      return undefined;
    }, context);
  }
  return { imported, ...(cwd ? { cwd } : {}), ...(holder ? { holder } : {}) };
}
