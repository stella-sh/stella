import { createHash, randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import type { BackendClient } from "@stella/contracts/backend/client";
import { deviceTimeZone } from "@stella/contracts/schedule-zone";
import type { ScheduleCalls, ScheduleRow } from "@stella/contracts/backend/schedules";
import {
  cloudEventSourceOf,
  cronJobOfScheduleRow as toCronJob,
  scheduleKindOf as kindFor,
  schedulePromptOf as promptFor,
  scheduleUpdateArgsOf,
  scheduleWatchFieldsOf as watchFields,
} from "@stella/contracts/schedule-records";
import type {
  LocalCronJobCreateInput,
  LocalCronJobRecord,
  LocalCronJobUpdatePatch,
} from "@stella/contracts/scheduling";

export const isCloudScheduleId = (id: string): boolean => id.startsWith("sch-");

export const isCloudSchedulePayload = (
  payload: LocalCronJobCreateInput["payload"],
): boolean =>
  payload.kind === "notify" ||
  payload.kind === "task" ||
  (payload.kind === "watch" &&
    !payload.scriptPath &&
    (Boolean(payload.script) || cloudEventSourceOf(payload) !== undefined));

const LIST_TIMEOUT_MS = 15_000;
const MOVE_TIMEOUT_MS = 20_000;

const requestIdFor = (...parts: unknown[]): string =>
  `desk-${createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 40)}`;

const readSchedules = async (client: BackendClient): Promise<ScheduleRow[]> => {
  let unsubscribe: (() => void) | undefined;
  try {
    return await Effect.runPromise(
      Effect.callback<ScheduleRow[], Error>((resume) => {
        unsubscribe = client.watch(
          "schedules.list",
          {},
          (rows) => resume(Effect.succeed(rows)),
          (error) => resume(Effect.fail(error)),
        );
      }).pipe(
        Effect.timeoutOrElse({
          duration: LIST_TIMEOUT_MS,
          orElse: () => Effect.fail(new Error("Schedules took too long to load.")),
        }),
      ),
    );
  } finally {
    unsubscribe?.();
  }
};

const sampleFoundOf = (
  row: { check?: { ok: boolean; found?: string } },
  testEvent: unknown,
): { sampleFound?: string } =>
  testEvent !== undefined && row.check?.ok ? { sampleFound: row.check.found ?? "" } : {};

export type CloudSchedules = ReturnType<typeof createCloudSchedules>;

export const createCloudSchedules = (options: {
  getClient: () => BackendClient | null;
  getDeviceId: () => string | undefined;
}) => {
  type LiveWatchState = {
    generation: number;
    client: BackendClient;
    unsubscribe: () => void;
    listeners: Set<() => void>;
    rows: ScheduleRow[] | null;
    jobs: LocalCronJobRecord[] | null;
    snapshotSeq: number;
    ryowPending: boolean;
    errored: boolean;
    initialWaiters: Array<{
      resolve: (rows: ScheduleRow[]) => void;
      reject: (error: Error) => void;
    }>;
  };
  let generation = 0;
  let live: LiveWatchState | null = null;
  let inFlightRead: {
    generation: number;
    client: BackendClient;
    promise: Promise<ScheduleRow[]>;
  } | null = null;

  type MutationFence = {
    generation: number;
    state: LiveWatchState | null;
    snapshotSeq: number;
  };

  const captureFence = (backend: BackendClient): MutationFence => {
    const state = live && live.client === backend ? live : null;
    return {
      generation,
      state,
      snapshotSeq: state ? state.snapshotSeq : -1,
    };
  };

  const canApplyRyow = (backend: BackendClient, fence: MutationFence): LiveWatchState | null => {
    if (
      !fence.state ||
      !live ||
      live !== fence.state ||
      live.client !== backend ||
      live.generation !== fence.generation ||
      generation !== fence.generation ||
      live.errored ||
      live.rows === null ||
      live.snapshotSeq !== fence.snapshotSeq
    ) {
      return null;
    }
    return live;
  };

  const client = (): BackendClient => {
    const backend = options.getClient();
    if (!backend) {
      throw new Error("Sign in to Stella to use schedules.");
    }
    return backend;
  };

  const upsertCachedRow = (backend: BackendClient, fence: MutationFence, row: ScheduleRow) => {
    const target = canApplyRyow(backend, fence);
    if (!target || target.rows === null) return;
    const next = target.rows.slice();
    const index = next.findIndex((entry) => entry.scheduleId === row.scheduleId);
    if (index >= 0) next[index] = row;
    else next.push(row);
    target.rows = next;
    target.jobs = null;
    target.ryowPending = true;
  };

  const removeCachedRow = (backend: BackendClient, fence: MutationFence, scheduleId: string) => {
    const target = canApplyRyow(backend, fence);
    if (!target || target.rows === null) return;
    const next = target.rows.filter((entry) => entry.scheduleId !== scheduleId);
    if (next.length !== target.rows.length) {
      target.rows = next;
      target.jobs = null;
      target.ryowPending = true;
    }
  };

  const cachedJobsOf = (state: LiveWatchState): LocalCronJobRecord[] => {
    if (!state.jobs) {
      state.jobs = (state.rows ?? []).map(toCronJob);
    }
    return state.jobs.slice();
  };

  const waitForInitialLiveSnapshot = (state: LiveWatchState): Promise<ScheduleRow[]> =>
    Effect.runPromise(
      Effect.callback<ScheduleRow[], Error>((resume) => {
        if (state.rows !== null && !state.errored) {
          resume(Effect.succeed(state.rows));
          return;
        }
        const waiter = {
          resolve: (rows: ScheduleRow[]) => resume(Effect.succeed(rows)),
          reject: (error: Error) => resume(Effect.fail(error)),
        };
        state.initialWaiters.push(waiter);
        return Effect.sync(() => {
          const idx = state.initialWaiters.indexOf(waiter);
          if (idx >= 0) state.initialWaiters.splice(idx, 1);
        });
      }).pipe(
        Effect.timeoutOrElse({
          duration: LIST_TIMEOUT_MS,
          orElse: () => Effect.fail(new Error("Schedules took too long to load.")),
        }),
      ),
    );

  const list = async (): Promise<LocalCronJobRecord[]> => {
    const backend = options.getClient();
    if (!backend) return [];
    const readGen = generation;
    if (live && live.client === backend && !live.errored) {
      if (live.rows !== null) {
        if (!live.ryowPending && typeof backend.read === "function") {
          const currentLive = live;
          const rows = await backend.read("schedules.list", {}, {
            timeoutMs: LIST_TIMEOUT_MS,
            timeoutMessage: "Schedules took too long to load.",
          });
          if (
            live === currentLive &&
            generation === readGen &&
            !currentLive.errored &&
            currentLive.rows === rows
          ) {
            return cachedJobsOf(currentLive);
          }
          return rows.map(toCronJob);
        }
        return cachedJobsOf(live);
      }
      const currentLive = live;
      try {
        const rows = await waitForInitialLiveSnapshot(currentLive);
        return live === currentLive &&
          generation === readGen &&
          !currentLive.errored &&
          currentLive.rows === rows
          ? cachedJobsOf(currentLive)
          : rows.map(toCronJob);
      } catch {
        // Fall through to a direct one-shot read if the live watch closed or errored.
      }
    }
    if (inFlightRead && inFlightRead.client === backend && inFlightRead.generation === generation) {
      return (await inFlightRead.promise).map(toCronJob);
    }
    const directGen = generation;
    const promise = (
      typeof backend.read === "function"
        ? backend.read("schedules.list", {}, {
            timeoutMs: LIST_TIMEOUT_MS,
            timeoutMessage: "Schedules took too long to load.",
          })
        : readSchedules(backend)
    ).finally(() => {
      if (inFlightRead?.promise === promise) inFlightRead = null;
    });
    inFlightRead = { generation: directGen, client: backend, promise };
    return (await promise).map(toCronJob);
  };

  const add = async (
    input: LocalCronJobCreateInput,
  ): Promise<LocalCronJobRecord> => {
    const backend = client();
    const fence = captureFence(backend);
    const prompt = promptFor(input.payload);
    const deviceId = options.getDeviceId();
    const description = input.name || input.description;
    const about = input.name ? input.description?.trim() : undefined;
    const row = await backend.call("schedules.create", {
      requestId: `desk-${randomUUID()}`,
      kind: kindFor(input.payload),
      ...watchFields(input.payload),
      prompt,
      ...(cloudEventSourceOf(input.payload) ? {} : { schedule: input.schedule }),
      ...(description ? { description } : {}),
      ...(about ? { about } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(deviceId ? { targetDeviceId: deviceId } : {}),
      ...(input.createdByThreadId ? { createdByThreadId: input.createdByThreadId } : {}),
      ...(input.testEvent !== undefined ? { testEvent: input.testEvent } : {}),
    });
    upsertCachedRow(backend, fence, row);
    const made = { ...(row.secret ? { secret: row.secret } : {}), ...sampleFoundOf(row, input.testEvent) };
    if (input.enabled === false) {
      return { ...((await update(row.scheduleId, { enabled: false })) ?? toCronJob(row)), ...made };
    }
    return { ...toCronJob(row), ...made };
  };

  /** The account then knows where the person is, and lets a schedule follow them. Fails when it can't be told. */
  const reportZone = async (): Promise<void> => {
    const timeZone = deviceTimeZone();
    if (!timeZone) throw new Error("This computer's time zone couldn't be read.");
    const { zone } = await client().call("schedules.reportZone", { timeZone, source: "computer" });
    if (!zone) throw new Error("The account took no time zone.");
  };

  /** What the account is asked for to take over a schedule of this computer: the same times, whatever zone either is in. */
  const moveArgs = (job: LocalCronJobRecord, conversationId: string): Record<string, unknown> => {
    const { schedule } = job;
    const deviceId = options.getDeviceId();
    const args = {
      kind: kindFor(job.payload),
      ...watchFields(job.payload),
      prompt: promptFor(job.payload),
      schedule:
        schedule.kind === "every"
          ? { ...schedule, anchorMs: job.nextRunAtMs }
          : schedule.kind === "cron" && !schedule.tz?.trim() && job.zone
            ? { ...schedule, tz: job.zone }
            : schedule,
      description: job.name,
      ...(job.description?.trim() ? { about: job.description.trim() } : {}),
      conversationId,
      ...(deviceId ? { targetDeviceId: deviceId } : {}),
    };
    return { requestId: requestIdFor("move", job.id, args), ...args };
  };

  /** Asked again with the same arguments, the account answers with the one it made the first time. */
  const move = async (args: Record<string, unknown>): Promise<LocalCronJobRecord> => {
    const backend = client();
    const fence = captureFence(backend);
    const row = await backend.call("schedules.create", args as ScheduleCalls["schedules.create"]["args"], { timeoutMs: MOVE_TIMEOUT_MS });
    upsertCachedRow(backend, fence, row);
    return toCronJob(row);
  };

  const update = async (
    jobId: string,
    patch: LocalCronJobUpdatePatch,
  ): Promise<LocalCronJobRecord | null> => {
    const backend = client();
    const fence = captureFence(backend);
    const args = scheduleUpdateArgsOf(jobId, patch);
    const row = await backend.call("schedules.update", {
      requestId: requestIdFor("update", args, Date.now()),
      ...args,
      ...(patch.testEvent !== undefined ? { testEvent: patch.testEvent } : {}),
    });
    upsertCachedRow(backend, fence, row);
    return {
      ...toCronJob(row),
      ...(row.secret ? { secret: row.secret } : {}),
      ...sampleFoundOf(row, patch.testEvent),
    };
  };

  const remove = async (jobId: string): Promise<boolean> => {
    const backend = client();
    const fence = captureFence(backend);
    await backend.call("schedules.remove", {
      requestId: requestIdFor("remove", jobId),
      scheduleId: jobId,
    });
    removeCachedRow(backend, fence, jobId);
    return true;
  };

  const get = async (jobId: string): Promise<LocalCronJobRecord | null> => {
    const backend = options.getClient();
    if (!backend) return null;
    const row = await backend.call("schedules.get", { scheduleId: jobId });
    return row ? toCronJob(row) : null;
  };

  const runNow = async (jobId: string): Promise<boolean> => {
    await client().call("schedules.runNow", { scheduleId: jobId });
    return true;
  };

  const detachLive = (state: LiveWatchState) => {
    if (live === state) {
      live = null;
      generation += 1;
      inFlightRead = null;
    }
    state.rows = null;
    state.jobs = null;
    state.ryowPending = false;
    state.errored = true;
    const waiters = state.initialWaiters.splice(0, state.initialWaiters.length);
    for (const waiter of waiters) {
      waiter.reject(new Error("Schedule subscription closed."));
    }
    state.unsubscribe();
  };

  const subscribe = (onChange: () => void): (() => void) => {
    const backend = options.getClient();
    if (!backend) return () => {};
    if (live && live.client === backend && !live.errored) {
      const shared = live;
      shared.listeners.add(onChange);
      return () => {
        shared.listeners.delete(onChange);
        if (shared.listeners.size === 0) detachLive(shared);
      };
    }
    if (live) detachLive(live);
    generation += 1;
    inFlightRead = null;
    const state: LiveWatchState = {
      generation,
      client: backend,
      unsubscribe: () => {},
      listeners: new Set([onChange]),
      rows: null,
      jobs: null,
      snapshotSeq: 0,
      ryowPending: false,
      errored: false,
      initialWaiters: [],
    };
    live = state;
    state.unsubscribe = backend.watch(
      "schedules.list",
      {},
      (rows) => {
        if (live !== state) return;
        state.errored = false;
        state.ryowPending = false;
        state.snapshotSeq += 1;
        state.rows = rows;
        state.jobs = null;
        if (state.initialWaiters.length > 0) {
          const waiters = state.initialWaiters.splice(0, state.initialWaiters.length);
          for (const waiter of waiters) waiter.resolve(rows);
        }
        for (const listener of [...state.listeners]) {
          listener();
        }
      },
      (error) => {
        if (live !== state) return;
        state.errored = true;
        state.ryowPending = false;
        state.snapshotSeq += 1;
        state.rows = null;
        state.jobs = null;
        inFlightRead = null;
        if (state.initialWaiters.length > 0) {
          const waiters = state.initialWaiters.splice(0, state.initialWaiters.length);
          for (const waiter of waiters) waiter.reject(error);
        }
      },
    );
    return () => {
      state.listeners.delete(onChange);
      if (state.listeners.size === 0) detachLive(state);
    };
  };

  return { list, get, add, moveArgs, move, reportZone, update, remove, runNow, subscribe };
};
