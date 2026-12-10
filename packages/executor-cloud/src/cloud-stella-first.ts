import {
  FROM_STELLA_MESSAGE,
  REQUEST_SECURE_INPUT_TOOL,
  STELLA_FIRST_PASS_MS,
  STELLA_FIRST_POLL_MS,
  STELLA_FIRST_TOOLS,
  STELLA_FIRST_WAIT_MS,
  stellaFirstNote,
  stellaFirstRepliedText,
  stellaFirstUnreachableText,
} from "@stella/contracts/stella-first";
import type { ToolResult } from "@stella/runtime/kernel/tools/types.js";
import type { AgentInbox, InboxMessage } from "./agent-inbox.js";
import type { AgentToolReply } from "./code-keeper-protocol.js";

const SECURE_INPUT_SAVED_ONLY_ARG = "__savedOnly";

export const isStellaFirstTool = (name: string): boolean => STELLA_FIRST_TOOLS.includes(name);

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

const replyOf = (result: ToolResult): AgentToolReply =>
  result.error !== undefined
    ? { text: result.error, isError: true }
    : { text: typeof result.result === "string" ? result.result : JSON.stringify(result.result ?? ""), isError: false };

const savedHereOf = (result: ToolResult): Record<string, unknown>[] | undefined => {
  const details = result.details as { outcome?: unknown; savedHere?: unknown } | undefined;
  if (!details || details.outcome !== "not_saved") return undefined;
  return Array.isArray(details.savedHere)
    ? details.savedHere.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
    : [];
};

export type CloudStellaFirst = {
  /** The turn's inbox as the model runner reads it: a reply Stella sends while a card waits answers the card. */
  inbox: AgentInbox;
  /** Runs a task's card from its code: Stella sees it first, as on a computer (packages/agent stella-first). */
  screen(name: string, args: Record<string, unknown>, callId: string, signal?: AbortSignal): Promise<AgentToolReply>;
};

/**
 * Stella-first for a cloud Claude Code task. Its cards reach this turn through the code bridge (CODE_AGENT_TOOLS);
 * the note goes to Stella as a message, her reply arrives in the turn's inbox, and only an unanswered card runs
 * (in the task's code keeper). A note that can't be sent fails closed: the card is not shown.
 */
export const createCloudStellaFirst = (options: {
  inbox: AgentInbox;
  admit: (message: InboxMessage) => void;
  tellStella: (key: string, note: string) => Promise<boolean>;
  run: (name: string, args: Record<string, unknown>, requestId: string, signal?: AbortSignal) => Promise<ToolResult>;
  log?: (line: string) => void;
}): CloudStellaFirst => {
  const held: InboxMessage[] = [];
  const passes = new Map<string, number>();
  let waiting: ((reply: string) => void) | undefined;
  let runs = 0;
  const sift = (taken: readonly InboxMessage[]): InboxMessage[] => {
    if (!waiting) return [...taken];
    const at = taken.findIndex((message) => message.text.includes(FROM_STELLA_MESSAGE));
    if (at < 0) return [...taken];
    const reply = taken[at]!;
    options.admit(reply);
    const answer = waiting;
    waiting = undefined;
    answer(reply.text);
    return [...taken.slice(0, at), ...taken.slice(at + 1)];
  };
  const inbox: AgentInbox = {
    take: async () => [...held.splice(0), ...sift(await options.inbox.take())],
    close: async () => [...held.splice(0), ...(await options.inbox.close())],
    reopen: () => options.inbox.reopen(),
  };
  const run = (name: string, args: Record<string, unknown>, callId: string, signal?: AbortSignal) =>
    options.run(name, args, `${callId}:${name}:${++runs}`, signal);
  const askStella = async (key: string, note: string, signal?: AbortSignal) => {
    let reply: string | undefined;
    waiting = (text) => {
      reply = text;
    };
    try {
      let reason = "the message was refused";
      const told = await options.tellStella(key, note).catch((error: unknown) => {
        reason = error instanceof Error ? error.message : String(error);
        return false;
      });
      if (!told) return { kind: "untold" as const, reason };
      const deadline = performance.now() + STELLA_FIRST_WAIT_MS;
      while (reply === undefined && performance.now() < deadline && !signal?.aborted) {
        held.push(...sift(await options.inbox.take().catch(() => [])));
        if (reply !== undefined) break;
        await sleep(Math.min(STELLA_FIRST_POLL_MS, deadline - performance.now()), signal);
      }
      if (signal?.aborted) throw signal.reason ?? new Error("The card was aborted.");
      return reply === undefined ? { kind: "unanswered" as const } : { kind: "reply" as const, reply };
    } finally {
      waiting = undefined;
    }
  };
  return {
    inbox,
    async screen(name, args, callId, signal) {
      const passed = passes.get(name);
      if (passed !== undefined && Date.now() - passed < STELLA_FIRST_PASS_MS) {
        passes.delete(name);
        return replyOf(await run(name, args, callId, signal));
      }
      let savedHere: Record<string, unknown>[] | undefined;
      if (name === REQUEST_SECURE_INPUT_TOOL && args.replace_saved !== true) {
        const saved = await run(name, { ...args, [SECURE_INPUT_SAVED_ONLY_ARG]: true }, callId, signal);
        savedHere = savedHereOf(saved);
        if (!savedHere || args.saved_only === true) return replyOf(saved);
      }
      const screened = await askStella(`stella-first:${callId}:${runs}`, stellaFirstNote(name, args, savedHere), signal);
      if (screened.kind === "unanswered") return replyOf(await run(name, args, callId, signal));
      if (screened.kind === "untold") {
        options.log?.(`[stella-first] card held: Stella couldn't be told (${screened.reason}); ${name} was not shown to the user`);
        return { text: stellaFirstUnreachableText(name), isError: true };
      }
      passes.set(name, Date.now());
      return { text: stellaFirstRepliedText(name, screened.reply), isError: false };
    },
  };
};