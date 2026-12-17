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
import fs from "node:fs/promises";
import {
  createScheduleScriptAuthEnv,
  runScheduleScript,
  scheduleScriptsDir,
  scriptBaselinePath,
  SCRIPT_RUN_TIMEOUT_MS,
  writeModuleCheckScript,
} from "../shared/schedule-scripts.js";
import type { ScheduleToolApi, ToolContext, ToolResult } from "./types.js";
import {
  EITHER_IS_FOR_WATCHES,
  EITHER_NOTE,
  eventSourceArg,
  eventSourceNote,
  sampleCheckNote,
  eventSourceWhen,
  formatScheduleList,
  scheduleActionOf,
  scheduleListArgsOf,
  shownNextRun,
  resolveReminderTarget,
  resolveScheduleTarget,
  scheduleModelFor,
  scheduleModelNote,
  scheduleTargetLabel,
  REMINDER_TO_SELF_NOTE,
  type ScheduleListRow,
  type ScheduleTarget,
} from "./defs/schedule-manage-def.js";
import { scheduleModelArg } from "@stella/contracts/schedule-model";

export type ScheduleToolOptions = {
  scheduleApi?: ScheduleToolApi;
  stellaDataDir: string;
  getStellaSiteAuth?: () => { baseUrl: string; authToken: string } | null;
  getCloudBackendAuth?: () => { baseUrl: string; authToken: string } | null;
};

