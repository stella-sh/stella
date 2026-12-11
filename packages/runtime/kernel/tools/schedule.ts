import {
  getCronTriggerKind,
  isSpentOneShot,
  type LocalCronJobRecord,
  type LocalCronPayload,
  type LocalCronSchedule,
  type LocalHeartbeatConfigRecord,
  type ScheduleToolDetails,
} from "@stella/contracts/scheduling";
import { isCloudEventSource, type ScheduleEventSource } from "@stella/contracts/schedule-triggers";
import type { ScheduleToolApi, ToolContext, ToolResult } from "./types.js";
import {
  EITHER_IS_FOR_WATCHES,
  EITHER_NOTE,
  eventSourceArg,
  eventSourceNote,
  sampleCheckNote,
  eventSourceWhen,
  formatScheduleList,
  scheduleListArgsOf,
  shownNextRun,
  resolveReminderTarget,
  resolveScheduleTarget,
  scheduleTargetLabel,
  REMINDER_TO_SELF_NOTE,
  type ScheduleListRow,
  type ScheduleTarget,
} from "./defs/schedule-manage-def.js";

const requireScheduleApi = (scheduleApi?: ScheduleToolApi): ScheduleToolApi => {
  if (!scheduleApi) {
    throw new Error("Scheduling is not configured on this device.");
  }
  return scheduleApi;
};

const getConversationId = (
  args: Record<string, unknown>,
  context: ToolContext,
): string => {
  const explicit =
    typeof args.conversationId === "string" ? args.conversationId.trim() : "";
  return explicit || context.conversationId;
};

const asTrimmedString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const callerThreadId = (context: ToolContext): string | undefined =>
  context.agentType !== "orchestrator" && context.agentId ? context.agentId : undefined;

const cronDetails = (
  change: "added" | "updated" | "removed",
  record: Pick<LocalCronJobRecord, "id"> &
    Partial<
      Pick<LocalCronJobRecord, "conversationId" | "name" | "enabled" | "nextRunAtMs">
    >,
): ScheduleToolDetails => ({
  schedule: {
    affected:
      change === "removed"
        ? []
        : [
            {
              kind: "cron",
              id: record.id,
              conversationId: record.conversationId ?? "",
              name: record.name?.trim() || "Scheduled task",
              enabled: record.enabled ?? true,
              nextRunAtMs: record.nextRunAtMs ?? 0,
            },
          ],
    changes: {
      added: change === "added" ? [{ kind: "cron", id: record.id }] : [],
      updated: change === "updated" ? [{ kind: "cron", id: record.id }] : [],
      removed: change === "removed" ? [{ kind: "cron", id: record.id }] : [],
    },
  },
});

const heartbeatDetails = (
  change: "updated" | "removed",
  record: LocalHeartbeatConfigRecord,
): ScheduleToolDetails => ({
  schedule: {
    affected:
      change === "removed"
        ? []
        : [
            {
              kind: "heartbeat",
              id: record.id,
              conversationId: record.conversationId,
              name: heartbeatDisplayName(record),
              enabled: record.enabled,
              nextRunAtMs: record.nextRunAtMs,
            },
          ],
    changes: {
      added: [],
      updated: change === "updated" ? [{ kind: "heartbeat", id: record.id }] : [],
      removed: change === "removed" ? [{ kind: "heartbeat", id: record.id }] : [],
    },
  },
});

const heartbeatDisplayName = (record: LocalHeartbeatConfigRecord): string => {
  const prompt = record.prompt?.trim();
  if (!prompt) return "Check-in";
  return prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt;
};

const findHeartbeat = async (
  api: ScheduleToolApi,
  id: string,
): Promise<LocalHeartbeatConfigRecord | null> =>
  (await api.listHeartbeats()).find((entry) => entry.id === id) ?? null;

const summarizeHeartbeat = (
  record: LocalHeartbeatConfigRecord,
): ScheduleListRow => ({
  jobId: record.id,
  name: "heartbeat",
  kind: "heartbeat",
  when: `every ${Math.round(record.intervalMs / 1000)}s`,
  enabled: record.enabled,
  next: new Date(record.nextRunAtMs).toISOString(),
  ...(record.prompt ? { prompt: record.prompt } : {}),
  ...(record.lastError ? { lastError: record.lastError } : {}),
});

