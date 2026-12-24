import {
  describeEventSource,
  isEventIdle,
  senderMakesSecret,
  type ScheduleEventSource,
} from "@stella/contracts/schedule-triggers";
import { scheduleModelArg } from "@stella/contracts/schedule-model";

export const SCHEDULE_TOOL_NAME = "schedule";

export const SCHEDULE_SEARCH_TERMS = [
  "schedule",
  "schedules",
  "scheduling",
  "reminder",
  "remind",
  "recurring",
  "cron",
  "daily",
  "weekly",
  "timer",
  "alarm",
  "watch",
  "watcher",
  "monitor",
  "sensor",
  "notify",
  "automation",
  "task",
  "webhook",
  "trigger",
  "event",
  "subscribe",
  "script",
  "check",
  "poll",
] as const;

const WHEN_PROPERTY = {
  type: "object",
  description:
    "When to fire: { kind: 'at', atMs } once at an epoch ms | { kind: 'every', everyMs, anchorMs? } | { kind: 'cron', expr, tz? } (5-field cron; without tz it runs at that clock time wherever the user is, following their time zone; pass an IANA tz only for a time tied to a specific other place). A heartbeat:… check-in takes only { kind: 'every', everyMs }.",
  properties: {
    kind: { type: "string", enum: ["at", "every", "cron"] },
    atMs: { type: "number" },
    everyMs: { type: "number" },
    anchorMs: { type: "number" },
    expr: { type: "string" },
    tz: { type: "string" },
  },
  required: ["kind"],
} as const;

const EVENT_SOURCE_PROPERTY = {
  type: "object",
  description:
    "kind='watch': the event that sets it off, in place of schedule. In the cloud: { source: 'webhook', verify? } makes a private URL any service can POST to (verify: { type: 'github' | 'stripe' | 'slack' | 'standard', secret? } checks that provider's signature ('standard' is Standard Webhooks, used by MCP event webhooks); { type: 'hmac', header, secret?, algorithm?, encoding?, prefix? } checks an HMAC of the body; { type: 'token', header, secret? } checks a fixed header value; a secret you leave out is made and returned once, except stripe and slack, which make their own: set it with update once the user has it); { source: 'gmail', account?, from?, subject?, query? } fires on new mail matching every filter given (query is a Gmail search; needs Email on). With runsOn 'computer': { source: 'command', command } (each stdout line of a long-running command is an event), { source: 'file', path } (a file or folder changes), { source: 'stream', url, headers? } (an SSE or WebSocket stream), { source: 'mcp', server, event?, arguments?, resource? } (an event a connected MCP server offers, or its notifications when event is left out).",
  properties: {
    source: { type: "string", enum: ["webhook", "gmail", "command", "file", "stream", "mcp"] },
    verify: { type: "object" },
    account: { type: "string" },
    from: { type: "string" },
    subject: { type: "string" },
    query: { type: "string" },
    command: { type: "string" },
    path: { type: "string" },
    url: { type: "string" },
    headers: { type: "object" },
    server: { type: "string" },
    event: { type: "string" },
    arguments: { type: "object" },
    resource: { type: "string" },
  },
  required: ["source"],
} as const;

export type ScheduleToolDescriptor = {
  name: typeof SCHEDULE_TOOL_NAME;
  label: string;
  workingText: string;
  description: string;
  parameters: Record<string, unknown>;
};

export const SCHEDULE_ACTIONS = ["add", "list", "update", "remove"] as const;

export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

export const scheduleActionOf = (args: Record<string, unknown>): ScheduleAction => {
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if ((SCHEDULE_ACTIONS as readonly string[]).includes(action)) return action as ScheduleAction;
  throw new Error("action must be 'add', 'list', 'update' or 'remove'.");
};

