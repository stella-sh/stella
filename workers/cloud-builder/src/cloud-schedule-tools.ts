import type { TSchema } from "@sinclair/typebox";
import type { AgentToolResult } from "@stella/runtime/kernel/agent-core/types.js";
import {
  SCHEDULE_ADD_TOOL_DESCRIPTOR,
  SCHEDULE_LIST_TOOL_DESCRIPTOR,
  SCHEDULE_REMOVE_TOOL_DESCRIPTOR,
  SCHEDULE_SEARCH_TERMS,
  SCHEDULE_UPDATE_TOOL_DESCRIPTOR,
  eventSourceArg,
  eventSourceNote,
  sampleCheckNote,
  eventSourceWhen,
  formatScheduleList,
  resolveReminderTarget,
  resolveScheduleTarget,
  scheduleListArgsOf,
  REMINDER_TO_SELF_NOTE,
  scheduleTargetLabel,
  shownNextRun,
  type ScheduleListRow,
  type ScheduleToolDescriptor,
  EITHER_IS_FOR_WATCHES,
  EITHER_NOTE,
} from "@stella/runtime/kernel/tools/defs/schedule-manage-def.js";
import { WATCH_MIN_INTERVAL_MS } from "@stella/contracts/backend/schedules";
import { isComputerEventSource, type ScheduleEventSource } from "@stella/contracts/schedule-triggers";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import { sha256Hex } from "./hash.js";
import { RpcError } from "./owner-store/errors.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";

export type CloudScheduleToolContext = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  ownerInternal: OwnerInternalCall;
  threadId?: string;
}>;

export const CLOUD_SCHEDULE_MIN_EVERY_MS = 15 * 60_000;

type ScheduleRow = {
  scheduleId: string;
  kind?: string;
  route?: string;
  targetThreadId?: string;
  once?: boolean;
  lastFinding?: string;
  lastCheckAt?: number;
  conversationId?: string;
  prompt: string;
  schedule: string;
  on?: ScheduleEventSource;
  zone?: string;
  nextRunAt: number;
  lastRunAt?: number;
  status: string;
  description: string;
  about?: string;
  lastError?: string;
  lastErrorAt?: number;
  computerOnly?: boolean;
  runsOn?: "either";
  waitingSince?: number;
};

const asTrimmedString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const iso = (value: number | undefined): string | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;

const parseStoredSchedule = (value: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : { raw: value };
  } catch {
    return { raw: value };
  }
};

const describeSchedule = (schedule: Record<string, unknown>): string => {
  if (schedule.kind === "at" && typeof schedule.atMs === "number") {
    return `once at ${new Date(schedule.atMs).toISOString()}`;
  }
  if (schedule.kind === "every" && typeof schedule.everyMs === "number") {
    return `every ${Math.round(schedule.everyMs / 1000)}s`;
  }
  if (schedule.kind === "cron" && typeof schedule.expr === "string") {
    return `cron "${schedule.expr}" (${typeof schedule.tz === "string" && schedule.tz ? schedule.tz : "follows the user's time zone"})`;
  }
  return "unknown schedule";
};

const listRow = (row: ScheduleRow): ScheduleListRow => {
  const message = row.kind === "reminder" ? row.prompt : undefined;
  const watch = row.kind === "watch";
  return {
    jobId: row.scheduleId,
    name: row.description || (message ?? row.prompt).slice(0, 60),
    kind: message !== undefined ? "reminder" : watch ? "watch" : "task",
    ...(row.about ? { description: row.about } : {}),
    when: row.on ? eventSourceWhen(row.on) : describeSchedule(parseStoredSchedule(row.schedule)),
    ...(row.on ? { on: row.on } : {}),
    enabled: row.status === "active",
    ...(row.status === "done" ? { ran: true as const } : {}),
    ...(iso(shownNextRun(row.nextRunAt)) ? { next: iso(shownNextRun(row.nextRunAt)) } : {}),
    ...(message !== undefined ? { message } : { prompt: row.prompt }),
    ...((row.kind === "task" || watch) && row.targetThreadId
      ? { deliverTo: "thread", threadId: row.targetThreadId }
      : row.kind === "task" || watch
        ? { deliverTo: row.route === "agent" ? "agent" : "orchestrator" }
        : {}),
    ...(watch && row.once ? { once: true as const } : {}),
    ...(watch && row.lastFinding ? { lastFinding: row.lastFinding } : {}),
    ...(row.lastError ? { lastError: row.lastError } : {}),
    ...(row.runsOn === "either" && watch
      ? { runsOn: "either" as const }
      : row.computerOnly && row.kind !== "reminder"
        ? { runsOn: "computer" as const }
        : {}),
    ...(iso(row.waitingSince) ? { waitingForComputerSince: iso(row.waitingSince) } : {}),
  };
};

