import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AgentDoc, AssistantEntry, LiveDoc, type HookApi } from "@earendil-works/pi-durable";
import { CONTEXT_SIZE_DIAGNOSTIC, contextGaugeLine } from "@stella/contracts/context-handoff";

export const CLI_WINDOW_FLOOR = 10_000_000;
const ASSISTANT_SCAN = 40;

export const contextSizeOf = (message: AssistantMessage): { tokens: number; window?: number } | undefined => {
  const details = message.diagnostics?.findLast((diagnostic) => diagnostic.type === CONTEXT_SIZE_DIAGNOSTIC)?.details;
  const tokens = details?.tokens;
  if (typeof tokens !== "number" || !(tokens > 0)) return undefined;
  if (details?.stale === true) return undefined;
  const window = details?.window;
  return { tokens, ...(typeof window === "number" && window > 0 ? { window } : {}) };
};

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