export const SCHEDULE_TOOL_DESCRIPTOR: ScheduleToolDescriptor = {
  name: SCHEDULE_TOOL_NAME,
  label: "Schedule",
  workingText: "Scheduling",
  description:
    "Reminders, tasks and watches. action 'add' creates a reminder (message, delivered as written with no AI: to the user from Stella, back to the calling agent's own thread from an agent), a task (an agent runs prompt at each fire and reports back, or an existing agent thread is messaged with it) or a watch (an AI-free check script on a repeating schedule, in the cloud or with runsOn 'computer' here; only a finding or failure wakes AI). A watch can run on events instead of a clock: give it on (a webhook, new mail, a command, a file, a stream, an MCP server) and it wakes within about a second of the event, with nothing running in between; its script, optional then, sees each event and stays silent unless it returns a finding. 'list' indexes every entry and conversation check-in, one line each: jobId | name | kind | next fire | description, then paused or failing when it is; jobId shows one in full, query keeps the entries whose name, description or id has all its words. 'update' changes an entry by jobId: pass only the fields to change (it keeps its kind; an event watch's webhook URL stays the same). A heartbeat:… check-in takes enabled, schedule { kind: 'every', everyMs } and prompt. 'remove' deletes an entry by jobId (a webhook watch's URL stops working at once); a heartbeat:… id turns that check-in off instead. Limits: repeats at least 15 minutes apart (watches 5), at most 300 schedules (one-time ones that already ran don't count), a daily budget of scheduled runs, and at most 12 wakes an hour per event watch (events past that arrive together in the next wake). On a computer signed out of Stella, or one keeping chats only on itself (cloud sync off), every schedule lives only on that computer (a watch then needs runsOn 'computer'). On a plan without cloud runs (Free), tasks and a watch's findings run only on the user's computer: if it is off or asleep when one is due, the user is told and it runs once the computer is back. An agent that schedules anything gets it on its own thread by default: at fire time it resumes with its whole context, and its report goes where its reports always go, without waking Stella first or showing the user anything. A task or watch that starts an agent runs it on the user's configured model unless you pass model: for routine scheduled work, pass one that fits the work instead of leaving it on an expensive default.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...SCHEDULE_ACTIONS] },
      jobId: {
        type: "string",
        description:
          "update, remove, or list one entry in full: the id add or list returned (cron:… or a cloud id for reminders, tasks and watches; heartbeat:… for a conversation check-in).",
      },
      query: {
        type: "string",
        description: "list: words that must all appear in an entry's name, description or id (any case).",
      },
      name: { type: "string", description: "Short label shown in lists and notifications." },
      kind: { type: "string", enum: ["reminder", "task", "watch"], description: "add: what it is." },
      schedule: WHEN_PROPERTY,
      on: EVENT_SOURCE_PROPERTY,
      script: {
        type: "string",
        description:
          "kind='watch': its check, an ES module `export default async function check({ state, event }) { ... return { found, state } }`. state is what it returned last time (null at first). Return a non-empty found describing what it found only when there is something to act on; throw when the check itself fails. No AI and no secrets. In the cloud it may fetch, with no local files. With runsOn 'computer' it runs here under Bun with this machine's files, commands and network (import node:fs, node:child_process), 30 s per run. It runs once before it is saved (on testEvent, for a watch with on) and the result says what it found; one that fails is not saved. With on it is optional and runs per event: event is { source, id, receivedAt, data, ... } (data: a webhook's body, parsed when JSON, with headers, query and verified beside it; for gmail { account, messageId, threadId, from, fromAddress, to, cc, subject, text, labels, attachments }; a command's output line or a stream's message, parsed when JSON; a file watcher's { path, changes }; an MCP event's payload). Without a script every event is a finding; on update, script '' drops the filter of a watch on this computer's events.",
      },
      testEvent: {
        description:
          "A watch with on and a script: a sample of what the source delivers, as event.data (a webhook's JSON body exactly as the sender posts it; for gmail the mail object; a command's line, a stream's message, a file watcher's { path, changes }; for an MCP or stream event that has a name, { name, data }). The script runs on it once before saving and the result says what it found; nothing is delivered. Use the sender's documented payload.",
      },
      message: {
        type: "string",
        description:
          "kind='reminder': what you will say when it fires, written now in your own voice and complete. Delivered as is, with no AI: to the user from Stella, or to your own thread from an agent (deliverTo 'user' for a reminder the user asked an agent for).",
      },
      prompt: {
        type: "string",
        description:
          "kind='task': the work, as the brief an agent gets at fire time (or you, with deliverTo 'orchestrator'; or the message the target thread gets, with deliverTo 'thread'). kind='watch': what to do with a finding, as the user put it (tell them, ask them, or act; with deliverTo 'agent', the approved action itself). A heartbeat:… check-in: what each check-in does. Make it self-contained.",
      },
      runsOn: {
        type: "string",
        enum: ["cloud", "computer", "either"],
        description:
          "kind='watch': where its check runs. 'cloud' (default): it needs nothing local and runs with the computer off. 'computer': it needs this machine (local files, a command's output, a site signed in here), or the cloud is off. 'either': it prefers this computer but can run anywhere (the user wants it local, say on their own network, yet it must not stop while the computer is off): its script runs here while this computer is on and in the cloud while it is off, its state following it; on a computer signed out of Stella it runs only here. A watch stays where it runs: remove it and add a new one to move it.",
      },
      deliverTo: {
        type: "string",
        enum: ["user", "orchestrator", "agent", "thread", "new-agent"],
        description:
          "kind='reminder': 'user' (default for Stella) shows it to the user in their chat, with Done and Snooze and a phone push; 'thread' (default for an agent) messages an agent thread (threadId, else your own) with it instead, and the user sees nothing. An agent passes 'user' only for a reminder the user asked it for, never to wake itself. kind='task': 'agent' (default for Stella) starts a new agent on prompt; 'orchestrator' only when it needs Stella's judgment at fire time; 'thread' messages an existing agent thread (threadId) with prompt, which resumes it with its own context. kind='watch': who handles a finding; 'orchestrator' (default for Stella) wakes Stella to tell, ask or act as prompt says, 'agent' starts an agent on prompt right away, for an action the user already approved (\"book it when it opens\"), 'thread' hands the finding to an existing agent thread. A webhook watch that wakes an agent or a thread needs verify. When an agent calls this, leaving deliverTo out, 'thread' and 'agent' all wake that agent itself, with its own context, model and level; only 'new-agent' starts a fresh agent that knows nothing but prompt, and 'orchestrator' wakes Stella.",
      },
      threadId: {
        type: "string",
        description:
          "deliverTo 'thread': the existing agent to message at fire time, so the one already doing the work picks up its own follow-up. Defaults to the calling agent's own thread; if that thread is gone when it fires, Stella gets it, with a note.",
      },
      model: {
        type: "string",
        description:
          "kind='task' or 'watch': the model the agent it starts runs on at every fire, written as for spawn_agent ('<provider>/<model>', 'claude-code/<model>', 'antigravity/<model>', 'stella/<model>'; ':low' to ':max' for reasoning; ':fast' last). Pick one that fits the work: a routine check or merge seldom needs the model you run on. Omitted, it runs on the user's configured model. On update, 'default' goes back to that. With deliverTo 'thread' leave it out to keep that agent's own model; given, the agent switches to it when this fires, as with send_message's model. Ignored with deliverTo 'orchestrator'. Nothing stands in for a model that can't run where it fires (signed out, or an antigravity model in the cloud): that run fails and Stella is told why.",
      },
      once: {
        type: "boolean",
        description:
          "kind='watch': stop after the first finding is handed over (a one-off question). Leave false to keep watching.",
      },
      description: { type: "string", description: "One line on what it is for, shown beside its name in the list." },
      enabled: { type: "boolean", description: "update: pause (false) or resume (true)." },
    },
    required: ["action"],
  },
};
export type ScheduleTarget =
  | { kind: "orchestrator" }
  | { kind: "agent" }
  | { kind: "thread"; threadId: string };

