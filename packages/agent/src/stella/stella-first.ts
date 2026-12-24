import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type ToolExecutionApi, type ToolRegistration, type Tx, type Wrap, wrapTool } from "@earendil-works/pi-durable";
import { savedAgeMs } from "@stella/contracts/server-clock";
import {
  FROM_STELLA_MESSAGE,
  REQUEST_SECURE_INPUT_TOOL,
  STELLA_FIRST_PASS_MS,
  STELLA_FIRST_POLL_MS,
  STELLA_FIRST_TOOLS,
  goesStraightToUser,
  STELLA_FIRST_WAIT_MS,
  stellaFirstNote,
  stellaFirstRepliedText,
  stellaFirstUnreachableText,
} from "@stella/contracts/stella-first";
import type { SavedValuesElsewhere } from "@stella/contracts/user-ask";
import { StellaAgentDoc } from "./agent-doc.ts";

export { STELLA_FIRST_TOOLS };

const SECURE_INPUT_SAVED_ONLY_ARG = "__savedOnly";

export type StellaFirstHost = {
  tellStella(api: ToolExecutionApi, key: string, message: string, context: Context): Promise<boolean>;
  /** Whether the user already has this very card of the task, so asking again goes on with it (a cloud task's restart). */
  cardIsOpen?(threadId: string, tool: string, args: Record<string, unknown>): Promise<boolean>;
};

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object") : [];

const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

export const takeStellaReply = async (tx: Tx, conversationId: ConversationId, message: string): Promise<boolean> => {
  if (!message.includes(FROM_STELLA_MESSAGE)) return false;
  const role = await tx.doc(StellaAgentDoc, conversationId);
  if (!role.askingStella || role.askingStella.reply !== undefined) return false;
  role.askingStella.reply = message;
  return true;
};

export const answersAsk = async (api: ToolExecutionApi, conversationId: ConversationId, message: string, context: Context): Promise<boolean> => {
  if (!message.includes(FROM_STELLA_MESSAGE)) return false;
  const asking = (await api.snapshot(StellaAgentDoc, conversationId, context))?.askingStella;
  return !!asking && asking.reply === undefined;
};

const setAsking = (api: ToolExecutionApi, key: string | undefined, context: Context) =>
  api.commit(async (tx) => {
    const role = await tx.doc(StellaAgentDoc, api.conversationId);
    if (key) role.askingStella = { key };
    else delete role.askingStella;
    return undefined;
  }, context);

type NotSaved = { savedHere: Record<string, unknown>[]; elsewhere?: SavedValuesElsewhere };

const notSaved = (result: Awaited<ReturnType<ToolRegistration["execute"]>>): NotSaved | undefined => {
  const details = (result as { details?: unknown } | undefined)?.details;
  if (!details || typeof details !== "object" || (details as { outcome?: unknown }).outcome !== "not_saved") return undefined;
  const { savedHere, elsewhere } = details as { savedHere?: unknown; elsewhere?: SavedValuesElsewhere };
  return { savedHere: list(savedHere), ...(elsewhere ? { elsewhere } : {}) };
};

const markPass = (api: ToolExecutionApi, tool: string | undefined, context: Context) =>
  api.commit(async (tx) => {
    const role = await tx.doc(StellaAgentDoc, api.conversationId);
    if (tool) role.stellaReplied = { tool, at: Date.now() };
    else delete role.stellaReplied;
    return undefined;
  }, context);

type Screened = { kind: "reply"; reply: string } | { kind: "unanswered" } | { kind: "untold"; reason: string };

const askStella = async (
  host: StellaFirstHost,
  tool: string,
  args: Record<string, unknown>,
  api: ToolExecutionApi,
  context: Context,
  missed?: NotSaved,
): Promise<Screened> => {
  const key = `stella-first:${String(api.conversationId)}:${String(api.taskId)}`;
  await setAsking(api, key, context);
  try {
    let reason = "no route to Stella";
    const told = await host.tellStella(api, key, stellaFirstNote(tool, args, missed?.savedHere, missed?.elsewhere), context).catch((error: unknown) => {
      reason = error instanceof Error ? error.message : String(error);
      return false;
    });
    if (!told) return { kind: "untold", reason };
    const signal = context.abortSignal;
    const deadline = performance.now() + STELLA_FIRST_WAIT_MS;
    while (performance.now() < deadline && !signal?.aborted) {
      await sleep(Math.min(STELLA_FIRST_POLL_MS, deadline - performance.now()), signal);
      const reply = (await api.snapshot(StellaAgentDoc, api.conversationId, context))?.askingStella?.reply;
      if (reply !== undefined) return { kind: "reply", reply };
    }
    if (signal?.aborted) throw signal.reason ?? new Error(`Tool ${tool} was aborted`);
    return { kind: "unanswered" };
  } finally {
    await setAsking(api, undefined, context).catch(() => undefined);
  }
};

/**
 * Every card a task shows the user goes to Stella first, however the task reached the tool: a flat call, or a
 * nested one from its `code` cells (bridged here by CODE_AGENT_TOOLS). When Stella can't be told, the card fails
 * closed: it is not shown, the task is told to take the question to its starter, and the miss is logged.
 */
export const stellaFirstWraps = (host: StellaFirstHost): Wrap[] =>
  STELLA_FIRST_TOOLS.map((name) =>
    wrapTool({ name } as ToolRegistration, (tool) => ({
      ...tool,
      async execute(args, api, context) {
        const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
        if (!role || role.agentType === "orchestrator" || !role.threadId) return await tool.execute(args, api, context);
        const input = (args ?? {}) as Record<string, unknown>;
        if (goesStraightToUser(name, input)) return await tool.execute(args, api, context);
        if (host.cardIsOpen && input.saved_only !== true && (await host.cardIsOpen(role.threadId, name, input).catch(() => false))) {
          return await tool.execute(args, api, context);
        }
        const replied = role.stellaReplied;
        if (replied?.tool === name && savedAgeMs(replied.at) < STELLA_FIRST_PASS_MS) {
          await markPass(api, undefined, context);
          return await tool.execute(args, api, context);
        }
        let missed: NotSaved | undefined;
        if (name === REQUEST_SECURE_INPUT_TOOL && input.replace_saved !== true) {
          const saved = await tool.execute({ ...input, [SECURE_INPUT_SAVED_ONLY_ARG]: true }, api, context);
          missed = notSaved(saved);
          if (!missed) return saved;
          if (input.saved_only === true) return saved;
        }
        const screened = await askStella(host, name, input, api, context, missed);
        if (screened.kind === "unanswered") return await tool.execute(args, api, context);
        if (screened.kind === "untold") {
          console.warn(
            `[stella-first] card held: Stella couldn't be told (${screened.reason}); ${name} from task ${role.threadId} was not shown to the user`,
          );
          return { output: [{ type: "text", text: stellaFirstUnreachableText(name) }], isError: true };
        }
        await markPass(api, name, context);
        return { output: [{ type: "text", text: stellaFirstRepliedText(name, screened.reply) }] };
      },
    })),
  );