const describeSchedule = (schedule: LocalCronSchedule): string => {
  if (schedule.kind === "at") {
    return `once at ${new Date(schedule.atMs).toISOString()}`;
  }
  if (schedule.kind === "every") {
    return `every ${Math.round(schedule.everyMs / 1000)}s`;
  }
  return `cron "${schedule.expr}"${schedule.tz ? ` (${schedule.tz})` : ""}`;
};

const eventSourceOfRecord = (record: LocalCronJobRecord): ScheduleEventSource | undefined =>
  record.payload.kind === "watch" ? record.payload.on : undefined;

/** When it fires, for a tool's answer: its event source, or its schedule and next time. */
const whenNote = (record: LocalCronJobRecord): string => {
  const on = eventSourceOfRecord(record);
  if (on) return eventSourceWhen(on);
  return `${describeSchedule(record.schedule)}; next fire ${new Date(record.nextRunAtMs).toISOString()}`;
};

const summarizeJob = (record: LocalCronJobRecord): ScheduleListRow => {
  const payload = record.payload;
  const on = eventSourceOfRecord(record);
  const next = shownNextRun(record.nextRunAtMs);
  return {
    jobId: record.id,
    name: record.name,
    kind: getCronTriggerKind(payload),
    ...(record.description ? { description: record.description } : {}),
    when: on ? eventSourceWhen(on) : describeSchedule(record.schedule),
    ...(on ? { on } : {}),
    enabled: record.enabled,
    ...(next !== undefined ? { next: new Date(next).toISOString() } : {}),
    ...(payload.kind === "notify" ? { message: payload.text } : {}),
    ...(payload.kind === "task" || payload.kind === "agent"
      ? { prompt: payload.prompt }
      : {}),
    ...(payload.kind === "watch" && payload.instructions
      ? { prompt: payload.instructions }
      : {}),
    ...((payload.kind === "script" || payload.kind === "watch") &&
    payload.scriptPath
      ? { scriptPath: payload.scriptPath }
      : {}),
    ...((payload.kind === "task" || payload.kind === "watch") && payload.threadId
      ? { deliverTo: "thread", threadId: payload.threadId }
      : payload.kind === "task" || payload.kind === "watch"
        ? { deliverTo: payload.route ?? "orchestrator" }
        : {}),
    ...(payload.kind === "watch" && payload.once ? { once: true as const } : {}),
    ...(payload.kind === "watch" && record.lastOutputPreview
      ? { lastFinding: record.lastOutputPreview }
      : {}),
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.runsOn ? { runsOn: record.runsOn } : {}),
    ...(record.waitingSinceMs !== undefined
      ? { waitingForComputerSince: new Date(record.waitingSinceMs).toISOString() }
      : {}),
  };
};

