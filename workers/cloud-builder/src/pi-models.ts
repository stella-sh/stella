import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Models,
} from "@earendil-works/pi-ai";
import { CLAUDE_CODE_PROVIDER_ID } from "@stella/agent/engine/claude-code";
import { restoreTranscript } from "@stella/agent/provider/request-route";
import { isDurableObjectResetFailure } from "./agent-failure-diagnostic.js";

const PREWARM_SANDBOX_TOOLS = new Set(["spawn_agent", "code"]);

type StreamArgs = Parameters<Models["streamSimple"]>;

/** The gateway's words for an account that has as many model calls going as it may have. */
const NO_PLACE = /too many model requests in flight|sending model requests too quickly/i;
const PLACE_WAIT_MS = 30 * 60_000;

/**
 * An agent the gateway has no place for waits and asks again. Pi's own three attempts are over in seconds, and with many
 * agents at work in several conversations a place can take minutes: the agent would fail for having company.
 */
const askingAgain = (
  model: StreamArgs[0],
  ask: () => AssistantMessageEventStream,
  options: StreamArgs[2],
  log: (event: string, fields: Record<string, unknown>) => void,
): AssistantMessageEventStream => {
  const out = createAssistantMessageEventStream();
  const signal = options?.signal;
  const from = Date.now();
  let started = false;
  void (async () => {
    for (let asked = 1; ; asked++) {
      let refused: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
      for await (const event of ask()) {
        if (event.type === "start") {
          if (started) continue;
          started = true;
        }
        if (
          event.type === "error" &&
          event.error.content.length === 0 &&
          NO_PLACE.test(event.error.errorMessage ?? "") &&
          Date.now() - from < PLACE_WAIT_MS &&
          !signal?.aborted
        ) {
          refused = event;
          break;
        }
        out.push(event);
      }
      if (!refused) return;
      if (asked === 1 || asked % 20 === 0) log("pi_waits_for_gateway_place", { asked, waitedMs: Date.now() - from });
      try {
        await scheduler.wait(Math.min(20_000, 2_000 * asked) * (0.5 + Math.random()), { signal: signal ?? undefined });
        await restoreTranscript(options);
      } catch (error) {
        out.push(
          signal?.aborted
            ? { type: "error", reason: "aborted", error: { ...refused.error, stopReason: "aborted" } }
            : { ...refused, error: { ...refused.error, errorMessage: error instanceof Error ? error.message : String(error) } },
        );
        return;
      }
    }
  })()
    .catch((error: unknown) => {
      const reason = signal?.aborted ? "aborted" : "error";
      out.push({
        type: "error",
        reason,
        error: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: reason,
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        },
      });
    })
    .finally(() => out.end());
  return out;
};

export const cloudPiModels = (
  models: Models,
  prewarm: () => void,
  waits: { isAgent: (sessionId: string | undefined) => boolean; log: (event: string, fields: Record<string, unknown>) => void },
): Models => {  // Pi retries only the failed generation or compaction at its durable checkpoint.
  // Claude Code can execute tools inside a provider request, unlike the model gateway.
  const gatewayResult = (message: AssistantMessage): AssistantMessage => {
    if (
      message.provider !== CLAUDE_CODE_PROVIDER_ID &&
      message.stopReason === "error" &&
      message.errorMessage &&
      isDurableObjectResetFailure(message.errorMessage)
    ) {
      return { ...message, errorMessage: `Model service temporarily unavailable: ${message.errorMessage}` };
    }
    return message;
  };
  return new Proxy(models, {
    get(target, key, receiver) {
      if (key === "completeSimple") {
        return async (...args: Parameters<typeof target.completeSimple>) => gatewayResult(await target.completeSimple(...args));
      }
      if (key === "streamSimple") {
        return (...args: Parameters<typeof target.streamSimple>) => {
          const inner = waits.isAgent(args[2]?.sessionId)
            ? askingAgain(args[0], () => target.streamSimple(...args), args[2], waits.log)
            : target.streamSimple(...args);
          const result = inner.result.bind(inner);
          inner.result = async () => gatewayResult(await result());
          const origIter = inner[Symbol.asyncIterator].bind(inner);
          (inner as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
            for await (const event of { [Symbol.asyncIterator]: origIter }) {
              if (event.type === "toolcall_start") {
                const partial = (event as { partial?: { content?: Array<{ type?: string; name?: string }> }; contentIndex?: number });
                const block = partial.partial?.content?.[partial.contentIndex ?? -1];
                const toolName = block?.type === "toolCall" ? block.name : undefined;
                if (toolName && PREWARM_SANDBOX_TOOLS.has(toolName)) prewarm();
              }
              yield event;
            }
          };
          return inner;
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};