const deliverToOf = (row: ScheduleRow): string =>
  row.targetThreadId ? "thread" : row.route === "agent" ? "agent" : "orchestrator";

const summarizeRow = (row: ScheduleRow): Record<string, unknown> => {
  const message = row.kind === "reminder" ? row.prompt : null;
  const watch = row.kind === "watch";
  return {
    jobId: row.scheduleId,
    name: row.description || (message ?? row.prompt).slice(0, 60),
    triggerKind: message !== null ? "reminder" : watch ? "watch" : "task",
    ...(row.kind === "task" ? { deliverTo: deliverToOf(row) } : {}),
    ...(row.targetThreadId ? { threadId: row.targetThreadId } : {}),
    ...(watch
      ? {
          runsOn: row.runsOn === "either" ? "either" : "cloud",
          deliverTo: deliverToOf(row),
          ...(row.once ? { once: true } : {}),
          ...(row.lastFinding ? { lastFinding: row.lastFinding } : {}),
          ...(iso(row.lastCheckAt) ? { lastCheckAt: iso(row.lastCheckAt) } : {}),
        }
      : {}),
    ...(row.on ? { on: row.on } : { schedule: parseStoredSchedule(row.schedule) }),
    ...(row.zone ? { zone: row.zone } : {}),
    enabled: row.status === "active",
    ...(row.conversationId ? { conversationId: row.conversationId } : {}),
    ...(iso(shownNextRun(row.nextRunAt)) ? { nextRunAt: iso(shownNextRun(row.nextRunAt)) } : {}),
    ...(row.about ? { description: row.about } : {}),
    ...(message !== null ? { message } : { prompt: row.prompt }),
    ...(row.lastError ? { lastStatus: "failed", lastError: row.lastError } : {}),
    ...(iso(row.lastRunAt) ? { lastRunAt: iso(row.lastRunAt) } : {}),
    ...(row.computerOnly && row.kind !== "reminder" ? { runsOn: "computer" } : {}),
    ...(iso(row.waitingSince) ? { waitingForComputerSince: iso(row.waitingSince) } : {}),
  };
};

export const computerOnlyNote = (row: { kind?: string; computerOnly?: boolean } | undefined): string =>
  row?.computerOnly && row.kind !== "reminder"
    ? " The user's plan runs scheduled work only on their computer, never in the cloud: it runs there, and if that computer is off or asleep when it's due, the user is told and it runs once the computer is back. Say so if they expected it to run with the computer off."
    : "";

const scheduleFromArgs = (value: unknown, triggerKind = "task"): Record<string, unknown> => {
  const watch = triggerKind === "watch";
  const floor = watch ? WATCH_MIN_INTERVAL_MS : CLOUD_SCHEDULE_MIN_EVERY_MS;
  if (!isRecord(value)) throw new Error("schedule must be an object.");
  const kind = asTrimmedString(value.kind);
  if (kind === "at") {
    const atMs = Number(value.atMs);
    if (!Number.isFinite(atMs) || atMs <= 0) {
      throw new Error("schedule.kind='at' requires atMs (epoch ms).");
    }
    if (atMs < Date.now()) throw new Error("schedule.atMs is in the past.");
    return { kind: "at", atMs: Math.floor(atMs) };
  }
  if (kind === "every") {
    const everyMs = Number(value.everyMs);
    if (!Number.isFinite(everyMs) || everyMs <= 0) {
      throw new Error("schedule.kind='every' requires everyMs (> 0).");
    }
    if (everyMs < floor) {
      throw new Error(
        `schedule.everyMs must be at least ${floor} (${floor / 60_000} minutes); ${watch ? "watches" : "cloud schedules"} cannot run more often than that.`,
      );
    }
    const anchorMs = Number(value.anchorMs);
    return {
      kind: "every",
      everyMs: Math.floor(everyMs),
      ...(Number.isFinite(anchorMs) && anchorMs > 0
        ? { anchorMs: Math.floor(anchorMs) }
        : {}),
    };
  }
  if (kind === "cron") {
    const expr = asTrimmedString(value.expr);
    if (!expr) throw new Error("schedule.kind='cron' requires expr.");
    const tz = asTrimmedString(value.tz);
    return { kind: "cron", expr, ...(tz ? { tz } : {}) };
  }
  throw new Error('schedule.kind must be "at", "every", or "cron".');
};

