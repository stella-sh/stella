import { BackendRequestError } from "@stella/contracts/backend/client";
import { serverNow } from "@stella/contracts/server-clock";
import type { LocalSchedulerService } from "../kernel/local-scheduler-service.js";
import type { CloudSchedules } from "./cloud-schedules.js";

/** The account knows a request again for seven days. After that, only its list says whether it was made. */
const REQUEST_KNOWN_MS = 6 * 24 * 60 * 60_000;
/** Between the account's clock and this computer's idea of it. */
const CLOCK_SLACK_MS = 2_000;

/**
 * Hands the schedules of chats that were copied to the account over to it, one by one: noted here, made there, and only
 * then removed here. Stopped in between, the same request is sent again at the next start and finds what it made.
 * `refused` keeps those the account turned down, so each is asked for once per start.
 */
export const moveSchedules = async (
  scheduler: LocalSchedulerService,
  cloud: CloudSchedules,
  copied: Record<string, string>,
  refused: Set<string>,
  stillThere: () => boolean,
): Promise<void> => {
  for (const jobId of scheduler.followCopiedChats(copied)) {
    if (!stillThere()) return;
    if (refused.has(jobId)) continue;
    const started = scheduler.startMove(jobId, (job) => cloud.moveArgs(job, job.move!.to));
    if (!started) continue;
    const { asked, again, updatedAt } = started;
    const sentAt = serverNow();
    try {
      const known =
        again && Date.now() - asked.atMs > REQUEST_KNOWN_MS
          ? (await cloud.list()).find((job) => job.conversationId === asked.args.conversationId && job.name === asked.args.description && job.createdAt >= asked.atMs - 60_000)
          : undefined;
      const made = known ?? (await cloud.move(asked.args));
      if (!scheduler.endMove(jobId, { made: made.createdAt < sentAt - CLOCK_SLACK_MS ? "before" : "now", again, updatedAt })) await cloud.remove(made.id);
    } catch (error) {
      if (error instanceof BackendRequestError && error.code === "CONFLICT") {
        // Known, though it reads otherwise by now: the account's time zone has changed since.
        scheduler.endMove(jobId, { made: "before", again, updatedAt });
      } else if (error instanceof BackendRequestError && error.code === "BAD_REQUEST") {
        refused.add(jobId);
        scheduler.endMove(jobId, "refused");
      } else {
        scheduler.endMove(jobId, "unknown");
        console.warn("[schedules] the account didn't answer for a schedule of this computer; it goes on here.", error);
        return;
      }
    }
  }
};