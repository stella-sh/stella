import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionEntry, type ContextView, type Conversation, type Harness } from "@earendil-works/pi-durable";
import { contextHandoffThreshold, isContextHandoffText } from "@stella/contracts/context-handoff";
import { CATCH_UP_NOTICE, standInSummary } from "@stella/contracts/erased-summary";
import { journalSeqOf } from "./journal-sync.ts";

const HEADROOM = 0.8;
const REPLY_RESERVE_TOKENS = 16_384;
const PREVIOUS_MODEL_ATTEMPTS = 2;
const NEXT_MODEL_ATTEMPTS = 2;

export const TRUNCATED_CONTEXT_NOTICE =
  "Older context before this point was dropped without a summary: the conversation moved to a model whose context window could not hold it, and summarizing it failed. Only the recent part follows. Search the conversation's history for anything earlier.";

const PI_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:";

const BOUNDARY_PREFIX_MAX_CHARS = Math.max(PI_SUMMARY_PREFIX.length, TRUNCATED_CONTEXT_NOTICE.length, 256) + 32;
const frozenBoundaryCache = new WeakMap<Message, boolean>();

const leadingUserText = (content: string | readonly { type: string; text?: string }[]): string => {
  if (typeof content === "string") return content.slice(0, BOUNDARY_PREFIX_MAX_CHARS);
  let out = "";
  for (let i = 0; i < content.length && out.length < BOUNDARY_PREFIX_MAX_CHARS; i += 1) {
    const part = content[i]!;
    if (part.type === "text" && part.text) {
      const remaining = BOUNDARY_PREFIX_MAX_CHARS - out.length;
      out += part.text.length > remaining ? part.text.slice(0, remaining) : part.text;
    }
  }
  return out;
};

export const isPiCompactionBoundary = (message: Message): boolean => {
  if (message.role !== "user") return false;
  const cached = frozenBoundaryCache.get(message);
  if (cached !== undefined) return cached;
  const text = leadingUserText(message.content as string | readonly { type: string; text?: string }[]);
  const hit = text.startsWith(PI_SUMMARY_PREFIX) || text.startsWith(TRUNCATED_CONTEXT_NOTICE) || isContextHandoffText(text);
  if (Object.isFrozen(message)) frozenBoundaryCache.set(message, hit);
  return hit;
};

export type HandoverFit = {
  fit: "fits" | "compacted" | "truncated";
  window: number;
  budget: number;
  tokens: number;
  attempts: number;
  /** The conversation was already moved to its next model, because the previous one couldn't write the summary. */
  adopted?: true;
};

const contextTokens = (messages: readonly Message[]): number =>
  messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

export const handoverBudget = (window: number): number => Math.max(0, Math.floor(window * HEADROOM) - REPLY_RESERVE_TOKENS);

const compactionInstructions = (budget: number) =>
  `The conversation is moving to a model whose context window is smaller. Keep the summary well under ${Math.floor(budget / 2)} tokens, and keep every fact, decision, name, path, number and open task the work still needs.`;

const truncationHead = (view: ContextView, budget: number): number | undefined => {
  const start = view.head === undefined ? 0 : 1;
  const opensTurn = (index: number) => view.contributions[index]?.[0]?.role === "user";
  let kept = 0;
  let head: number | undefined;
  let last: number | undefined;
  for (let index = view.entries.length - 1; index >= start; index -= 1) {
    if (last === undefined && opensTurn(index)) last = index;
    kept += contextTokens(view.contributions[index] ?? []);
    if (kept > budget) break;
    if (opensTurn(index)) head = index;
  }
  return head ?? last;
};

/**
 * Make a conversation fit its next model's window. The summary is written by the model the conversation runs on. The
 * previous one often can't: the cloud registers only the turn's own models, a model can be retired, and an account can
 * be out of usage, which is why people switch. Then `adopt` moves the conversation to the next model, and that one
 * writes the summary.
 */