/** An event source as given to the tool; the owner store checks its settings. */
const eventSourceFromArgs = (value: unknown): ScheduleEventSource | undefined => {
  const on = eventSourceArg(value);
  if (on && isComputerEventSource(on)) {
    throw new Error(
      `A watch on a ${on.source} needs a computer to hold it open, and is set up from Stella on that computer. Here a watch can run on a webhook or on new mail.`,
    );
  }
  return on;
};

const nextFireNote = (row: ScheduleRow | undefined): string =>
  row?.on ? "" : `; next fire ${iso(row?.nextRunAt) ?? "pending"}`;

const result = (
  value: string,
  details: Record<string, unknown>,
): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: value }],
  details,
});

const failure = (message: string): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: message }],
  details: null,
  isError: true,
});

const firstCheckNote = (payload: Record<string, unknown>): string => {
  const check = isRecord(payload.check) ? payload.check : null;
  if (!check || check.ok !== true) return "";
  return typeof check.found === "string" && check.found
    ? ` Its first check already finds: ${check.found} (not handed over; tell the user if it matters now).`
    : " Its first check ran clean and found nothing yet.";
};

const sampleNote = (payload: Record<string, unknown>, testEvent: unknown): string => {
  const check = isRecord(payload.check) ? payload.check : null;
  if (testEvent === undefined || !check || check.ok !== true) return "";
  return sampleCheckNote(typeof check.found === "string" ? check.found : "");
};

const rowsOf = (payload: Record<string, unknown>): ScheduleRow[] =>
  (Array.isArray(payload.schedules) ? payload.schedules : []).filter(
    (row): row is ScheduleRow =>
      isRecord(row) &&
      typeof row.scheduleId === "string" &&
      typeof row.prompt === "string",
  );