const buildPayloadForAdd = (
  args: Record<string, unknown>,
  context: ToolContext,
): LocalCronPayload => {
  const kind = asTrimmedString(args.kind);
  if (args.runsOn === "either" && kind !== "watch") throw new Error(EITHER_IS_FOR_WATCHES);
  if (kind === "reminder") {
    const message = asTrimmedString(args.message);
    if (!message) {
      throw new Error('kind="reminder" requires message.');
    }
    const to = resolveReminderTarget(args, { threadId: callerThreadId(context) });
    // A reminder to an agent thread is its message, delivered there as written: a task on that thread.
    return to.kind === "user"
      ? { kind: "notify", text: message }
      : { kind: "task", prompt: message, route: "agent", threadId: to.threadId };
  }
  const target = resolveScheduleTarget(args, { threadId: callerThreadId(context) }, "add");
  if (kind === "task") {
    const prompt = asTrimmedString(args.prompt);
    if (!prompt) {
      throw new Error('kind="task" requires prompt.');
    }
    return {
      kind: "task",
      prompt,
      route: target?.kind === "orchestrator" ? "orchestrator" : "agent",
      ...(target?.kind === "thread" ? { threadId: target.threadId } : {}),
    };
  }
  if (kind === "watch") {
    const instructions = asTrimmedString(args.prompt);
    const watchOptions = {
      ...(instructions ? { instructions } : {}),
      ...(target?.kind === "agent" ? { route: "agent" as const } : {}),
      ...(target?.kind === "thread" ? { threadId: target.threadId } : {}),
      ...(args.once === true ? { once: true } : {}),
    };
    if (target?.kind === "agent" && !instructions) {
      throw new Error('deliverTo="agent" needs prompt: the action the user approved.');
    }
    const either = args.runsOn === "either";
    if (either && asTrimmedString(args.scriptPath)) {
      throw new Error(
        'runsOn "either" also runs the check in the cloud, so it takes script (a cloud check module), not a ScriptDraft scriptPath. A check that needs this machine (local files, a command, a site signed in here) is runsOn "computer".',
      );
    }
    const on = eventSourceArg(args.on);
    if (on) {
      if (args.schedule !== undefined) throw new Error("A watch has one trigger: schedule or on, not both.");
      const scriptPath = asTrimmedString(args.scriptPath);
      const script = typeof args.script === "string" ? args.script.trim() : "";
      // The source decides where it runs: the cloud receives webhooks and mail, a computer holds the rest open.
      if (isCloudEventSource(on)) {
        if (args.runsOn === "computer" || scriptPath) {
          throw new Error(`A watch on ${on.source === "gmail" ? "new mail" : "a webhook"} runs in the cloud: give it script, not scriptPath.`);
        }
        return { kind: "watch", on, ...(script ? { script } : {}), ...watchOptions, ...(either ? { runsOn: "either" as const } : {}) };
      }
      if (either) {
        throw new Error(
          `A watch on ${COMPUTER_SOURCE_NEEDS[on.source] ?? `a ${on.source}`} can't run in the cloud, so it can't be "either": use runsOn "computer".`,
        );
      }
      if (args.runsOn === "cloud" || script) {
        throw new Error(`A watch on a ${on.source} runs on this computer: give it a ScriptDraft scriptPath, not script.`);
      }
      return { kind: "watch", on, ...(scriptPath ? { scriptPath } : {}), ...watchOptions };
    }
    if (args.runsOn === "computer") {
      const scriptPath = asTrimmedString(args.scriptPath);
      if (!scriptPath) {
        throw new Error(
          'A watch on this computer requires scriptPath (author + dry-run the check script with ScriptDraft first).',
        );
      }
      return { kind: "watch", scriptPath, ...watchOptions };
    }
    const script = typeof args.script === "string" ? args.script.trim() : "";
    if (either) {
      if (!script) {
        throw new Error('runsOn "either" requires script: an ES module whose default export checks and returns { found, state }, which runs here and in the cloud.');
      }
      return { kind: "watch", script, runsOn: "either", ...watchOptions };
    }
    if (!script) {
      throw new Error(
        'A cloud watch requires script (an ES module whose default export checks and returns { found, state }). Use runsOn "computer" with a ScriptDraft scriptPath only when the check needs this machine.',
      );
    }
    return { kind: "watch", script, ...watchOptions };
  }
  throw new Error('kind must be "reminder", "task", or "watch".');
};

/** Why a watch on a computer's own event source can't move to the cloud. */
const COMPUTER_SOURCE_NEEDS: Record<string, string> = {
  command: "a command's output",
  file: "local files",
  stream: "a stream this computer holds open",
  mcp: "an MCP server on this computer",
};

const retarget = <P extends Extract<LocalCronPayload, { kind: "task" | "watch" }>>(
  payload: P,
  target: ScheduleTarget,
): P => {
  const { threadId: _previous, ...rest } = payload;
  if (target.kind === "thread") return { ...rest, threadId: target.threadId } as P;
  return { ...rest, route: target.kind } as P;
};