/** Starts a fresh agent whoever asks. From an agent, plain 'agent' means itself. */
const NEW_AGENT = "new-agent";

const STELLA_TARGET = "stella";

const threadTarget = (threadId: string): ScheduleTarget => {
  if (threadId.toLowerCase() === STELLA_TARGET) {
    throw new Error("To have Stella handle it, use deliverTo 'orchestrator' instead of a threadId.");
  }
  return { kind: "thread", threadId };
};

export const resolveScheduleTarget = (
  args: Record<string, unknown>,
  caller: { threadId?: string },
  mode: "add" | "update",
): ScheduleTarget | undefined => {
  const deliverTo = typeof args.deliverTo === "string" ? args.deliverTo.trim() : "";
  const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
  if (deliverTo === "user") {
    throw new Error("deliverTo 'user' is for a reminder. A task or watch goes to Stella ('orchestrator'), a new agent ('new-agent') or an agent thread ('thread').");
  }
  if (deliverTo && deliverTo !== "orchestrator" && deliverTo !== "agent" && deliverTo !== NEW_AGENT && deliverTo !== "thread") {
    throw new Error("deliverTo must be 'orchestrator', 'thread', 'agent' or 'new-agent'.");
  }
  if (deliverTo === "orchestrator" || deliverTo === "agent" || deliverTo === NEW_AGENT) {
    if (threadId) throw new Error(`threadId goes with deliverTo 'thread', not '${deliverTo}'.`);
    if (deliverTo === "agent" && caller.threadId) {
      if (mode === "update" || (typeof args.model === "string" && args.model.trim())) {
        throw new Error("Say which agent: deliverTo 'thread' wakes you, 'new-agent' starts a fresh agent.");
      }
      return threadTarget(caller.threadId);
    }
    return { kind: deliverTo === "orchestrator" ? "orchestrator" : "agent" };
  }
  if (threadId) return threadTarget(threadId);
  if (deliverTo === "thread") {
    if (!caller.threadId) {
      throw new Error("deliverTo 'thread' needs threadId: the thread_id of the agent to message when it fires.");
    }
    return threadTarget(caller.threadId);
  }
  return mode === "add" && caller.threadId ? threadTarget(caller.threadId) : undefined;
};