export const createCloudScheduleTools = (
  context: CloudScheduleToolContext,
): CloudCodeSourceAgentTool[] => {
  const post = async (
    action: "list" | "create" | "update" | "remove",
    body: Record<string, unknown>,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted();
    const requestId =
      action === "list"
        ? undefined
        : await sha256Hex(
            `schedule\0${context.ownerGeneration}\0${context.conversationId}\0${toolCallId}`,
          );
    let payload: unknown;
    try {
      payload = await context.ownerInternal("schedules.tool", {
        action,
        ...(requestId ? { requestId } : {}),
        ...body,
      });
    } catch (error) {
      throw new Error(
        error instanceof RpcError && error.reason === "sign_in_required"
          ? "Sign in to Stella with a connected account before scheduling."
          : error instanceof Error
            ? error.message
            : "Scheduling failed.",
      );
    }
    return isRecord(payload) ? payload : {};
  };

  const tool = (
    descriptor: ScheduleToolDescriptor,
    execute: CloudCodeSourceAgentTool["execute"],
  ): CloudCodeSourceAgentTool => ({
    name: descriptor.name,
    label: descriptor.label,
    workingText: descriptor.workingText,
    description: descriptor.description,
    parameters: descriptor.parameters as unknown as TSchema,
    demoted: { searchTerms: SCHEDULE_SEARCH_TERMS },
    replay:
      descriptor.name === SCHEDULE_LIST_TOOL_DESCRIPTOR.name ? "safe" : "keyed",
    execute,
  });

  return [
    tool(SCHEDULE_ADD_TOOL_DESCRIPTOR, async (toolCallId, params, signal) => {
      const args = (params ?? {}) as Record<string, unknown>;
      try {
        const name = asTrimmedString(args.name);
        const kind = asTrimmedString(args.kind);
        let prompt: string;
        let watch: Record<string, unknown> = {};
        let on: ScheduleEventSource | undefined;
        if (kind !== "watch" && args.on !== undefined) throw new Error('Only kind="watch" takes on.');
        if (kind !== "watch" && args.runsOn === "either") throw new Error(EITHER_IS_FOR_WATCHES);
        const self = context.threadId ? { threadId: context.threadId } : {};
        const target =
          kind === "task" || kind === "watch" ? resolveScheduleTarget(args, self, "add") : undefined;
        const targetFields = target?.kind === "thread" ? { targetThreadId: target.threadId } : {};
        // A reminder to an agent thread (an agent's own, by default) is its message delivered there: a task on that thread.
        let storedKind = kind;
        let reminderToSelf = false;
        if (kind === "reminder") {
          prompt = asTrimmedString(args.message);
          if (!prompt) throw new Error('kind="reminder" requires message.');
          const to = resolveReminderTarget(args, self);
          if (to.kind === "thread") {
            storedKind = "task";
            reminderToSelf = to.implicit;
            watch = { route: "agent", targetThreadId: to.threadId };
          }
        } else if (kind === "task") {
          prompt = asTrimmedString(args.prompt);
          if (!prompt) throw new Error('kind="task" requires prompt.');
          watch = { route: target?.kind === "orchestrator" ? "orchestrator" : "agent", ...targetFields };
        } else if (kind === "watch") {
          if (args.runsOn === "computer" || asTrimmedString(args.scriptPath)) {
            throw new Error(
              'A watch that needs a computer is set up from Stella on that computer. Here, give it a cloud script (runsOn "cloud").',
            );
          }
          const script = typeof args.script === "string" ? args.script.trim() : "";
          on = eventSourceFromArgs(args.on);
          if (on && args.schedule !== undefined) {
            throw new Error("A watch has one trigger: schedule or on, not both.");
          }
          if (!script && !on) {
            throw new Error(
              'kind="watch" requires script: an ES module whose default export checks and returns { found, state }.',
            );
          }
          prompt = asTrimmedString(args.prompt) || "Tell the user what it found.";
          if (target?.kind === "agent" && !asTrimmedString(args.prompt)) {
            throw new Error('deliverTo="agent" needs prompt: the action the user approved.');
          }
          watch = {
            ...(script ? { script } : {}),
            ...(on ? { on } : {}),
            ...(args.runsOn === "either" ? { runsOn: "either" } : {}),
            ...(args.testEvent !== undefined ? { testEvent: args.testEvent } : {}),
            ...(target?.kind === "agent" ? { route: "agent" } : {}),
            ...targetFields,
            ...(args.once === true ? { once: true } : {}),
          };
        } else {
          throw new Error('kind must be "reminder", "task", or "watch".');
        }
        const schedule = on ? undefined : scheduleFromArgs(args.schedule, kind);
        // The stored `description` is the name; `about` is the one-line description.
        const description = name || asTrimmedString(args.description);
        const about = name ? asTrimmedString(args.description) : "";
        const payload = await post(
          "create",
          {
            kind: storedKind,
            prompt,
            description,
            ...(about ? { about } : {}),
            conversationId:
              asTrimmedString(args.conversationId) || context.conversationId,
            ...(schedule ? { schedule } : {}),
            ...watch,
            ...(storedKind !== "reminder" && context.threadId ? { createdByThreadId: context.threadId } : {}),
          },
          toolCallId,
          signal,
        );
        const receiptRow = isRecord(payload.schedule) ? payload.schedule : null;
        const jobId =
          typeof receiptRow?.scheduleId === "string" ? receiptRow.scheduleId : "";
        const record =
          rowsOf(payload).find((row) => row.scheduleId === jobId) ??
          (receiptRow && typeof receiptRow.prompt === "string"
            ? (receiptRow as unknown as ScheduleRow)
            : undefined);
        return result(
          `Added ${storedKind} "${name}" (${jobId}), ${schedule ? describeSchedule(schedule) : record?.on ? eventSourceWhen(record.on) : "on events"}${nextFireNote(record)}.${eventSourceNote(record?.on, typeof payload.secret === "string" ? payload.secret : undefined, on?.source === "webhook" && Boolean(on.verify?.secret))}${scheduleTargetLabel(record?.targetThreadId, context.threadId)}${schedule ? firstCheckNote(payload) : sampleNote(payload, args.testEvent)}${record?.runsOn === "either" ? EITHER_NOTE : ""}${computerOnlyNote(record)}${reminderToSelf ? REMINDER_TO_SELF_NOTE : ""}`,
          {
            action: "added",
            jobId,
            ...(record ? summarizeRow(record) : {}),
            ...(payload.replayed === true ? { replayed: true } : {}),
          },
        );
      } catch (error) {
        return failure((error as Error).message);
      }
    }),
    tool(SCHEDULE_LIST_TOOL_DESCRIPTOR, async (toolCallId, params, signal) => {
      try {
        const args = scheduleListArgsOf(isRecord(params) ? params : undefined);
        // One by id is read on its own, so one that already ran (left out of the index) is found too.
        const payload = await post("list", args.jobId ? { scheduleId: args.jobId } : {}, toolCallId, signal);
        const rows = rowsOf(payload).map(listRow);
        return result(formatScheduleList(rows, [], args), {
          action: "list",
          count: rows.length,
        });
      } catch (error) {
        return failure((error as Error).message);
      }
    }),
    tool(SCHEDULE_UPDATE_TOOL_DESCRIPTOR, async (toolCallId, params, signal) => {
      const args = (params ?? {}) as Record<string, unknown>;
      try {
        const jobId = asTrimmedString(args.jobId);
        if (!jobId) throw new Error("jobId is required.");
        if (jobId.startsWith("heartbeat:")) {
          throw new Error(
            "Conversation heartbeat check-ins run on the desktop app; there is none to edit in the cloud.",
          );
        }
        if (asTrimmedString(args.scriptPath)) {
          throw new Error(
            "scriptPath only applies to watches on a computer, which are edited from that computer.",
          );
        }
        const message = asTrimmedString(args.message);
        const prompt = asTrimmedString(args.prompt);
        const nextPrompt = message || prompt || undefined;
        const script = typeof args.script === "string" ? args.script.trim() : "";
        const target = resolveScheduleTarget(args, context.threadId ? { threadId: context.threadId } : {}, "update");
        const on = eventSourceFromArgs(args.on);
        const watch = {
          ...(script || args.script === "" ? { script } : {}),
          ...(on ? { on } : {}),
          ...(args.testEvent !== undefined ? { testEvent: args.testEvent } : {}),
          ...(target?.kind === "agent" || target?.kind === "orchestrator" ? { route: target.kind } : {}),
          ...(target?.kind === "thread" ? { targetThreadId: target.threadId } : {}),
          ...(typeof args.once === "boolean" ? { once: args.once } : {}),
        };
        const description = asTrimmedString(args.name);
        const about = typeof args.description === "string" ? args.description.trim() : undefined;
        const status =
          typeof args.enabled === "boolean"
            ? args.enabled
              ? "active"
              : "paused"
            : undefined;
        const schedule =
          args.schedule === undefined ? undefined : scheduleFromArgs(args.schedule);
        if (!nextPrompt && !description && about === undefined && !status && !schedule && Object.keys(watch).length === 0) {
          throw new Error(
            "Pass at least one field to change: name, schedule, on, message/prompt, script, deliverTo, threadId, once, description, or enabled.",
          );
        }
        const payload = await post(
          "update",
          {
            scheduleId: jobId,
            ...(nextPrompt ? { prompt: nextPrompt } : {}),
            ...(description ? { description } : {}),
            ...(about !== undefined ? { about } : {}),
            ...(status ? { status } : {}),
            ...(schedule ? { schedule } : {}),
            ...watch,
          },
          toolCallId,
          signal,
        );
        const receiptRow = isRecord(payload.schedule) ? payload.schedule : null;
        const record =
          (receiptRow && receiptRow.scheduleId === jobId && typeof receiptRow.prompt === "string"
            ? (receiptRow as unknown as ScheduleRow)
            : undefined) ?? rowsOf(payload).find((row) => row.scheduleId === jobId);
        if (!record) {
          return failure(`No schedule entry found with jobId ${jobId}.`);
        }
        return result(
          `Updated "${record.description || jobId}" (${jobId})${nextFireNote(record)}.${on ? eventSourceNote(record.on, typeof payload.secret === "string" ? payload.secret : undefined) : ""}${target ? scheduleTargetLabel(record.targetThreadId, context.threadId) : ""}${record.on ? sampleNote(payload, args.testEvent) : firstCheckNote(payload)}`,
          { action: "updated", jobId, ...summarizeRow(record) },
        );
      } catch (error) {
        return failure((error as Error).message);
      }
    }),
    tool(SCHEDULE_REMOVE_TOOL_DESCRIPTOR, async (toolCallId, params, signal) => {
      const args = (params ?? {}) as Record<string, unknown>;
      try {
        const jobId = asTrimmedString(args.jobId);
        if (!jobId) throw new Error("jobId is required.");
        if (jobId.startsWith("heartbeat:")) {
          throw new Error(
            "Conversation heartbeat check-ins run on the desktop app; there is none to turn off in the cloud.",
          );
        }
        const payload = await post(
          "remove",
          { scheduleId: jobId },
          toolCallId,
          signal,
        );
        const remaining = rowsOf(payload);
        if (remaining.some((row) => row.scheduleId === jobId)) {
          return failure(`Schedule ${jobId} could not be removed.`);
        }
        return result(`Removed schedule ${jobId}.`, {
          action: "removed",
          jobId,
          remaining: remaining.length,
        });
      } catch (error) {
        return failure((error as Error).message);
      }
    }),
  ];
};
