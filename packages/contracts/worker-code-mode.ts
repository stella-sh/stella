/**
 * Code mode: how a background worker (agentType "general") runs. Its model is offered two tools, `code` and
 * `send_message`; every other tool is reached inside `code` as `tools.<name>(...)`, CLI engines run it with no
 * built-ins, its prompt is the short worker contract, and Stella-hosted tool results end with a meter line. A cell that
 * outlives its wait becomes a background code job that wakes the worker when it ends. The orchestrator keeps its own
 * tools and prompt.
 */
export const WORKER_MODEL_TOOLS: readonly string[] = ["code", "send_message"];

/**
 * Whether calls of this agent type run in code mode: a background worker's do, on every host (the desktop runtime,
 * a cloud container turn, a cloud Pi conversation); the orchestrator's never.
 */
export const workerCodeMode = (agentType: string | undefined): boolean => agentType === "general";

export const WORKER_CODE_DESCRIPTION =
  "Your one workspace tool: JavaScript (top-level await) in a persistent runtime on the computer you run on; `var` bindings persist between calls. " +
  "Shell: `const r = await sh`git -C ${dir} status`` (interpolations are shell-quoted) or `await sh(cmd, { cwd, timeout, background, check })` returns `{ stdout, stderr, exitCode, ok }` (string form is stdout; `check: true` throws on a non-zero exit; a command still running after `timeout` ms, default 2 minutes, keeps running in the background and returns `running: true`). Put whole steps in one cell: several commands, checks and file edits, and look at several images at once (`Promise.all` of `tools.Read`). Run independent work concurrently with `Promise.allSettled`; await everything whose result matters. " +
  "`process.env`, `process.cwd()`; files with `node:fs` on absolute paths; `tools.Read({ file_path })` shows you images and PDFs. " +
  "Agents: `tools.spawn_agent({ description, prompt, model? })`, `tools.agent_status({ thread_id? })`, `tools.stop_agent({ thread_id })`, `tools.switch_to({ prompt, destination?, model? })`, `tools.send_message({ thread_id, message, done? })`. " +
  "Everything else Stella offers (views, browser, computer use, web search, drive, schedules, ask_user, steps, secure values) is `tools.<name>(args)`: " +
  "`tools.$describe(name)` gives its schema, `tools.$search({ query })` finds one; globals `browser`, `sky`, `connect`, `history` as their skills describe. " +
  "Print only what you need to read (console.log); end with an expression to return it. " +
  "Multi-line text (a file, a script, a patch) goes in an input block, read as `inputs.<name>`, with nothing to escape: a line `// @input: script <<'END'`, the text, then a line `END` (pick a tag the text doesn't contain), then `fs.writeFileSync(path, inputs.script)`. " +
  "A failed cell names its kind and line (ParseError, ExecutionFailure, ToolFailure, InvalidToolInput, UnknownTool); tool calls that finished before the failure keep their results in `lastCalls`, so reuse them instead of calling again. " +
  "Long work: a cell still running after 2.5 minutes, like a command after its timeout, carries on in the background, and you are notified automatically with its output when it finishes. Do not poll for it, even if you need its result to continue: repeatedly sleeping and reading or searching its output is polling, not useful work. One look at its output is fine if it lets you do useful work now. Keep working on anything that does not depend on it (a new code call runs at once, in a fresh session if a cell is still running); if you have nothing else to do, end your response and you will be resumed when it finishes.";

/**
 * Agent tools a worker reaches from inside `code` as `tools.<name>`, run as nested calls of that code call. `handoff`
 * is the cloud's context handoff (a host that offers it lists it in the worker's tools).
 */
export const CODE_AGENT_TOOLS: readonly string[] = [
  "spawn_agent",
  "agent_status",
  "stop_agent",
  "switch_to",
  "send_message",
  "handoff",
];

export type CodeAgentToolBridge = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

/** One `code` call of one worker: the call's id is the tool context's `requestId` inside the runtime. */
export type CodeAgentToolBridgeKey = Readonly<{ threadId: string; callId: string }>;

const bridgeRegistry = (): Map<string, CodeAgentToolBridge> => {
  const holder = globalThis as { __stellaCodeAgentToolBridges?: Map<string, CodeAgentToolBridge> };
  holder.__stellaCodeAgentToolBridges ??= new Map();
  return holder.__stellaCodeAgentToolBridges;
};

const bridgeKey = (key: CodeAgentToolBridgeKey): string => JSON.stringify([key.threadId, key.callId]);

/**
 * While a worker's `code` call runs, the cells it started reach its agent tools through this bridge, and only those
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

const CODE_ENV_KEYS = /^(HOME|USER|LOGNAME|PATH|SHELL|LANG|LANGUAGE|TERM|TMPDIR|TZ|PWD|EDITOR|DISPLAY|WAYLAND_DISPLAY|LC_[A-Z]+|XDG_[A-Z_]+)$/;

/** What `process.env` shows inside code mode: the non-secret basics of the host's environment. */
export const codeModeEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => CODE_ENV_KEYS.test(entry[0]) && typeof entry[1] === "string"),
  );
