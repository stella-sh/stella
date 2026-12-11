import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AgentDoc, AssistantEntry, LiveDoc, type HookApi } from "@earendil-works/pi-durable";
import { CONTEXT_SIZE_DIAGNOSTIC, contextGaugeLine } from "@stella/contracts/context-handoff";

/** Model windows at or past this size are CLI engines' placeholders, not a real window. */
export const CLI_WINDOW_FLOOR = 10_000_000;
const ASSISTANT_SCAN = 40;

/** The context an answer was measured on, from the size a CLI engine reported with it. */
export const contextSizeOf = (message: AssistantMessage): { tokens: number; window?: number } | undefined => {
  const details = message.diagnostics?.findLast((diagnostic) => diagnostic.type === CONTEXT_SIZE_DIAGNOSTIC)?.details;
  const tokens = details?.tokens;
  if (typeof tokens !== "number" || !(tokens > 0)) return undefined;
  // Measured on a CLI session still holding context a newer boundary replaced: it says nothing about this one.
  if (details?.stale === true) return undefined;
  const window = details?.window;
  return { tokens, ...(typeof window === "number" && window > 0 ? { window } : {}) };
};

/**
 * The one line a task's tool result ends with: how full its context is, from the newest answer's measured size, and
 * how long the current run has gone on. It rides on the newest result, after everything cached, so the prompt prefix
 * never changes for it.
 */
export const contextGaugeOf = async (
  api: Pick<HookApi, "snapshot" | "models" | "conversationId" | "entries" | "entry" | "now">,
  context: Context,
): Promise<string | undefined> => {
  const [page, agentDoc, liveDoc] = await Promise.all([
    api.entries({ order: "descending" }, ASSISTANT_SCAN, undefined, context),
    api.snapshot(AgentDoc, api.conversationId, context),
    api.snapshot(LiveDoc, api.conversationId, context),
  ]);
  let answer: AssistantMessage | undefined;
  for (const entry of page.items) {
    if (entry.kind !== AssistantEntry.kind) continue;
    const message = entry.model?.[0];
    if (message?.role === "assistant") answer = message;
    break;
  }
  if (!answer) return undefined;
  const ref = agentDoc?.model;
  const modelWindow = ref ? api.models.getModel(ref.provider, ref.modelId)?.contextWindow : undefined;
  const measured = contextSizeOf(answer);
  const tokens = measured?.tokens ?? calculateContextTokens(answer.usage);
  const window =
    measured?.window ?? (typeof modelWindow === "number" && modelWindow > 0 && modelWindow < CLI_WINDOW_FLOOR ? modelWindow : undefined);
  const first = liveDoc?.run?.first;
  const started = first === undefined ? undefined : (await api.entry(first, context))?.model?.[0]?.timestamp;
  return contextGaugeLine({
    tokens,
    ...(window !== undefined ? { window } : {}),
    ...(typeof started === "number" && started > 0 ? { elapsedMs: api.now() - started } : {}),
  });
};
