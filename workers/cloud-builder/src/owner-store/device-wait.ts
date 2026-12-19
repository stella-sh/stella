import type { OwnerContext, OwnerDbReader } from "./registry.js";

/** One timer per offline computer, shared by every agent message and report waiting for it. Connecting delivers them at
 *  once; the timer is only the safety net, and drops what expired meanwhile. */
export const DEVICE_WAIT_JOB = "agentThreads.deviceWait";
const DEVICE_WAIT_FIRST_MS = 10_000;
const DEVICE_WAIT_MAX_MS = 10 * 60_000;

export const deviceWaitJobId = (deviceId: string): string => `devwait:${deviceId}`;

export const deviceWaitDelay = (retries: number): number =>
  Math.min(DEVICE_WAIT_MAX_MS, DEVICE_WAIT_FIRST_MS * 2 ** Math.min(Math.max(0, retries), 10));

export const deviceWaitScheduled = (db: OwnerDbReader, deviceId: string): boolean =>
  db.one("SELECT 1 AS found FROM owner_jobs WHERE id = ?", deviceWaitJobId(deviceId)) !== null;

/** A wait already running keeps its time: what joins it late is not retried sooner. */
export const waitForDevice = (ctx: OwnerContext, deviceId: string): void => {
  if (deviceWaitScheduled(ctx.db, deviceId)) return;
  ctx.jobs.schedule(DEVICE_WAIT_JOB, ctx.now + deviceWaitDelay(0), { deviceId, waits: 0 }, { id: deviceWaitJobId(deviceId) });
};

/** The computer has a new id: what waits for the old one is looked at right away under the new one. */
export const moveDeviceWait = (ctx: OwnerContext, previousDeviceId: string, deviceId: string): void => {
  ctx.jobs.cancel(deviceWaitJobId(previousDeviceId));
  ctx.jobs.schedule(DEVICE_WAIT_JOB, ctx.now, { deviceId, waits: 0 }, { id: deviceWaitJobId(deviceId) });
};