const buildPayloadPatch = (
  current: LocalCronPayload,
  args: Record<string, unknown>,
  context: ToolContext,
): LocalCronPayload | null => {
  const message = asTrimmedString(args.message);
  const prompt = asTrimmedString(args.prompt);
  const scriptPath = asTrimmedString(args.scriptPath);
  const script = typeof args.script === "string" ? args.script.trim() : "";
  const target =
    current.kind === "task" || current.kind === "watch"
      ? resolveScheduleTarget(args, { threadId: callerThreadId(context) }, "update")
      : undefined;
  const on = eventSourceArg(args.on);
  if (on && current.kind !== "watch") throw new Error("on only applies to a watch that runs on events.");
  if (current.kind === "watch") {
    const once = typeof args.once === "boolean" ? args.once : undefined;
    if (!prompt && !scriptPath && !script && !on && target === undefined && once === undefined) return null;
    if (on && !current.on) throw new Error("This watch runs on a schedule: remove it and add one with on to run it on events.");
    if (on && current.on && isCloudEventSource(on) !== isCloudEventSource(current.on)) {
      throw new Error("A watch stays where it runs: remove it and add a new one to move it between the cloud and this computer.");
    }
    const inCloud = current.on ? isCloudEventSource(current.on) : !current.scriptPath;
    if (scriptPath && inCloud) throw new Error("This watch runs in the cloud: replace its script, not a scriptPath.");
    if (script && !inCloud) throw new Error("This watch runs on this computer: replace its scriptPath, not a script.");
    const next = {
      ...current,
      ...(scriptPath ? { scriptPath } : {}),
      ...(script ? { script } : {}),
      ...(on ? { on } : {}),
      ...(prompt ? { instructions: prompt } : {}),
      ...(once !== undefined ? { once } : {}),
    };
    return target ? retarget(next, target) : next;
  }
  if (!message && !prompt && !scriptPath && !(current.kind === "task" && target)) return null;

  if (message) {
    if (current.kind !== "notify") {
      throw new Error(
        `message only applies to reminder entries (this entry is ${getCronTriggerKind(current)}).`,
      );
    }
    return { kind: "notify", text: message };
  }
  if (current.kind === "task" && (prompt || target)) {
    const next = { ...current, ...(prompt ? { prompt } : {}) };
    return target ? retarget(next, target) : next;
  }
  if (prompt) {
    if (current.kind === "agent") return { ...current, prompt };
    throw new Error(
      `prompt only applies to task entries (this entry is ${getCronTriggerKind(current)}).`,
    );
  }
  if (current.kind === "script") return { kind: "script", scriptPath };
  throw new Error(
    `scriptPath only applies to watch entries (this entry is ${getCronTriggerKind(current)}).`,
  );
};

const secretGivenIn = (payload: LocalCronPayload): boolean =>
  payload.kind === "watch" && payload.on?.source === "webhook" && Boolean(payload.on.verify?.secret);

/** A sample event tries a cloud event watch's script; a computer one is tried with ScriptDraft. */
const testEventOf = (args: Record<string, unknown>, payload: LocalCronPayload): { testEvent?: unknown } => {
  if (args.testEvent === undefined || args.testEvent === null) return {};
  const on = payload.kind === "watch" ? payload.on : undefined;
  if (!on || !isCloudEventSource(on)) {
    throw new Error(
      "testEvent tries the script of a cloud watch that runs on events (on: webhook or gmail). Dry-run a computer watch's script with ScriptDraft's event.",
    );
  }
  return { testEvent: args.testEvent };
};

