export const WORKER_MODEL_TOOLS: readonly string[] = ["code", "send_message"];

export const workerCodeMode = (agentType: string | undefined): boolean => agentType === "general";

export const SPAWN_AGENT_MODEL_DESCRIPTION =
  "Omit to use the configured model. Otherwise `stella/default`, `<provider>/<model>` on the user's own key or plan (e.g. `codex/gpt-6.2-sol`), or `claude-code` / `claude-code/<model>`; append `:low`, `:medium`, `:high`, `:xhigh` or `:max` for reasoning. Append `:fast` last for Claude Code or Codex fast mode (uses more quota; never inherited).";

export const WORKER_CODE_DESCRIPTION =
  "Your one workspace tool: JavaScript (top-level await) in a persistent runtime on the computer you run on; `var` bindings persist between calls until your task ends or goes 30 minutes without a cell (the next cell says when they are gone). " +
  "Shell: `const r = await sh`git -C ${dir} status`` (interpolations are shell-quoted) or `await sh(cmd, { cwd, timeout, background, check })` returns `{ stdout, stderr, exitCode, ok }` (string form is stdout; `check: true` throws on a non-zero exit; a command still running after `timeout` ms, default 2 minutes, keeps running in the background and returns `running: true`). Put whole steps in one cell: several commands, checks and file edits, and look at several images at once (`Promise.all` of `tools.Read`). Run independent work concurrently with `Promise.allSettled`; await everything whose result matters. " +
  "`process.env`, `process.cwd()`; files with `node:fs` on absolute paths; `tools.Read({ file_path })` shows you images and PDFs. " +
  "Agents: `tools.spawn_agent({ description, prompt, model? })`, `tools.stop_agent({ thread_id })`, `tools.switch_to({ prompt, destination?, model? })`, `tools.send_message({ thread_id, message, done? })`. Append `:fast` last in `model` for Claude Code or Codex fast mode; agents never inherit it. " +
  "Everything else Stella offers (views, browser, computer use, web search, generated media, X, drive, cloud GPU via `tools.gpu`, schedules, ask_user, steps, secure values) is `tools.<name>(args)`: " +
  "`tools.$describe(name)` gives its schema, `tools.$search({ query })` finds one; globals `browser`, `sky`, `connect`, `history` as their skills describe. " +
  "Print only what you need to read (console.log); end with an expression to return it. " +
  "Multi-line text (a file, a script, a patch) goes in an input block, read as `inputs.<name>`, with nothing to escape: a line `// @input: script <<'END'`, the text, then a line `END` (pick a tag the text doesn't contain), then `fs.writeFileSync(path, inputs.script)`. " +
  "A failed cell names its kind and line (ParseError, ExecutionFailure, ToolFailure, InvalidToolInput, UnknownTool); tool calls that finished before the failure keep their results in `lastCalls`, so reuse them instead of calling again. " +
  "Long work: a cell still running after 2.5 minutes, like a command after its timeout, carries on in the background, and you are notified automatically with its output when it finishes. Do not poll for it, even if you need its result to continue: repeatedly sleeping and reading or searching its output is polling, not useful work. One look at its output is fine if it lets you do useful work now. Keep working on anything that does not depend on it (a new code call runs at once, in a fresh session if a cell is still running); if you have nothing else to do, end your response and you will be resumed when it finishes. When your task ends (finished, failed or stopped), the commands, servers and code runtime it left running end with it; a later message resumes the task.";

/**
 * The tools a task's `code` cells reach through its agent (pi-durable, or the cloud task's own turn) instead of the
 * code runtime, so they run with the agent's wraps. ask_user and request_secure_input are here so a card asked
 * from code goes to Stella first like a flat call (stella-first), never straight to the user.
 */
export const CODE_AGENT_TOOLS: readonly string[] = [
  "spawn_agent",
  "stop_agent",
  "switch_to",
  "send_message",
  "handoff",
  "ask_user",
  "request_secure_input",
];

/** The turn event a Claude Code task reports a missing agent tool with; it is only logged, never stored. */
export const TOOL_UNAVAILABLE_EVENT = "tool_unavailable";

/** Agent tools a cell reads a value from (`{ outcome, answers, … }`): the bridge's JSON text is parsed back for it. */
export const CODE_AGENT_VALUE_TOOLS: readonly string[] = ["ask_user", "request_secure_input"];

/** The JSON object a value tool's bridged text carries, or the text itself (Stella's answer, an error). */
export const codeAgentToolValue = (name: string, text: string): unknown => {
  if (!CODE_AGENT_VALUE_TOOLS.includes(name)) return text;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return text;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : text;
  } catch {
    return text;
  }
};

export type CodeAgentToolSpec = Readonly<{ name: string; description: string; parameters: Record<string, unknown> }>;

export const REACT_TOOL_SPEC = {
  name: "react",
  description:
    "Put an emoji badge on one of the user's messages in this chat, by the N of its `message #N` id. A later reaction to the same message replaces it.",
  parameters: {
    type: "object",
    properties: {
      seq: { type: "integer", description: "The N of the message's `message #N` id." },
      emoji: { type: "string", description: "One emoji (`👍`), or an emote as `:name:` when emotes are on." },
    },
    required: ["seq", "emoji"],
  },
} as const satisfies CodeAgentToolSpec;

export const ORCHESTRATOR_CODE_AGENT_TOOLS: readonly string[] = [REACT_TOOL_SPEC.name];

export type CodeAgentToolBridge = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

export type CodeAgentToolBridgeKey = Readonly<{ threadId: string; callId: string }>;

export const orchestratorBridgeThread = (scope: string): string => `orchestrator:${scope}`;

const bridgeRegistry = (): Map<string, CodeAgentToolBridge> => {
  const holder = globalThis as { __stellaCodeAgentToolBridges?: Map<string, CodeAgentToolBridge> };
  holder.__stellaCodeAgentToolBridges ??= new Map();
  return holder.__stellaCodeAgentToolBridges;
};

const bridgeKey = (key: CodeAgentToolBridgeKey): string => JSON.stringify([key.threadId, key.callId]);

/**
 * While a `code` call runs, the cells it started reach its agent tools through this bridge, and only those
 * cells: a cell that outlives its call never borrows another call's bridge.
 */
export const registerCodeAgentToolBridge = (key: CodeAgentToolBridgeKey, bridge: CodeAgentToolBridge): (() => void) => {
  const registry = bridgeRegistry();
  const id = bridgeKey(key);
  registry.set(id, bridge);
  return () => {
    if (registry.get(id) === bridge) registry.delete(id);
  };
};

export const codeAgentToolBridge = (key: Partial<CodeAgentToolBridgeKey>): CodeAgentToolBridge | undefined =>
  key.threadId && key.callId ? bridgeRegistry().get(bridgeKey({ threadId: key.threadId, callId: key.callId })) : undefined;

const CODE_ENV_KEYS = /^(HOME|USER|LOGNAME|PATH|SHELL|LANG|LANGUAGE|TERM|TMPDIR|TZ|PWD|EDITOR|DISPLAY|WAYLAND_DISPLAY|LC_[A-Z]+|XDG_[A-Z_]+|STELLA_DRIVE)$/;

export const codeModeEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => CODE_ENV_KEYS.test(entry[0]) && typeof entry[1] === "string"),
  );