export const scheduleModelFor = (kind: string, value: unknown): string | undefined => {
  const model = scheduleModelArg(value);
  if (model && kind === "reminder") throw new Error("A reminder is delivered as written with no AI, so it takes no model.");
  return model;
};

export const scheduleModelNote = (model: string | undefined, deliverTo: "orchestrator" | "agent" | "thread"): string =>
  !model
    ? ""
    : deliverTo === "orchestrator"
      ? " Stella handles it at fire time on her own model, so its model isn't used."
      : deliverTo === "thread"
        ? ` That agent switches to ${model} when it fires.`
        : ` Its agent runs on ${model}.`;

export type ReminderTarget = { kind: "user" } | { kind: "thread"; threadId: string; implicit: boolean };

export const resolveReminderTarget = (
  args: Record<string, unknown>,
  caller: { threadId?: string },
): ReminderTarget => {
  const deliverTo = typeof args.deliverTo === "string" ? args.deliverTo.trim() : "";
  const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
  if (deliverTo === "orchestrator" || deliverTo === NEW_AGENT || (deliverTo === "agent" && !caller.threadId)) {
    throw new Error(
      "A reminder goes to the user (deliverTo 'user') or to an agent thread (deliverTo 'thread'). To wake Stella or start an agent at that time, add a task.",
    );
  }
  if (deliverTo && deliverTo !== "user" && deliverTo !== "thread" && deliverTo !== "agent") {
    throw new Error("A reminder's deliverTo is 'user' or 'thread'.");
  }
  if (deliverTo === "user") {
    if (threadId) throw new Error("threadId goes with deliverTo 'thread', not 'user'.");
    return { kind: "user" };
  }
  if (deliverTo === "agent" && threadId) throw new Error("threadId goes with deliverTo 'thread', not 'agent'.");
  if (threadId) return { ...(threadTarget(threadId) as { kind: "thread"; threadId: string }), implicit: false };
  if (deliverTo === "thread" || deliverTo === "agent") {
    if (!caller.threadId) {
      throw new Error("deliverTo 'thread' needs threadId: the thread_id of the agent to message when it fires.");
    }
    return { kind: "thread", threadId: caller.threadId, implicit: false };
  }
  return caller.threadId ? { kind: "thread", threadId: caller.threadId, implicit: true } : { kind: "user" };
};

