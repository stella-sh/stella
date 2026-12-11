export const OVERDUE_TURN_MS = 60_000;

export const WORKING_STATUS_PHRASES = {
  image: [
    "Sketching",
    "Drawing",
    "Sketching it out",
    "Drawing it up",
    "Mocking it up",
    "Painting a picture",
    "Whipping up a visual",
    "Making an image",
    "Heading over",
  ],
  mediaGenerate: [
    "Making it",
    "Generating it",
    "Starting the render",
    "Cooking it up",
  ],
  x: [
    "Checking X",
    "Looking on X",
    "Searching X",
  ],
  imageGen: [
    "Sketching",
    "Drawing",
    "Sketching it out",
    "Drawing it up",
    "Mocking it up",
    "Painting a picture",
    "Whipping up a visual",
    "Making an image",
    "Starting the render",
    "Setting the scene",
  ],
  web: [
    "Searching",
    "Looking it up",
    "Googling",
    "Checking online",
    "Searching the web",
    "Looking that up",
    "Browsing",
    "Hunting it down",
    "Asking the internet",
    "Finding out",
  ],
  schedule: [
    "Scheduling",
    "Calendaring",
    "Penciling it in",
    "Booking it",
    "Saving the date",
    "Adding to your calendar",
    "Locking in the time",
    "Marking it down",
    "Setting a reminder",
    "Putting it on the schedule",
  ],
  context: [
    "Looking back",
    "Checking my notes",
    "Checking recent notes",
    "Looking for the reference",
    "Checking recent activity",
    "Finding the background",
    "Catching up",
    "Getting oriented",
    "Looking at what matters",
  ],
  remember: [
    "Making a note",
    "Filing that away",
    "Writing it down",
    "Committing it to memory",
    "Jotting that down",
    "Saving that for later",
    "Tucking it away",
    "Adding it to my notes",
  ],
  agentWork: [
    "On it",
    "Working on it",
    "Got it",
    "Handling it",
    "Taking care of it",
    "Sorting it",
    "Doing the thing",
    "Making it happen",
    "Just a sec",
    "One moment",
  ],
  stopAgent: [
    "Stopping",
    "Calling a halt",
    "Wrapping it up",
    "Bringing it to a stop",
    "Halting",
    "Standing down",
  ],
  shellCommand: [
    "Running it",
    "Working on it",
    "Running a command",
    "Getting it done",
    "On it",
    "Handling it",
    "Making it happen",
    "Just a sec",
  ],
  code: [
    "Working on it",
    "Getting it done",
    "On it",
    "Handling it",
    "Making it happen",
    "Just a sec",
  ],
  read: [
    "Reading",
    "Looking it over",
    "Taking a look",
    "Reading through",
    "Checking the file",
    "Skimming it",
    "Pulling it up",
    "Having a read",
  ],
  write: [
    "Writing",
    "Saving it",
    "Writing it out",
    "Putting it down",
    "Drafting the file",
    "Getting it written",
    "Setting it up",
  ],
  edit: [
    "Editing",
    "Making changes",
    "Tweaking it",
    "Updating it",
    "Refining it",
    "Adjusting things",
    "Touching it up",
  ],
  applyPatch: [
    "Making changes",
    "Applying the changes",
    "Editing the code",
    "Patching it",
    "Wiring it up",
    "Putting it together",
    "Updating the code",
  ],
  strReplace: [
    "Editing",
    "Making changes",
    "Tweaking it",
    "Updating the text",
    "Swapping things out",
    "Refining it",
  ],
  grep: [
    "Searching",
    "Looking it up",
    "Hunting it down",
    "Scanning through",
    "Finding it",
    "Digging in",
    "Searching the files",
  ],
  glob: [
    "Looking for files",
    "Finding files",
    "Scanning the folder",
    "Searching files",
    "Tracking files down",
    "Browsing files",
  ],
  viewImage: [
    "Taking a look",
    "Viewing the image",
    "Checking the image",
    "Looking at it",
    "Studying the picture",
    "Examining it",
  ],
  writeStdin: [
    "Sending input",
    "Typing it in",
    "Passing it along",
    "Feeding it in",
    "Responding",
    "Sending it over",
  ],
  toolSearch: [
    "Finding the right tool",
    "Looking for tools",
    "Picking a tool",
    "Searching tools",
    "Lining up the tools",
    "Choosing how",
  ],
  requestCredential: [
    "Asking for access",
    "Requesting access",
    "Getting permission",
    "Lining up access",
    "Checking access",
    "Asking to connect",
  ],
  askUser: [
    "Asking you",
    "Checking with you",
    "Waiting on you",
    "Getting your call",
    "Asking first",
    "Running it by you",
  ],
  requestSecureInput: [
    "Asking for a value",
    "Requesting access",
    "Asking you to fill it in",
    "Lining up access",
    "Waiting on a value",
    "Asking for the details",
  ],
  useSecureValue: [
    "Using it without looking",
    "Filling it in",
    "Entering it",
    "Passing it along",
    "Handing it over",
    "Putting it in",
  ],
  multiToolUseParallel: [
    "Juggling a few things",
    "Doing several things",
    "Working in parallel",
    "Handling a few things",
    "Multitasking",
    "Running things together",
  ],
  importSource: [
    "Pulling it in",
    "Importing it",
    "Bringing it in",
    "Loading the source",
    "Fetching it",
    "Reading it in",
  ],
  scriptDraft: [
    "Drafting",
    "Sketching it out",
    "Writing the script",
    "Putting it together",
    "Outlining it",
    "Drafting the steps",
  ],
  html: [
    "Building it",
    "Putting it together",
    "Laying it out",
    "Designing it",
    "Mocking it up",
    "Drafting the page",
  ],
  computerUse: [
    "Using the computer",
    "Working on the desktop",
    "Driving the computer",
    "Handling it",
    "On it",
  ],
  browser: [
    "Using the browser",
    "Looking it up",
    "Browsing",
    "Checking the page",
    "On it",
  ],
  task: [
    "On it",
    "Handling it",
    "Working on it",
    "Taking care of it",
    "Getting it done",
    "Making it happen",
  ],
  cronAdd: [
    "Scheduling it",
    "Setting it up",
    "Adding it",
    "Penciling it in",
    "Booking it",
  ],
  cronList: [
    "Checking the schedule",
    "Looking at what's planned",
    "Reviewing the schedule",
    "Pulling up the schedule",
  ],
  cronRemove: [
    "Clearing it",
    "Removing it",
    "Canceling it",
    "Taking it off the schedule",
  ],
  cronRun: [
    "Running it",
    "Kicking it off",
    "Triggering it",
    "Setting it in motion",
  ],
  cronUpdate: [
    "Updating the schedule",
    "Adjusting it",
    "Rescheduling",
    "Tweaking the timing",
  ],
  heartbeatGet: [
    "Checking in",
    "Taking a pulse",
    "Checking status",
    "Seeing how it's going",
  ],
  heartbeatRun: [
    "Running a check",
    "Checking in",
    "Taking a pulse",
    "Testing it",
  ],
  heartbeatUpsert: [
    "Saving the status",
    "Updating the check-in",
    "Logging it",
    "Recording it",
  ],
  heartbeat: [
    "Checking in",
    "Taking a pulse",
    "Checking status",
  ],
  bashOutput: [
    "Checking the output",
    "Seeing how it went",
    "Checking on it",
  ],
  killShell: [
    "Stopping it",
    "Halting",
    "Wrapping it up",
  ],
  webSearch: [
    "Searching the web",
    "Looking it up",
    "Checking online",
    "Searching",
    "Asking the internet",
  ],
  webFetch: [
    "Reading a page",
    "Pulling up the page",
    "Checking the page",
    "Reading it online",
  ],
  multiEdit: [
    "Editing",
    "Making changes",
    "Tweaking it",
    "Updating it",
  ],
  notebookEdit: [
    "Editing the notebook",
    "Making changes",
    "Updating it",
  ],
  ls: [
    "Looking for files",
    "Checking the folder",
    "Browsing files",
  ],
  find: [
    "Looking for files",
    "Finding files",
    "Searching files",
  ],
  todoWrite: [
    "Planning it out",
    "Making a plan",
    "Lining up the steps",
  ],
  noResponse: [
    "Wrapping up",
    "Finishing up",
    "Almost done",
  ],
  switchTo: [
    "Switching over",
    "Picking it up elsewhere",
    "Changing gears",
  ],
  switchDestination: [
    "Moving over",
    "Switching places",
    "Picking it up elsewhere",
    "Heading over",
  ],
  map: [
    "Making a map",
    "Mapping it out",
    "Finding it on the map",
    "Plotting it",
  ],
  connectorStatus: [
    "Checking your connections",
    "Checking your accounts",
    "Seeing what's connected",
  ],
  videoGen: [
    "Making a video",
    "Filming it",
    "Rolling the camera",
    "Starting the render",
  ],
  history: [
    "Looking back",
  ],
  taskHistory: [
    "Checking on a task",
  ],
  taskList: [
    "Checking tasks",
  ],
  memory: [
    "Checking my notes",
    "Looking back",
    "Pulling up my notes",
  ],
  slackMemory: [
    "Checking my notes",
    "Looking back",
    "Catching up",
  ],
  slackRepo: [
    "Choosing the repository",
    "Picking the project",
  ],
  fallback: [
    "Working on it",
    "On it",
    "Just a sec",
    "One moment",
    "Handling it",
    "Looking into it",
    "On the case",
  ],
} as const satisfies Record<string, readonly string[]>;

