import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AgentDoc,
  CompactionEntry,
  defineExtension,
  GenerationTask,
  hook,
  LiveDoc,
  ProviderDoc,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Harness,
  type HarnessSettings,
  type HookApi,
} from "@earendil-works/pi-durable";
import {
  CONTEXT_HANDOFF_NOTES_MAX_CHARS,
  contextHandoffNotesRequest,
  contextHandoffText,
  contextHandoffThreshold,
  EARLIER_TOOL_RESULT_CHARS,
  erasedSummaryRequest,
  isContextHandoffNotesRequest,
} from "@stella/contracts/context-handoff";
import { isErasedSummaryNotice, isStandInSummary, standInThrough } from "@stella/contracts/erased-summary";
import { StellaAgentDoc } from "./agent-doc.ts";
import { isPiCompactionBoundary } from "./handover.ts";
import { CLI_WINDOW_FLOOR, contextSizeOf } from "./context-gauge.ts";
import { journalSeqOf, startsCatchUp } from "./journal-sync.ts";

export const STELLA_HANDOFF_EXTENSION = "stella-handoff";

const ENTRY_SCAN_PAGE = 200;
const TURN_SCAN_LIMIT = 2_000;
const MIN_PREFIX_FRACTION = 0.25;
const MIN_NOTES_CHARS = 40;
const RETRY_AFTER_FAILURE_MS = 2 * 60_000;
const NOTES_TIMEOUT_MS = 15 * 60_000;

export type StellaHandoffHost = {
  atTokens?: number;
  /** For a host whose conversations can lose their notes to an erase: how they are written again. */
  erasedSummary?: ErasedSummaryHost;
  report?(error: unknown): void;
};

export type ErasedSummaryHost = {
  /** Takes one of the attempts allowed for the notes up to `through`; false once they are used up. */
  claim(through: string): Promise<boolean>;
  /** Messages from before that one, without the erased ones: the newest `maxChars` or so, in order. */
  earlier(kept: { entry: EntryId; seq?: number; at: number }, maxChars: number): Promise<Message[]>;
  rebuilt(): Promise<void>;
};

const REBUILD_FRACTION = 0.5;

const serializeEarlier = (messages: readonly Message[]): string =>
  messages
    .flatMap((message) => {
      if (message.role === "system") return [];
      if (message.role === "assistant") {
        const text = replyText(message).trim();
        const calls = message.content.flatMap((part) =>
          part.type === "toolCall" ? [`${part.name}(${JSON.stringify(part.arguments).slice(0, EARLIER_TOOL_RESULT_CHARS)})`] : [],
        );
        return [...(text ? [`[You]: ${text}`] : []), ...(calls.length > 0 ? [`[Your tool calls]: ${calls.join("; ")}`] : [])];
      }
      const text = textOf(message).trim();
      if (!text) return [];
      return [message.role === "user" ? `[User]: ${text}` : `[Tool result]: ${text.slice(0, EARLIER_TOOL_RESULT_CHARS)}`];
    })
    .join("\n\n");

export { contextSizeOf };

