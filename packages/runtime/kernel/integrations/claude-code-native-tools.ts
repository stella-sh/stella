import type { StepOp, TraceUpdate } from "@stella/contracts/backend/activity";
import { createTaskTracer } from "@stella/contracts/task-line";

export type ClaudeCodeNativeToolRole = "orchestrator" | "worker";

export const CLAUDE_CODE_WEB_NATIVE_TOOLS: readonly string[] = [
  "WebSearch",
  "WebFetch",
];

export const CLAUDE_CODE_ORCHESTRATOR_NATIVE_TOOLS: readonly string[] = [
  "Read",
  ...CLAUDE_CODE_WEB_NATIVE_TOOLS,
];

/**
 * The CLI's companions to its `Bash`: a command past its time limit moves to
 * the background and the CLI tells the model to stop it with `TaskStop`; it
 * refuses a long foreground `sleep` and points to `Monitor` instead.
 */
const CLAUDE_CODE_BACKGROUND_COMMAND_TOOLS: readonly string[] = ["TaskStop", "Monitor"];

/** Only worker sessions with native tools enabled use Claude's own checklist. */
export const CLAUDE_CODE_TASK_TOOLS: readonly string[] = ["TaskCreate", "TaskUpdate", "TodoWrite"];

export const CLAUDE_CODE_WORKER_NATIVE_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  ...CLAUDE_CODE_BACKGROUND_COMMAND_TOOLS,
  "Grep",
  "Glob",
  ...CLAUDE_CODE_WEB_NATIVE_TOOLS,
  ...CLAUDE_CODE_TASK_TOOLS,
];

const STELLA_TOOLS_REPLACED_BY_NATIVE: Readonly<
  Record<string, readonly string[]>
> = {
  Read: ["Read"],
  Edit: ["Edit"],
  Write: ["Write"],
  Bash: ["Bash", "exec_command", "write_stdin"],
  Grep: ["Grep"],
  Glob: ["Glob"],
  WebSearch: ["web"],
  WebFetch: ["web"],
  TaskCreate: ["steps"],
  TaskUpdate: ["steps"],
  TodoWrite: ["steps"],
};

export const CLAUDE_CODE_ORCHESTRATOR_WITHHELD_TOOLS: readonly string[] = [
  "Write",
  "Edit",
  "apply_patch",
  "Bash",
  "exec_command",
  "write_stdin",
  "Grep",
  "Glob",
  "steps",
  ...CLAUDE_CODE_TASK_TOOLS,
];

const STELLA_TOOLS_GRANTING_NATIVE: Readonly<
  Record<string, readonly string[]>
> = {
  Read: ["Read"],
  Edit: ["Edit", "apply_patch"],
  Write: ["Write", "apply_patch"],
  Bash: ["Bash", "exec_command", "write_stdin"],
  TaskStop: ["Bash", "exec_command", "write_stdin"],
  Monitor: ["Bash", "exec_command", "write_stdin"],
  Grep: ["Grep"],
  Glob: ["Glob", "Grep", "Read"],
  WebSearch: ["web"],
  WebFetch: ["web"],
  TaskCreate: ["steps"],
  TaskUpdate: ["steps"],
  TodoWrite: ["steps"],
};

export const resolveClaudeCodeNativeTools = (
  role: ClaudeCodeNativeToolRole,
  toolsAllowlist?: readonly string[],
): readonly string[] => {
  const roleTools =
    role === "orchestrator"
      ? CLAUDE_CODE_ORCHESTRATOR_NATIVE_TOOLS
      : CLAUDE_CODE_WORKER_NATIVE_TOOLS;
  if (!Array.isArray(toolsAllowlist) || toolsAllowlist.length === 0) {
    return roleTools;
  }
  const allowed = new Set(toolsAllowlist);
  return roleTools.filter((nativeTool) =>
    (STELLA_TOOLS_GRANTING_NATIVE[nativeTool] ?? [nativeTool]).some((name) =>
      allowed.has(name),
    ),
  );
};

export const withoutToolsReplacedByNative = <
  T extends { name: string },
>(
  tools: readonly T[],
  nativeTools: readonly string[],
  role: ClaudeCodeNativeToolRole = "worker",
): T[] => {
  const replaced = new Set<string>(
    role === "orchestrator" ? CLAUDE_CODE_ORCHESTRATOR_WITHHELD_TOOLS : [],
  );
  for (const nativeTool of nativeTools) {
    for (const name of STELLA_TOOLS_REPLACED_BY_NATIVE[nativeTool] ?? []) {
      replaced.add(name);
    }
  }
  if (replaced.size === 0) return [...tools];
  return tools.filter((tool) => !replaced.has(tool.name));
};

