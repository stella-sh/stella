import {
  describeEventSource,
  isEventIdle,
  senderMakesSecret,
  type ScheduleEventSource,
} from "@stella/contracts/schedule-triggers";

export const SCHEDULE_ADD_TOOL_NAME = "schedule_add";
export const SCHEDULE_LIST_TOOL_NAME = "schedule_list";
export const SCHEDULE_UPDATE_TOOL_NAME = "schedule_update";
export const SCHEDULE_REMOVE_TOOL_NAME = "schedule_remove";

export const SCHEDULE_TOOL_NAMES = [
  SCHEDULE_ADD_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_UPDATE_TOOL_NAME,
  SCHEDULE_REMOVE_TOOL_NAME,
] as const;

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
] as const;

export const SCHEDULE_DEFINITION_PROPERTY = {
  type: "object",
  description:
    "When to fire: { kind: 'at', atMs } once at an epoch ms | { kind: 'every', everyMs, anchorMs? } | { kind: 'cron', expr, tz? } (5-field cron; without tz it runs at that clock time wherever the user is, following their time zone; pass an IANA tz only for a time tied to a specific other place).",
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

export const SCHEDULE_TEST_EVENT_PROPERTY = {
  description:
    "A cloud watch with on and a script: a sample of what the source delivers, as event.data (a webhook's JSON body exactly as the sender posts it; for gmail the mail object). The script runs on it once before saving and the result says what it found, so you can see it reads the real shape; nothing is delivered. Use the sender's documented payload.",
} as const;

export const SCHEDULE_EVENT_SOURCE_PROPERTY = {
  type: "object",
  description:
    "kind='watch': the event that sets it off, in place of schedule. In the cloud: { source: 'webhook', verify? } makes a private URL any service can POST to (verify: { type: 'github' | 'stripe' | 'slack' | 'standard', secret? } checks that provider's signature ('standard' is Standard Webhooks, used by MCP event webhooks); { type: 'hmac', header, secret?, algorithm?, encoding?, prefix? } checks an HMAC of the body; { type: 'token', header, secret? } checks a fixed header value; a secret you leave out is made and returned once, except stripe and slack, which make their own: set it with schedule_update once the user has it); { source: 'gmail', account?, from?, subject?, query? } fires on new mail matching every filter given (query is a Gmail search; needs Email on). With runsOn 'computer': { source: 'command', command } (each stdout line of a long-running command is an event), { source: 'file', path } (a file or folder changes), { source: 'stream', url, headers? } (an SSE or WebSocket stream), { source: 'mcp', server, event?, arguments?, resource? } (an event a connected MCP server offers, or its notifications when event is left out).",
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

export const SCHEDULE_JOB_ID_PROPERTY = {
  type: "string",
  description:
    "Entry id returned by schedule_add / schedule_list (cron:… for reminders/tasks/watches, heartbeat:… for conversation check-ins).",
} as const;

export type ScheduleToolDescriptor = {
  name: (typeof SCHEDULE_TOOL_NAMES)[number];
  label: string;
  workingText: string;
  description: string;
  parameters: Record<string, unknown>;
};

export const SCHEDULE_ADD_TOOL_DESCRIPTOR: ScheduleToolDescriptor = {
  name: SCHEDULE_ADD_TOOL_NAME,
  label: "Add schedule",
  workingText: "Adding schedule",
  description:
    "Create a reminder (message, delivered as written with no AI: to the user from Stella, back to the calling agent's own thread from an agent), a task (an agent runs prompt at each fire and reports back, or an existing agent thread is messaged with it) or a watch (an AI-free check script on a repeating schedule, in the cloud or with runsOn 'computer' here; only a finding or failure wakes AI). A watch can run on events instead of a clock: give it on (a webhook, new mail, a command, a file, a stream, an MCP server) and it wakes within about a second of the event, with nothing running in between; its script, optional then, sees each event and stays silent unless it returns a finding. Limits: repeats at least 15 minutes apart (watches 5), at most 300 schedules (one-time ones that already ran don't count), a daily budget of scheduled runs, and at most 12 wakes an hour per event watch (events past that arrive together in the next wake). A cloud watch script is run once before saving and the first result is returned. On a computer signed out of Stella, or one keeping chats only on itself (cloud sync off), every schedule lives only on that computer (a watch then needs runsOn 'computer'). On a plan without cloud runs (Free), tasks and a watch's findings run only on the user's computer: if it is off or asleep when one is due, the user is told and it runs once the computer is back. An agent that schedules anything gets it on its own thread by default: at fire time it resumes with its whole context, and its report goes where its reports always go, without waking Stella first or showing the user anything.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Short human label shown in lists and notifications.",
      },
      kind: {
        type: "string",
        enum: ["reminder", "task", "watch"],
        description: "Trigger kind.",
      },
      schedule: SCHEDULE_DEFINITION_PROPERTY,
      on: SCHEDULE_EVENT_SOURCE_PROPERTY,
      testEvent: SCHEDULE_TEST_EVENT_PROPERTY,
      message: {
        type: "string",
        description:
          "kind='reminder': what you will say when it fires, written now in your own voice and complete. Delivered as is, with no AI: to the user from Stella, or to your own thread from an agent (deliverTo 'user' for a reminder the user asked an agent for).",
      },
      prompt: {
        type: "string",
        description:
          "kind='task': the work, as the brief an agent gets at fire time (or you, with deliverTo 'orchestrator'; or the message the target thread gets, with deliverTo 'thread'). kind='watch': what to do with a finding, as the user put it (tell them, ask them, or act; with deliverTo 'agent', the approved action itself). Make it self-contained.",
      },
      script: {
        type: "string",
        description:
          "kind='watch' in the cloud: an ES module, `export default async function check({ state }) { ... return { found, state } }`. It may fetch; `state` is what it returned last time (null at first). Return a non-empty `found` describing what it found only when there is something to act on; throw when the check itself fails. No AI, no secrets, no local files. With on it is optional and runs per event: `check({ event, state })`, where event is { source, id, receivedAt, data, headers?, query?, verified? } (data: a webhook's body, parsed when JSON; for gmail { account, messageId, threadId, from, fromAddress, to, cc, subject, text, labels, attachments }). Without a script every event is a finding. Give testEvent with it to try it on a sample.",
      },
      scriptPath: {
        type: "string",
        description:
          "kind='watch' with runsOn 'computer': the scriptPath ScriptDraft returned. With on it is optional and runs per event, which it reads with JSON.parse(process.env.STELLA_EVENT); what it prints is the finding (dry-run it with ScriptDraft's event).",
      },
      runsOn: {
        type: "string",
        enum: ["cloud", "computer", "either"],
        description:
          "kind='watch': where its check runs. 'cloud' (default): it needs nothing local and runs with the computer off. 'computer': it needs this machine (local files, a command's output, a site signed in here), or the cloud is off. 'either': it prefers this computer but can run anywhere (the user wants it local, say on their own network, yet it must not stop while the computer is off): a cloud script that runs here while this computer is on and in the cloud while it is off, its state following it; on a computer signed out of Stella it runs only here.",
      },
      deliverTo: {
        type: "string",
        enum: ["user", "orchestrator", "agent", "thread"],
        description:
          "kind='reminder': 'user' (default for Stella) shows it to the user in their chat, with Done and Snooze and a phone push; 'thread' (default for an agent) messages an agent thread (threadId, else your own) with it instead, and the user sees nothing. An agent passes 'user' only for a reminder the user asked it for, never to wake itself. kind='task': 'agent' (default for Stella) starts a new agent on prompt; 'orchestrator' only when it needs Stella's judgment at fire time; 'thread' messages an existing agent thread (threadId) with prompt, which resumes it with its own context. kind='watch': who handles a finding; 'orchestrator' (default for Stella) wakes Stella to tell, ask or act as prompt says, 'agent' starts an agent on prompt right away, for an action the user already approved (\"book it when it opens\"), 'thread' hands the finding to an existing agent thread. A webhook watch that wakes an agent or a thread needs verify. An agent calling this gets 'thread' on its own thread by default; pass 'orchestrator' or 'agent' to wake Stella or start a fresh agent instead.",
      },
      threadId: {
        type: "string",
        description:
          "deliverTo 'thread': the existing agent to message at fire time, so the one already doing the work picks up its own follow-up. Defaults to the calling agent's own thread; if that thread is gone when it fires, Stella gets it, with a note.",
      },
      once: {
        type: "boolean",
        description:
          "kind='watch': stop after the first finding is handed over (a one-off question). Leave false to keep watching.",
      },
      description: {
        type: "string",
        description: "One line on what it is for, shown beside its name in schedule_list's index.",
      },
      conversationId: {
        type: "string",
        description:
          "Optional conversation override; defaults to the current conversation.",
      },
      deleteAfterRun: {
        type: "boolean",
        description:
          "Remove the entry after a successful fire. Only meaningful for schedule.kind='at'.",
      },
    },
    required: ["name", "kind"],
  },
};