export type WorkingStatusPhraseList = keyof typeof WORKING_STATUS_PHRASES;

const TOOL_PHRASE_LIST: Record<string, WorkingStatusPhraseList> = {
  media_image: "image",
  media_generate: "mediaGenerate",
  x: "x",
  image_gen: "imageGen",
  web: "web",
  schedule: "schedule",
  context: "context",
  remember: "remember",
  spawn_agent: "agentWork",
  send_message: "agentWork",
  stop_agent: "stopAgent",
  bash: "shellCommand",
  exec_command: "shellCommand",
  code: "code",
  node_repl: "code",
  read: "read",
  write: "write",
  edit: "edit",
  apply_patch: "applyPatch",
  str_replace: "strReplace",
  grep: "grep",
  glob: "glob",
  view_image: "viewImage",
  write_stdin: "writeStdin",
  tool_search: "toolSearch",
  request_credential: "requestCredential",
  ask_user: "askUser",
  request_secure_input: "requestSecureInput",
  use_secure_value: "useSecureValue",
  multi_tool_use_parallel: "multiToolUseParallel",
  import_source: "importSource",
  script_draft: "scriptDraft",
  html: "html",
  computer_use: "computerUse",
  browser: "browser",
  task: "task",
  cron_add: "cronAdd",
  cron_list: "cronList",
  cron_remove: "cronRemove",
  cron_run: "cronRun",
  cron_update: "cronUpdate",
  heartbeat_get: "heartbeatGet",
  heartbeat_run: "heartbeatRun",
  heartbeat_upsert: "heartbeatUpsert",
  powershell: "shellCommand",
  shell: "shellCommand",
  local_shell: "shellCommand",
  heartbeat: "heartbeat",
  bash_output: "bashOutput",
  kill_shell: "killShell",
  kill_bash: "killShell",
  web_search: "webSearch",
  web_fetch: "webFetch",
  multi_edit: "multiEdit",
  notebook_edit: "notebookEdit",
  ls: "ls",
  find: "find",
  todo_write: "todoWrite",
  agent: "agentWork",
  no_response: "noResponse",
  switch_to: "switchTo",
  switch_destination: "switchDestination",
  map: "map",
  connector_status: "connectorStatus",
  video_gen: "videoGen",
  history: "history",
  task_history: "taskHistory",
  task_list: "taskList",
  memory: "memory",
  slack_memory: "slackMemory",
  slack_repo: "slackRepo",
};

