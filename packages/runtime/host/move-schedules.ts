import { BackendRequestError } from "@stella/contracts/backend/client";
import { serverNow } from "@stella/contracts/server-clock";
import type { LocalSchedulerService } from "../kernel/local-scheduler-service.js";
import type { CloudSchedules } from "./cloud-schedules.js";

/** The account knows a request again for seven days. After that, only its list says whether it was made. */
const REQUEST_KNOWN_MS = 6 * 24 * 60 * 60_000;
/** The account said no, so it has nothing. After any other error it may. */
const SAID_NO = new Set<string>(["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "RATE_LIMITED"]);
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
  account: string,
  refused: Set<string>,
  stillThere: () => boolean,
): Promise<void> => {
  if (!stillThere()) return;
  const jobIds = scheduler.followCopiedChats(copied, account).filter((id) => !refused.has(id));
  if (jobIds.length === 0) return;
  // Before any is made: one made without it would keep this zone for good.
  await cloud.reportZone();
  for (const jobId of jobIds) {
    if (!stillThere()) return;
    const started = scheduler.startMove(jobId, (job) => cloud.moveArgs(job, job.move!.to));
    if (!started) continue;
    const { asked, again, updatedAt } = started;
    const sentAt = serverNow();
    try {
      const known =
        again && Date.now() - asked.atMs > REQUEST_KNOWN_MS
          ? (await cloud.list()).find((job) => job.conversationId === asked.args.conversationId && job.name === asked.args.description && job.createdAt >= asked.atMs - 60_000)
          : undefined;
      if (!stillThere()) return;
      const made = known ?? (await cloud.move(asked.args));
      if (!stillThere()) return;
      if (!scheduler.endMove(jobId, { made: made.createdAt < sentAt - CLOCK_SLACK_MS ? "before" : "now", again, updatedAt })) await cloud.remove(made.id);
    } catch (error) {
      if (!stillThere()) return;
      if (error instanceof BackendRequestError && error.code === "CONFLICT") {
        // Known, though it reads otherwise by now: the account's time zone has changed since.
        scheduler.endMove(jobId, { made: "before", again, updatedAt });
        continue;
      }
      const saidNo = error instanceof BackendRequestError && SAID_NO.has(error.code);
      if (saidNo) refused.add(jobId);
      scheduler.endMove(jobId, saidNo ? "refused" : "unknown");
      console.warn("[schedules] the account didn't take a schedule of this computer; it goes on here.", error);
      // One that fails doesn't hold up the others. This throws, and ends it, when the account can't be reached at all.
      if (!saidNo) await cloud.reportZone();
    }
  }
};