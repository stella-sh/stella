import type { ScheduleCalls, ScheduleKind, ScheduleRow } from "./backend/schedules.js";
import { isCloudEventSource, type CloudEventSource } from "./schedule-triggers.js";
import type {
  LocalCronJobCreateInput,
  LocalCronJobRecord,
  LocalCronJobUpdatePatch,
  LocalCronSchedule,
} from "./scheduling.js";

const DEFAULT_WATCH_INSTRUCTIONS = "Tell the user what it found.";

type CronPayload = LocalCronJobCreateInput["payload"];

export const schedulePromptOf = (payload: CronPayload): string => {
  if (payload.kind === "notify") return payload.text;
  if (payload.kind === "task") return payload.prompt;
  if (payload.kind === "watch") return payload.instructions?.trim() || DEFAULT_WATCH_INSTRUCTIONS;
  throw new Error("Only reminders, tasks and cloud watches can be stored in the cloud.");
};

export const scheduleKindOf = (payload: CronPayload): ScheduleKind =>
  payload.kind === "notify" ? "reminder" : payload.kind === "watch" ? "watch" : "task";

export const cloudEventSourceOf = (payload: CronPayload): CloudEventSource | undefined =>
  payload.kind === "watch" && payload.on && isCloudEventSource(payload.on) ? payload.on : undefined;

export const scheduleWatchFieldsOf = (payload: CronPayload) =>
  payload.kind === "watch"
    ? {
        ...(payload.script ? { script: payload.script } : {}),
        ...(cloudEventSourceOf(payload) ? { on: cloudEventSourceOf(payload)! } : {}),
        ...(payload.route ? { route: payload.route } : {}),
        ...(payload.threadId ? { targetThreadId: payload.threadId } : {}),
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.once !== undefined ? { once: payload.once } : {}),
        ...(payload.runsOn === "either" ? { runsOn: "either" as const } : {}),
      }
    : payload.kind === "task"
      ? {
          ...(payload.route ? { route: payload.route } : {}),
          ...(payload.threadId ? { targetThreadId: payload.threadId } : {}),
          ...(payload.model !== undefined ? { model: payload.model } : {}),
        }
      : {};

const payloadOf = (row: ScheduleRow): LocalCronJobRecord["payload"] => {
  if (row.kind === "reminder") return { kind: "notify", text: row.prompt };
  if (row.kind === "watch") {
    return {
      kind: "watch",
      instructions: row.prompt,
      ...(row.route === "agent" ? { route: "agent" as const } : {}),
      ...(row.targetThreadId ? { threadId: row.targetThreadId } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.once ? { once: true } : {}),
      ...(row.on ? { on: row.on } : {}),
      ...(row.runsOn === "either" ? { runsOn: "either" as const } : {}),
    };
  }
  return {
    kind: "task",
    prompt: row.prompt,
    route: row.route,
    ...(row.targetThreadId ? { threadId: row.targetThreadId } : {}),
    ...(row.model ? { model: row.model } : {}),
  };
};

export const cronJobOfScheduleRow = (row: ScheduleRow): LocalCronJobRecord => ({
  id: row.scheduleId,
  conversationId: row.conversationId ?? "",
  name: row.description,
  ...(row.about ? { description: row.about } : {}),
  enabled: row.status === "active",
  schedule: JSON.parse(row.schedule) as LocalCronSchedule,
  ...(row.zone ? { zone: row.zone } : {}),
  payload: payloadOf(row),
  nextRunAtMs: row.nextRunAt,
  ...(row.lastRunAt !== undefined ? { lastRunAtMs: row.lastRunAt } : {}),
  ...(row.lastFinding ? { lastOutputPreview: row.lastFinding } : {}),
  ...(row.lastError ? { lastStatus: "error", lastError: row.lastError } : {}),
  ...(row.runsOn === "either" && row.kind === "watch"
    ? { runsOn: "either" as const }
    : row.computerOnly && row.kind !== "reminder"
      ? { runsOn: "computer" as const }
      : {}),
  ...(row.waitingSince !== undefined ? { waitingSinceMs: row.waitingSince } : {}),
  ...(row.createdByThreadId ? { createdByThreadId: row.createdByThreadId } : {}),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const withoutPlacement = <T extends object>(fields: T): Omit<T, "runsOn"> => {
  const { runsOn: _placement, ...rest } = fields as T & { runsOn?: unknown };
  return rest;
};

export const scheduleUpdateArgsOf = (
  scheduleId: string,
  patch: LocalCronJobUpdatePatch,
): Omit<ScheduleCalls["schedules.update"]["args"], "requestId"> => {
  const description = patch.name;
  const about = patch.description;
  return {
    scheduleId,
    ...(patch.payload
      ? { prompt: schedulePromptOf(patch.payload), ...withoutPlacement(scheduleWatchFieldsOf(patch.payload)) }
      : {}),
    ...(patch.schedule && !(patch.payload && cloudEventSourceOf(patch.payload)) ? { schedule: patch.schedule } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(about !== undefined ? { about } : {}),
    ...(patch.enabled !== undefined
      ? { status: patch.enabled ? ("active" as const) : ("paused" as const) }
      : {}),
  };
};
