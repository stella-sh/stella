import { waitForConnectedRunner } from "./runtime-availability.js";
import { subscribe } from "./define.js";
import { scheduleUpdated } from "./events.js";
/** @typedef {import("@stella/contracts").LocalCronJobRecord} LocalCronJobRecord */
/** @typedef {import("@stella/contracts").LocalCronJobUpdatePatch} LocalCronJobUpdatePatch */
/** @typedef {import("@stella/contracts").LocalHeartbeatConfigRecord} LocalHeartbeatConfigRecord */
/** @typedef {import("@stella/contracts").LocalHeartbeatUpsertInput} LocalHeartbeatUpsertInput */
/** @typedef {import("@stella/contracts").ScheduledConversationEvent} ScheduledConversationEvent */
export const createScheduleApi = (options) => {
    const waitForRunner = (timeoutMs = 10_000) => waitForConnectedRunner(options.getStellaHostRunner, {
        timeoutMs,
        unavailableMessage: "Runtime not available.",
        onRunnerChanged: options.onStellaHostRunnerChanged,
    });
    return {
        schedule: {
            onUpdated: subscribe(scheduleUpdated),
            /** @type {() => LocalCronJobRecord[] | Promise<LocalCronJobRecord[]>} */
            listCronJobs: async () => {
                return await (await waitForRunner()).listCronJobs();
            },
            /** @type {() => LocalHeartbeatConfigRecord[] | Promise<LocalHeartbeatConfigRecord[]>} */
            listHeartbeats: async () => {
                return await (await waitForRunner()).listHeartbeats();
            },
            /** @type {(payload: { conversationId: string; maxItems?: number }) => ScheduledConversationEvent[] | Promise<ScheduledConversationEvent[]>} */
            listConversationEvents: async (payload) => {
                const conversationId = typeof payload?.conversationId === "string"
                    ? payload.conversationId.trim()
                    : "";
                if (!conversationId) {
                    return [];
                }
                const maxItems = Number(payload?.maxItems);
                return await (await waitForRunner()).listConversationEvents({
                    conversationId,
                    maxItems: Number.isFinite(maxItems) ? maxItems : undefined,
                });
            },
            /** @type {(payload: { jobId: string }) => unknown | Promise<unknown>} */
            runCronJob: async (payload) => {
                const jobId = typeof payload?.jobId === "string" ? payload.jobId.trim() : "";
                if (!jobId)
                    return null;
                return await (await waitForRunner()).runCronJob(jobId);
            },
            /** @type {(payload: { jobId: string }) => boolean | Promise<boolean>} */
            removeCronJob: async (payload) => {
                const jobId = typeof payload?.jobId === "string" ? payload.jobId.trim() : "";
                if (!jobId)
                    return false;
                return await (await waitForRunner()).removeCronJob(jobId);
            },
            /** @type {(payload: { jobId: string; patch: LocalCronJobUpdatePatch }) => LocalCronJobRecord | null | Promise<LocalCronJobRecord | null>} */
            updateCronJob: async (payload) => {
                const jobId = typeof payload?.jobId === "string" ? payload.jobId.trim() : "";
                if (!jobId || !payload?.patch || typeof payload.patch !== "object") {
                    return null;
                }
                return await (await waitForRunner()).updateCronJob(jobId, payload.patch);
            },
            /** @type {(payload: LocalHeartbeatUpsertInput) => LocalHeartbeatConfigRecord | Promise<LocalHeartbeatConfigRecord>} */
            upsertHeartbeat: async (payload) => {
                return await (await waitForRunner()).upsertHeartbeat(payload);
            },
            /** @type {(payload: { conversationId: string }) => unknown | Promise<unknown>} */
            runHeartbeat: async (payload) => {
                const conversationId = typeof payload?.conversationId === "string"
                    ? payload.conversationId.trim()
                    : "";
                if (!conversationId)
                    return null;
                return await (await waitForRunner()).runHeartbeat(conversationId);
            },
        },
    };
};