export const handleScheduleAdd = async (
  scheduleApi: ScheduleToolApi | undefined,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> => {
  const api = requireScheduleApi(scheduleApi);
  const payload = buildPayloadForAdd(args, context);
  const reminderToSelf =
    asTrimmedString(args.kind) === "reminder" && payload.kind === "task" && !asTrimmedString(args.deliverTo) && !asTrimmedString(args.threadId);
  const onEvents = payload.kind === "watch" && payload.on !== undefined;
  if (!onEvents && (args.schedule === undefined || args.schedule === null)) {
    throw new Error(
      payload.kind === "watch"
        ? "A watch needs schedule (when to check) or on (the event that sets it off)."
        : "schedule is required: when to fire.",
    );
  }
  const record = await api.addCronJob({
    name: asTrimmedString(args.name),
    // An event watch's record keeps a time nothing fires by.
    schedule: onEvents ? { kind: "at", atMs: Date.now() } : (args.schedule as LocalCronSchedule),
    payload,
    conversationId: getConversationId(args, context),
    ...(asTrimmedString(args.description)
      ? { description: asTrimmedString(args.description) }
      : {}),
    ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    ...(typeof args.deleteAfterRun === "boolean"
      ? { deleteAfterRun: args.deleteAfterRun }
      : {}),
    ...(callerThreadId(context) ? { createdByThreadId: callerThreadId(context) } : {}),
    ...testEventOf(args, payload),
  });
  return {
    result: `Added ${getCronTriggerKind(record.payload)} "${record.name}" (${record.id}), ${whenNote(record)}.${eventSourceNote(eventSourceOfRecord(record), record.secret, secretGivenIn(payload))}${targetNote(record, context)}${watchCheckNote(record)}${sampleCheckNote(record.sampleFound)}${whereNote(record, payload)}${reminderToSelf ? REMINDER_TO_SELF_NOTE : ""}`,
    details: cronDetails("added", record),
  };
};

const targetNote = (record: LocalCronJobRecord, context: ToolContext): string =>
  record.payload.kind === "task" || record.payload.kind === "watch"
    ? scheduleTargetLabel(record.payload.threadId, callerThreadId(context))
    : "";

const whereNote = (record: LocalCronJobRecord, asked?: LocalCronPayload): string => {
  if (record.runsOn === "either") return EITHER_NOTE;
  if (asked?.kind === "watch" && asked.runsOn === "either" && record.id.startsWith("cron:")) {
    return " Stella has no cloud here (signed out, or chats kept only on this computer), so it runs only on this computer, while Stella is open; a run missed while Stella was closed happens once when it's back.";
  }
  const on = eventSourceOfRecord(record);
  if (on && !isCloudEventSource(on)) {
    return " It listens while Stella is open on this computer; what happens while Stella is closed is missed unless the source keeps it (an MCP event cursor, a stream's Last-Event-ID).";
  }
  if (record.id.startsWith("cron:")) {
    return " It lives only on this computer and runs while Stella is open here; a run missed while Stella was closed happens once when it's back.";
  }
  if (record.runsOn === "computer") {
    return " The user's plan runs scheduled work only on their computer, never in the cloud: it runs here, and if this computer is off or asleep when it's due, the user is told and it runs once the computer is back. Say so if they expected it to run with the computer off.";
  }
  return "";
};

const watchCheckNote = (record: LocalCronJobRecord): string => {
  if (record.payload.kind !== "watch" || record.payload.scriptPath || record.payload.on) return "";
  return record.lastOutputPreview
    ? ` Its first check already finds: ${record.lastOutputPreview} (not handed over; tell the user if it matters now).`
    : " Its first check ran clean and found nothing yet.";
};

export const handleScheduleList = async (
  scheduleApi: ScheduleToolApi | undefined,
  args: Record<string, unknown>,
  _context: ToolContext,
): Promise<ToolResult> => {
  const api = requireScheduleApi(scheduleApi);
  const listArgs = scheduleListArgsOf(args);
  const [jobs, heartbeats] = await Promise.all([
    api.listCronJobs(listArgs.jobId ? { jobId: listArgs.jobId } : undefined),
    api.listHeartbeats().catch(() => []),
  ]);
  if (listArgs.jobId) {
    const matchedJob = jobs.find((job) => job.id === listArgs.jobId);
    if (matchedJob) {
      const row = summarizeJob(matchedJob);
      const spent = isSpentOneShot(matchedJob);
      return {
        result: formatScheduleList(spent ? [] : [row], [], listArgs, spent ? [{ ...row, ran: true }] : []),
        details: { action: "list", count: jobs.length + heartbeats.length },
      };
    }
    const matchedHeartbeat = heartbeats.find((hb) => hb.id === listArgs.jobId);
    return {
      result: formatScheduleList([], matchedHeartbeat ? [summarizeHeartbeat(matchedHeartbeat)] : [], listArgs, []),
      details: { action: "list", count: jobs.length + heartbeats.length },
    };
  }
  const liveRows: ScheduleListRow[] = [];
  const spentRows: ScheduleListRow[] = [];
  for (const job of jobs) {
    if (isSpentOneShot(job)) spentRows.push(summarizeJob(job));
    else liveRows.push(summarizeJob(job));
  }
  return {
    result: formatScheduleList(
      liveRows,
      heartbeats.map(summarizeHeartbeat),
      listArgs,
      spentRows,
    ),
    details: { action: "list", count: jobs.length + heartbeats.length },
  };
};

const updateHeartbeat = async (
  api: ScheduleToolApi,
  heartbeat: LocalHeartbeatConfigRecord,
  args: Record<string, unknown>,
): Promise<ToolResult> => {
  for (const field of ["message", "scriptPath", "name"] as const) {
    if (asTrimmedString(args[field])) {
      throw new Error(
        `${field} does not apply to a heartbeat check-in (${heartbeat.id}).`,
      );
    }
  }
  let intervalMs: number | undefined;
  if (args.schedule !== undefined) {
    const schedule = args.schedule as Partial<LocalCronSchedule> | null;
    if (
      !schedule ||
      schedule.kind !== "every" ||
      typeof (schedule as { everyMs?: unknown }).everyMs !== "number"
    ) {
      throw new Error(
        "Heartbeat cadence must be schedule: { kind: 'every', everyMs }.",
      );
    }
    intervalMs = (schedule as { everyMs: number }).everyMs;
  }
  const record = await api.upsertHeartbeat({
    conversationId: heartbeat.conversationId,
    ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    intervalMs: intervalMs ?? heartbeat.intervalMs,
    ...(typeof args.prompt === "string" ? { prompt: args.prompt } : {}),
  });
  return {
    result: `Updated check-in "${heartbeatDisplayName(record)}" (${record.id}): ${record.enabled ? "active" : "paused"}, every ${Math.round(record.intervalMs / 60000)} min; next fire ${new Date(record.nextRunAtMs).toISOString()}.`,
    details: heartbeatDetails("updated", record),
  };
};

export const handleScheduleUpdate = async (
  scheduleApi: ScheduleToolApi | undefined,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> => {
  const api = requireScheduleApi(scheduleApi);
  const jobId = asTrimmedString(args.jobId);
  if (!jobId) {
    throw new Error("jobId is required.");
  }
  const existing = (await api.listCronJobs({ jobId })).find((job) => job.id === jobId);
  if (!existing) {
    const heartbeat = await findHeartbeat(api, jobId);
    if (heartbeat) {
      return await updateHeartbeat(api, heartbeat, args);
    }
    return { error: `No schedule entry found with jobId ${jobId}.` };
  }
  const payloadPatch = buildPayloadPatch(existing.payload, args, context);
  const record = await api.updateCronJob(jobId, {
    ...(asTrimmedString(args.name) ? { name: asTrimmedString(args.name) } : {}),
    ...(args.schedule !== undefined
      ? { schedule: args.schedule as LocalCronSchedule }
      : {}),
    ...(payloadPatch ? { payload: payloadPatch } : {}),
    ...(typeof args.description === "string"
      ? { description: args.description }
      : {}),
    ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    ...(typeof args.deleteAfterRun === "boolean"
      ? { deleteAfterRun: args.deleteAfterRun }
      : {}),
    ...testEventOf(args, payloadPatch ?? existing.payload),
  });
  if (!record) {
    return { error: `No schedule entry found with jobId ${jobId}.` };
  }
  return {
    result: `Updated ${getCronTriggerKind(record.payload)} "${record.name}" (${record.id}), ${whenNote(record)}.${args.on !== undefined ? eventSourceNote(eventSourceOfRecord(record), record.secret) : ""}${payloadPatch ? targetNote(record, context) : ""}${payloadPatch?.kind === "watch" && payloadPatch.script ? watchCheckNote(record) : ""}${sampleCheckNote(record.sampleFound)}`,
    details: cronDetails("updated", record),
  };
};

export const handleScheduleRemove = async (
  scheduleApi: ScheduleToolApi | undefined,
  args: Record<string, unknown>,
): Promise<ToolResult> => {
  const api = requireScheduleApi(scheduleApi);
  const jobId = asTrimmedString(args.jobId);
  if (!jobId) {
    throw new Error("jobId is required.");
  }
  const removed = await api.removeCronJob(jobId);
  if (!removed) {
    const heartbeat = await findHeartbeat(api, jobId);
    if (heartbeat) {
      const record = await api.upsertHeartbeat({
        conversationId: heartbeat.conversationId,
        enabled: false,
        intervalMs: heartbeat.intervalMs,
      });
      return {
        result: `Turned off check-in "${heartbeatDisplayName(record)}" (${record.id}). Check-ins are disabled rather than deleted; re-enable it later with schedule_update if wanted.`,
        details: heartbeatDetails("removed", record),
      };
    }
    return { error: `No schedule entry found with jobId ${jobId}.` };
  }
  return {
    result: `Removed schedule entry ${jobId}.`,
    details: cronDetails("removed", { id: jobId }),
  };
};