export const REMINDER_TO_SELF_NOTE =
  " A reminder from an agent comes back to its own thread as a scheduled message, so the user sees nothing; it reaches the user only with deliverTo 'user', for a reminder they asked you for.";

export const scheduleTargetLabel = (threadId: string | undefined, self?: string): string =>
  threadId ? (threadId === self ? " It messages your own thread when it fires." : ` It messages agent ${threadId} when it fires.`) : "";


export const eventSourceNote = (
  on: ScheduleEventSource | undefined,
  secret?: string,
  secretGiven = true,
): string => {
  if (on?.source !== "webhook") return "";
  const url = on.url ? ` It fires when something POSTs to ${on.url}.` : "";
  const proof = secret
    ? ` Give the sender this secret for verify.type "${on.verify?.type}" (it is not shown again): ${secret}`
    : on.verify
      ? !secretGiven && senderMakesSecret(on.verify.type)
        ? ` It refuses every POST until it has the signing secret ${on.verify.type === "stripe" ? "Stripe" : "Slack"} shows once this URL is added there: set it with schedule({ action: 'update', jobId, on: { source: 'webhook', verify: { type: '${on.verify.type}', secret } } }); the URL stays the same.`
        : ""
      : " Nothing checks the sender beyond the URL itself, so share it only with the service that posts.";
  return `${url}${proof}`;
};

export const sampleCheckNote = (found: string | undefined): string =>
  found === undefined
    ? ""
    : found
      ? ` On the sample event its script finds: ${found}`
      : " On the sample event its script finds nothing, so an event like it stays silent.";

export const shownNextRun = (nextRunAtMs: number | undefined): number | undefined =>
  typeof nextRunAtMs === "number" && Number.isFinite(nextRunAtMs) && !isEventIdle(nextRunAtMs) ? nextRunAtMs : undefined;

export const eventSourceArg = (value: unknown): ScheduleEventSource | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value) || typeof (value as { source?: unknown }).source !== "string") {
    throw new Error("on must be an object with a source: webhook, gmail, command, file, stream or mcp.");
  }
  return value as ScheduleEventSource;
};

export const eventSourceWhen = (on: ScheduleEventSource): string => {
  const phrase = describeEventSource(on);
  return `${phrase.charAt(0).toLowerCase()}${phrase.slice(1)}`;
};

export type ScheduleListRow = {
  jobId: string;
  name: string;
  kind: string;
  description?: string;
  when: string;
  on?: ScheduleEventSource;
  enabled: boolean;
  ran?: true;
  next?: string;
  message?: string;
  prompt?: string;
  scriptPath?: string;
  deliverTo?: string;
  threadId?: string;
  model?: string;
  once?: true;
  lastFinding?: string;
  lastError?: string;
  runsOn?: "computer" | "either";
  waitingForComputerSince?: string;
};

export const EITHER_IS_FOR_WATCHES =
  'runsOn "either" is for a watch. A scheduled task already runs on the computer while it is on, and in the cloud while it is off when the plan has cloud runs.';