export async function fitForHandover(args: {
  harness: Harness;
  conversation: Conversation;
  window: number;
  context: Context;
  adopt: () => Promise<unknown>;
  report: (error: unknown) => void;
  compacting?: (fit: Omit<HandoverFit, "fit" | "attempts">) => void;
}): Promise<HandoverFit> {
  const { harness, conversation, window, context } = args;
  const budget = handoverBudget(window);
  let tokens = 0;
  const fits = async () => {
    tokens = contextTokens((await conversation.context(context)).messages);
    return tokens <= budget;
  };
  if (!(window > 0) || (await fits())) return { fit: "fits", window, budget, tokens, attempts: 0 };
  args.compacting?.({ window, budget, tokens });
  let adopted = false;
  let attempts = 0;
  let left = PREVIOUS_MODEL_ATTEMPTS;
  const reached = () => ({ window, budget, tokens, attempts, ...(adopted ? { adopted: true as const } : {}) });
  while (left > 0) {
    left -= 1;
    attempts += 1;
    try {
      const task = await conversation.compact(compactionInstructions(budget), context);
      const settled = await harness.waitForTask(task, context);
      const outcome = settled.state.outcome;
      if (outcome.status === "completed" && outcome.result.submissionId !== undefined) {
        await (await harness.submission(outcome.result.submissionId, context))?.wait(context);
      }
      if (outcome.status === "completed" && (outcome.result.entryId !== undefined || outcome.result.submissionId !== undefined)) {
        if (await fits()) return { fit: "compacted", ...reached() };
      } else if (outcome.status === "failed") {
        const unavailable = (outcome.error.detail as { reason?: unknown } | undefined)?.reason === "no_model";
        if (unavailable) left = 0;
        if (!unavailable || adopted) {
          args.report(new Error(`Handover compaction failed (attempt ${attempts}): ${outcome.error.message}`));
        }
      }
    } catch (error) {
      if (context.abortSignal?.aborted) throw error;
      args.report(error);
    }
    if (left > 0 || adopted) continue;
    try {
      await args.adopt();
      adopted = true;
      left = NEXT_MODEL_ATTEMPTS;
    } catch (error) {
      if (context.abortSignal?.aborted) throw error;
      args.report(error);
    }
  }
  const view = await conversation.context(context);
  const head = truncationHead(view, budget);
  const entry = head === undefined ? undefined : view.entries[head];
  if (entry === undefined) return { fit: "fits", ...reached() };
  const submission = await conversation.submit(
    {
      type: "write",
      requestId: `handover-truncation:${entry.id}:${window}`,
      entry: {
        kind: CompactionEntry.kind,
        head: entry.id,
        model: [{ role: "user", content: [{ type: "text", text: TRUNCATED_CONTEXT_NOTICE }], timestamp: Date.now() }],
        data: { reason: "threshold", truncated: true },
      },
    },
    context,
  );
  await submission.wait(context);
  await fits();
  return { fit: "truncated", ...reached() };
}

/** Hex, ids and logs take about 1.6 characters a token, where the estimate counts 4. */
const DENSEST = 2.5;
const densestTokens = (messages: readonly Message[]): number => contextTokens(messages) * DENSEST;
const SMALLEST_WINDOW = 128_000;

/** Where the newest messages that fit start: at a user's message, or inside a turn that is too long by itself. */
const newestThatFit = (view: ContextView, budget: number): number | undefined => {
  let kept = 0;
  let turn: number | undefined;
  let reply: number | undefined;
  for (let index = view.entries.length - 1; index >= (view.head === undefined ? 0 : 1); index -= 1) {
    kept += densestTokens(view.contributions[index] ?? []);
    if (kept > budget) break;
    const role = view.contributions[index]?.[0]?.role;
    if (role === "user") turn = index;
    if (role === "assistant") reply = index;
  }
  return turn ?? reply;
};

/**
 * What computers said since the last turn here can be any size: an erased conversation never takes their summaries, and
 * another one's may not have arrived. An erased one starts from the newest messages that surely fit as soon as it could
 * pass the point where it hands off; any other only when it can't fit the window. The stand-in before those messages is
 * then written up as notes.
 */
export async function capCatchUp(args: {
  conversation: Conversation;
  erased: boolean;
  /** The last message that was here before this catch-up. */
  after: number;
  window: number;
  context: Context;
}): Promise<{ through: number; tokens: number } | undefined> {
  const { conversation, after, context, erased } = args;
  const view = await conversation.context(context);
  const caughtUp = (index: number) => (journalSeqOf(view.entries[index]) ?? -1) > after;
  const sizeOf = (pick: (index: number) => boolean, size: typeof contextTokens) =>
    view.entries.reduce((sum, _, index) => sum + (pick(index) ? size(view.contributions[index] ?? []) : 0), 0);
  const threshold = contextHandoffThreshold(args.window) ?? contextHandoffThreshold(SMALLEST_WINDOW)!;
  const added = sizeOf(caughtUp, erased ? densestTokens : contextTokens);
  const tokens = added + sizeOf((index) => !caughtUp(index), contextTokens);
  if (erased ? added <= threshold / 4 || tokens <= threshold : added === 0 || !(args.window > 0) || tokens <= args.window - REPLY_RESERVE_TOKENS) {
    return undefined;
  }
  const head = newestThatFit(view, threshold / 2);
  const entry = head === undefined ? undefined : view.entries[head];
  const through = view.entries.slice(0, head).reduce((last, dropped) => Math.max(last, journalSeqOf(dropped) ?? -1), after);
  if (through < 0) return undefined;
  const standing = view.head?.model?.[0];
  const current = standing && isPiCompactionBoundary(standing) ? leadingText(standing) : erased ? undefined : CATCH_UP_NOTICE;
  const submission = await conversation.submit(
    {
      type: "write",
      requestId: `catch-up-start:${through}`,
      entry: {
        kind: CompactionEntry.kind,
        head: entry?.id ?? "self",
        model: [{ role: "user", content: [{ type: "text", text: standInSummary(current, through) }], timestamp: Date.now() }],
        data: { reason: "threshold", truncated: true, catchUp: true },
      },
    },
    context,
  );
  await submission.wait(context);
  return { through, tokens: Math.round(tokens) };
}

const leadingText = (message: Message): string =>
  typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
