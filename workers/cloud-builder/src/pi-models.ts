import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { CLAUDE_CODE_PROVIDER_ID } from "@stella/agent/engine/claude-code";
import { isDurableObjectResetFailure } from "./agent-failure-diagnostic.js";

const PREWARM_SANDBOX_TOOLS = new Set(["spawn_agent", "code"]);

export const cloudPiModels = (models: Models, prewarm: () => void): Models => {
  // Pi retries only the failed generation or compaction at its durable checkpoint.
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
          const inner = target.streamSimple(...args);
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