export const SCHEDULE_LIST_TOOL_DESCRIPTOR: ScheduleToolDescriptor = {
  name: SCHEDULE_LIST_TOOL_NAME,
  label: "List schedules",
  workingText: "Checking schedules",
  description:
    "Index of every schedule (reminders, tasks, watches) and conversation heartbeat check-in, one line each: jobId | name | kind | next fire | its one-line description, then paused or failing when it is. Pass jobId to see one entry in full (its message or prompt, schedule, delivery, last finding and error), or query to keep only the entries whose name, description or id has all those words.",
  parameters: {
    type: "object",
    properties: {
      jobId: {
        type: "string",
        description: "Show this entry in full instead of the index.",
      },
      query: {
        type: "string",
        description: "Words that must all appear in an entry's name, description or id (any case).",
      },
    },
  },
};

export const SCHEDULE_UPDATE_TOOL_DESCRIPTOR: ScheduleToolDescriptor = {
  name: SCHEDULE_UPDATE_TOOL_NAME,
  label: "Update schedule",
  workingText: "Updating schedule",
  description:
    "Patch an existing schedule entry: rename, reschedule, enable/disable, or edit its content (message for reminders, prompt for tasks, scriptPath for watches — the entry keeps its kind). An event watch takes on to change its filters or verification; its webhook URL stays the same, and removing the watch revokes it. Also edits heartbeat check-ins by their heartbeat:… id: enabled pauses/resumes, schedule { kind: 'every', everyMs } changes cadence, prompt changes what each check-in does. Pass only the fields to change.",
  parameters: {
    type: "object",
    properties: {
      jobId: SCHEDULE_JOB_ID_PROPERTY,
      name: { type: "string", description: "New label." },
      schedule: SCHEDULE_DEFINITION_PROPERTY,
      on: SCHEDULE_EVENT_SOURCE_PROPERTY,
      testEvent: SCHEDULE_TEST_EVENT_PROPERTY,
      message: {
        type: "string",
        description: "Reminder entries: replacement message text.",
      },
      prompt: {
        type: "string",
        description: "Task entries: replacement intent prompt. Watch entries: replacement instructions for a finding.",
      },
      script: {
        type: "string",
        description:
          "Cloud watch entries: replacement check script (same contract as schedule_add), checked once before it is saved.",
      },
      scriptPath: {
        type: "string",
        description:
          "Computer watch entries: replacement verified check script path (from ScriptDraft).",
      },
      deliverTo: {
        type: "string",
        enum: ["orchestrator", "agent", "thread"],
        description: "Task entries: who runs it at fire time. Watch entries: who handles a finding. 'thread' with threadId (default: your own thread) targets an existing agent; 'orchestrator' or 'agent' drops the target thread.",
      },
      threadId: {
        type: "string",
        description: "Task and watch entries: deliver to this existing agent thread from now on.",
      },
      once: {
        type: "boolean",
        description: "Watch entries: stop after the first finding is handed over.",
      },
      description: { type: "string", description: "New one-line description." },
      enabled: {
        type: "boolean",
        description: "Pause (false) or resume (true) the entry.",
      },
      deleteAfterRun: { type: "boolean" },
    },
    required: ["jobId"],
  },
};