export const EITHER_NOTE =
  " Its check runs on the user's computer while that is on and in the cloud while it is off, keeping its state.";

const compactScheduleRow = (row: ScheduleListRow): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined && value !== ""),
    ),
  );

const INDEX_ABOUT_CHARS = 90;

const clipLine = (value: string | undefined, max: number): string | undefined => {
  const line = value?.replace(/\s+/gu, " ").trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const minuteOf = (iso: string): string =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z` : iso;

const cell = (value: string): string => value.replace(/\s*\|\s*/gu, " / ");

const aboutOf = (row: ScheduleListRow): string | undefined =>
  clipLine(row.description || row.message || row.prompt, INDEX_ABOUT_CHARS);

const indexLine = (row: ScheduleListRow): string => {
  const about = aboutOf(row);
  const flags = [
    ...(row.enabled ? [] : ["paused"]),
    ...(row.lastError ? ["failing"] : []),
    ...(row.model ? [`on ${row.model}`] : []),
    ...(row.runsOn === "either" ? ["runs here or in the cloud"] : row.runsOn ? [`runs on ${row.runsOn}`] : []),
    ...(row.waitingForComputerSince ? ["waiting for the computer"] : []),
  ];
  return [
    row.jobId,
    clipLine(row.name, 80) ?? "",
    row.kind,
    row.next ? minuteOf(row.next) : row.on ? row.when : "-",
    about && about !== row.name ? about : "",
    ...flags,
  ]
    .map(cell)
    .join(" | ");
};

const matchesQuery = (row: ScheduleListRow, words: readonly string[]): boolean => {
  const text = `${row.jobId} ${row.name} ${row.kind} ${aboutOf(row) ?? ""}`.toLowerCase();
  return words.every((word) => text.includes(word));
};

export type ScheduleListArgs = {
  jobId?: string;
  query?: string;
};

export const scheduleListArgsOf = (args: Record<string, unknown> | undefined): ScheduleListArgs => {
  const jobId = typeof args?.jobId === "string" ? args.jobId.trim() : "";
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  return { ...(jobId ? { jobId } : {}), ...(query ? { query } : {}) };
};

export const formatScheduleList = (
  entries: readonly ScheduleListRow[],
  heartbeats: readonly ScheduleListRow[] = [],
  args: ScheduleListArgs = {},
  spent: readonly ScheduleListRow[] = [],
): string => {
  if (args.jobId) {
    const found = [...entries, ...heartbeats, ...spent].find((row) => row.jobId === args.jobId);
    return found
      ? compactScheduleRow(found)
      : `No schedule entry ${args.jobId}. schedule({ action: 'list' }) without jobId lists them.`;
  }
  const words = args.query ? args.query.toLowerCase().split(/\s+/u).filter(Boolean) : [];
  const shown = words.length > 0 ? entries.filter((row) => matchesQuery(row, words)) : entries;
  const beats = words.length > 0 ? heartbeats.filter((row) => matchesQuery(row, words)) : heartbeats;
  if (shown.length === 0 && beats.length === 0) {
    return words.length > 0 ? `No schedule entry matches "${args.query}".` : "No schedule entries.";
  }
  const sections = [
    `${words.length > 0 ? `entries matching "${args.query}" (${shown.length} of ${entries.length})` : `entries (${entries.length})`}, one per line: jobId | name | kind | next fire (UTC) or event | description | flags`,
    ...shown.map(indexLine),
  ];
  if (beats.length > 0) {
    sections.push(
      `heartbeats (${beats.length}):`,
      ...beats.map(indexLine),
    );
  }
  if (spent.length > 0 && words.length === 0) {
    sections.push(`(${spent.length} one-time ${spent.length === 1 ? "entry that already ran is" : "entries that already ran are"} left out.)`);
  }
  sections.push("schedule({ action: 'list', jobId }) shows one in full.");
  return sections.join("\n");
};