const RAW_TOOL_STATUS_PATTERN =
  /^(?:running|executing|calling|invoking)\s+(.+)$/i;

const MCP_TOOL_PREFIX = /^mcp__.+?__/;

const ANTIGRAVITY_TOOL_KEYS: Readonly<Record<string, string>> = {
  agy_read_file: "read",
  agy_write_file: "write",
  agy_edit_file: "edit",
  agy_search_web: "web",
};

const toToolStatusKey = (value: string): string => {
  const key = value
    .trim()
    .replace(MCP_TOOL_PREFIX, "")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[_\s-]+/g, "_")
    .replace(/:+$/g, "")
    .toLowerCase();
  return Object.hasOwn(ANTIGRAVITY_TOOL_KEYS, key) ? ANTIGRAVITY_TOOL_KEYS[key]! : key;
};

const CODE_TOOL_KEYS = new Set(["code", "node_repl"]);

const HISTORY_CALL = /\bhistory\s*\.\s*(read|search|sql|threads)\s*\(/g;
const THREAD_OPTION = /[{,]\s*(?:\\?["'])?thread(?:\\?["'])?\s*[:,}]/;
const CALL_ARGS_MAX = 600;

const callArgs = (source: string, from: number): string => {
  let depth = 1;
  const end = Math.min(source.length, from + CALL_ARGS_MAX);
  for (let at = from; at < end; at += 1) {
    const char = source[at];
    if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return source.slice(from, at);
  }
  return source.slice(from, end);
};

export type HistoryActivity = "history" | "task_history" | "task_list";

const BARE_ARGUMENT = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=,|$)/g;

const escapeRegExp = (text: string): string => text.replace(/[$\\^.*+?()[\]{}|]/g, "\\$&");

const readsATask = (source: string, args: string): boolean => {
  if (THREAD_OPTION.test(args)) return true;
  for (const [, name] of args.matchAll(BARE_ARGUMENT)) {
    const binding = new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(name!)}\\s*=\\s*(\\{[^}]*\\})`).exec(source);
    if (binding && THREAD_OPTION.test(binding[1]!)) return true;
  }
  return false;
};

export function historyActivity(source: string): HistoryActivity | undefined {
  let own = false;
  let task = false;
  for (const call of source.matchAll(HISTORY_CALL)) {
    if (call[1] === "threads") return "task_list";
    if (readsATask(source, callArgs(source, call.index + call[0].length))) task = true;
    else own = true;
  }
  if (task) return "task_history";
  return own ? "history" : undefined;
}

type CodeActivity = readonly [RegExp, string] | ((source: string) => string | undefined);

const CODE_ACTIVITY_PATTERNS: readonly CodeActivity[] = [
  [/\bmemory\s*\.\s*(?:write|edit|append|update|remove|delete)\s*\(/, "remember"],
  [/\bmemory\s*\.\s*(?:read|list|search)\s*\(/, "memory"],
  historyActivity,
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])media_image\b/, "media_image"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])media_(?:generate|job)\b/, "media_generate"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])x_[a-z]+\b/, "x"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])image_gen\b/, "image_gen"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])video_gen\b/, "video_gen"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])web\b/, "web"],
  [/\btools\s*(?:\.\s*|\[\s*\\?["'])schedule_/, "schedule"],
  [/\bsky\s*\./, "computer_use"],
  [/\bbrowser\s*\./, "browser"],
];

export function workingToolName(name: string, args?: unknown): string {
  if (!CODE_TOOL_KEYS.has(toToolStatusKey(name)) || args === undefined) {
    return name;
  }
  let source: string;
  if (typeof args === "string") source = args.replace(/\\[nrt]/g, " ");
  else if (args && typeof args === "object" && typeof (args as { code?: unknown }).code === "string") source = (args as { code: string }).code;
  else {
    try {
      source = JSON.stringify(args) ?? "";
    } catch {
      return name;
    }
  }
  for (const entry of CODE_ACTIVITY_PATTERNS) {
    const activity = typeof entry === "function" ? entry(source) : entry[0].test(source) ? entry[1] : undefined;
    if (activity) return activity;
  }
  return name;
}

const looksLikeJsonBlob = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return true;
  if (trimmed.includes("\n") && /[{[]/.test(trimmed)) return true;
  return /"(?:session_id|exit_code|wall_time_seconds|original_token_count)"\s*:/.test(
    trimmed,
  );
};

const PLAIN_EXEC_COMMAND_RESULT_PATTERN =
  /^Wall time: [^\n]+ seconds\nProcess (still running with session ID|running with session ID|exited with code) ([^\n]+)\nOriginal token count: \d+\n/;

export type WorkingStatusRef =
  | { kind: "phrase"; list: WorkingStatusPhraseList; index: number }
  | { kind: "still"; id: WorkingStillStatus }
  | { kind: "thinking" | "thinkingLong" | "commandFailed" };

export type WorkingStatusDisplay = { text: string; ref?: WorkingStatusRef };

const COMMAND_FAILED_TEXT = "Command failed";
const COMMAND_FAILED: WorkingStatusRef = { kind: "commandFailed" };

const hasToolPhrases = (toolKey: string): boolean => Object.hasOwn(TOOL_PHRASE_LIST, toolKey);

const tryFriendlyExecCommandStatus = (value: string): WorkingStatusRef | undefined => {
  const plainResult = PLAIN_EXEC_COMMAND_RESULT_PATTERN.exec(value);
  if (plainResult) {
    const exitCode = Number(plainResult[2]);
    return plainResult[1] === "exited with code" && exitCode !== 0
      ? COMMAND_FAILED
      : computeStatusRef({ toolName: "Bash", seed: "" });
  }
  if (!looksLikeJsonBlob(value)) return undefined;
  const looksLikeExecPayload =
    /"session_id"\s*:/.test(value) &&
    (/"command"\s*:/.test(value) ||
      /"exit_code"\s*:/.test(value) ||
      /"running"\s*:/.test(value));
  if (!looksLikeExecPayload) return undefined;
  try {
    const parsed = JSON.parse(value) as {
      running?: unknown;
      exit_code?: unknown;
    };
    if (
      parsed.running !== true &&
      typeof parsed.exit_code === "number" &&
      parsed.exit_code !== 0
    ) {
      return COMMAND_FAILED;
    }
  } catch {}
  return computeStatusRef({ toolName: "Bash", seed: "" });
};
const looksLikeRawToolIdentifier = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return (
    /^[a-z][a-z0-9]*(?:_{1,2}[a-z0-9]+)+$/.test(trimmed) ||
    /^[A-Z][a-zA-Z0-9]+(?:[A-Z][a-zA-Z0-9]+)+$/.test(trimmed)
  );
};

const looksLikeMachineStatus = (value: string): boolean => {
  if (looksLikeJsonBlob(value)) return true;
  if (value.length > 120) return true;
  if (value.includes("\n")) return true;
  if (looksLikeRawToolIdentifier(value)) return true;
  return false;
};

const displayOfRef = (ref: WorkingStatusRef | undefined): WorkingStatusDisplay =>
  ref ? { text: workingStatusText(ref), ref } : { text: "" };

const displayOfText = (text: string): WorkingStatusDisplay => {
  const ref = workingStatusRefOfText(text);
  return ref ? { text, ref } : { text };
};

export function normalizeDisplayStatus(
  statusText: string | undefined,
): WorkingStatusDisplay | undefined {
  if (!statusText) return undefined;
  const trimmed = statusText.trim();
  if (!trimmed) return undefined;

  const execStatus = tryFriendlyExecCommandStatus(trimmed);
  if (execStatus) return displayOfRef(execStatus);

  const match = RAW_TOOL_STATUS_PATTERN.exec(trimmed);
  if (match) {
    const rawToolName = match[1]!;
    const toolName = toToolStatusKey(rawToolName);
    if (hasToolPhrases(toolName)) {
      return displayOfRef(computeStatusRef({ toolName, seed: "" }));
    }
    const firstToken = toToolStatusKey(rawToolName.split(/\s+/)[0] ?? "");
    if (firstToken && hasToolPhrases(firstToken)) {
      return displayOfRef(computeStatusRef({ toolName: firstToken, seed: "" }));
    }
    if (rawToolName.includes(" ") && !looksLikeMachineStatus(rawToolName)) {
      return displayOfText(trimmed);
    }
    return displayOfRef(computeStatusRef({ toolName, seed: "" }));
  }

  const bareToolName = toToolStatusKey(trimmed);
  if (!/\s/.test(trimmed) && hasToolPhrases(bareToolName)) {
    return displayOfRef(computeStatusRef({ toolName: bareToolName, seed: "" }));
  }

  if (looksLikeMachineStatus(trimmed)) {
    return displayOfRef(computeStatusRef({ toolName: "unknown", seed: trimmed }));
  }

  return displayOfText(trimmed);
}

export function normalizeDisplayStatusText(
  statusText: string | undefined,
): string | undefined {
  return normalizeDisplayStatus(statusText)?.text;
}

const hashSeed = (seed: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

const pickVariationIndex = (count: number, seed: string | undefined): number =>
  count <= 1 || !seed ? 0 : hashSeed(seed) % count;

export const WORKING_STILL_STATUSES = {
  searching: "Still searching",
  lookingForFiles: "Still looking for files",
  drawing: "Still drawing",
  generating: "Still generating",
  onX: "Still on X",
  runningIt: "Still running it",
  workingOnIt: "Still working on it",
  reading: "Still reading",
  writing: "Still writing",
  makingChanges: "Still making changes",
  looking: "Still looking",
  browsing: "Still browsing",
  usingTheComputer: "Still using the computer",
  buildingIt: "Still building it",
  lookingBack: "Still looking back",
  makingANote: "Still making a note",
  scheduling: "Still scheduling",
  waitingOnYou: "Still waiting on you",
  askingForAccess: "Still asking for access",
  onIt: "Still on it",
  filming: "Still filming",
  mappingItOut: "Still mapping it out",
  checkingOnATask: "Still checking on a task",
  checkingTasks: "Still checking tasks",
  checkingMyNotes: "Still checking my notes",
  switchingOver: "Still switching over",
  movingOver: "Still moving over",
} as const satisfies Record<string, string>;

export type WorkingStillStatus = keyof typeof WORKING_STILL_STATUSES;

const STILL_STATUS_BY_NAME: Record<string, WorkingStillStatus> = {
  web: "searching",
  grep: "searching",
  glob: "lookingForFiles",
  image_gen: "drawing",
  media_image: "drawing",
  media_generate: "generating",
  x: "onX",
  bash: "runningIt",
  exec_command: "runningIt",
  code: "workingOnIt",
  node_repl: "workingOnIt",
  read: "reading",
  write: "writing",
  edit: "makingChanges",
  str_replace: "makingChanges",
  apply_patch: "makingChanges",
  view_image: "looking",
  browser: "browsing",
  computer_use: "usingTheComputer",
  html: "buildingIt",
  context: "lookingBack",
  remember: "makingANote",
  schedule: "scheduling",
  ask_user: "waitingOnYou",
  request_secure_input: "waitingOnYou",
  request_credential: "askingForAccess",
  spawn_agent: "onIt",
  send_message: "onIt",
  task: "onIt",
  powershell: "runningIt",
  web_search: "searching",
  web_fetch: "reading",
  multi_edit: "makingChanges",
  video_gen: "filming",
  map: "mappingItOut",
  history: "lookingBack",
  task_history: "checkingOnATask",
  task_list: "checkingTasks",
  memory: "checkingMyNotes",
  switch_to: "switchingOver",
  switch_destination: "movingOver",
};

export function computeStillStatusRef(toolName: string): WorkingStatusRef {
  const key = toToolStatusKey(toolName);
  return { kind: "still", id: Object.hasOwn(STILL_STATUS_BY_NAME, key) ? STILL_STATUS_BY_NAME[key]! : "workingOnIt" };
}

export function computeStillStatus(toolName: string): string {
  return workingStatusText(computeStillStatusRef(toolName));
}

export function computeStatusRef({
  toolName,
  seed,
}: {
  toolName?: string;
  seed?: string;
} = {}): WorkingStatusRef | undefined {
  if (!toolName) return undefined;
  const normalizedToolName = toToolStatusKey(toolName);
  const list: WorkingStatusPhraseList = hasToolPhrases(normalizedToolName)
    ? TOOL_PHRASE_LIST[normalizedToolName]!
    : "fallback";
  return {
    kind: "phrase",
    list,
    index: pickVariationIndex(WORKING_STATUS_PHRASES[list].length, seed ?? normalizedToolName),
  };
}

export function computeStatus(args: { toolName?: string; seed?: string } = {}): string {
  const ref = computeStatusRef(args);
  return ref ? workingStatusText(ref) : "";
}

export const WORKING_INDICATOR_THINKING_LABEL_MS = 3500;
export const WORKING_INDICATOR_LONG_THINKING_MS = 15000;
export const WORKING_INDICATOR_LONG_TOOL_MS = 15000;
export const WORKING_INDICATOR_THINKING_TEXT = "Thinking";
export const WORKING_INDICATOR_LONG_THINKING_TEXT = "Thinking it through";

export function getWorkingIndicatorThinkingRef(elapsedMs: number): WorkingStatusRef | undefined {
  if (elapsedMs >= WORKING_INDICATOR_LONG_THINKING_MS) return { kind: "thinkingLong" };
  if (elapsedMs >= WORKING_INDICATOR_THINKING_LABEL_MS) return { kind: "thinking" };
  return undefined;
}

export function getWorkingIndicatorThinkingText(elapsedMs: number): string {
  const ref = getWorkingIndicatorThinkingRef(elapsedMs);
  return ref ? workingStatusText(ref) : "";
}

export function workingStatusText(ref: WorkingStatusRef): string {
  switch (ref.kind) {
    case "phrase":
      return WORKING_STATUS_PHRASES[ref.list][ref.index] ?? "";
    case "still":
      return WORKING_STILL_STATUSES[ref.id];
    case "thinking":
      return WORKING_INDICATOR_THINKING_TEXT;
    case "thinkingLong":
      return WORKING_INDICATOR_LONG_THINKING_TEXT;
    case "commandFailed":
      return COMMAND_FAILED_TEXT;
  }
}

let refsByText: Map<string, WorkingStatusRef> | undefined;

export function workingStatusRefOfText(text: string): WorkingStatusRef | undefined {
  if (!refsByText) {
    const refs = new Map<string, WorkingStatusRef>();
    const add = (ref: WorkingStatusRef) => {
      const english = workingStatusText(ref);
      if (english && !refs.has(english)) refs.set(english, ref);
    };
    add({ kind: "thinking" });
    add({ kind: "thinkingLong" });
    add(COMMAND_FAILED);
    for (const id of Object.keys(WORKING_STILL_STATUSES) as WorkingStillStatus[]) add({ kind: "still", id });
    for (const list of Object.keys(WORKING_STATUS_PHRASES) as WorkingStatusPhraseList[]) {
      WORKING_STATUS_PHRASES[list].forEach((_, index) => add({ kind: "phrase", list, index }));
    }
    refsByText = refs;
  }
  return refsByText.get(text.trim());
}