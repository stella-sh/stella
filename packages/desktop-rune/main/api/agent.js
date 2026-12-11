import { requireMatchingCloudConversationId } from "../cloud-conversation-mode.js";
import { waitForConnectedRunner } from "./runtime-availability.js";
import { subscribe } from "./define.js";
import { piChatEvents, runtimeAvailability } from "./events.js";
/** @typedef {import("@stella/contracts/pi-chat").PiChatRequest} PiChatRequest */
export const createAgentApi = (options) => {
    // The window and its API come up before the runtime runner exists (startup creates the runner
    // after first paint), so a request that lands first waits for it rather than failing.
    const connectedRunner = async (timeoutMs) => await waitForConnectedRunner(options.getStellaHostRunner, {
        timeoutMs,
        unavailableMessage: "Stella runtime not available",
        onRunnerChanged: options.onStellaHostRunnerChanged,
    });
    return {
        agent: {
            onAvailability: subscribe(runtimeAvailability),
            /** @type {(payload: { conversationId: string; threadId: string; message: string; metadata?: Record<string, unknown>; }) => { delivered: boolean } | Promise<{ delivered: boolean }>} */
            sendInput: async (payload) => {
                const conversationId = requireMatchingCloudConversationId(payload?.conversationId, options.uiState?.conversationId);
                const stellaHostRunner = await connectedRunner(5_000);
                return await stellaHostRunner.sendAgentInput({
                    ...payload,
                    conversationId,
                });
            },
        },
        piChat: {
            onEvents: subscribe(piChatEvents),
            /** @type {(request: PiChatRequest) => unknown | Promise<unknown>} */
            request: async (request) => {
                const op = request?.op;
                const conversationId = op === "submit" || op === "abort" || op === "move"
                    ? requireMatchingCloudConversationId(request?.conversationId, options.uiState?.conversationId)
                    : typeof request?.conversationId === "string"
                        ? request.conversationId.trim()
                        : "";
                if (!conversationId) {
                    throw new Error("conversationId is required.");
                }
                const stellaHostRunner = await connectedRunner(op === "submit" ? 30_000 : 5_000);
                return await stellaHostRunner.piChat({ ...request, conversationId });
            },
        },
    };
};