const textOf = (message: Message | undefined): string => {
  if (!message || message.role === "assistant") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

const replyText = (message: AssistantMessage): string =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

const lastBoundaryAt = (messages: readonly Message[]): number => messages.findLastIndex((message) => isPiCompactionBoundary(message));

const frozenTokenEstimateCache = new WeakMap<Message, number>();

const estimateTokensCached = (message: Message): number => {
  const cached = frozenTokenEstimateCache.get(message);
  if (cached !== undefined) return cached;
  const tokens = estimateMessageTokens(message);
  if (Object.isFrozen(message)) frozenTokenEstimateCache.set(message, tokens);
  return tokens;
};

const measure = (messages: readonly Message[], cli: boolean): { tokens: number; window?: number; boundary: number } => {
  const boundary = lastBoundaryAt(messages);
  const placedAt = boundary < 0 ? undefined : messages[boundary]!.timestamp;
  let at = -1;
  let measured: { tokens: number; window?: number } | undefined;
  for (let index = messages.length - 1; index >= 0 && measured === undefined; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    if (placedAt !== undefined && message.timestamp <= placedAt) break;
    measured = contextSizeOf(message) ?? (cli || !(calculateContextTokens(message.usage) > 0) ? undefined : { tokens: calculateContextTokens(message.usage) });
    if (measured) at = index;
  }
  let tokens = measured?.tokens ?? 0;
  for (let index = at + 1; index < messages.length; index += 1) {
    tokens += estimateTokensCached(messages[index]!);
  }
  return { tokens, boundary, ...(measured?.window !== undefined ? { window: measured.window } : {}) };
};

const entryText = (entry: EntryRecord): string => textOf(entry.model?.[0]);

type Pending = {
  conversationId: ConversationId;
  cutoff: AssistantMessage;
  prefix: readonly Message[];
  tokens: number;
  threshold: number;
  agent: boolean;
  runFirst?: EntryId;
  models: Models;
};

export type StellaHandoff = {
  extension: ReturnType<typeof defineExtension>;
  bind(harness: Harness, settings: Pick<HarnessSettings, "stream">): void;
};

export const stellaHandoffExtension = (host: StellaHandoffHost): StellaHandoff => {
  const report = host.report ?? ((error: unknown) => console.error("[stella-handoff]", error));
  let bound: { harness: Harness; settings: Pick<HarnessSettings, "stream"> } | undefined;
  const running = new Map<ConversationId, Promise<void>>();
  const failedAt = new Map<ConversationId, number>();
  const rebuildFailedAt = new Map<ConversationId, number>();
  /** Conversations whose removed notes won't be written again while this store is open. */
  const rebuildOver = new Map<ConversationId, string>();

  const sizing = async (api: Pick<HookApi, "snapshot" | "models" | "conversationId">, messages: readonly Message[], context: Context) => {
    const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
    const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
    const modelWindow = model?.contextWindow;
    const cli = !(typeof modelWindow === "number" && modelWindow > 0 && modelWindow < CLI_WINDOW_FLOOR);
    const measured = measure(messages, cli);
    const window = measured.window ?? (cli ? 0 : (modelWindow ?? 0));
    const threshold = contextHandoffThreshold(window, host.atTokens);
    return threshold === undefined ? undefined : { tokens: measured.tokens, threshold, boundary: measured.boundary };
  };

  const userTexts = async (
    harness: Harness,
    conversationId: ConversationId,
    from: EntryId | undefined,
    before: EntryId,
    context: Context,
  ): Promise<{ task?: string; turn: string[] }> =>
    await harness.commit(async (tx) => {
      const first = await tx.scanEntries({ conversationId, order: "ascending" }, ENTRY_SCAN_PAGE);
      const brief = first.items.find((entry) => entry.kind === "pi.user");
      const turn: string[] = [];
      if (from !== undefined && from < before) {
        let cursor: Parameters<typeof tx.scanEntries>[2];
        let seen = 0;
        scan: do {
          const page = await tx.scanEntries({ conversationId, order: "ascending", minEntryId: from }, ENTRY_SCAN_PAGE, cursor);
          for (const entry of page.items) {
            if (entry.id >= before) break scan;
            if (entry.kind === "pi.user") turn.push(entryText(entry));
          }
          seen += page.items.length;
          cursor = page.next;
        } while (cursor !== undefined && seen < TURN_SCAN_LIMIT);
      }
      return { ...(brief ? { task: entryText(brief) } : {}), turn };
    }, context);

  const entryOf = async (harness: Harness, conversationId: ConversationId, message: AssistantMessage, context: Context) => {
    const conversation = await harness.conversation(conversationId, context);
    if (!conversation) return undefined;
    const view = await conversation.context(context);
    for (let index = view.entries.length - 1; index >= 0; index -= 1) {
      const contributed = view.contributions[index] ?? [];
      if (contributed.some((candidate) => candidate.role === "assistant" && candidate.timestamp === message.timestamp)) {
        const entry = view.entries[index]!;
        return entry.id === view.head?.id ? undefined : { conversation, entry };
      }
    }
    return undefined;
  };

  const writeNotes = async (pending: Pending, context: Context): Promise<string> => {
    const { harness } = bound!;
    const agent = await (await harness.conversation(pending.conversationId, context))?.agent(context);
    const ref = agent?.model;
    const model = ref ? pending.models.getModel(ref.provider, ref.modelId) : undefined;
    if (!ref || !model) throw new Error("The conversation has no model to write handoff notes with.");
    const sessionId = (await harness.snapshot(ProviderDoc, pending.conversationId, context))?.sessionId;
    const ask: TextContent & { stella: { hidden: true } } = {
      type: "text",
      text: contextHandoffNotesRequest({ tokens: pending.tokens, threshold: pending.threshold, agent: pending.agent }),
      stella: { hidden: true },
    };
    return await askForNotes(
      pending.models,
      model,
      [...pending.prefix, { role: "user", content: [ask], timestamp: pending.cutoff.timestamp }],
      { sessionId, thinking: agent.thinkingLevel },
    );
  };

  const askForNotes = async (
    models: Models,
    model: NonNullable<ReturnType<Models["getModel"]>>,
    messages: Message[],
    { sessionId, thinking }: { sessionId: string | undefined; thinking: ModelThinkingLevel },
  ): Promise<string> => {
    const { settings } = bound!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Writing handoff notes timed out.")), NOTES_TIMEOUT_MS);
    try {
      const reply = await models.completeSimple(
        model,
        { messages },
        {
          ...settings.stream,
          signal: controller.signal,
          ...(sessionId ? { sessionId } : {}),
          ...(thinking === "off" ? {} : { reasoning: thinking }),
        },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        throw new Error(`Writing handoff notes failed: ${reply.errorMessage ?? reply.stopReason}`);
      }
      if (reply.content.some((part) => part.type === "toolCall")) throw new Error("The handoff notes reply called a tool.");
      const notes = replyText(reply).trim();
      if (notes.length < MIN_NOTES_CHARS) throw new Error(`The handoff notes reply was too short (${notes.length} characters).`);
      return notes.length > CONTEXT_HANDOFF_NOTES_MAX_CHARS
        ? `${notes.slice(0, CONTEXT_HANDOFF_NOTES_MAX_CHARS)}\n[… ${notes.length - CONTEXT_HANDOFF_NOTES_MAX_CHARS} characters left out …]`
        : notes;
    } finally {
      clearTimeout(timer);
    }
  };

  const handOff = async (pending: Pending, context: Context): Promise<void> => {
    const { harness } = bound!;
    const found = await entryOf(harness, pending.conversationId, pending.cutoff, context);
    if (!found) throw new Error("The handoff cutoff is no longer in the conversation's context.");
    const head = found.entry.id;
    const notes = await writeNotes(pending, context);
    const texts = await userTexts(harness, pending.conversationId, pending.runFirst, head, context);
    const text = contextHandoffText({
      notes,
      ...(pending.agent && texts.task ? { task: texts.task } : {}),
      turn: texts.turn,
      kept: true,
    });
    const submission = await found.conversation.submit(
      {
        type: "write",
        requestId: `stella-handoff:${head}`,
        entry: {
          kind: CompactionEntry.kind,
          head,
          model: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
          data: { reason: "threshold" },
        },
      },
      context,
    );
    const settled = await submission.wait(context);
    if (settled.status !== "done") {
      throw new Error(`The handoff boundary was not placed (${String((settled as { reason?: unknown }).reason ?? "stale")}).`);
    }
  };

  /** Writes new notes for a conversation whose notes were removed by an erase, from the messages that remain. */
  const rebuild = async (conversationId: ConversationId, models: Models, threshold: number, context: Context): Promise<void> => {
    const { harness } = bound!;
    const standing = async () => {
      const conversation = await harness.conversation(conversationId, context);
      const view = await conversation?.context(context);
      const kept = view?.entries.find((entry) => entry.id !== view.head?.id);
      return conversation && view?.head && kept && isStandInSummary(entryText(view.head))
        ? { conversation, marker: view.head.id, kept, notes: entryText(view.head), catchUp: startsCatchUp(view.head) }
        : undefined;
    };
    const before = await standing();
    if (!before) return;
    const through = standInThrough(before.notes) ?? "";
    if (!(await host.erasedSummary!.claim(through))) {
      rebuildOver.set(conversationId, through);
      return;
    }
    const maxChars = Math.floor(threshold * REBUILD_FRACTION) * 3;
    const earlier = await host.erasedSummary!.earlier(
      { entry: before.kept.id, seq: journalSeqOf(before.kept), at: before.kept.model?.[0]?.timestamp ?? Date.now() },
      maxChars,
    );
    const transcript = serializeEarlier(earlier);
    if (!transcript) {
      rebuildOver.set(conversationId, through);
      return;
    }
    const known = isErasedSummaryNotice(before.notes) ? "" : `[Your notes so far]: ${before.notes}\n\n`;
    const agent = await before.conversation.agent(context);
    const ref = agent.model;
    const model = ref ? models.getModel(ref.provider, ref.modelId) : undefined;
    if (!model) throw new Error("The conversation has no model to write its notes again with.");
    const sessionId = (await harness.snapshot(ProviderDoc, conversationId, context))?.sessionId;
    const notes = await askForNotes(
      models,
      model,
      [{ role: "user", content: [{ type: "text", text: erasedSummaryRequest(known + transcript.slice(-maxChars)) }], timestamp: Date.now() }],
      { sessionId, thinking: agent.thinkingLevel },
    );
    const now = await standing();
    if (now?.marker !== before.marker) return;
    const submission = await now.conversation.submit(
      {
        type: "write",
        requestId: `stella-erased-summary:${before.marker}`,
        entry: {
          kind: CompactionEntry.kind,
          head: now.kept.id,
          model: [{ role: "user", content: [{ type: "text", text: contextHandoffText({ notes, turn: [], kept: true }) }], timestamp: Date.now() }],
          data: { reason: "threshold", ...(now.catchUp ? { catchUp: true } : {}) },
        },
      },
      context,
    );
    const settled = await submission.wait(context);
    if (settled.status !== "done") {
      throw new Error(`The rewritten notes were not placed (${String((settled as { reason?: unknown }).reason ?? "stale")}).`);
    }
    await host.erasedSummary!.rebuilt();
  };
  const start = (conversationId: ConversationId, work: Promise<void>, failures = failedAt) => {
    const job = work
      .then(() => {
        failures.delete(conversationId);
      })
      .catch((error: unknown) => {
        failures.set(conversationId, Date.now());
        report(error);
      })
      .finally(() => {
        running.delete(conversationId);
      });
    running.set(conversationId, job);
  };

  const failedRecently = (failures: ReadonlyMap<ConversationId, number>, conversationId: ConversationId): boolean =>
    Date.now() - (failures.get(conversationId) ?? -Infinity) < RETRY_AFTER_FAILURE_MS;

  const trigger = hook(GenerationTask, {
    beforeRequest: async (request, api, context) => {
      if (!bound) return undefined;
      const conversationId = api.conversationId;
      if (running.has(conversationId)) return undefined;
      const messages = request.messages;
      if (isContextHandoffNotesRequest(textOf(messages.at(-1)))) return undefined;
      const sized = await sizing(api, messages, context);
      if (!sized) return undefined;
      // Over the threshold the conversation hands off as always, whatever became of its removed notes.
      if (sized.tokens < sized.threshold) {
        if (
          host.erasedSummary &&
          sized.boundary >= 0 &&
          isStandInSummary(textOf(messages[sized.boundary])) &&
          rebuildOver.get(conversationId) !== (standInThrough(textOf(messages[sized.boundary])) ?? "") &&
          !failedRecently(rebuildFailedAt, conversationId)
        ) {
          start(conversationId, rebuild(conversationId, api.models, sized.threshold, BACKGROUND_CONTEXT), rebuildFailedAt);
        }
        return undefined;
      }
      if (failedRecently(failedAt, conversationId)) return undefined;
      const cutoffAt = messages.findLastIndex((message) => message.role === "assistant");
      const since = sized.boundary + 1;
      if (cutoffAt < since) return undefined;
      let hasAssistant = false;
      let replacedTokens = 0;
      for (let idx = since; idx < cutoffAt; idx += 1) {
        const message = messages[idx]!;
        if (message.role === "assistant") hasAssistant = true;
        if ((message.role as string) !== "system") replacedTokens += estimateTokensCached(message);
      }
      if (!hasAssistant || replacedTokens < sized.threshold * MIN_PREFIX_FRACTION) return undefined;
      const role = await api.snapshot(StellaAgentDoc, conversationId, context);
      const runFirst = (await api.snapshot(LiveDoc, conversationId, context))?.run?.first;
      const agent = role !== undefined && role.agentType !== "orchestrator";
      const pending: Pending = {
        conversationId,
        cutoff: messages[cutoffAt] as AssistantMessage,
        prefix: messages.slice(0, cutoffAt),
        tokens: sized.tokens,
        threshold: sized.threshold,
        agent,
        ...(runFirst !== undefined ? { runFirst } : {}),
        models: api.models,
      };
      start(conversationId, handOff(pending, BACKGROUND_CONTEXT));
      return undefined;
    },
  });

  return {
    extension: defineExtension({
      name: STELLA_HANDOFF_EXTENSION,
      hooks: [trigger],
    }),
    bind: (harness, settings) => {
      bound = { harness, settings };
    },
  };
};