export const resolveClaudeCodeToolSet = <
  T extends { name: string },
>(args: {
  role: ClaudeCodeNativeToolRole;
  toolsAllowlist?: readonly string[];
  catalog: readonly T[];
  builtinsOff: boolean;
}): { nativeTools: readonly string[]; tools: T[] } => {
  const offersWeb = args.catalog.some((tool) => tool.name === "web");
  const nativeTools = resolveClaudeCodeNativeTools(
    args.role,
    args.toolsAllowlist,
  ).filter((name) =>
    CLAUDE_CODE_WEB_NATIVE_TOOLS.includes(name) ? offersWeb : !args.builtinsOff,
  );
  return {
    nativeTools,
    tools: withoutToolsReplacedByNative(args.catalog, nativeTools, args.role),
  };
};

const taskNumber = (text: string): string | undefined => /#(\d+)/u.exec(text)?.[1];

/**
 * One finished call of Claude's own task tools as step ops, or undefined for any other call (or a
 * failed one). TaskCreate's number comes from its result ("Task #3 created…").
 */
export const claudeTaskStepOps = (
  toolName: string,
  args: Record<string, unknown>,
  resultText: string,
  isError: boolean,
): StepOp[] | undefined => {
  if (isError) return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  if (toolName === "TaskCreate") {
    const key = taskNumber(resultText);
    const subject = text(args.subject) ?? text(args.description);
    if (!key || !subject) return undefined;
    const activeForm = text(args.activeForm);
    return [{ add: { key, subject, ...(activeForm ? { activeForm } : {}) } }];
  }
  if (toolName === "TaskUpdate") {
    const key = text(args.taskId) ?? (typeof args.taskId === "number" ? String(args.taskId) : undefined);
    if (!key) return undefined;
    const status = text(args.status);
    const subject = text(args.subject);
    const activeForm = text(args.activeForm);
    return [
      {
        set: {
          key: key.replace(/^#/u, ""),
          ...(status === "pending" || status === "in_progress" || status === "completed" || status === "deleted" ? { status } : {}),
          ...(subject ? { subject } : {}),
          ...(activeForm ? { activeForm } : {}),
        },
      },
    ];
  }
  if (toolName === "TodoWrite" && Array.isArray(args.todos)) {
    return [
      {
        todos: args.todos.map((todo) => {
          const entry = (todo ?? {}) as Record<string, unknown>;
          const activeForm = text(entry.activeForm);
          return { content: text(entry.content) ?? "", status: text(entry.status) ?? "pending", ...(activeForm ? { activeForm } : {}) };
        }),
      },
    ];
  }
  return undefined;
};

/**
 * Follows a Claude Code stream-json run (its assistant tool calls and their results) and hands each
 * finished task-tool call's step ops to `send`, for hosts that read the CLI's stream themselves.
 */
export const claudeTaskStepIngester = (send: (ops: StepOp[]) => void) => {
  const open = new Map<string, { name: string; args: Record<string, unknown> }>();
  return (event: { type?: unknown; message?: unknown }): void => {
    const content = (event.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as Record<string, unknown>;
      if (event.type === "assistant" && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        if (CLAUDE_CODE_TASK_TOOLS.includes(block.name)) {
          open.set(block.id, { name: block.name, args: (block.input ?? {}) as Record<string, unknown> });
        }
        continue;
      }
      if (event.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = open.get(block.tool_use_id);
        if (!call) continue;
        open.delete(block.tool_use_id);
        const result =
          typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n")
              : "";
        const ops = claudeTaskStepOps(call.name, call.args, result, block.is_error === true);
        if (ops) send(ops);
      }
    }
  };
};

export const claudeStreamTracer = (send: (update: TraceUpdate) => void) => {
  const tracer = createTaskTracer(send);
  let messageId: string | undefined;
  let words = "";
  const follow = (event: { type?: unknown; message?: unknown }): void => {
    if (event.type === "result") {
      tracer.flush();
      return;
    }
    if (event.type !== "assistant") return;
    const message = event.message as { id?: unknown; content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) return;
    const id = typeof message.id === "string" ? message.id : undefined;
    if (id !== messageId) {
      messageId = id;
      words = "";
    }
    for (const raw of message.content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") words += `${words ? "\n" : ""}${block.text}`;
      if (block.type === "tool_use" && typeof block.name === "string") tracer.response(words, [{ name: block.name, args: block.input }]);
    }
  };
  return (event: { type?: unknown; message?: unknown }): void => {
    try {
      follow(event);
    } catch {}
  };
};