const requireScheduleApi = (scheduleApi?: ScheduleToolApi): ScheduleToolApi => {
  if (!scheduleApi) {
    throw new Error("Scheduling is not configured on this device.");
  }
  return scheduleApi;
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
    ...(usedModel(payload) ? { model: usedModel(payload) } : {}),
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

const deliverToOf = (payload: Extract<LocalCronPayload, { kind: "task" | "watch" }>): "orchestrator" | "agent" | "thread" =>
  payload.threadId ? "thread" : (payload.route ?? "orchestrator");

const usedModel = (payload: LocalCronPayload): string | undefined =>
  (payload.kind === "task" || payload.kind === "watch") && deliverToOf(payload) !== "orchestrator" && payload.model
    ? payload.model
    : undefined;

const modelNote = (record: LocalCronJobRecord): string =>
  record.payload.kind === "task" || record.payload.kind === "watch"
    ? scheduleModelNote(record.payload.model, deliverToOf(record.payload))
    : "";

type BuiltPayload = { payload: LocalCronPayload; computerScript?: string };

const buildPayloadForAdd = (
  args: Record<string, unknown>,
  context: ToolContext,
): BuiltPayload => {
  const kind = asTrimmedString(args.kind);
  if (args.runsOn === "either" && kind !== "watch") throw new Error(EITHER_IS_FOR_WATCHES);
  if (kind !== "watch" && args.on !== undefined) throw new Error('Only kind="watch" takes on.');
  const model = scheduleModelFor(kind, args.model);
  if (kind === "reminder") {
    const message = asTrimmedString(args.message);
    if (!message) {
      throw new Error('kind="reminder" requires message.');
    }
    const to = resolveReminderTarget(args, { threadId: callerThreadId(context) });
    return {
      payload:
        to.kind === "user"
          ? { kind: "notify", text: message }
          : { kind: "task", prompt: message, route: "agent", threadId: to.threadId },
    };
  }
  const target = resolveScheduleTarget(args, { threadId: callerThreadId(context) }, "add");
  if (kind === "task") {
    const prompt = asTrimmedString(args.prompt);
    if (!prompt) {
      throw new Error('kind="task" requires prompt.');
    }
    return {
      payload: {
        kind: "task",
        prompt,
        route: target?.kind === "orchestrator" ? "orchestrator" : "agent",
        ...(target?.kind === "thread" ? { threadId: target.threadId } : {}),
        ...(model ? { model } : {}),
      },
    };
  }
  if (kind === "watch") {
    const instructions = asTrimmedString(args.prompt);
    const watchOptions = {
      ...(instructions ? { instructions } : {}),
      ...(target?.kind === "agent" ? { route: "agent" as const } : {}),
      ...(target?.kind === "thread" ? { threadId: target.threadId } : {}),
      ...(model ? { model } : {}),
      ...(args.once === true ? { once: true } : {}),
    };
    if (target?.kind === "agent" && !instructions) {
      throw new Error('deliverTo="agent" needs prompt: the action the user approved.');
    }
    const either = args.runsOn === "either";
    const script = typeof args.script === "string" ? args.script.trim() : "";
    const on = eventSourceArg(args.on);
    if (on) {
      if (args.schedule !== undefined) throw new Error("A watch has one trigger: schedule or on, not both.");
      if (isCloudEventSource(on)) {
        if (args.runsOn === "computer") {
          throw new Error(`A watch on ${on.source === "gmail" ? "new mail" : "a webhook"} runs in the cloud: leave out runsOn "computer".`);
        }
        return {
          payload: { kind: "watch", on, ...(script ? { script } : {}), ...watchOptions, ...(either ? { runsOn: "either" as const } : {}) },
        };
      }
      if (either) {
        throw new Error(
          `A watch on ${COMPUTER_SOURCE_NEEDS[on.source] ?? `a ${on.source}`} can't run in the cloud, so it can't be "either": use runsOn "computer".`,
        );
      }
      if (args.runsOn === "cloud") {
        throw new Error(`A watch on a ${on.source} runs on this computer: use runsOn "computer".`);
      }
      return { payload: { kind: "watch", on, ...watchOptions }, ...(script ? { computerScript: script } : {}) };
    }
    if (!script) {
      throw new Error(
        "A watch on a schedule requires script: an ES module whose default export checks and returns { found, state }.",
      );
    }
    if (args.runsOn === "computer") {
      return { payload: { kind: "watch", ...watchOptions }, computerScript: script };
    }
    return { payload: { kind: "watch", script, ...watchOptions, ...(either ? { runsOn: "either" as const } : {}) } };
  }
  throw new Error('kind must be "reminder", "task", or "watch".');
};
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
): BuiltPayload | null => {
  const message = asTrimmedString(args.message);
  const prompt = asTrimmedString(args.prompt);
  const script = typeof args.script === "string" ? args.script.trim() : "";
  const target =
    current.kind === "task" || current.kind === "watch"
      ? resolveScheduleTarget(args, { threadId: callerThreadId(context) }, "update")
      : undefined;
  const model = scheduleModelArg(args.model);
  if (model && current.kind !== "task" && current.kind !== "watch") {
    throw new Error(`model only applies to a task or watch (this entry is ${getCronTriggerKind(current)}).`);
  }
  const on = eventSourceArg(args.on);
  if (on && current.kind !== "watch") throw new Error("on only applies to a watch that runs on events.");
  if (current.kind === "watch") {
    const once = typeof args.once === "boolean" ? args.once : undefined;
    const clearFilter = args.script === "" && current.on !== undefined && !isCloudEventSource(current.on);
    if (!prompt && !script && !clearFilter && !on && target === undefined && once === undefined && model === undefined) return null;
    if (on && !current.on) throw new Error("This watch runs on a schedule: remove it and add one with on to run it on events.");
    if (on && current.on && isCloudEventSource(on) !== isCloudEventSource(current.on)) {
      throw new Error("A watch stays where it runs: remove it and add a new one to move it between the cloud and this computer.");
    }
    const onComputer = current.on ? !isCloudEventSource(current.on) : Boolean(current.scriptPath);
    const { script: _script, scriptPath: _scriptPath, ...unfiltered } = current;
    const next = {
      ...(clearFilter ? unfiltered : current),
      ...(script && !onComputer ? { script } : {}),
      ...(on ? { on } : {}),
      ...(prompt ? { instructions: prompt } : {}),
      ...(once !== undefined ? { once } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    return { payload: target ? retarget(next, target) : next, ...(script && onComputer ? { computerScript: script } : {}) };
  }
  if (!message && !prompt && !script && !(current.kind === "task" && (target || model !== undefined))) return null;

  if (message) {
    if (current.kind !== "notify") {
      throw new Error(
        `message only applies to reminder entries (this entry is ${getCronTriggerKind(current)}).`,
      );
    }
    return { payload: { kind: "notify", text: message } };
  }
  if (current.kind === "task" && (prompt || target || model !== undefined)) {
    const next = { ...current, ...(prompt ? { prompt } : {}), ...(model !== undefined ? { model } : {}) };
    return { payload: target ? retarget(next, target) : next };
  }
  if (prompt) {
    if (current.kind === "agent") return { payload: { ...current, prompt } };
    throw new Error(
      `prompt only applies to task entries (this entry is ${getCronTriggerKind(current)}).`,
    );
  }
  if (current.kind === "script") return { payload: current, computerScript: script };
  throw new Error(
    `script only applies to watch entries (this entry is ${getCronTriggerKind(current)}).`,
  );
};

const secretGivenIn = (payload: LocalCronPayload): boolean =>
  payload.kind === "watch" && payload.on?.source === "webhook" && Boolean(payload.on.verify?.secret);

const testEventOf = (args: Record<string, unknown>, built: BuiltPayload): { testEvent?: unknown } => {
  if (args.testEvent === undefined || args.testEvent === null) return {};
  const on = built.payload.kind === "watch" ? built.payload.on : undefined;
  if (!on) {
    throw new Error("testEvent is for a watch that runs on events (on); a watch on a clock runs its script once when it is saved.");
  }
  if (isCloudEventSource(on)) return { testEvent: args.testEvent };
  if (!built.computerScript) throw new Error("testEvent needs the script to try on it: pass script with it.");
  return {};
};

type ComputerCheck = { scriptPath: string; found: string; sample: boolean };

const discardCheckScript = async (scriptPath: string): Promise<void> => {
  await Promise.all([
    fs.rm(scriptPath, { force: true }).catch(() => undefined),
    fs.rm(scriptBaselinePath(scriptPath), { force: true }).catch(() => undefined),
  ]);
};

const discardUnlessSaved = async (api: ScheduleToolApi, scriptPath: string): Promise<void> => {
  const jobs = await api.listCronJobs().catch(() => null);
  if (!jobs || jobs.some((job) => (job.payload.kind === "watch" || job.payload.kind === "script") && job.payload.scriptPath === scriptPath)) return;
  await discardCheckScript(scriptPath);
};

const NAMED_EVENT_SOURCES = new Set(["mcp", "stream"]);

const sampleEventOf = (on: ScheduleEventSource, testEvent: unknown) => {
  const envelope =
    NAMED_EVENT_SOURCES.has(on.source) &&
    testEvent !== null &&
    typeof testEvent === "object" &&
    !Array.isArray(testEvent) &&
    "data" in testEvent &&
    typeof (testEvent as { name?: unknown }).name === "string"
      ? (testEvent as { name: string; data: unknown })
      : null;
  return {
    source: on.source,
    id: "sample",
    receivedAt: Date.now(),
    ...(envelope ? { name: envelope.name, data: envelope.data } : { data: testEvent }),
  };
};

const prepareComputerCheck = async (
  options: ScheduleToolOptions,
  name: string,
  source: string,
  on: ScheduleEventSource | undefined,
  testEvent: unknown,
): Promise<ComputerCheck> => {
  const scriptPath = writeModuleCheckScript(scheduleScriptsDir(options.stellaDataDir), name, source);
  const eventPath = `${scriptPath}.event.json`;
  const sample = on && testEvent !== undefined && testEvent !== null ? sampleEventOf(on, testEvent) : undefined;
  let failure: string;
  let found = "";
  try {
    if (sample) await fs.writeFile(eventPath, JSON.stringify(sample), { mode: 0o600 });
    const authEnv = createScheduleScriptAuthEnv(
      options.getStellaSiteAuth?.() ?? null,
      options.getCloudBackendAuth?.()?.baseUrl ?? null,
    );
    const run = await runScheduleScript(scriptPath, {
      env: {
        ...(authEnv ?? {}),
        ...(sample ? { STELLA_EVENT_FILE: eventPath } : on ? { STELLA_CHECK_LOAD_ONLY: "1" } : {}),
      },
    });
    failure = run.timedOut
      ? `The check took longer than ${SCRIPT_RUN_TIMEOUT_MS / 1000}s.`
      : run.exitCode !== 0
        ? run.stderr.replace(/\s*Bun v\S+ \([^)]*\)\s*$/u, "").trim() || `The check exited with code ${run.exitCode}.`
        : "";
    found = run.stdout.trim();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    await fs.rm(eventPath, { force: true }).catch(() => undefined);
    if (on) await fs.rm(scriptBaselinePath(scriptPath), { force: true }).catch(() => undefined);
  }
  if (failure) {
    await discardCheckScript(scriptPath);
    throw new Error(
      `The watch script failed ${sample ? "on the sample event" : on ? "to load" : "its first check"}, so it was not saved. Fix it and try again.\n${failure}`,
    );
  }
  return { scriptPath, found: on && !sample ? "" : found, sample: sample !== undefined };
};
const computerCheckNote = (check: ComputerCheck | undefined, on: ScheduleEventSource | undefined): string => {
  if (!check) return "";
  if (check.sample) return sampleCheckNote(check.found);
  if (on) return "";
  return check.found
    ? ` Its first check already finds: ${check.found} (not handed over; tell the user if it matters now).`
    : " Its first check ran clean and found nothing yet.";
};
const withScriptPath = (payload: LocalCronPayload, scriptPath: string): LocalCronPayload =>
  payload.kind === "watch" || payload.kind === "script" ? { ...payload, scriptPath } : payload;

const handleScheduleAdd = async (
  options: ScheduleToolOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> => {
  const api = requireScheduleApi(options.scheduleApi);
  const built = buildPayloadForAdd(args, context);
  const { payload } = built;
  const reminderToSelf =
    asTrimmedString(args.kind) === "reminder" && payload.kind === "task" && !asTrimmedString(args.deliverTo) && !asTrimmedString(args.threadId);
  const on = payload.kind === "watch" ? payload.on : undefined;
  if (!on && (args.schedule === undefined || args.schedule === null)) {
    throw new Error(
      payload.kind === "watch"
        ? "A watch needs schedule (when to check) or on (the event that sets it off)."
        : "schedule is required: when to fire.",
    );
  }
  const name = asTrimmedString(args.name);
  if (!name) throw new Error("name is required: a short label for it.");
  const testEvent = testEventOf(args, built);
  const check = built.computerScript
    ? await prepareComputerCheck(options, name, built.computerScript, on, args.testEvent)
    : undefined;
  let record: LocalCronJobRecord;
  try {
    record = await api.addCronJob({
      name,
      schedule: on ? { kind: "at", atMs: Date.now() } : (args.schedule as LocalCronSchedule),
      payload: check ? withScriptPath(payload, check.scriptPath) : payload,
      conversationId: context.conversationId,
      ...(asTrimmedString(args.description)
        ? { description: asTrimmedString(args.description) }
        : {}),
      ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
      ...(callerThreadId(context) ? { createdByThreadId: callerThreadId(context) } : {}),
      ...testEvent,
    });
  } catch (error) {
    if (check) await discardUnlessSaved(api, check.scriptPath);
    throw error;
  }
  return {
    result: `Added ${getCronTriggerKind(record.payload)} "${record.name}" (${record.id}), ${whenNote(record)}.${eventSourceNote(eventSourceOfRecord(record), record.secret, secretGivenIn(payload))}${targetNote(record, context)}${modelNote(record)}${watchCheckNote(record)}${computerCheckNote(check, on)}${sampleCheckNote(record.sampleFound)}${whereNote(record, payload)}${reminderToSelf ? REMINDER_TO_SELF_NOTE : ""}`,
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

const handleScheduleList = async (
  options: ScheduleToolOptions,
  args: Record<string, unknown>,
): Promise<ToolResult> => {
  const api = requireScheduleApi(options.scheduleApi);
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
  for (const field of ["message", "script", "name"] as const) {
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

const handleScheduleUpdate = async (
  options: ScheduleToolOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> => {
  const api = requireScheduleApi(options.scheduleApi);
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
  const built = buildPayloadPatch(existing.payload, args, context);
  const testEvent = testEventOf(args, built ?? { payload: existing.payload });
  const nextPayload = built?.payload ?? existing.payload;
  const on = nextPayload.kind === "watch" ? nextPayload.on : undefined;
  const check = built?.computerScript
    ? await prepareComputerCheck(options, asTrimmedString(args.name) || existing.name, built.computerScript, on, args.testEvent)
    : undefined;
  const payloadPatch = built ? (check ? withScriptPath(built.payload, check.scriptPath) : built.payload) : undefined;
  let record: LocalCronJobRecord | null;
  try {
    record = await api.updateCronJob(jobId, {
      ...(asTrimmedString(args.name) ? { name: asTrimmedString(args.name) } : {}),
      ...(args.schedule !== undefined
        ? { schedule: args.schedule as LocalCronSchedule }
        : {}),
      ...(payloadPatch ? { payload: payloadPatch } : {}),
      ...(typeof args.description === "string"
        ? { description: args.description }
        : {}),
      ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
      ...testEvent,
    });
  } catch (error) {
    if (check) await discardUnlessSaved(api, check.scriptPath);
    throw error;
  }
  if (!record) {
    if (check) await discardCheckScript(check.scriptPath);
    return { error: `No schedule entry found with jobId ${jobId}.` };
  }
  return {
    result: `Updated ${getCronTriggerKind(record.payload)} "${record.name}" (${record.id}), ${whenNote(record)}.${args.on !== undefined ? eventSourceNote(eventSourceOfRecord(record), record.secret) : ""}${payloadPatch ? targetNote(record, context) : ""}${args.model !== undefined ? modelNote(record) || " It runs on the configured model." : ""}${payloadPatch?.kind === "watch" && payloadPatch.script ? watchCheckNote(record) : ""}${computerCheckNote(check, on)}${sampleCheckNote(record.sampleFound)}`,
    details: cronDetails("updated", record),
  };
};

const handleScheduleRemove = async (
  options: ScheduleToolOptions,
  args: Record<string, unknown>,
): Promise<ToolResult> => {
  const api = requireScheduleApi(options.scheduleApi);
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
        result: `Turned off check-in "${heartbeatDisplayName(record)}" (${record.id}). Check-ins are disabled rather than deleted; turn it back on with update and enabled: true if wanted.`,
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

export const handleSchedule = async (
  options: ScheduleToolOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> => {
  const action = scheduleActionOf(args);
  if (action === "add") return await handleScheduleAdd(options, args, context);
  if (action === "update") return await handleScheduleUpdate(options, args, context);
  if (action === "remove") return await handleScheduleRemove(options, args);
  return await handleScheduleList(options, args);
};