export const SCHEDULE_REMOVE_TOOL_DESCRIPTOR: ScheduleToolDescriptor = {
  name: SCHEDULE_REMOVE_TOOL_NAME,
  label: "Remove schedule",
  workingText: "Removing schedule",
  description:
    "Delete a schedule entry (and its check script file, for watches; a webhook watch's URL stops working at once). A heartbeat:… id turns that conversation check-in off (heartbeats are disabled rather than deleted, and can be re-enabled with schedule_update).",
  parameters: {
    type: "object",
    properties: { jobId: SCHEDULE_JOB_ID_PROPERTY },
    required: ["jobId"],
  },
};


export type ScheduleTarget =
  | { kind: "orchestrator" }
  | { kind: "agent" }
  | { kind: "thread"; threadId: string };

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
    throw new Error("deliverTo 'user' is for a reminder. A task or watch goes to Stella ('orchestrator'), a new agent ('agent') or an agent thread ('thread').");
  }
  if (deliverTo && deliverTo !== "orchestrator" && deliverTo !== "agent" && deliverTo !== "thread") {
    throw new Error("deliverTo must be 'orchestrator', 'agent' or 'thread'.");
  }
  if (deliverTo === "orchestrator" || deliverTo === "agent") {
    if (threadId) throw new Error(`threadId goes with deliverTo 'thread', not '${deliverTo}'.`);
    return { kind: deliverTo };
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

export type ReminderTarget = { kind: "user" } | { kind: "thread"; threadId: string; implicit: boolean };

/**
 * Who a reminder reaches. From Stella it is the user's own reminder in their chat; from an agent it comes back to
 * the agent's own thread unless the agent says it is for the user, so an agent's note to itself never shows up in
 * the user's chat as a reminder.
 */
export const resolveReminderTarget = (
  args: Record<string, unknown>,
  caller: { threadId?: string },
): ReminderTarget => {
  const deliverTo = typeof args.deliverTo === "string" ? args.deliverTo.trim() : "";
  const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
  if (deliverTo === "orchestrator" || deliverTo === "agent") {
    throw new Error(
      "A reminder goes to the user (deliverTo 'user') or to an agent thread (deliverTo 'thread'). To wake Stella or start an agent at that time, add a task.",
    );
  }
  if (deliverTo && deliverTo !== "user" && deliverTo !== "thread") {
    throw new Error("A reminder's deliverTo is 'user' or 'thread'.");
  }
  if (deliverTo === "user") {
    if (threadId) throw new Error("threadId goes with deliverTo 'thread', not 'user'.");
    return { kind: "user" };
  }
  if (threadId) return { ...(threadTarget(threadId) as { kind: "thread"; threadId: string }), implicit: false };
  if (deliverTo === "thread") {
    if (!caller.threadId) {
      throw new Error("deliverTo 'thread' needs threadId: the thread_id of the agent to message when it fires.");
    }
    return { kind: "thread", threadId: caller.threadId, implicit: false };
  }
  return caller.threadId ? { kind: "thread", threadId: caller.threadId, implicit: true } : { kind: "user" };
};

/** What schedule_add adds when an agent's reminder went back to its own thread because it named no one. */
export const REMINDER_TO_SELF_NOTE =
  " A reminder from an agent comes back to its own thread as a scheduled message, so the user sees nothing; it reaches the user only with deliverTo 'user', for a reminder they asked you for.";

export const scheduleTargetLabel = (threadId: string | undefined, self?: string): string =>
  threadId ? (threadId === self ? " It messages your own thread when it fires." : ` It messages agent ${threadId} when it fires.`) : "";


/** What `schedule_add` / `schedule_update` say about a watch's event source: where to send events, and a new secret, once. */
export const eventSourceNote = (
  on: ScheduleEventSource | undefined,
  secret?: string,
  /** Whether the call set the secret itself; a sender that makes its own leaves the watch closed until it does. */
  secretGiven = true,
): string => {
  if (on?.source !== "webhook") return "";
  const url = on.url ? ` It fires when something POSTs to ${on.url}.` : "";
  const proof = secret
    ? ` Give the sender this secret for verify.type "${on.verify?.type}" (it is not shown again): ${secret}`
    : on.verify
      ? !secretGiven && senderMakesSecret(on.verify.type)
        ? ` It refuses every POST until it has the signing secret ${on.verify.type === "stripe" ? "Stripe" : "Slack"} shows once this URL is added there: set it with schedule_update (on: { source: 'webhook', verify: { type: '${on.verify.type}', secret } }); the URL stays the same.`
        : ""
      : " Nothing checks the sender beyond the URL itself, so share it only with the service that posts.";
  return `${url}${proof}`;
};

/** What a script made of the sample event it was tried on. */
export const sampleCheckNote = (found: string | undefined): string =>
  found === undefined
    ? ""
    : found
      ? ` On the sample event its script finds: ${found}`
      : " On the sample event its script finds nothing, so an event like it stays silent.";

/** A next-run time worth showing: an event watch at rest has none. */
export const shownNextRun = (nextRunAtMs: number | undefined): number | undefined =>
  typeof nextRunAtMs === "number" && Number.isFinite(nextRunAtMs) && !isEventIdle(nextRunAtMs) ? nextRunAtMs : undefined;

/** `on` as a tool call gave it: an object naming its source. Each side checks the settings of the sources it runs. */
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
  /** Its one-line description. */
  description?: string;
  when: string;
  /** An event watch's source, with a webhook's URL and never its secret. */
  on?: ScheduleEventSource;
  enabled: boolean;
  /** A one-time entry that already ran: kept so its id still resolves, and never fires again. */
  ran?: true;
  next?: string;
  message?: string;
  prompt?: string;
  scriptPath?: string;
  deliverTo?: string;
  threadId?: string;
  once?: true;
  lastFinding?: string;
  lastError?: string;
  runsOn?: "computer" | "either";
  waitingForComputerSince?: string;
};

