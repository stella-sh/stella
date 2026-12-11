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
    "Penciling it in",
    "Booking it",
    "Saving the date",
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
  startTask: [
    "Starting a task",
  ],
  messageTask: [
    "Messaging a task",
  ],
  messageStella: [
    "Messaging Stella",
  ],
  reportBack: [
    "Reporting back",
  ],
  lookAtStella: [
    "Looking at my window",
  ],
  email: [
    "Checking your email",
  ],
  emailDraft: [
    "Writing a reply",
  ],
  emailSend: [
    "Sending the email",
  ],
  emailTidy: [
    "Tidying your inbox",
  ],
  emailPage: [
    "Updating your Email page",
  ],
  view: [
    "Building a view",
  ],
  viewRead: [
    "Opening a view",
  ],
  drive: [
    "Checking your Drive",
  ],
  driveSave: [
    "Saving to your Drive",
  ],
  askStella: [
    "Asking Stella",
  ],
  stellaUsage: [
    "Checking usage",
  ],
  connectPlan: [
    "Getting the connect options ready",
  ],
  connectApp: [
    "Connecting an app",
  ],
  connectorCall: [
    "Using a connected app",
  ],
  skill: [
    "Reading up on it",
  ],
  makingMusic: [
    "Making music",
  ],
  makingSpeech: [
    "Recording a voice",
  ],
  making3d: [
    "Making a 3D model",
  ],
  transcribing: [
    "Transcribing",
  ],
  mediaModels: [
    "Picking a model",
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
  spawn_agent: "startTask",
  send_message: "messageTask",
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
  start_task: "startTask",
  message_task: "messageTask",
  message_stella: "messageStella",
  report_back: "reportBack",
  look_at_stella: "lookAtStella",
  email: "email",
  email_draft: "emailDraft",
  email_send: "emailSend",
  email_tidy: "emailTidy",
  email_page: "emailPage",
  view: "view",
  view_kit: "view",
  view_read: "viewRead",
  schedule_list: "cronList",
  drive: "drive",
  drive_save: "driveSave",
  ask_stella: "askStella",
  stella_usage: "stellaUsage",
  connect_plan: "connectPlan",
  connect_app: "connectApp",
  connector_call: "connectorCall",
  skill: "skill",
  making_music: "makingMusic",
  making_speech: "makingSpeech",
  making3d: "making3d",
  transcribing: "transcribing",
  media_models: "mediaModels",
  media_job: "mediaGenerate",
  media_jobs: "mediaGenerate",
  read_file: "read",
  view_file: "read",
  update_plan: "todoWrite",
  steps: "todoWrite",
  task_create: "todoWrite",
  task_update: "todoWrite",
  agent_status: "taskList",
  monitor: "bashOutput",
  task_stop: "killShell",
};

/** Families named by a prefix: X's tools (x_search, x_post, ...). */
const phraseListKey = (key: string): string => (key.startsWith("x_") ? "x" : key);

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

const CODE_TOOL_KEYS = new Set(["code", "node_repl", "js"]);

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

type ToolArgs = Record<string, unknown>;

const asArgs = (value: unknown): ToolArgs =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as ToolArgs) : {};

