import { plainLine, type TraceUpdate } from "./backend/activity.js";
import { historyActivity, type HistoryActivity } from "./working-status.js";

export const TASK_LINE_MAX = 90;

type Call = { name: string; args?: unknown };

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const clip = (text: string, max = TASK_LINE_MAX): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

const baseName = (file: string): string => {
  const clean = file.replace(/^["'`]+|["'`]+$/gu, "").replace(/[?#].*$/u, "").replace(/\/+$/u, "");
  return clean.slice(clean.lastIndexOf("/") + 1) || clean;
};

const hostOf = (url: string): string | undefined => {
  try {
    const host = new URL(url).hostname.replace(/^www\./u, "");
    return host || undefined;
  } catch {
    return undefined;
  }
};

const quoted = (text: string, max = 48): string => `“${clip(text.replace(/\s+/gu, " "), max)}”`;

export const preambleLine = (text: string | undefined): string | undefined => {
  if (!text) return undefined;
  const flat = plainLine(text);
  if (!flat) return undefined;
  const sentence = /^(.{8,}?[.!?…:])(?:\s|$)/u.exec(flat)?.[1] ?? flat;
  const line = sentence.replace(/[.:]$/u, "").trim();
  if (line.length < 6 || line.length > 160) return line.length > 160 ? clip(line) : undefined;
  return clip(line);
};

const BUILD_TOOLS = new Set(["cargo", "make", "cmake", "ninja", "gradle", "gradlew", "xcodebuild", "swift", "go", "dotnet", "mvn", "tsc", "vite", "webpack", "esbuild"]);
const PACKAGE_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn", "npx", "bunx", "uv", "uvx", "pip", "pip3", "poetry"]);

const GIT_WORDS: Record<string, string> = {
  commit: "Committing",
  push: "Pushing",
  pull: "Pulling",
  fetch: "Fetching",
  rebase: "Rebasing",
  merge: "Merging",
  clone: "Cloning",
  checkout: "Switching branch",
  switch: "Switching branch",
  worktree: "Setting up a worktree",
  stash: "Stashing",
  cherry: "Picking a commit",
  "cherry-pick": "Picking a commit",
  log: "Reading history",
  show: "Reading a commit",
  diff: "Reading the diff",
  status: "Checking changes",
  blame: "Reading history",
  grep: "Searching the code",
  add: "Staging changes",
  reset: "Resetting",
  tag: "Checking tags",
};

const SHELL_WORDS: Record<string, string> = {
  grep: "Searching",
  rg: "Searching",
  ag: "Searching",
  find: "Looking for files",
  fd: "Looking for files",
  ls: "Looking around",
  tree: "Looking around",
  du: "Checking sizes",
  df: "Checking disk space",
  curl: "Fetching",
  wget: "Downloading",
  ssh: "On another computer",
  scp: "Copying files",
  rsync: "Copying files",
  cp: "Copying files",
  mv: "Moving files",
  rm: "Removing files",
  mkdir: "Making folders",
  tar: "Packing files",
  unzip: "Unpacking",
  zip: "Packing files",
  ffmpeg: "Processing video",
  ffprobe: "Inspecting media",
  magick: "Processing images",
  convert: "Processing images",
  docker: "Running containers",
  kubectl: "Checking the cluster",
  psql: "Querying the database",
  sqlite3: "Querying the database",
  "nvidia-smi": "Checking the GPU",
  ps: "Checking processes",
  kill: "Stopping a process",
  sleep: "Waiting",
  gh: "Checking GitHub",
  wrangler: "Working with Cloudflare",
  jq: "Reading data",
  awk: "Reading data",
  diff: "Comparing files",
};

const READ_COMMANDS = new Set(["cat", "head", "tail", "less", "wc", "bat", "file", "stat"]);
const RUN_FILES = /\.(?:py|ts|tsx|mjs|cjs|js|sh|rb|swift|go)$/u;

const shellWords = (text: string): string[] => {
  const words: string[] = [];
  for (const match of text.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/gu)) words.push(match[1] ?? match[2] ?? match[3]!);
  return words;
};

const commandWords = (command: string): string[] => {
  const parts = command
    .replace(/\\\n/gu, " ")
    .split(/&&|\|\||;|\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    const words = shellWords(part.replace(/^[(\s]+|[)\s]+$/gu, ""));
    while (words.length > 0 && (/^[A-Z_][A-Z0-9_]*=/u.test(words[0]!) || ["sudo", "env", "time", "nice", "exec", "command"].includes(words[0]!))) words.shift();
    if (words[0] === "timeout") words.splice(0, words[1] && /^\d/u.test(words[1]) ? 2 : 1);
    if (words.length === 0) continue;
    if (["cd", "export", "set", "source", ".", "echo", "true", "printf", "pushd", "popd"].includes(words[0]!)) continue;
    return words;
  }
  return [];
};

export const shellLine = (command: string, depth = 0): string | undefined => {
  const words = commandWords(command);
  const program = words[0] ? baseName(words[0].replace(/^["'(]+|["')]+$/gu, "")) : undefined;
  if (!program || !/^[\w.+-]+$/u.test(program)) return "Running a command";
  const args = words.slice(1).filter((word) => !word.startsWith("-"));
  if (program === "git") {
    const sub = args.find((word) => !word.includes("/") && !word.includes("=")) ?? "";
    return GIT_WORDS[sub] ?? "Working in git";
  }
  if (program === "ssh") {
    let at = 1;
    while (at < words.length && words[at]!.startsWith("-")) at += /^-[iplFJLRDbcEeOoQSWwBm]$/u.test(words[at]!) ? 2 : 1;
    const host = words[at]?.replace(/^.*@/u, "");
    if (!host) return "On another computer";
    const rest = words.slice(at + 1).join(" ").replace(/^["']|["']$/gu, "");
    const inner = rest && depth < 2 ? shellLine(rest, depth + 1) : undefined;
    return inner ? `${inner} on ${host}` : `On ${host}`;
  }
  if (READ_COMMANDS.has(program) || (program === "sed" && words.includes("-n"))) {
    const file = [...args].reverse().find((word) => /[./]/u.test(word) && !/^['"]/u.test(word));
    return file ? `Reading ${baseName(file)}` : "Reading";
  }
  if (program === "curl" || program === "wget") {
    const url = words.find((word) => /^['"]?https?:\/\//u.test(word))?.replace(/^['"]|['"]$/gu, "");
    const host = url ? hostOf(url) : undefined;
    return host ? `${SHELL_WORDS[program]} ${host}` : SHELL_WORDS[program];
  }
  if (program === "grep" || program === "rg" || program === "ag") {
    const pattern = args.find((word) => !/^[./~]/u.test(word) || /^['"]/u.test(word))?.replace(/^['"]|['"]$/gu, "");
    const plain = pattern?.split(/\\\||\|/u)[0]!.replace(/\\(.)/gu, "$1").replace(/[\^$]|\.\*|\[[^\]]*\]/gu, "").trim();
    return plain && plain.length >= 2 ? `Searching for ${quoted(plain, 32)}` : "Searching the files";
  }
  if (program === "sed" && words.some((word) => /^-i/u.test(word))) {
    const file = [...args].reverse().find((word) => /[./]/u.test(word) && !/^['"]/u.test(word));
    return file ? `Editing ${baseName(file)}` : "Editing";
  }
  if (SHELL_WORDS[program]) return SHELL_WORDS[program];
  if (BUILD_TOOLS.has(program)) {
    const sub = args[0] ?? "";
    if (/^test/u.test(sub)) return "Running tests";
    if (/^(?:run)$/u.test(sub)) return "Running it";
    if (/^(?:check|clippy|vet|lint)$/u.test(sub)) return "Checking the code";
    return "Building";
  }
  if (PACKAGE_RUNNERS.has(program)) {
    const sub = args[0] === "run" ? (args[1] ?? "") : (args[0] ?? "");
    if (/typecheck|tsc/u.test(sub)) return "Typechecking";
    if (/lint|eslint/u.test(sub)) return "Linting";
    if (/build|bundle|compile/u.test(sub)) return "Building";
    if (/^(?:install|add|i|sync)$/u.test(sub)) return "Installing packages";
    if (/test/u.test(sub)) return "Running tests";
    if (/deploy|publish|release/u.test(sub)) return "Deploying";
    if (RUN_FILES.test(sub)) return `Running ${baseName(sub)}`;
    return sub ? `Running ${clip(baseName(sub).replace(/@[^@/]*$/u, ""), 32)}` : "Running it";
  }
  if (/^python3?(?:\.\d+)?$|^node$|^deno$|^ruby$|^bash$|^sh$|^zsh$/u.test(program)) {
    const script = args.find((word) => RUN_FILES.test(word));
    return script ? `Running ${baseName(script)}` : "Running a script";
  }
  if (RUN_FILES.test(program)) return `Running ${program}`;
  return `Running ${clip(program, 32)}`;
};

const toolKey = (name: string): string =>
  name
    .replace(/^mcp__.+?__/u, "")
    .replace(/^agy_/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase();

const FIXED: Record<string, string> = {
  agent_status: "Checking on its helpers",
  stop_agent: "Stopping a helper",
  look_at_stella: "Looking at Stella",
  ask_user: "Asking a question",
  request_secure_input: "Asking for details",
  request_credential: "Asking for details",
  use_secure_value: "Filling in a saved value",
  switch_to: "Moving to another computer",
  tool_search: "Finding a tool",
  write_stdin: "Answering a command",
  task_stop: "Stopping a command",
  monitor: "Watching a command",
  computer_use: "Using the computer",
  image_gen: "Making an image",
  media_image: "Making an image",
  media_generate: "Generating media",
  media_job: "Checking on media",
  x: "Using X",
  video_gen: "Making a video",
  memory: "Checking its notes",
  remember: "Making a note",
  history: "Looking back through history",
};

export const callLine = (name: string, rawArgs?: unknown): string | undefined => {
  const args = asRecord(rawArgs);
  const own = str(args.description) ?? str(args.toolSummary) ?? str(args.activeForm);
  if (own && !/^\{/u.test(own)) return clip(plainLine(own));
  const key = toolKey(name);
  const file = str(args.file_path) ?? str(args.path) ?? str(args.filePath) ?? str(args.notebook_path);
  switch (key) {
    case "read":
    case "read_file":
    case "view_image":
      return file ? (/\.(?:png|jpe?g|gif|webp|pdf)$/iu.test(file) ? `Looking at ${baseName(file)}` : `Reading ${baseName(file)}`) : "Reading";
    case "edit":
    case "multi_edit":
    case "str_replace":
    case "edit_file":
    case "apply_patch": {
      const patched = file ?? /\*\*\* (?:Update|Add) File: (\S+)/u.exec(str(args.patch) ?? str(args.input) ?? "")?.[1];
      return patched ? `Editing ${baseName(patched)}` : "Editing";
    }
    case "write":
    case "write_file":
      return file ? `Writing ${baseName(file)}` : "Writing";
    case "grep": {
      const pattern = str(args.pattern);
      return pattern ? `Searching for ${quoted(pattern, 32)}` : "Searching";
    }
    case "glob":
      return "Looking for files";
    case "bash":
    case "exec_command":
    case "shell":
    case "powershell": {
      const command = str(args.command) ?? str(args.cmd) ?? (Array.isArray(args.command) ? args.command.join(" ") : undefined);
      return command ? shellLine(command) : "Running a command";
    }
    case "web_search":
    case "search_web":
      return str(args.query) ? `Searching the web for ${quoted(str(args.query)!)}` : "Searching the web";
    case "web_fetch":
    case "read_url_content": {
      const host = hostOf(str(args.url) ?? "");
      return host ? `Reading ${host}` : "Reading a page";
    }
    case "web": {
      if (str(args.query)) return `Searching the web for ${quoted(str(args.query)!)}`;
      const host = hostOf(str(args.url) ?? "");
      return host ? `Reading ${host}` : "Searching the web";
    }
    case "spawn_agent":
      return str(args.description) ? `Starting a helper: ${clip(str(args.description)!, 60)}` : "Starting a helper";
    case "send_message": {
      if (args.done === true) return "Reporting back";
      const to = str(args.thread_id) ?? str(args.to);
      return to?.toLowerCase() === "stella" ? "Messaging Stella" : "Messaging another task";
    }
    case "view":
      return str(args.title) ? `Building ${quoted(str(args.title)!)}` : "Building a view";
    case "schedule":
      return args.action === "list" ? "Checking schedules" : "Scheduling";
    case "code":
    case "node_repl":
    case "js":
      return codeLine(str(args.code) ?? str(args.source) ?? "");
    case "task_create":
    case "task_update":
    case "todo_write":
    case "steps":
      return undefined;
  }
  return FIXED[key] ?? undefined;
};

const leadingComment = (code: string): string | undefined => {
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const comment = /^\/\/\s*(.+)$/u.exec(line)?.[1];
    if (!comment || comment.startsWith("@input")) return undefined;
    return comment.split(/\s+/u).length >= 3 ? clip(comment.replace(/[.:]$/u, "")) : undefined;
  }
  return undefined;
};

const HISTORY_LINES: Record<HistoryActivity, string> = {
  history: "Looking back through history",
  task_history: "Checking on another task",
  task_list: "Checking tasks",
};

const CELL_CALLS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray, code: string) => string | undefined]> = [
  [/\btools\.(?!steps\b|Read\b|\$)(\w+)\s*\(\s*(\{[^]*?\})\s*\)/u, (m) => callLine(m[1]!, looseArgs(m[2]!))],
  [/\btools\.Read\s*\(\s*\{\s*file_path\s*:\s*['"`]([^'"`]+)['"`]/u, (m) => callLine("Read", { file_path: m[1] })],
  [/\bsh\s*`([^`]+)`/u, (m) => shellLine(m[1]!.replace(/\$\{[^}]*\}/gu, "x"))],
  [/\bsh\s*\(\s*['"`]([^'"`]+)['"`]/u, (m) => shellLine(m[1]!.replace(/\$\{[^}]*\}/gu, "x"))],
  [/\b(?:browser|tab)\.[^;]*?\b(?:goto|new)\s*\(\s*['"`](https?:\/\/[^'"`]+)/u, (m) => (hostOf(m[1]!) ? `Browsing ${hostOf(m[1]!)}` : "Using the browser")],
  [/\b(?:browser|tab)\s*\.\s*\w+/u, () => "Using the browser"],
  [/\bsky\s*\./u, () => "Using the computer"],
  [/\bhistory\s*\.\s*\w+/u, (_match, code) => HISTORY_LINES[historyActivity(code) ?? "history"]],
  [/\bfs\s*\.\s*readFileSync\s*\(\s*['"`]([^'"`]+)['"`]/u, (m) => `Reading ${baseName(m[1]!)}`],
  [/\bfs\s*\.\s*writeFileSync\s*\(\s*['"`]([^'"`]+)['"`]/u, (m) => `Writing ${baseName(m[1]!)}`],
];

const looseArgs = (literal: string): Record<string, string | boolean> => {
  const out: Record<string, string | boolean> = {};
  for (const m of literal.matchAll(/(\w+)\s*:\s*(?:(['"`])((?:\\.|(?!\2)[^\\])*)\2|(true|false))/gu)) {
    out[m[1]!] = m[4] !== undefined ? m[4] === "true" : m[3]!;
  }
  return out;
};

export const codeLine = (code: string): string | undefined => {
  const comment = leadingComment(code);
  if (comment) return comment;
  let best: { at: number; line: string } | undefined;
  for (const [pattern, describe] of CELL_CALLS) {
    const match = pattern.exec(code);
    if (!match) continue;
    const line = describe(match, code);
    if (line && (!best || match.index < best.at)) best = { at: match.index, line };
  }
  return best?.line;
};

export const responseLine = (text: string | undefined, calls: readonly Call[]): TaskLine | undefined => {
  if (calls.length === 0) return undefined;
  const said = preambleLine(text);
  if (said) return { text: said, named: true };
  let first: TaskLine | undefined;
  for (const call of calls) {
    const line = callLine(call.name, call.args);
    if (!line) continue;
    const named = Boolean(ownWords(call)) || NAMES_SOMETHING.test(line);
    if (named) return { text: line, named };
    first ??= { text: line, named };
  }
  return first;
};

export type TaskLine = { text: string; named: boolean };

const NAMES_SOMETHING = /[“.:]|\b(?:on|for|from)\s\S/u;

const ownWords = (call: Call): string | undefined => {
  const args = asRecord(call.args);
  return str(args.description) ?? str(args.toolSummary) ?? str(args.activeForm) ?? (typeof args.code === "string" ? leadingComment(args.code) : undefined);
};

export const TRACE_SEND_MS = 10_000;
const NAMED_HOLD_MS = 60_000;

export const createTaskTracer = (send: (update: TraceUpdate) => void, sendEveryMs = TRACE_SEND_MS) => {
  let line: TaskLine | undefined;
  let lineAt = 0;
  let unsent: { text: string; at: number } | undefined;
  let times: number[] = [];
  let lastSent = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    if (times.length === 0 && unsent === undefined) return;
    const update: TraceUpdate = { ...(unsent !== undefined ? { line: unsent.text, lineAt: unsent.at } : {}), times };
    unsent = undefined;
    times = [];
    lastSent = Date.now();
    send(update);
  };
  return {
    response(text: string | undefined, calls: readonly Call[], now = Date.now()): void {
      if (calls.length === 0) return;
      for (let i = 0; i < calls.length; i += 1) times.push(now);
      const next = responseLine(text, calls);
      if (next && (next.named || !line?.named || now - lineAt > NAMED_HOLD_MS) && next.text !== line?.text) {
        line = next;
        lineAt = now;
        unsent = { text: next.text, at: now };
      } else if (next?.named) lineAt = now;
      if (timer) return;
      const wait = lastSent + sendEveryMs - Date.now();
      if (wait <= 0) flush();
      else {
        timer = setTimeout(flush, wait);
        (timer as { unref?: () => void }).unref?.();
      }
    },
    flush(): void {
      if (timer) clearTimeout(timer);
      flush();
    },
  };
};

export type TaskTracer = ReturnType<typeof createTaskTracer>;

const INLINE_LINES = [
  "Running a command",
  "Working in git",
  "On another computer",
  "Reading",
  "Searching the files",
  "Editing",
  "Running tests",
  "Running it",
  "Checking the code",
  "Building",
  "Typechecking",
  "Linting",
  "Installing packages",
  "Deploying",
  "Running a script",
  "Looking for files",
  "Writing",
  "Searching",
  "Searching the web",
  "Reading a page",
  "Starting a helper",
  "Reporting back",
  "Messaging Stella",
  "Messaging another task",
  "Building a view",
  "Checking schedules",
  "Scheduling",
  "Using the browser",
  "Using the computer",
] as const;

const phraseId = (phrase: string): string =>
  phrase
    .split(/\s+/u)
    .map((word, index) => {
      const letters = word.replace(/[^A-Za-z0-9]/gu, "");
      return index === 0 ? letters.toLowerCase() : letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
    })
    .join("");

export const TASK_LINE_PHRASES: Readonly<Record<string, string>> = Object.fromEntries(
  [...INLINE_LINES, ...Object.values(GIT_WORDS), ...Object.values(SHELL_WORDS), ...Object.values(FIXED), ...Object.values(HISTORY_LINES)].map(
    (phrase) => [phraseId(phrase), phrase],
  ),
);

const PHRASE_IDS = new Map(Object.entries(TASK_LINE_PHRASES).map(([id, phrase]) => [phrase, id]));

export type TaskLineParts = { key: string; params?: Record<string, string>; inner?: TaskLineParts };

const TASK_LINE_TEMPLATES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^Searching the web for “(.*)”$/su, "searchingWebFor", "query"],
  [/^Searching for “(.*)”$/su, "searchingFor", "query"],
  [/^Building “(.*)”$/su, "buildingTitle", "title"],
  [/^Starting a helper: (.+)$/su, "startingHelperFor", "description"],
  [/^Reading (\S+)$/u, "readingName", "name"],
  [/^Looking at (\S+)$/u, "lookingAtName", "name"],
  [/^Editing (\S+)$/u, "editingName", "name"],
  [/^Writing (\S+)$/u, "writingName", "name"],
  [/^Running (\S+)$/u, "runningName", "name"],
  [/^Browsing (\S+)$/u, "browsingHost", "host"],
  [/^Fetching (\S+)$/u, "fetchingHost", "host"],
  [/^Downloading (\S+)$/u, "downloadingHost", "host"],
  [/^On (\S+)$/u, "onHost", "host"],
];

const INNER_ON_HOST = /^(.+) on ([\w.-]+)$/u;

export const taskLineParts = (text: string): TaskLineParts | undefined => {
  const line = text.trim();
  const id = PHRASE_IDS.get(line);
  if (id) return { key: `phrase.${id}` };
  for (const [pattern, key, param] of TASK_LINE_TEMPLATES) {
    const match = pattern.exec(line);
    if (match) return { key, params: { [param]: match[1]! } };
  }
  const onHost = INNER_ON_HOST.exec(line);
  const inner = onHost ? taskLineParts(onHost[1]!) : undefined;
  return inner ? { key: "innerOnHost", params: { host: onHost![2]! }, inner } : undefined;
};