export const EITHER_IS_FOR_WATCHES =
  'runsOn "either" is for a watch. A scheduled task already runs on the computer while it is on, and in the cloud while it is off when the plan has cloud runs.';

/** What schedule_add says about an "either" watch. */
export const EITHER_NOTE =
  " Its check runs on the user's computer while that is on and in the cloud while it is off, keeping its state.";

const compactScheduleRow = (row: ScheduleListRow): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined && value !== ""),
    ),
  );

/** How much of a description, or of the message or prompt standing in for a missing one, an index line carries. */
const INDEX_ABOUT_CHARS = 90;

const clipLine = (value: string | undefined, max: number): string | undefined => {
  const line = value?.replace(/\s+/gu, " ").trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** An ISO time to the minute, which is all an index needs. */
const minuteOf = (iso: string): string =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z` : iso;

const cell = (value: string): string => value.replace(/\s*\|\s*/gu, " / ");

/** One index line: jobId | name | kind | next fire or event | description, then any of paused, failing, and where it runs. */
/** The description an index line shows: its own, or else the start of what it says or asks. */
const aboutOf = (row: ScheduleListRow): string | undefined =>
  clipLine(row.description || row.message || row.prompt, INDEX_ABOUT_CHARS);

const indexLine = (row: ScheduleListRow): string => {
  const about = aboutOf(row);
  const flags = [
    ...(row.enabled ? [] : ["paused"]),
    ...(row.lastError ? ["failing"] : []),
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

/**
 * schedule_list's answer. By default a compact index, one short line an entry, so it stays small with hundreds of
 * schedules; `jobId` shows one entry in full, and `query` narrows the index. `spent` entries (one-time ones that
 * already ran) are left out of the index but can still be looked up by id.
 */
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
      : `No schedule entry ${args.jobId}. schedule_list without jobId lists them.`;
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
  sections.push("schedule_list({ jobId }) shows one in full.");
  return sections.join("\n");
};