const textArg = (args: ToolArgs, ...keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

/** The user's memory folder (`~/.stella/memories`, or `memories/...` as memory.* names it). */
const MEMORY_PATH = /\.stella\/memories\b|(?:^|[\s"'`(=:])~?\/?memories\/[\w.*-]/;
/** The user's Stella Drive: `$STELLA_DRIVE`, `~/.stella/drive`, the cloud's `/workspace/world/drive`, `stella://drive` links. */
const DRIVE_PATH = /\.stella\/drive\b|\bSTELLA_DRIVE\b|\/workspace\/world\/drive\b|stella:\/\/drive\b/;
const PATH_KEY = /^(?:file_?path|path|paths|filepath|notebook_?path|absolute_?path|target_?file|directory_?path|dir|directory|search_?path|search_?directory|cwd|workdir|command|command_?line|cmd)$/i;

/** The paths and commands a call names, never its contents (a note that mentions a memory file isn't a read of it). */
const pathText = (args: ToolArgs): string => {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (!PATH_KEY.test(key)) continue;
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === "string") parts.push(item);
  }
  return parts.join("\n");
};

const placeOf = (text: string): "memory" | "drive" | undefined =>
  MEMORY_PATH.test(text) ? "memory" : DRIVE_PATH.test(text) ? "drive" : undefined;

/** Antigravity's own tools other than the four it names reach Stella as `agy_tool` with the real one in `tool`. */
const ANTIGRAVITY_WIRE_KEYS: Readonly<Record<string, string>> = {
  run_command: "bash",
  command_status: "bash_output",
  read_terminal: "bash_output",
  send_command_input: "write_stdin",
  list_dir: "ls",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  view_content_chunk: "read",
  grep_search: "grep",
  codebase_search: "grep",
  find_by_name: "find",
  read_url_content: "web_fetch",
  search_web: "web_search",
  write_to_file: "write",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  generate_image: "image_gen",
  browser_subagent: "browser",
  open_browser_url: "browser",
  read_browser_page: "browser",
};

const MEDIA_KINDS: readonly (readonly [RegExp, string])[] = [
  [/transcri|whisper|speech[-_]?to[-_]?text|\bstt\b|scribe/i, "transcribing"],
  [/video|veo|kling|sora|runway|hailuo|seedance|\bwan\b|pika|luma/i, "video_gen"],
  [/music|song|suno|lyria|udio|\baudio\b|sound/i, "making_music"],
  [/tts|speech|voice|eleven|narrat/i, "making_speech"],
  [/3d|mesh|trellis|tripo|rodin|hunyuan3d/i, "making3d"],
  [/image|flux|imagen|sdxl|seedream|recraft|ideogram|nano[-_]?banana|gpt[-_]?image/i, "media_image"],
];

const EMAIL_ACTIONS: Readonly<Record<string, string>> = {
  draft: "email_draft",
  send: "email_send",
  archive: "email_tidy",
  page: "email_page",
};

/** What a call is doing, from its name and arguments, where they say more than the name alone. */
function toolActivity(key: string, args: ToolArgs): string | undefined {
  if (key === "agy_tool") {
    const wire = textArg(args, "tool");
    if (!wire) return undefined;
    const wireKey = toToolStatusKey(wire);
    const mapped = ANTIGRAVITY_WIRE_KEYS[wireKey] ?? (wireKey.startsWith("browser_") ? "browser" : undefined);
    return mapped ? (toolActivity(mapped, args) ?? mapped) : undefined;
  }
  if (key.startsWith("x_")) return "x";
  switch (key) {
    case "read":
    case "read_file":
    case "view_file":
    case "ls":
    case "glob":
    case "grep":
    case "find":
    case "bash":
    case "exec_command":
    case "shell":
    case "local_shell":
    case "powershell":
      return placeOf(pathText(args));
    case "write":
    case "write_file":
    case "edit":
    case "edit_file":
    case "multi_edit":
    case "str_replace":
    case "notebook_edit":
    case "apply_patch": {
      const patched = /\*\*\* (?:Update|Add) File: (\S+)/.exec(textArg(args, "patch", "input") ?? "")?.[1] ?? "";
      const place = placeOf(`${pathText(args)}\n${patched}`);
      return place === "memory" ? "remember" : place === "drive" ? "drive_save" : undefined;
    }
    case "web":
      return textArg(args, "url") ? "web_fetch" : textArg(args, "query") ? "web_search" : undefined;
    case "spawn_agent":
      return "start_task";
    case "send_message": {
      if (args.done === true) return "report_back";
      const to = textArg(args, "thread_id", "to", "threadId");
      return to?.toLowerCase() === "stella" ? "message_stella" : "message_task";
    }
    case "schedule":
      return args.action === "list" ? "schedule_list" : undefined;
    case "email":
      return EMAIL_ACTIONS[textArg(args, "action") ?? ""] ?? undefined;
    case "view":
      return args.read === true ? "view_read" : undefined;
    case "view_kit":
      return "view";
    case "switch_to":
      return textArg(args, "destination") ? "switch_destination" : undefined;
    case "media_generate": {
      const model = textArg(args, "model") ?? "";
      return MEDIA_KINDS.find(([pattern]) => pattern.test(model))?.[1];
    }
    case "media_job":
    case "media_jobs":
      return "media_generate";
    case "agent_status":
      return "task_list";
    case "task_create":
    case "task_update":
    case "update_plan":
    case "steps":
      return "todo_write";
    case "monitor":
      return "bash_output";
    case "task_stop":
      return "kill_shell";
  }
  return undefined;
}

/** How much a cell's call says about what it is doing: the lowest rank names the cell, the earliest call among equals. */
const ACTIVITY_RANK: Readonly<Record<string, number>> = {
  ask_user: 0,
  request_secure_input: 0,
  request_credential: 0,
  media_image: 1,
  media_generate: 1,
  image_gen: 1,
  video_gen: 1,
  making_music: 1,
  making_speech: 1,
  making3d: 1,
  transcribing: 1,
  x: 1,
  browser: 1,
  computer_use: 1,
  switch_to: 1,
  switch_destination: 1,
  view: 1,
  html: 1,
  map: 1,
  remember: 2.5,
  history: 3,
  task_history: 3,
  task_list: 3,
  memory: 3,
  drive: 3,
  drive_save: 3,
  view_read: 3,
  connector_status: 3,
  stella_usage: 3,
  media_models: 3,
  tool_search: 3,
  skill: 3,
  read: 4,
  write: 4,
  edit: 4,
  ls: 4,
  bash: 4,
  grep: 4,
  glob: 4,
  code: 5,
};

const rankOf = (activity: string): number => ACTIVITY_RANK[activity] ?? 2;

const TOOL_CALL = /\b(?:tools|functions|default_api)\s*(?:\.\s*|\[\s*\\?["'`])(\$?[A-Za-z_][\w]*)(?:\\?["'`]\s*\])?\s*(?=\()/g;
const LITERAL_FIELD = /([A-Za-z_]\w*)\\?["']?\s*:\s*(?:\\?(["'`])((?:\\.|(?!\\?\2)[^\\])*?)\\?\2|(true|false))/g;

/** The fields of an object literal written in a call, as far as they are plain strings and booleans. */
const literalArgs = (text: string): ToolArgs => {
  const out: ToolArgs = {};
  for (const field of text.matchAll(LITERAL_FIELD)) {
    if (field[1]! in out) continue;
    out[field[1]!] = field[4] !== undefined ? field[4] === "true" : field[3]!;
  }
  return out;
};

const CONNECT_CALL = /\bconnect\s*\.\s*(discover|connectors|tools|remove|addMcp|callTool)\s*\(/g;
const FS_CALLS: readonly RegExp[] = [
  /\b(?:fs\s*\.\s*(?:promises\s*\.\s*)?|fsp\s*\.\s*)([A-Za-z]+)\s*\(/g,
  /\b(readFile|readFileSync|readdir|readdirSync|opendir|existsSync|statSync|writeFile|writeFileSync|appendFile|appendFileSync|mkdirSync|cpSync|copyFile|copyFileSync|renameSync|rmSync|unlinkSync)\s*\(/g,
  /\bBun\s*\.\s*(file|write)\s*\(/g,
];
const FS_READ = /^(?:read(?!dir)|file$|createRead)/;
const FS_LIST = /^(?:readdir|opendir|stat|lstat|exists|access|realpath)/;
const FS_WRITE = /^(?:write|append|mkdir|cp|copy|rename|rm|unlink|createWrite|symlink|link|truncate)/;
const SHELL_CALL = /\bsh\s*(?:`|\()/g;
const FIXED_CODE_CALLS: readonly (readonly [RegExp, string])[] = [
  [/\bmemory\s*\.\s*(?:write|edit|append|update|remove|delete)\s*\(/g, "remember"],
  [/\bmemory\s*\.\s*(?:read|list|search)\s*\(/g, "memory"],
  [/\bsky\s*\./g, "computer_use"],
  [/\b(?:browser|tab)\s*\.\s*\w+/g, "browser"],
];

/** What a `code` cell is doing: every call it makes that has a name of its own, the most telling one winning. */
function codeActivity(source: string): string | undefined {
  let best: { rank: number; at: number; activity: string } | undefined;
  const offer = (activity: string | undefined, at: number) => {
    if (!activity) return;
    const rank = rankOf(activity);
    if (!best || rank < best.rank || (rank === best.rank && at < best.at)) best = { rank, at, activity };
  };
  for (const [pattern, activity] of FIXED_CODE_CALLS) {
    for (const call of source.matchAll(pattern)) offer(activity, call.index);
  }
  const history = historyActivity(source);
  if (history) offer(history, source.search(/\bhistory\s*\.\s*(?:read|search|sql|threads)\s*\(/));
  for (const call of source.matchAll(TOOL_CALL)) {
    const name = call[1]!;
    if (name === "$search" || name === "$describe") {
      offer("tool_search", call.index);
      continue;
    }
    if (name.startsWith("$")) continue;
    const key = toToolStatusKey(name);
    if (CODE_TOOL_KEYS.has(key)) continue;
    const args = literalArgs(callArgs(source, call.index + call[0].length + 1));
    offer(toolActivity(key, args) ?? key, call.index);
  }
  for (const call of source.matchAll(CONNECT_CALL)) {
    offer(call[1] === "callTool" ? "connector_call" : call[1] === "addMcp" ? "connect_app" : "connector_status", call.index);
  }
  const place = placeOf(source);
  for (const pattern of FS_CALLS) {
    for (const call of source.matchAll(pattern)) {
      const op = call[1]!;
      const kind = FS_READ.test(op) ? "read" : FS_LIST.test(op) ? "ls" : FS_WRITE.test(op) ? "write" : undefined;
      if (!kind) continue;
      const looks = kind !== "write";
      offer(
        place === "memory" ? (looks ? "memory" : "remember") : place === "drive" ? (looks ? "drive" : "drive_save") : kind,
        call.index,
      );
    }
  }
  for (const call of source.matchAll(SHELL_CALL)) {
    const from = call.index + call[0].length;
    const command = call[0].endsWith("`") ? source.slice(from, Math.max(from, source.indexOf("`", from))) : callArgs(source, from);
    offer(placeOf(command) ?? (place === "memory" ? "memory" : place === "drive" ? "drive" : "bash"), call.index);
  }
  return best?.activity;
}

const codeSource = (args: unknown): string | undefined => {
  if (typeof args === "string") return args.replace(/\\[nrt]/g, " ");
  if (args && typeof args === "object") {
    const code = (args as { code?: unknown; source?: unknown }).code ?? (args as { source?: unknown }).source;
    if (typeof code === "string") return code;
  }
  try {
    return JSON.stringify(args) ?? undefined;
  } catch {
    return undefined;
  }
};

/**
 * The name the working indicator shows a call under: the tool's own name, or, where its arguments say more, what it
 * is doing (a `code` cell reading memory is "memory", `send_message` with `done` is "report_back"). Arguments may be
 * partial (a call still being written) or a JSON preview cut short; whatever they don't say yet keeps the tool's name.
 */
export function workingToolName(name: string, args?: unknown): string {
  if (args === undefined) return name;
  const key = toToolStatusKey(name);
  if (CODE_TOOL_KEYS.has(key)) {
    const source = codeSource(args);
    return (source && codeActivity(source)) || name;
  }
  if (typeof args === "string") {
    try {
      return toolActivity(key, asArgs(JSON.parse(args))) ?? name;
    } catch {
      return toolActivity(key, literalArgs(args)) ?? name;
    }
  }
  return toolActivity(key, asArgs(args)) ?? name;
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

const hasToolPhrases = (toolKey: string): boolean => Object.hasOwn(TOOL_PHRASE_LIST, phraseListKey(toolKey));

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
  checkingEmail: "Still checking your email",
  checkingDrive: "Still checking your Drive",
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
  look_at_stella: "looking",
  email: "checkingEmail",
  email_draft: "writing",
  view: "buildingIt",
  view_kit: "buildingIt",
  view_read: "looking",
  drive: "checkingDrive",
  drive_save: "writing",
  start_task: "onIt",
  message_task: "onIt",
  message_stella: "onIt",
  making_music: "generating",
  making_speech: "generating",
  making3d: "generating",
  transcribing: "generating",
  media_job: "generating",
  read_file: "reading",
  view_file: "reading",
  ls: "lookingForFiles",
  find: "lookingForFiles",
};

export function computeStillStatusRef(toolName: string): WorkingStatusRef {
  const key = toToolStatusKey(toolName);
  const named = phraseListKey(key) === "x" ? "x" : key;
  return { kind: "still", id: Object.hasOwn(STILL_STATUS_BY_NAME, named) ? STILL_STATUS_BY_NAME[named]! : "workingOnIt" };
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
    ? TOOL_PHRASE_LIST[phraseListKey(normalizedToolName)]!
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